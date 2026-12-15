import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { anthropicTools, handleContextToolCall, openAITools } from "../adapters/tools.js";
import { InfiniteContextEngine } from "../engine.js";
import type { EngineOptions, Summarizer } from "../types.js";

const INTERNAL_TOOL_NAMES = new Set([
  "context_expand",
  "context_search",
  "context_read_range",
]);

export interface ProxyOptions {
  /** Base storage folder; each session gets its own subfolder. Omit for in-memory sessions. */
  storageDir?: string;
  /** Upstream OpenAI-compatible base URL. Default: https://api.openai.com */
  openaiUpstream?: string;
  /** Upstream Anthropic base URL. Default: https://api.anthropic.com */
  anthropicUpstream?: string;
  /** Engine options applied to each session. */
  engineOptions?: Omit<EngineOptions, "storageDir" | "summarizer">;
  /** Optional shared summarizer instance. */
  summarizer?: Summarizer;
  /** Max internal expand/search tool hops per request before returning. Default: 4. */
  maxToolHops?: number;
}

interface SessionTelemetry {
  requests: number;
  upstreamCalls: number;
  rawInputBytes: number;
  upstreamBytesSent: number;
  lcpPrevBytes: number;
  lcpMatchedBytes: number;
  lastWirePrefix: string;
  toolCalls: Record<string, number>;
}

interface SessionState {
  id: string;
  engine: InfiniteContextEngine;
  /** Number of client-level messages already synced (independent of chunk expansion). */
  syncedCount: number;
  metaPath?: string;
  telemetry: SessionTelemetry;
}

function lcpBytes(a: string, b: string): number {
  const len = Math.min(a.length, b.length);
  let i = 0;
  while (i < len && a.charCodeAt(i) === b.charCodeAt(i)) i++;
  return Buffer.byteLength(a.slice(0, i), "utf8");
}

function stringifyContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object") {
          const p = part as Record<string, unknown>;
          if (typeof p.text === "string") return p.text;
          return JSON.stringify(p);
        }
        return String(part);
      })
      .join("\n");
  }
  if (content === null || content === undefined) return "";
  return JSON.stringify(content);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function forwardHeaders(
  incoming: http.IncomingHttpHeaders,
  allowList: string[]
): Record<string, string> {
  const out: Record<string, string> = { "content-type": "application/json" };
  for (const key of allowList) {
    const val = incoming[key];
    if (typeof val === "string") out[key] = val;
  }
  return out;
}

/**
 * Drop-in local HTTP proxy for OpenAI-compatible (/v1/chat/completions)
 * and Anthropic (/v1/messages) APIs.
 *
 * Point any agent harness at this proxy via OPENAI_BASE_URL or ANTHROPIC_BASE_URL:
 * 1. New conversation turns are synced into an append-only InfiniteContextEngine.
 * 2. Outbound history is replaced with the bounded prefix-stable <context_window> view.
 * 3. For non-streaming requests, context_expand / context_search / context_read_range
 *    tool calls are resolved transparently from disk before returning the final answer.
 */
export class InfiniteContextProxy {
  private readonly sessions = new Map<string, SessionState>();
  private readonly storageDir?: string;
  private readonly openaiUpstream: string;
  private readonly anthropicUpstream: string;
  private readonly engineOptions: Omit<EngineOptions, "storageDir" | "summarizer">;
  private readonly summarizer?: Summarizer;
  private readonly maxToolHops: number;
  private server?: http.Server;

  constructor(options: ProxyOptions = {}) {
    this.storageDir = options.storageDir;
    this.openaiUpstream = (options.openaiUpstream ?? "https://api.openai.com").replace(/\/$/, "");
    this.anthropicUpstream = (options.anthropicUpstream ?? "https://api.anthropic.com").replace(/\/$/, "");
    this.engineOptions = options.engineOptions ?? {};
    this.summarizer = options.summarizer;
    this.maxToolHops = options.maxToolHops ?? 4;
  }

  getSession(sessionId = "default"): SessionState {
    const cleanId = sessionId.replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
    let session = this.sessions.get(cleanId);
    if (!session) {
      const sessionDir = this.storageDir ? path.join(this.storageDir, cleanId) : undefined;
      const engine = new InfiniteContextEngine({
        ...this.engineOptions,
        summarizer: this.summarizer,
        storageDir: sessionDir,
      });
      const metaPath = sessionDir ? path.join(sessionDir, "proxy-meta.json") : undefined;
      let syncedCount = engine.stats().totalMessages;
      if (metaPath && fs.existsSync(metaPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as { syncedCount?: number };
          if (typeof parsed.syncedCount === "number") syncedCount = parsed.syncedCount;
        } catch {
          // Ignore corrupt metadata and fall back to engine message count
        }
      }
      session = {
        id: cleanId,
        engine,
        syncedCount,
        metaPath,
        telemetry: {
          requests: 0,
          upstreamCalls: 0,
          rawInputBytes: 0,
          upstreamBytesSent: 0,
          lcpPrevBytes: 0,
          lcpMatchedBytes: 0,
          lastWirePrefix: "",
          toolCalls: {},
        },
      };
      this.sessions.set(cleanId, session);
    }
    return session;
  }

