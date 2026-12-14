# infinite-context-window

A bounded-memory context engine for AI agents — **zero runtime dependencies**, TypeScript SDK, CLI, and a drop-in local **OpenAI / Anthropic HTTP proxy**.

Instead of dropping old messages (sliding window) or re-summarizing your whole chat on every turn (which destroys prompt caching), `infinite-context-window` separates **permanent storage** from the **active prompt view**.

---

## Core Architecture

1. **Append-only disk log (`log.jsonl`)** — Every message is stored verbatim forever. Nothing is ever truncated or overwritten.
2. **Bounded, prefix-stable prompt view (`64 KB – 128 KB`)** — New messages append at the bottom while older lines remain byte-for-byte frozen at the top, keeping LLM prompt cache hit rates above 99%.
3. **Sawtooth batch compression (`128 KB → 64 KB`)** — Only when the active view crosses `maxViewBytes` (default `128 KB`) does a single batch pass merge adjacent old entries into `≤ 512 B` hierarchical summary nodes (`id+span | summary`) down to `targetViewBytes` (`64 KB`).
4. **Exact recall (`zoom` + `search`)** — The agent can step down any `id+span` tree node or run full-text/regex search directly over `log.jsonl` to pull back exact original messages on demand.

```text
Active view size
128 KB ──┐        /│        /│        /│   ← single batch merge triggers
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
npm run bench
```

---

## Ways to Integrate

### 1. TypeScript / JavaScript SDK (Recommended for Custom Harnesses)

Drop directly into your agent loop for full control over prompt assembly and tool execution:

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
  // Optional: plug in any small/cheap LLM summarizer (defaults to offline extractive)
  // summarizer: new AnthropicSummarizer({ model: "claude-haiku-4-5-20251001" }),
});

await memory.append("user", "Docker crashed on port 8080 with EADDRINUSE");
await memory.append("assistant", "Freed port 8080 and restarted container.");

// Inject bounded, cache-friendly view into your prompt
const contextBlock = memory.renderView();

// Expose recall tools to your model (openAITools() or anthropicTools())
const tools = openAITools();

// Dispatch any model tool call in one line
const result = handleContextToolCall(memory, "context_search", { query: "EADDRINUSE" });
```

### 2. Drop-In Local HTTP Proxy (Zero Code Changes)

For existing clients or harnesses that support custom base URLs (`OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL`), run the local proxy:

```bash
npm run build
ICW_STORAGE_DIR=./.icw-proxy node dist/proxy/bin.js
```

Then point your client at it:

```bash
# OpenAI-compatible clients
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1

# Anthropic clients
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787
```

What the proxy does automatically:
- Syncs conversation history into `log.jsonl` (scoped by `x-icw-session` header, default `"default"`).
- Replaces oversized histories with the bounded `<context_window>` view before forwarding upstream.
- For non-streaming requests, injects `context_zoom` / `context_search` / `context_read_range` and resolves them locally against disk before returning the final response.

### 3. CLI (Any Language / Shell Scripts)

```bash
icw append user "Rotated webhook key to whsec_123"
icw view
icw search "whsec_"
icw zoom 0 1
icw stats
```

---

## Benchmark

Measured locally via `npm run bench` (`128 KB → 64 KB` sawtooth, 50 random secret keys spread across the full log, deterministic extractive summarizer):

| Messages | Raw Log | Active View (Peak) | Batch Merges | Byte-Exact Prefix Hit | Tokens Sent vs Naive | Needle Recall (ICW vs Sliding-128KB) | Search / Zoom Latency |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 500 | 85.5 KB | 87.8 KB (87.8 KB) | 0 | **100.00%** | ~1.0x (99.6% cached) | **50/50 (100%)** vs 50/50 (100%) | 0.03 ms / <0.01 ms |
| 2,000 | 352.6 KB | 106.3 KB (128.0 KB) | 4 | **99.80%** | **-52.7%** (99.8% cached) | **50/50 (100%)** vs 18/50 (36%) | 0.10 ms / <0.01 ms |
| 5,000 | 890.3 KB | 82.2 KB (128.0 KB) | 13 | **99.74%** | **-79.5%** (99.9% cached) | **50/50 (100%)** vs 7/50 (14%) | 0.24 ms / <0.01 ms |

---

## Honest Trade-offs & Current Limitations

This is a real engineering trade-off, not magic — here is what you should know before using it:

1. **Time-ordered merging gets coarse at very high spans:** Adjacent messages are merged chronologically, not by semantic topic. After thousands of turns, a `0+4096` node summarizes unrelated topics into 512 bytes, so the model cannot see fine details without calling `search()` or `zoom()`. That is why `context_search` is paired with `context_zoom`.
2. **One prompt-cache miss per batch merge:** Keeping the prefix frozen gives >99% cache hits between merges, at the cost of a single cache invalidation whenever the view hits `128 KB` and compresses back to `64 KB`.
3. **Default summarizer is extractive:** Out of the box (zero API keys required), `ExtractiveSummarizer` truncates and joins text deterministically. For production semantic summaries, configure `AnthropicSummarizer`, `OpenAISummarizer` (also works with OpenRouter / Ollama / vLLM), or `createCustomSummarizer(...)`.
4. **Benchmark scope:** `npm run bench` validates storage, bounded view size, byte-exact prefix stability, latency, and exact keyword recall — it does not measure LLM reasoning accuracy over natural-language summaries.
5. **Proxy streaming mode:** In `stream: true` requests, the proxy compresses outbound history to `<context_window>` and forwards the stream directly, but transparent multi-hop tool resolution (`context_search` / `context_zoom`) currently runs on non-streaming requests only.

---

## Configuration

| Option / Env | Default | Description |
| --- | --- | --- |
| `storageDir` / `ICW_STORAGE_DIR` | in-memory / `./.icw` | Directory for `log.jsonl`, `nodes.json`, `view.json` |
| `maxViewBytes` / `ICW_MAX_VIEW_BYTES` | `131072` (128 KB) | Ceiling that triggers a batch merge |
| `targetViewBytes` / `ICW_TARGET_VIEW_BYTES` | `65536` (64 KB) | Target size after batch merge |
| `maxSummaryBytes` | `512` | Max UTF-8 bytes per 1-line summary node |
| `keepRecentRaw` | `4` | Recent tail messages kept verbatim |
| `summarizer` / `ICW_SUMMARIZER` | `extractive` | `extractive`, `anthropic`, `openai`, or custom function |
| `ICW_PORT` / `ICW_HOST` | `8787` / `127.0.0.1` | Bind address for `icw-proxy` |

## License

MIT
