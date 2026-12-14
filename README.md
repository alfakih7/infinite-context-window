# infinite-context-window

A drop-in infinite context engine for **any AI agent harness** — zero runtime dependencies, TypeScript SDK, OpenAI/Anthropic tool adapters, CLI, and a ready-to-plug **MCP server**.

## How it works

1. **Append-only disk log (`log.jsonl`)** — Every message is saved verbatim forever. Nothing is ever deleted.
2. **Bounded prefix-stable view (`64 KB – 128 KB`)** — New messages append to the bottom while older lines stay frozen at the top, keeping LLM prompt cache hit rates high.
3. **Sawtooth batch merges (`128 KB → 64 KB`)** — When the view crosses `maxViewBytes`, adjacent old lines batch-merge into `≤ 512 B` hierarchical summary nodes (`id+span | summary`) down to `targetViewBytes`.
4. **Exact recall (`zoom` + `search`)** — The agent can drill down into any `id+span` summary node or run keyword/regex search directly against the full append-only log to retrieve exact original messages.

```text
View size
128 KB ──┐        /│        /│        /│   ← batch merge triggers once
         │      /  │      /  │      /  │     (top prefix stays frozen
 64 KB ──┴────/────┴────/────┴────/────┴──    on every turn in between)
```

---

## Quick Start

```bash
npm install
npm run build
npm test
npm run demo
```

---

## Plug Into Any Agent Harness

### 1. MCP Server (Claude Code, Cursor, Codex, Windsurf, T3 Code)

Build once (`npm run build`), then add to your harness MCP config:

```json
{
  "mcpServers": {
    "infinite-context-window": {
      "command": "node",
      "args": ["/path/to/infinite-context-window/dist/mcp/bin.js"],
      "env": {
        "ICW_STORAGE_DIR": "/path/to/your/memory-dir",
        "ICW_SUMMARIZER": "extractive"
      }
    }
  }
}
```

> Set `"ICW_SUMMARIZER": "anthropic"` (with `ANTHROPIC_API_KEY`) or `"openai"` (with `OPENAI_API_KEY`, optional `OPENAI_BASE_URL` for OpenRouter/Ollama/vLLM) to use an LLM summarizer.

**Exposed MCP tools:**
- `icw_append` — append a message to the immutable log + update view
- `icw_view` — get the bounded `<context_window>` block
- `icw_zoom` — expand any `id+span` summary node or read exact message(s)
- `icw_search` — keyword/regex search over the entire append-only disk log
- `icw_stats` — inspect view size, message count, batch merges, and cache stability

### 2. TypeScript / JavaScript Agent Loop (OpenAI, Anthropic, Custom)

```ts
import {
  InfiniteContextEngine,
  AnthropicSummarizer,
  openAITools,
  anthropicTools,
  handleContextToolCall,
} from "infinite-context-window";

const memory = new InfiniteContextEngine({
  storageDir: "./.icw",
  maxViewBytes: 128 * 1024,
  targetViewBytes: 64 * 1024,
  maxSummaryBytes: 512,
  // Optional: omit for zero-API local extractive summarizer
  // summarizer: new AnthropicSummarizer({ model: "claude-haiku-4-5-20251001" }),
});

await memory.append("user", "Docker crashed on port 8080 with EADDRINUSE");
await memory.append("assistant", "Freed port 8080 and restarted container.");

// Inject into your LLM prompt
const contextBlock = memory.renderView();

// Pass ready-made tools to your model (openAITools() or anthropicTools())
const tools = openAITools();

// Dispatch tool calls from your model in 1 line
const output = handleContextToolCall(memory, "context_search", { query: "8080" });
```

### 3. CLI (Shell / Any Language Harness)

```bash
icw append user "Rotated webhook key to whsec_123"
icw view
icw search "whsec_"
icw zoom 0 1
icw stats
```

---

## Configuration

| Option / Env | Default | Description |
| --- | --- | --- |
| `storageDir` / `ICW_STORAGE_DIR` | in-memory / `./.icw` | Folder storing `log.jsonl`, `nodes.json`, `view.json` |
| `maxViewBytes` / `ICW_MAX_VIEW_BYTES` | `131072` (128 KB) | Ceiling that triggers a batch merge |
| `targetViewBytes` / `ICW_TARGET_VIEW_BYTES` | `65536` (64 KB) | Target size after batch merge |
| `maxSummaryBytes` | `512` | Max UTF-8 bytes per 1-line summary node |
| `keepRecentRaw` | `4` | Recent tail messages kept verbatim |
| `summarizer` / `ICW_SUMMARIZER` | `extractive` | `extractive`, `anthropic`, `openai`, or custom function |

---

## Benchmark

Run `npm run bench` to reproduce (128 KB ceiling → 64 KB target, 50 buried needles spread across the full log):

| Messages | Raw Log | Active View (Peak) | Batch Merges | Byte-Exact Prefix Hit | Tokens Sent vs Naive | Needle Recall (ICW vs Sliding-128KB) | Search / Zoom Latency |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 500 | 85.5 KB | 87.8 KB (87.8 KB) | 0 | 100.00% | ~1.0x (99.6% cached) | **50/50 (100%)** vs 50/50 (100%) | 0.03 ms / <0.01 ms |
| 2,000 | 352.6 KB | 106.3 KB (128.0 KB) | 4 | 99.80% | **-52.7%** (99.8% cached) | **50/50 (100%)** vs 18/50 (36%) | 0.10 ms / <0.01 ms |
| 5,000 | 890.3 KB | 82.2 KB (128.0 KB) | 13 | 99.74% | **-79.5%** (99.9% cached) | **50/50 (100%)** vs 7/50 (14%) | 0.24 ms / <0.01 ms |

## License

MIT
