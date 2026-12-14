import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  InfiniteContextEngine,
  InfiniteContextProxy,
  anthropicTools,
  handleContextToolCall,
  openAITools,
} from "../src/index.js";

describe("InfiniteContextEngine", () => {
  it("keeps full immutable log on disk while shrinking view in sawtooth batches", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "icw-test-"));
    try {
      const engine = new InfiniteContextEngine({
        storageDir: dir,
        maxViewBytes: 4096,
        targetViewBytes: 2048,
        maxSummaryBytes: 160,
        keepRecentRaw: 4,
      });

      const secret = "SECRET_TOKEN_XK9921";
      for (let i = 0; i < 100; i++) {
        const body =
          i === 7
            ? `Saved deployment secret ${secret} for billing worker.`
            : `Message ${i}: discussing architecture, benchmarks, and deployment checks number ${i} with extra padding text to trigger batch merges cleanly.`;
        await engine.append(i % 2 === 0 ? "user" : "assistant", body);
      }

      const stats = engine.stats();
      assert.equal(stats.totalMessages, 100);
      assert.ok(stats.batchMerges >= 2, `Expected >=2 batch merges, got ${stats.batchMerges}`);
      assert.ok(stats.viewBytes <= 4096, `View exceeded ceiling: ${stats.viewBytes}`);
      assert.ok(stats.estimatedCacheHitRate > 0.85);
      assert.ok(stats.maxSpan >= 2);

      const exact = engine.expand(7, 1);
      assert.equal(exact.level, "messages");
      assert.ok(exact.messages?.[0]?.content.includes(secret));

      const hits = engine.search(secret);
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.id, 7);

      const reloaded = new InfiniteContextEngine({
        storageDir: dir,
        maxViewBytes: 4096,
        targetViewBytes: 2048,
        maxSummaryBytes: 160,
      });
      assert.equal(reloaded.stats().totalMessages, 100);
      assert.equal(reloaded.stats().batchMerges, stats.batchMerges);
      assert.equal(reloaded.getMessage(7)?.content.includes(secret), true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("expands into merged nodes step-by-step down to exact messages", async () => {
    const engine = new InfiniteContextEngine({
      maxViewBytes: 1200,
      targetViewBytes: 600,
      maxSummaryBytes: 120,
      keepRecentRaw: 2,
    });

    for (let i = 0; i < 40; i++) {
      await engine.append("user", `Event #${i}: detailed log output payload for testing binary tree expand traversal.`);
    }

    const topSummary = engine.getViewEntries().find((e) => e.span >= 2);
    assert.ok(topSummary, "Expected at least one merged summary entry");

    const expanded = engine.expand(topSummary.id, topSummary.span);
    assert.equal(expanded.level, "children");
    assert.equal(expanded.children?.length, 2);

    const rawExpand = engine.expand(topSummary.id, topSummary.span, true);
    assert.equal(rawExpand.level, "messages");
    assert.equal(rawExpand.messages?.length, topSummary.span);
  });

  it("exposes OpenAI & Anthropic tool definitions and dispatches tool calls", async () => {
    const engine = new InfiniteContextEngine();
    await engine.append("user", "Error code E_PORT_BUSY on service alpha");
    await engine.append("assistant", "Restarted service alpha on port 9001");

    assert.equal(openAITools().length, 3);
    assert.equal(anthropicTools().length, 3);

    const searchRes = handleContextToolCall(engine, "context_search", { query: "E_PORT_BUSY" }) as Array<{ id: number }>;
    assert.equal(searchRes.length, 1);
    assert.equal(searchRes[0]?.id, 0);

    const expandRes = handleContextToolCall(engine, "context_expand", JSON.stringify({ id: 1, span: 1 })) as {
      messages: Array<{ content: string }>;
    };
    assert.ok(expandRes.messages[0]?.content.includes("9001"));

    // Multi-word natural LLM queries (non-contiguous words)
    const multiHit = engine.search("service alpha port 9001");
    assert.ok(multiHit.length >= 1);
    assert.equal(multiHit[0]?.id, 1);
  });

  it("auto-chunks a huge single message, compresses earlier chunks, and recalls only the matching chunk", async () => {
    const engine = new InfiniteContextEngine({
      maxViewBytes: 4096,
      targetViewBytes: 2048,
      maxSummaryBytes: 200,
      chunkBytes: 1024,
    });
    const huge = "REPORT_SECTION_A ".repeat(400) + "BURIED_ERROR_9911_ON_LINE_42 " + "REPORT_SECTION_B ".repeat(400);
    const res = await engine.append("user", huge);

    assert.ok(res.chunksCreated >= 10, `Expected >=10 chunks, got ${res.chunksCreated}`);
    assert.ok(engine.stats().viewBytes <= 4096, `Expected view <= 4096, got ${engine.stats().viewBytes}`);
    assert.ok(engine.stats().batchMerges >= 1, "Expected earlier chunks to batch-compress");

    const hits = engine.search("BURIED_ERROR_9911_ON_LINE_42");
    assert.equal(hits.length, 1);
    const chunk = engine.expand(hits[0]!.id, 1);
    assert.equal(chunk.level, "messages");
    assert.ok(chunk.messages?.[0]?.content.includes("BURIED_ERROR_9911_ON_LINE_42"));
    assert.ok(Buffer.byteLength(chunk.messages![0]!.content, "utf8") <= 1200);
  });
});

