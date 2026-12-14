import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { InfiniteContextEngine, handleContextToolCall } from "../src/index.js";

const execFileAsync = promisify(execFile);

interface FactCase {
  turn: number;
  statement: string;
  question: string;
  expected: string;
}

const FACTS: FactCase[] = [
  {
    turn: 3,
    statement: "We moved the staging Postgres container from 5432 to port 5491 because local Postgres collided with it.",
    question: "What port did we move the staging Postgres container to?",
    expected: "5491",
  },
  {
    turn: 11,
    statement: "Maya rotated the Stripe webhook signing secret to whsec_77a9c2e1 and updated Railway env vars.",
    question: "What is the new Stripe webhook signing secret Maya set?",
    expected: "whsec_77a9c2e1",
  },
  {
    turn: 19,
    statement: "The Redis cache eviction bug was caused by maxmemory-policy being set to noeviction instead of allkeys-lru.",
    question: "What Redis config setting caused the cache eviction bug?",
    expected: "noeviction",
  },
  {
    turn: 27,
    statement: "All nightly database snapshots are archived to the S3 bucket named acme-eu-cold-backups-04.",
    question: "Which S3 bucket stores our nightly database snapshots?",
    expected: "acme-eu-cold-backups-04",
  },
  {
    turn: 35,
    statement: "We agreed with Tariq to cap webhook worker retries at 6 attempts with exponential backoff.",
    question: "How many webhook worker retry attempts did we agree on with Tariq?",
    expected: "6",
  },
  {
    turn: 43,
    statement: "The enterprise annual billing plan uses Stripe price ID price_1Qent990Annual.",
    question: "What Stripe price ID is used for the enterprise annual billing plan?",
    expected: "price_1Qent990Annual",
  },
  {
    turn: 51,
    statement: "Feature flag ff_streaming_v3 must stay disabled in production until canary latency stays under 120ms.",
    question: "Which feature flag must stay disabled in production until canary latency is under 120ms?",
    expected: "ff_streaming_v3",
  },
  {
    turn: 59,
    statement: "Staging preview builds are deployed to https://canary-eu2.internal.acme.dev behind Cloudflare Access.",
    question: "What URL are staging preview builds deployed to?",
    expected: "canary-eu2.internal.acme.dev",
  },
  {
    turn: 67,
    statement: "The billing reconciliation cron job runs every Sunday at 03:45 UTC.",
    question: "At what UTC time does the Sunday billing reconciliation cron job run?",
    expected: "03:45",
  },
  {
    turn: 75,
    statement: "For the mobile push gateway, we switched the rate limiter window to 180 seconds per device.",
    question: "What rate limiter window in seconds did we set for the mobile push gateway?",
    expected: "180",
  },
];

async function callClaudeHaiku(prompt: string): Promise<string> {
  const { stdout } = await execFileAsync(
    "claude",
    ["-p", "--model", "haiku", "--no-session-persistence", prompt],
    { maxBuffer: 2 * 1024 * 1024, timeout: 45_000 }
  );
  return stdout.trim();
}

function parseToolCall(text: string): { tool: string; args: Record<string, unknown> } | null {
  const match = text.match(/TOOL_CALL\s*:\s*(\{[\s\S]*\})/);
  if (!match) return null;
  try {
    const parsed = JSON.parse(match[1]!) as { tool?: string; name?: string; args?: Record<string, unknown>; arguments?: Record<string, unknown> };
    const tool = parsed.tool ?? parsed.name;
    const args = parsed.args ?? parsed.arguments ?? {};
    if (!tool) return null;
    return { tool, args };
  } catch {
    return null;
  }
}

