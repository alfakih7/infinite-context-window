import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  InfiniteContextEngine,
  InfiniteContextMcpServer,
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
      assert.ok(stats.estimatedCacheHitRate > 0.85, `Expected high cache stability, got ${stats.estimatedCacheHitRate}`);
      assert.ok(stats.maxSpan >= 2, `Expected merged spans >= 2, got ${stats.maxSpan}`);

      // Original log on disk is completely intact
      const exact = engine.zoom(7, 1);
      assert.equal(exact.level, "messages");
      assert.ok(exact.messages?.[0]?.content.includes(secret));

      // Search finds buried detail across 100 messages
      const hits = engine.search(secret);
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.id, 7);

      // Reload from disk and verify full persistence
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

  it("zooms into merged nodes step-by-step down to exact messages", async () => {
    const engine = new InfiniteContextEngine({
      maxViewBytes: 1200,
      targetViewBytes: 600,
      maxSummaryBytes: 120,
      keepRecentRaw: 2,
    });

    for (let i = 0; i < 40; i++) {
      await engine.append("user", `Event #${i}: detailed log output payload for testing binary tree zoom traversal.`);
    }

    const topSummary = engine.getViewEntries().find((e) => e.span >= 2);
    assert.ok(topSummary, "Expected at least one merged summary entry");

    const zoomed = engine.zoom(topSummary.id, topSummary.span);
    assert.equal(zoomed.level, "children");
    assert.equal(zoomed.children?.length, 2);

    const rawZoom = engine.zoom(topSummary.id, topSummary.span, true);
    assert.equal(rawZoom.level, "messages");
    assert.equal(rawZoom.messages?.length, topSummary.span);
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

    const zoomRes = handleContextToolCall(engine, "context_zoom", JSON.stringify({ id: 1, span: 1 })) as {
      messages: Array<{ content: string }>;
    };
    assert.ok(zoomRes.messages[0]?.content.includes("9001"));
  });

  it("serves MCP JSON-RPC requests cleanly", async () => {
    const server = new InfiniteContextMcpServer();

    const init = await server.handleRequest({ jsonrpc: "2.0", id: 1, method: "initialize" });
    assert.equal((init as { result: { serverInfo: { name: string } } }).result.serverInfo.name, "infinite-context-window");

    const list = await server.handleRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const tools = (list as { result: { tools: Array<{ name: string }> } }).result.tools;
    assert.equal(tools.length, 5);

    await server.handleRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "icw_append", arguments: { role: "user", content: "Remember key K-42" } },
    });

    const search = await server.handleRequest({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "icw_search", arguments: { query: "K-42" } },
    });
    const text = (search as { result: { content: Array<{ text: string }> } }).result.content[0]?.text ?? "";
    assert.ok(text.includes("K-42"));
  });
});
