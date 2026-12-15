#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { InfiniteContextEngine } from "./engine.js";

async function runDemo() {
  const engine = new InfiniteContextEngine({
    maxViewBytes: 8 * 1024,
    targetViewBytes: 4 * 1024,
    maxSummaryBytes: 256,
    keepRecentRaw: 4,
  });

  console.log("Running 120-message sawtooth demo (8 KB ceiling -> 4 KB target)...\n");

  for (let i = 0; i < 120; i++) {
    const role = i % 2 === 0 ? "user" : "assistant";
    const content =
      i === 12
        ? "Production Stripe webhook key rotated to whsec_9f8a7b6c5d4e and verified on staging."
        : `Turn ${i}: Working on service module #${i % 7}, latency=${40 + (i % 35)}ms, checked logs and updated config flags for rollout batch ${Math.floor(i / 10)}.`;

    const res = await engine.append(role, content);
    if (res.batchMerged) {
      console.log(
        `  [batch merge #${res.stats.batchMerges}] at msg #${i}: merged ${res.mergedPairs} ops -> viewBytes=${res.stats.viewBytes} B (entries=${res.stats.viewEntries})`
      );
    }
  }

  const s = engine.stats();
  console.log("\nFinal stats:", JSON.stringify(s, null, 2));

  console.log("\nTop 6 lines of active <context_window>:");
  const lines = engine.renderView({ includeInstructions: false }).split("\n").slice(1, 7);
  for (const line of lines) console.log(" ", line);

  console.log("\nExact recall via search('whsec_'):");
  const hits = engine.search("whsec_");
  for (const hit of hits) {
    console.log(`  Found in #${hit.id}: ${hit.snippet}`);
  }

  console.log("\nExact recall via expand(12, 1):");
  console.log(" ", engine.expand(12, 1).messages?.[0]?.content);
}

function listSessions(rootDir: string) {
  if (!fs.existsSync(rootDir)) {
    console.log("[]");
    return;
  }
  const results: Array<Record<string, unknown>> = [];
  const checkDir = (name: string, dirPath: string) => {
    const logPath = path.join(dirPath, "log.jsonl");
    if (!fs.existsSync(logPath)) return;
    const eng = new InfiniteContextEngine({ storageDir: dirPath });
    const s = eng.stats();
    const rawLogBytes = fs.statSync(logPath).size;
    results.push({
      session: name,
      path: dirPath,
      totalMessages: s.totalMessages,
      rawLogBytes,
      viewBytes: s.viewBytes,
      batchMerges: s.batchMerges,
    });
  };
  checkDir("root", rootDir);
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      checkDir(entry.name, path.join(rootDir, entry.name));
    }
  }
  console.log(JSON.stringify(results, null, 2));
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const storageDir = process.env.ICW_STORAGE_DIR ?? path.resolve(process.cwd(), ".icw");

  if (!cmd || cmd === "help" || cmd === "--help") {
    console.log(`Usage: icw <command> [args]

Commands:
  demo                        Run a 120-message live simulation
  append <role> <content>     Append a message to the persistent log & view
  view                        Print the active <context_window>
  expand <id> [span] [--raw]  Inspect a summary node or exact message
  search <query>              Full-text search across the append-only log
  stats                       Show view bytes, batch merges, and cache hit rate
  sessions                    List persisted ICW sessions under ICW_STORAGE_DIR
  export [--format md|json]   Export full lossless conversation log

Env:
  ICW_STORAGE_DIR             Directory for log/view files (default: ./.icw)
`);
    return;
  }

  if (cmd === "demo") {
    await runDemo();
    return;
  }

  if (cmd === "sessions") {
    listSessions(storageDir);
    return;
  }

  const engine = new InfiniteContextEngine({ storageDir });

  if (cmd === "append") {
    const [role, ...msgParts] = rest;
    if (!role || msgParts.length === 0) {
      throw new Error("Usage: icw append <role> <content>");
    }
    const res = await engine.append(role, msgParts.join(" "));
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "view") {
    console.log(engine.renderView());
    return;
  }

  if (cmd === "expand") {
    const id = Number(rest[0]);
    const raw = rest.includes("--raw");
    const spanArg = rest[1] && !rest[1].startsWith("--") ? Number(rest[1]) : 1;
    console.log(JSON.stringify(engine.expand(id, spanArg, raw), null, 2));
    return;
  }

  if (cmd === "search") {
    console.log(JSON.stringify(engine.search(rest.join(" ")), null, 2));
    return;
  }

  if (cmd === "stats") {
    console.log(JSON.stringify(engine.stats(), null, 2));
    return;
  }

  if (cmd === "export") {
    const fmtIdx = rest.indexOf("--format");
    const format = fmtIdx !== -1 ? rest[fmtIdx + 1] : "md";
    if (format === "json") {
      console.log(JSON.stringify(engine.getAllMessages(), null, 2));
    } else {
      console.log(engine.exportMarkdown());
    }
    return;
  }

  throw new Error(`Unknown command: ${cmd}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
