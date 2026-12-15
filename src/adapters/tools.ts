import type { InfiniteContextEngine } from "../engine.js";

export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, unknown>;
  required?: string[];
}

export interface GenericToolDefinition {
  name: string;
  description: string;
  parameters: JsonSchemaObject;
}

export const ICW_TOOL_DEFINITIONS: readonly GenericToolDefinition[] = [
  {
    name: "context_expand",
    description:
      "Inspect a summarized history node (id, span) from the context window. Returns either its two half-size child summaries or exact original messages from the append-only log. Set raw=true or span=1 to read verbatim messages.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "integer", description: "Starting message ID (e.g. 0 from '0+16| ...')." },
        span: {
          type: "integer",
          description: "Span of messages covered (e.g. 16 from '0+16| ...', or 1 for a single message).",
          default: 1,
        },
        raw: {
          type: "boolean",
          description: "If true, skip child summaries and return exact original messages directly.",
          default: false,
        },
      },
      required: ["id"],
    },
  },
  {
    name: "context_search",
    description:
      "Search the full append-only conversation log by keyword or regex. Results are ranked by relevance with newest message ID first on ties — if a config or fact changed later in the chat, prefer the higher message id.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keyword or regex pattern to search for." },
        limit: { type: "integer", description: "Maximum number of matches to return (default 10).", default: 10 },
        regex: { type: "boolean", description: "Treat query as a regular expression.", default: false },
      },
      required: ["query"],
    },
  },
  {
    name: "context_read_range",
    description: "Read exact verbatim messages from the append-only log starting at startId.",
    parameters: {
      type: "object",
      properties: {
        startId: { type: "integer", description: "First message ID to read." },
        count: { type: "integer", description: "Number of consecutive messages to return (default 5).", default: 5 },
      },
      required: ["startId"],
    },
  },
];

/** OpenAI Chat Completions / Responses API tool definitions. */
export function openAITools() {
  return ICW_TOOL_DEFINITIONS.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

/** Anthropic Messages API tool definitions. */
export function anthropicTools() {
  return ICW_TOOL_DEFINITIONS.map((t) => ({
    name: t.name,
    description: t.description,
    input_schema: t.parameters,
  }));
}

/**
 * Single dispatcher for any agent loop (OpenAI, Anthropic, Vercel AI SDK, LangGraph, custom).
 */
export function handleContextToolCall(
  engine: InfiniteContextEngine,
  toolName: string,
  rawArgs: Record<string, unknown> | string
): unknown {
  const args = typeof rawArgs === "string" ? (JSON.parse(rawArgs) as Record<string, unknown>) : rawArgs;

  switch (toolName) {
    case "context_expand": {
      const id = Number(args.id);
      const span = args.span !== undefined ? Number(args.span) : 1;
      const raw = Boolean(args.raw ?? false);
      return engine.expand(id, span, raw);
    }
    case "context_search": {
      const query = String(args.query ?? "");
      const limit = args.limit !== undefined ? Number(args.limit) : 10;
      const regex = Boolean(args.regex ?? false);
      return engine.search(query, { limit, regex }).map((hit) => ({
        ...hit,
        content:
          hit.content.length <= 1200
            ? hit.content
            : `${hit.content.slice(0, 1200)}... [truncated; call context_expand(id=${hit.id}, span=1, raw=true)]`,
      }));
    }
    case "context_read_range": {
      const startId = Number(args.startId);
      const count = args.count !== undefined ? Number(args.count) : 5;
      return engine.getRange(startId, count);
    }
    default:
      throw new Error(`Unknown infinite-context-window tool: ${toolName}`);
  }
}
