import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { InfiniteContextEngine } from "../src/index.js";

function fmtKB(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function fmtMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function approxTokens(bytes: number): number {
  return Math.round(bytes / 4);
}

async function runScaleAndNeedleBenchmark(totalMessages: number, needleCount: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "icw-bench-"));
  try {
    const engine = new InfiniteContextEngine({
      storageDir: dir,
      maxViewBytes: 128 * 1024,
      targetViewBytes: 64 * 1024,
      maxSummaryBytes: 512,
      keepRecentRaw: 6,
    });

    // Plant needles evenly across the entire history (including very old messages)
    const needleStep = Math.floor(totalMessages / needleCount);
    const needles = new Map<number, string>();
    for (let k = 0; k < needleCount; k++) {
      const id = k * needleStep + 3;
      if (id < totalMessages) {
        needles.set(id, `NEEDLE_${String(k).padStart(3, "0")}_KEY_${(id * 7919).toString(16)}`);
      }
    }

    let naiveRawBytesTotal = 0;
    let naiveCumulativeSentBytes = 0;
    let icwCumulativeSentBytes = 0;
    let icwUncachedSentBytes = 0;
    let prevViewPrefix = "";
    let exactBytePrefixHits = 0;
    let peakViewBytes = 0;

    const appendTimes: number[] = [];

    for (let i = 0; i < totalMessages; i++) {
      const role = i % 2 === 0 ? "user" : "assistant";
      const secret = needles.get(i);
      const body = secret
        ? `Critical production event #${i}: rotated credential ${secret} on cluster-eu-${i % 5} after port ${8000 + (i % 50)} incident.`
        : `Turn #${i} (${role}): investigated service-${i % 12} telemetry, checked p99=${42 + (i % 60)}ms, reviewed diff in src/module_${i % 20}.ts, and verified rollout batch ${Math.floor(i / 25)} with standard diagnostics payload.`;

      const msgBytes = Buffer.byteLength(`[${role}] ${body}\n`, "utf8");
      naiveRawBytesTotal += msgBytes;
      naiveCumulativeSentBytes += naiveRawBytesTotal;

      const t0 = performance.now();
      const res = await engine.append(role, body);
      appendTimes.push(performance.now() - t0);

      const viewText = engine.renderView({ includeInstructions: false });
      const viewBytes = Buffer.byteLength(viewText, "utf8");
      if (viewBytes > peakViewBytes) peakViewBytes = viewBytes;

      icwCumulativeSentBytes += viewBytes;

      // Exact byte-for-byte prefix match check (excludes closing tag)
      const currentBody = viewText.replace(/\n<\/context_window>$/, "");
      if (i > 0 && currentBody.startsWith(prevViewPrefix)) {
        exactBytePrefixHits++;
        const deltaBytes = Buffer.byteLength(currentBody, "utf8") - Buffer.byteLength(prevViewPrefix, "utf8");
        icwUncachedSentBytes += Math.max(0, deltaBytes);
      } else {
        icwUncachedSentBytes += viewBytes;
      }
      prevViewPrefix = currentBody;

      void res;
    }

    // Sliding window baseline (keeps only last 128 KB of raw messages)
    const allMsgs = engine.getRange(0, totalMessages);
    let slidingBytes = 0;
    const slidingIds = new Set<number>();
    for (let i = allMsgs.length - 1; i >= 0; i--) {
      const m = allMsgs[i]!;
      const b = Buffer.byteLength(`[${m.role}] ${m.content}\n`, "utf8");
      if (slidingBytes + b > 128 * 1024) break;
      slidingBytes += b;
      slidingIds.add(m.id);
    }

    // 1. Needle recall test: ICW (search + zoom) vs Sliding Window
    let icwFound = 0;
    let slidingFound = 0;
    const searchTimes: number[] = [];
    const zoomTimes: number[] = [];

    for (const [id, secret] of needles.entries()) {
      if (slidingIds.has(id)) slidingFound++;

      const ts0 = performance.now();
      const hits = engine.search(secret, { limit: 3 });
      searchTimes.push(performance.now() - ts0);

      if (hits.length > 0 && hits[0]!.id === id) {
        const tz0 = performance.now();
        const exact = engine.zoom(hits[0]!.id, 1);
        zoomTimes.push(performance.now() - tz0);
        if (exact.messages?.[0]?.content.includes(secret)) {
          icwFound++;
        }
      }
    }

    // 2. Tree zoom depth check (walk from oldest merged node down to span 1)
    const oldest = engine.getViewEntries()[0]!;
    let hops = 0;
    let curId = oldest.id;
    let curSpan = oldest.span;
    while (curSpan > 1) {
      const z = engine.zoom(curId, curSpan);
      hops++;
      if (z.level === "children" && z.children?.[0]) {
        curId = z.children[0].id;
        curSpan = z.children[0].span;
      } else {
        break;
      }
    }

    // 3. Cold reload from disk latency
    const tr0 = performance.now();
    const reloaded = new InfiniteContextEngine({
      storageDir: dir,
      maxViewBytes: 128 * 1024,
      targetViewBytes: 64 * 1024,
      maxSummaryBytes: 512,
    });
    const reloadMs = performance.now() - tr0;
    const reloadOk = reloaded.stats().totalMessages === totalMessages;

    const stats = engine.stats();
    const avg = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);
    const p95 = (arr: number[]) => {
      const sorted = [...arr].sort((a, b) => a - b);
      return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0;
    };

    const exactHitRate = (exactBytePrefixHits / (totalMessages - 1)) * 100;
    const tokenSavingsVsNaive = (1 - icwCumulativeSentBytes / naiveCumulativeSentBytes) * 100;
    const uncachedReductionVsNaive = (1 - icwUncachedSentBytes / naiveCumulativeSentBytes) * 100;

    return {
      totalMessages,
      needleCount: needles.size,
      naiveFinalBytes: naiveRawBytesTotal,
      icwFinalViewBytes: stats.viewBytes,
      icwPeakViewBytes: peakViewBytes,
      compressionRatio: naiveRawBytesTotal / Math.max(1, stats.viewBytes),
      batchMerges: stats.batchMerges,
      maxSpan: stats.maxSpan,
      treeZoomHops: hops,
      exactBytePrefixHitRatePct: exactHitRate,
      naiveTotalTokensSent: approxTokens(naiveCumulativeSentBytes),
      icwTotalTokensSent: approxTokens(icwCumulativeSentBytes),
      icwUncachedTokensSent: approxTokens(icwUncachedSentBytes),
      tokenSavingsVsNaivePct: tokenSavingsVsNaive,
      uncachedReductionVsNaivePct: uncachedReductionVsNaive,
      icwNeedleRecall: `${icwFound}/${needles.size} (${((icwFound / needles.size) * 100).toFixed(0)}%)`,
      slidingNeedleRecall: `${slidingFound}/${needles.size} (${((slidingFound / needles.size) * 100).toFixed(0)}%)`,
      appendAvgMs: avg(appendTimes),
      appendP95Ms: p95(appendTimes),
      searchAvgMs: avg(searchTimes),
      zoomAvgMs: avg(zoomTimes),
      coldReloadMs: reloadMs,
      reloadOk,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  console.log("=== infinite-context-window Benchmark ===\n");
  for (const count of [500, 2000, 5000]) {
    const r = await runScaleAndNeedleBenchmark(count, 50);
    console.log(`--- Run: ${r.totalMessages.toLocaleString()} messages (${r.needleCount} buried needles) ---`);
    console.log(`  Raw log size        : ${fmtKB(r.naiveFinalBytes)} (${fmtMB(r.naiveFinalBytes)})`);
    console.log(`  ICW active view     : ${fmtKB(r.icwFinalViewBytes)} (peak ${fmtKB(r.icwPeakViewBytes)}, ${r.compressionRatio.toFixed(1)}x smaller)`);
    console.log(`  Sawtooth merges     : ${r.batchMerges} batches (max span=${r.maxSpan}, zoom depth=${r.treeZoomHops} hops)`);
    console.log(`  Byte-exact cache hit: ${r.exactBytePrefixHitRatePct.toFixed(2)}% of turns`);
    console.log(`  Cumulative tokens   : Naive ${(r.naiveTotalTokensSent / 1e6).toFixed(2)}M vs ICW ${(r.icwTotalTokensSent / 1e6).toFixed(2)}M (${r.tokenSavingsVsNaivePct.toFixed(1)}% fewer sent; ${r.uncachedReductionVsNaivePct.toFixed(2)}% fewer uncached)`);
    console.log(`  Needle recall (50)  : ICW ${r.icwNeedleRecall} vs Sliding-128KB ${r.slidingNeedleRecall}`);
    console.log(`  Latency             : append avg ${r.appendAvgMs.toFixed(2)}ms (p95 ${r.appendP95Ms.toFixed(2)}ms) | search ${r.searchAvgMs.toFixed(2)}ms | zoom ${r.zoomAvgMs.toFixed(3)}ms | reload ${r.coldReloadMs.toFixed(1)}ms (ok=${r.reloadOk})\n`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