  private persistSessionMeta(session: SessionState): void {
    if (!session.metaPath) return;
    fs.mkdirSync(path.dirname(session.metaPath), { recursive: true });
    fs.writeFileSync(session.metaPath, JSON.stringify({ syncedCount: session.syncedCount }), "utf8");
  }

  private recordUpstreamWire(session: SessionState, messagesPayload: unknown): void {
    const wire = JSON.stringify(messagesPayload);
    const bytes = Buffer.byteLength(wire, "utf8");
    session.telemetry.upstreamCalls++;
    session.telemetry.upstreamBytesSent += bytes;
    if (session.telemetry.lastWirePrefix.length > 0) {
      session.telemetry.lcpPrevBytes += Buffer.byteLength(session.telemetry.lastWirePrefix, "utf8");
      session.telemetry.lcpMatchedBytes += lcpBytes(session.telemetry.lastWirePrefix, wire);
    }
    session.telemetry.lastWirePrefix = wire;
  }

  private formatSessionStats(session: SessionState) {
    const eng = session.engine.stats();
    const t = session.telemetry;
    const prefixHitPct =
      t.lcpPrevBytes > 0 ? Number(((t.lcpMatchedBytes / t.lcpPrevBytes) * 100).toFixed(1)) : 100;
    const bytesSavedPct =
      t.rawInputBytes > 0
        ? Number((((t.rawInputBytes - t.upstreamBytesSent) / t.rawInputBytes) * 100).toFixed(1))
        : 0;
    return {
      session: session.id,
      syncedClientMessages: session.syncedCount,
      requests: t.requests,
      upstreamCalls: t.upstreamCalls,
      rawInputBytes: t.rawInputBytes,
      upstreamBytesSent: t.upstreamBytesSent,
      bytesSavedPct,
      prefixHitPct,
      toolCalls: t.toolCalls,
      engine: eng,
    };
  }

  private async syncIncomingMessages(
    session: SessionState,
    messages: Array<{ role: string; content: unknown }>
  ): Promise<void> {
    // Append only client messages beyond syncedCount (tracked independently of auto-chunking splits).
    // If a client starts a shorter thread on the same session ID, append only the newest turn.
    const startIdx = messages.length > session.syncedCount ? session.syncedCount : Math.max(0, messages.length - 1);
    for (let i = startIdx; i < messages.length; i++) {
      const m = messages[i]!;
      const text = stringifyContent(m.content);
      if (!text) continue;
      await session.engine.append(m.role, text);
    }
    session.syncedCount = Math.max(session.syncedCount, messages.length);
    this.persistSessionMeta(session);
  }

