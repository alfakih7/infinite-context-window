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

async function runScaleBenchmark(totalMessages: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "icw-bench-"));
  try {
    const engine = new InfiniteContextEngine({
      storageDir: dir,
      maxViewBytes: 128 * 1024,
      targetViewBytes: 64 * 1024,
      maxSummaryBytes: 512,
      keepRecentRaw: 6,
    });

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
      const body = `Turn #${i} (${role}): investigated service-${i % 12} telemetry, checked p99=${42 + (i % 60)}ms, reviewed diff in src/module_${i % 20}.ts, and verified rollout batch ${Math.floor(i / 25)} with standard diagnostics payload.`;

      const msgBytes = Buffer.byteLength(`[${role}] ${body}\n`, "utf8");
      naiveRawBytesTotal += msgBytes;
      naiveCumulativeSentBytes += naiveRawBytesTotal;

      const t0 = performance.now();
      await engine.append(role, body);
      appendTimes.push(performance.now() - t0);

      const viewText = engine.renderView({ includeInstructions: false });
      const viewBytes = Buffer.byteLength(viewText, "utf8");
      if (viewBytes > peakViewBytes) peakViewBytes = viewBytes;
      icwCumulativeSentBytes += viewBytes;

      const currentBody = viewText.replace(/\n<\/context_window>$/, "");
      if (i > 0 && currentBody.startsWith(prevViewPrefix)) {
        exactBytePrefixHits++;
        const deltaBytes = Buffer.byteLength(currentBody, "utf8") - Buffer.byteLength(prevViewPrefix, "utf8");
        icwUncachedSentBytes += Math.max(0, deltaBytes);
      } else {
        icwUncachedSentBytes += viewBytes;
      }
      prevViewPrefix = currentBody;
    }

    const searchTimes: number[] = [];
    const expandTimes: number[] = [];
    for (let k = 0; k < 25; k++) {
      const targetId = Math.floor((k * totalMessages) / 25);
      const ts0 = performance.now();
      engine.search(`service-${targetId % 12} module_${targetId % 20}`, { limit: 5 });
      searchTimes.push(performance.now() - ts0);

      const te0 = performance.now();
      engine.expand(targetId, 1);
      expandTimes.push(performance.now() - te0);
    }

    const tr0 = performance.now();
    const reloaded = new InfiniteContextEngine({
      storageDir: dir,
      maxViewBytes: 128 * 1024,
      targetViewBytes: 64 * 1024,
      maxSummaryBytes: 512,
    });
    const reloadMs = performance.now() - tr0;

    const stats = engine.stats();
    const avg = (arr: number[]) => arr.reduce((a, b) => a + b, 0) / Math.max(1, arr.length);

    return {
      totalMessages,
      naiveFinalBytes: naiveRawBytesTotal,
      icwFinalViewBytes: stats.viewBytes,
      icwPeakViewBytes: peakViewBytes,
      compressionRatio: naiveRawBytesTotal / Math.max(1, stats.viewBytes),
      batchMerges: stats.batchMerges,
      maxSpan: stats.maxSpan,
      exactBytePrefixHitRatePct: (exactBytePrefixHits / (totalMessages - 1)) * 100,
      naiveTotalTokensSent: approxTokens(naiveCumulativeSentBytes),
      icwTotalTokensSent: approxTokens(icwCumulativeSentBytes),
      tokenSavingsVsNaivePct: (1 - icwCumulativeSentBytes / naiveCumulativeSentBytes) * 100,
      uncachedReductionVsNaivePct: (1 - icwUncachedSentBytes / naiveCumulativeSentBytes) * 100,
      appendAvgMs: avg(appendTimes),
      searchAvgMs: avg(searchTimes),
      expandAvgMs: avg(expandTimes),
      coldReloadMs: reloadMs,
      reloadOk: reloaded.stats().totalMessages === totalMessages,
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function main() {
  console.log("=== infinite-context-window Engine Systems Benchmark ===\n");
  for (const count of [500, 2000, 5000]) {
    const r = await runScaleBenchmark(count);
    console.log(`--- Run: ${r.totalMessages.toLocaleString()} messages ---`);
    console.log(`  Raw log size        : ${fmtKB(r.naiveFinalBytes)} (${fmtMB(r.naiveFinalBytes)})`);
    console.log(`  ICW active view     : ${fmtKB(r.icwFinalViewBytes)} (peak ${fmtKB(r.icwPeakViewBytes)}, ${r.compressionRatio.toFixed(1)}x smaller)`);
    console.log(`  Sawtooth merges     : ${r.batchMerges} batches (max span=${r.maxSpan})`);
    console.log(`  Byte-exact cache hit: ${r.exactBytePrefixHitRatePct.toFixed(2)}% of turns`);
    console.log(`  Cumulative tokens   : Naive ${(r.naiveTotalTokensSent / 1e6).toFixed(2)}M vs ICW ${(r.icwTotalTokensSent / 1e6).toFixed(2)}M (${r.tokenSavingsVsNaivePct.toFixed(1)}% fewer sent; ${r.uncachedReductionVsNaivePct.toFixed(2)}% fewer uncached)`);
    console.log(`  Latency             : append ${r.appendAvgMs.toFixed(2)}ms | search ${r.searchAvgMs.toFixed(2)}ms | expand ${r.expandAvgMs.toFixed(3)}ms | reload ${r.coldReloadMs.toFixed(1)}ms (ok=${r.reloadOk})\n`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
