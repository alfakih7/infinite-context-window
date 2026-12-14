import readline from "node:readline";
import type { Readable, Writable } from "node:stream";
import { InfiniteContextEngine } from "../engine.js";
import type { EngineOptions } from "../types.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const MCP_TOOLS = [
  {
    name: "icw_append",
    description:
      "Append a message to the infinite context engine's immutable log and update the bounded prefix-stable view.",
    inputSchema: {
      type: "object",
      properties: {
        role: { type: "string", description: "Speaker role (e.g. user, assistant, system, tool)." },
        content: { type: "string", description: "Full verbatim message content." },
        meta: { type: "object", description: "Optional metadata object." },
      },
      required: ["role", "content"],
    },
  },
  {
    name: "icw_view",
    description:
      "Return the current bounded prompt view (<context_window>...) ready to inject into a model prompt.",
    inputSchema: {
      type: "object",
      properties: {
        wrapTag: { type: "string", description: "XML tag wrapper (default: context_window)." },
        includeInstructions: { type: "boolean", description: "Include header hint comment (default: true)." },
      },
    },
  },
  {
    name: "icw_zoom",
    description:
      "Expand a summary node (id, span) into its two child summaries, or return exact verbatim messages from disk when span=1 or raw=true.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "integer", description: "Start message ID." },
        span: { type: "integer", description: "Span of messages covered (default: 1)." },
        raw: { type: "boolean", description: "Return verbatim messages directly (default: false)." },
      },
      required: ["id"],
    },
  },
  {
    name: "icw_search",
    description:
      "Keyword or regex search across every message ever saved in the append-only disk log.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search string or regex pattern." },
        limit: { type: "integer", description: "Max hits to return (default: 10)." },
        regex: { type: "boolean", description: "Treat query as regex (default: false)." },
      },
      required: ["query"],
    },
  },
  {
    name: "icw_stats",
    description: "Return live memory statistics (total messages, view bytes, batch merges, cache hit rate).",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];

export class InfiniteContextMcpServer {
  private readonly engine: InfiniteContextEngine;

  constructor(engineOrOptions: InfiniteContextEngine | EngineOptions = {}) {
    this.engine =
      engineOrOptions instanceof InfiniteContextEngine
        ? engineOrOptions
        : new InfiniteContextEngine(engineOrOptions);
  }

  async handleRequest(req: JsonRpcRequest): Promise<Record<string, unknown> | null> {
    const id = req.id;

    // Notifications (no id) get no response
    if (req.method === "notifications/initialized" || id === undefined) {
      return null;
    }

    try {
      if (req.method === "initialize") {
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2024-11-05",
            capabilities: { tools: {} },
            serverInfo: {
              name: "infinite-context-window",
              version: "0.1.0",
            },
          },
        };
      }

      if (req.method === "ping") {
        return { jsonrpc: "2.0", id, result: {} };
      }

      if (req.method === "tools/list") {
        return {
          jsonrpc: "2.0",
          id,
          result: { tools: MCP_TOOLS },
        };
      }

      if (req.method === "tools/call") {
        const params = (req.params ?? {}) as { name?: string; arguments?: Record<string, unknown> };
        const name = params.name ?? "";
        const args = params.arguments ?? {};
        const payload = await this.dispatchTool(name, args);
        const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text }],
          },
        };
      }

      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${req.method}` },
      };
    } catch (err) {
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32603,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  private async dispatchTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    switch (name) {
      case "icw_append": {
        const role = String(args.role ?? "user");
        const content = String(args.content ?? "");
        const meta = args.meta && typeof args.meta === "object"
          ? (args.meta as Record<string, unknown>)
          : undefined;
        return this.engine.append(role, content, meta);
      }
      case "icw_view": {
        return this.engine.renderView({
          wrapTag: args.wrapTag ? String(args.wrapTag) : undefined,
          includeInstructions:
            args.includeInstructions !== undefined ? Boolean(args.includeInstructions) : undefined,
        });
      }
      case "icw_zoom": {
        return this.engine.zoom(
          Number(args.id),
          args.span !== undefined ? Number(args.span) : 1,
          Boolean(args.raw ?? false)
        );
      }
      case "icw_search": {
        return this.engine.search(String(args.query ?? ""), {
          limit: args.limit !== undefined ? Number(args.limit) : 10,
          regex: Boolean(args.regex ?? false),
        });
      }
      case "icw_stats": {
        return this.engine.stats();
      }
      default:
        throw new Error(`Unknown tool: ${name}`);
    }
  }

  serveStdio(input: Readable = process.stdin, output: Writable = process.stdout): void {
    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      void (async () => {
        try {
          const req = JSON.parse(trimmed) as JsonRpcRequest;
          const res = await this.handleRequest(req);
          if (res) {
            output.write(JSON.stringify(res) + "\n");
          }
        } catch (err) {
          output.write(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: { code: -32700, message: err instanceof Error ? err.message : "Parse error" },
            }) + "\n"
          );
        }
      })();
    });
  }
}