  private async handleOpenAIChat(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawBody: string,
    search = ""
  ): Promise<void> {
    const body = JSON.parse(rawBody) as {
      messages?: Array<{ role: string; content: unknown }>;
      tools?: unknown[];
      stream?: boolean;
      [k: string]: unknown;
    };

    const sessionId = String(req.headers["x-icw-session"] ?? req.headers["x-claude-code-session-id"] ?? "default");
    const session = this.getSession(sessionId);

    const incoming = body.messages ?? [];
    session.telemetry.requests++;
    session.telemetry.rawInputBytes += Buffer.byteLength(JSON.stringify(incoming), "utf8");

    const systemMsgs = incoming.filter((m) => m.role === "system" || m.role === "developer");
    const convoMsgs = incoming.filter((m) => m.role !== "system" && m.role !== "developer");

    await this.syncIncomingMessages(session, convoMsgs);

    const viewBlock = session.engine.renderView();
    const isStreaming = Boolean(body.stream);
    const mergedTools = isStreaming ? body.tools : [...(body.tools ?? []), ...openAITools()];

    const headers = forwardHeaders(req.headers, [
      "authorization",
      "openai-organization",
      "openai-project",
    ]);

    const workingMessages: Array<Record<string, unknown>> = [
      ...systemMsgs,
      {
        role: "user",
        content: `${viewBlock}\n\nRespond to the latest user turn at the bottom of <context_window>. Use context_search or context_expand if you need exact details from earlier summarized spans.`,
      },
    ];

    if (isStreaming) {
      this.recordUpstreamWire(session, workingMessages);
      const upstream = await fetch(`${this.openaiUpstream}/v1/chat/completions${search}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ...body, messages: workingMessages, tools: mergedTools }),
      });
      const snap = this.formatSessionStats(session);
      res.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") ?? "text/event-stream",
        "x-icw-view-bytes": String(snap.engine.viewBytes),
        "x-icw-prefix-hit": String(snap.prefixHitPct),
      });
      if (upstream.body) {
        for await (const chunk of upstream.body) {
          res.write(chunk);
        }
      }
      res.end();
      return;
    }

    // Non-streaming: transparently resolve internal context_* tool calls
    let lastJson: Record<string, unknown> = {};
    let lastStatus = 200;

    for (let hop = 0; hop <= this.maxToolHops; hop++) {
      this.recordUpstreamWire(session, workingMessages);
      const upstream = await fetch(`${this.openaiUpstream}/v1/chat/completions${search}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ...body, messages: workingMessages, tools: mergedTools }),
      });
      lastStatus = upstream.status;
      lastJson = (await upstream.json()) as Record<string, unknown>;
      if (!upstream.ok) break;

      const choices = lastJson.choices as
        | Array<{
            message?: {
              role?: string;
              content?: string | null;
              tool_calls?: Array<{
                id: string;
                function: { name: string; arguments: string };
              }>;
            };
          }>
        | undefined;
      const assistantMsg = choices?.[0]?.message;
      const toolCalls = assistantMsg?.tool_calls ?? [];
      const internalCalls = toolCalls.filter((tc) => INTERNAL_TOOL_NAMES.has(tc.function.name));

      if (internalCalls.length === 0 || internalCalls.length !== toolCalls.length) {
        if (assistantMsg?.content) {
          await session.engine.append("assistant", assistantMsg.content);
          session.syncedCount++;
          this.persistSessionMeta(session);
        }
        break;
      }

      workingMessages.push(assistantMsg as Record<string, unknown>);
      for (const tc of internalCalls) {
        session.telemetry.toolCalls[tc.function.name] =
          (session.telemetry.toolCalls[tc.function.name] ?? 0) + 1;
        const result = handleContextToolCall(session.engine, tc.function.name, tc.function.arguments);
        workingMessages.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(result),
        });
      }
    }

    const snap = this.formatSessionStats(session);
    res.writeHead(lastStatus, {
      "content-type": "application/json",
      "x-icw-view-bytes": String(snap.engine.viewBytes),
      "x-icw-total-messages": String(snap.engine.totalMessages),
      "x-icw-prefix-hit": String(snap.prefixHitPct),
    });
    res.end(JSON.stringify(lastJson));
  }

  private async handleAnthropicMessages(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    rawBody: string,
    search = ""
  ): Promise<void> {
    const body = JSON.parse(rawBody) as {
      messages?: Array<{ role: string; content: unknown }>;
      tools?: unknown[];
      stream?: boolean;
      [k: string]: unknown;
    };

    const sessionId = String(req.headers["x-icw-session"] ?? req.headers["x-claude-code-session-id"] ?? "default");
    const session = this.getSession(sessionId);

    const incoming = body.messages ?? [];
    session.telemetry.requests++;
    session.telemetry.rawInputBytes += Buffer.byteLength(JSON.stringify(incoming), "utf8");

    await this.syncIncomingMessages(session, incoming);

    const viewBlock = session.engine.renderView();
    const isStreaming = Boolean(body.stream);
    const mergedTools = isStreaming ? body.tools : [...(body.tools ?? []), ...anthropicTools()];

    const headers = forwardHeaders(req.headers, [
      "x-api-key",
      "authorization",
      "anthropic-version",
      "anthropic-beta",
      "anthropic-dangerous-direct-browser-access",
      "user-agent",
      "x-app",
      "x-claude-code-session-id",
    ]);

    const workingMessages: Array<Record<string, unknown>> = [
      {
        role: "user",
        content: `${viewBlock}\n\nRespond to the latest user turn at the bottom of <context_window>. Use context_search or context_expand if you need exact details from earlier summarized spans.`,
      },
    ];

    if (isStreaming) {
      this.recordUpstreamWire(session, workingMessages);
      const upstream = await fetch(`${this.anthropicUpstream}/v1/messages${search}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ...body, messages: workingMessages, tools: mergedTools }),
      });
      const snap = this.formatSessionStats(session);
      res.writeHead(upstream.status, {
        "content-type": upstream.headers.get("content-type") ?? "text/event-stream",
        "x-icw-view-bytes": String(snap.engine.viewBytes),
        "x-icw-prefix-hit": String(snap.prefixHitPct),
      });
      if (upstream.body) {
        for await (const chunk of upstream.body) {
          res.write(chunk);
        }
      }
      res.end();
      return;
    }

    let lastJson: Record<string, unknown> = {};
    let lastStatus = 200;

    for (let hop = 0; hop <= this.maxToolHops; hop++) {
      this.recordUpstreamWire(session, workingMessages);
      const upstream = await fetch(`${this.anthropicUpstream}/v1/messages${search}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ...body, messages: workingMessages, tools: mergedTools }),
      });
      lastStatus = upstream.status;
      lastJson = (await upstream.json()) as Record<string, unknown>;
      if (!upstream.ok) break;

      const blocks = (lastJson.content ?? []) as Array<{
        type: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
        text?: string;
      }>;
      const toolUses = blocks.filter((b) => b.type === "tool_use" && b.name);
      const internalUses = toolUses.filter((b) => INTERNAL_TOOL_NAMES.has(b.name!));

      if (internalUses.length === 0 || internalUses.length !== toolUses.length) {
        const textOut = blocks
          .filter((b) => b.type === "text" && b.text)
          .map((b) => b.text)
          .join("\n");
        if (textOut) {
          await session.engine.append("assistant", textOut);
          session.syncedCount++;
          this.persistSessionMeta(session);
        }
        break;
      }

      workingMessages.push({ role: "assistant", content: blocks });
      workingMessages.push({
        role: "user",
        content: internalUses.map((tu) => {
          session.telemetry.toolCalls[tu.name!] =
            (session.telemetry.toolCalls[tu.name!] ?? 0) + 1;
          return {
            type: "tool_result",
            tool_use_id: tu.id,
            content: JSON.stringify(handleContextToolCall(session.engine, tu.name!, tu.input ?? {})),
          };
        }),
      });
    }

    const snap = this.formatSessionStats(session);
    res.writeHead(lastStatus, {
      "content-type": "application/json",
      "x-icw-view-bytes": String(snap.engine.viewBytes),
      "x-icw-total-messages": String(snap.engine.totalMessages),
      "x-icw-prefix-hit": String(snap.prefixHitPct),
    });
    res.end(JSON.stringify(lastJson));
  }

  async listen(port = 8787, host = "127.0.0.1"): Promise<{ url: string; port: number }> {
    this.server = http.createServer((req, res) => {
      void (async () => {
        try {
          const url = new URL(req.url ?? "/", `http://${host}:${port}`);

          if (req.method === "GET" && url.pathname === "/health") {
            const sessionId = url.searchParams.get("session") ?? "default";
            const stats = this.sessions.get(sessionId)?.engine.stats() ?? null;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: true, sessions: this.sessions.size, stats }));
            return;
          }

          if (req.method === "GET" && url.pathname === "/stats") {
            const single = url.searchParams.get("session");
            if (single) {
              const s = this.sessions.get(single);
              res.writeHead(s ? 200 : 404, { "content-type": "application/json" });
              res.end(JSON.stringify(s ? this.formatSessionStats(s) : { error: `Unknown session: ${single}` }));
              return;
            }
            const allSessions = Array.from(this.sessions.values()).map((s) => this.formatSessionStats(s));
            const totals = allSessions.reduce(
              (acc, s) => {
                acc.requests += s.requests;
                acc.upstreamCalls += s.upstreamCalls;
                acc.rawInputBytes += s.rawInputBytes;
                acc.upstreamBytesSent += s.upstreamBytesSent;
                return acc;
              },
              { requests: 0, upstreamCalls: 0, rawInputBytes: 0, upstreamBytesSent: 0 }
            );
            const bytesSavedPct =
              totals.rawInputBytes > 0
                ? Number((((totals.rawInputBytes - totals.upstreamBytesSent) / totals.rawInputBytes) * 100).toFixed(1))
                : 0;
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ sessions: allSessions.length, totals: { ...totals, bytesSavedPct }, detail: allSessions }));
            return;
          }

          if (req.method === "POST" && url.pathname === "/v1/chat/completions") {
            const raw = await readBody(req);
            await this.handleOpenAIChat(req, res, raw, url.search);
            return;
          }

          if (req.method === "POST" && url.pathname === "/v1/messages") {
            const raw = await readBody(req);
            await this.handleAnthropicMessages(req, res, raw, url.search);
            return;
          }

          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: `Unsupported route: ${req.method} ${url.pathname}` }));
        } catch (err) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
      })();
    });

    await new Promise<void>((resolve) => {
      this.server!.listen(port, host, () => resolve());
    });
    const addr = this.server.address();
    const actualPort = typeof addr === "object" && addr ? addr.port : port;
    return { url: `http://${host}:${actualPort}`, port: actualPort };
  }

  async close(): Promise<void> {
    if (!this.server) return;
    await new Promise<void>((resolve, reject) => {
      this.server!.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = undefined;
  }
}