describe("InfiniteContextProxy", () => {
  it("intercepts OpenAI chat completions, compresses history, and transparently resolves context_search", async () => {
    let upstreamCalls = 0;
    let sawBoundedContext = false;

    const mockUpstream = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        upstreamCalls++;
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          messages: Array<{ role: string; content: string }>;
        };
        const firstUser = payload.messages.find((m) => m.role === "user")?.content ?? "";
        if (firstUser.includes("<context_window>")) sawBoundedContext = true;

        res.writeHead(200, { "content-type": "application/json" });
        if (upstreamCalls === 1) {
          // Model asks to search the append-only log for the buried token
          res.end(
            JSON.stringify({
              id: "chatcmpl-1",
              choices: [
                {
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "call_1",
                        type: "function",
                        function: { name: "context_search", arguments: JSON.stringify({ query: "KEY_ALPHA_99" }) },
                      },
                    ],
                  },
                },
              ],
            })
          );
          return;
        }

        // Second call has the tool result injected by the proxy
        const toolMsg = payload.messages.find((m) => m.role === "tool")?.content ?? "";
        assert.ok(toolMsg.includes("KEY_ALPHA_99"), "Expected proxy to inject search result");
        res.end(
          JSON.stringify({
            id: "chatcmpl-2",
            choices: [{ message: { role: "assistant", content: "Found KEY_ALPHA_99 in message #2." } }],
          })
        );
      });
    });

    await new Promise<void>((resolve) => mockUpstream.listen(0, "127.0.0.1", () => resolve()));
    const upAddr = mockUpstream.address();
    const upPort = typeof upAddr === "object" && upAddr ? upAddr.port : 0;

    const proxy = new InfiniteContextProxy({
      openaiUpstream: `http://127.0.0.1:${upPort}`,
      engineOptions: { maxViewBytes: 2048, targetViewBytes: 1024, maxSummaryBytes: 128 },
    });
    const { url } = await proxy.listen(0, "127.0.0.1");

    try {
      const bigHistory = Array.from({ length: 45 }, (_, i) => ({
        role: i % 2 === 0 ? "user" : "assistant",
        content:
          i === 2
            ? "Provisioned billing secret KEY_ALPHA_99 on production worker."
            : `Turn ${i}: routine deployment status check and telemetry inspection for cluster ${i}.`,
      }));
      bigHistory.push({ role: "user", content: "What was the billing secret?" });

      const resp = await fetch(`${url}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-icw-session": "s1" },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: bigHistory }),
      });
      const json = (await resp.json()) as { choices: Array<{ message: { content: string } }> };

      assert.equal(resp.status, 200);
      assert.equal(sawBoundedContext, true);
      assert.equal(upstreamCalls, 2);
      assert.ok(json.choices[0]?.message.content.includes("KEY_ALPHA_99"));
      assert.ok(Number(resp.headers.get("x-icw-view-bytes")) <= 2048);
    } finally {
      await proxy.close();
      await new Promise<void>((resolve) => mockUpstream.close(() => resolve()));
    }
  });
});