async function runEval() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "icw-llm-eval-"));
  const MAX_BYTES = 10 * 1024;
  const TARGET_BYTES = 5 * 1024;
  const TOTAL_TURNS = 100;

  try {
    const engine = new InfiniteContextEngine({
      storageDir: dir,
      maxViewBytes: MAX_BYTES,
      targetViewBytes: TARGET_BYTES,
      maxSummaryBytes: 240,
      keepRecentRaw: 6,
    });

    const factByTurn = new Map(FACTS.map((f) => [f.turn, f.statement]));
    const rawHistory: Array<{ id: number; role: string; content: string }> = [];

    for (let i = 0; i < TOTAL_TURNS; i++) {
      const role = i % 2 === 0 ? "user" : "assistant";
      const content =
        factByTurn.get(i) ??
        `Engineering status turn #${i}: reviewed pull request #${400 + i} for service-worker-${i % 8}, verified unit tests passed, checked memory profile (${180 + (i % 40)} MB RSS) and latency metrics across eu-west nodes with no regressions observed.`;

      await engine.append(role, content);
      rawHistory.push({ id: i, role, content });
    }

    const stats = engine.stats();
    const fullRawBytes = rawHistory.reduce((acc, m) => acc + Buffer.byteLength(`${m.id}| [${m.role}] ${m.content}\n`, "utf8"), 0);

    // Build sliding window with the EXACT same 10 KB budget
    const slidingLines: string[] = [];
    let slidingBytes = 0;
    for (let i = rawHistory.length - 1; i >= 0; i--) {
      const m = rawHistory[i]!;
      const line = `${m.id}| [${m.role}] ${m.content}\n`;
      const b = Buffer.byteLength(line, "utf8");
      if (slidingBytes + b > MAX_BYTES) break;
      slidingBytes += b;
      slidingLines.unshift(line.trimEnd());
    }
    const slidingContext = `<conversation_tail>\n${slidingLines.join("\n")}\n</conversation_tail>`;
    const icwContext = engine.renderView();

    console.log("=== Real LLM Recall Eval (Claude Haiku via CLI) ===");
    console.log(`Conversation : ${TOTAL_TURNS} turns (${(fullRawBytes / 1024).toFixed(1)} KB raw)`);
    console.log(`Budget       : ${(MAX_BYTES / 1024).toFixed(0)} KB ceiling -> ${(TARGET_BYTES / 1024).toFixed(0)} KB target`);
    console.log(`ICW view     : ${(stats.viewBytes / 1024).toFixed(1)} KB (${stats.batchMerges} batch merges, maxSpan=${stats.maxSpan}, prefixHit=${(stats.estimatedCacheHitRate * 100).toFixed(1)}%)`);
    console.log(`Sliding view : ${(slidingBytes / 1024).toFixed(1)} KB (keeps only turns #${rawHistory.length - slidingLines.length}..#${TOTAL_TURNS - 1})\n`);

    let slidingCorrect = 0;
    let icwCorrect = 0;
    let totalToolCalls = 0;

    for (const [idx, fact] of FACTS.entries()) {
      // 1. Sliding window baseline
      const slidingPrompt = [
        "Answer the question using ONLY the conversation history below. If the answer is not present, reply UNKNOWN. Keep your answer to one short line.",
        "",
        slidingContext,
        "",
        `Question: ${fact.question}`,
      ].join("\n");

      const slidingAns = await callClaudeHaiku(slidingPrompt);
      const sOk = slidingAns.toLowerCase().includes(fact.expected.toLowerCase());
      if (sOk) slidingCorrect++;

      // 2. ICW bounded view + agentic tool loop (LLM picks its own search/expand args)
      const scratch: string[] = [];
      let icwAns = "";
      let hops = 0;
      const toolTrace: string[] = [];

      for (let step = 0; step < 3; step++) {
        const icwPrompt = [
          "You are answering a question from a compressed conversation history (<context_window>).",
          "You have two tools if the exact detail is hidden inside a summarized line (id+span|):",
          '  - context_search: {"tool":"context_search","args":{"query":"<1-2 keywords>"}}',
          '  - context_expand: {"tool":"context_expand","args":{"id":<int>,"span":<int>,"raw":true}}',
          "",
          "If you need to look something up, reply ONLY with: TOOL_CALL: {...json...}",
          "Otherwise, reply with ONLY the short direct answer (no tool call).",
          "",
          icwContext,
          scratch.length > 0 ? `\nTool results so far:\n${scratch.join("\n")}` : "",
          "",
          `Question: ${fact.question}`,
        ].join("\n");

        const reply = await callClaudeHaiku(icwPrompt);
        const call = parseToolCall(reply);
        if (!call) {
          icwAns = reply;
          break;
        }
        hops++;
        totalToolCalls++;
        toolTrace.push(`${call.tool}(${JSON.stringify(call.args)})`);
        const res = handleContextToolCall(engine, call.tool, call.args);
        scratch.push(`Result of ${call.tool}(${JSON.stringify(call.args)}):\n${JSON.stringify(res)}`);
      }

      const iOk = icwAns.toLowerCase().includes(fact.expected.toLowerCase());
      if (iOk) icwCorrect++;

      console.log(
        `Q${String(idx + 1).padStart(2, "0")} [turn #${String(fact.turn).padStart(2, "0")}] Sliding: ${sOk ? "PASS" : "FAIL"} | ICW: ${iOk ? "PASS" : "FAIL"} (${hops} tools: ${toolTrace.join(" -> ") || "none"})`
      );
      if (!iOk) {
        console.log(`    expected="${fact.expected}" got="${icwAns}"`);
      }
    }

    console.log("\n=== Final Live LLM Score ===");
    console.log(`  Sliding Window (10 KB) : ${slidingCorrect}/${FACTS.length} (${(slidingCorrect / FACTS.length) * 100}%)`);
    console.log(`  ICW + expand/search      : ${icwCorrect}/${FACTS.length} (${(icwCorrect / FACTS.length) * 100}%) | avg ${(totalToolCalls / FACTS.length).toFixed(1)} tool calls/question`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

runEval().catch((err) => {
  console.error(err);
  process.exit(1);
});
