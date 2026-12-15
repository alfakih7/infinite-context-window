# infinite-context-window

A bounded-memory context engine for AI agents — **zero runtime dependencies**, TypeScript SDK, CLI, and a drop-in local **OpenAI / Anthropic HTTP proxy**.

Instead of dropping old messages (sliding window) or re-summarizing your whole chat on every turn (which destroys prompt caching), `infinite-context-window` separates **permanent storage** from the **active prompt view**.

---

## Core Architecture

1. **Append-only disk log (`log.jsonl`)** — Every message is stored verbatim forever. Nothing is ever truncated or overwritten.
2. **Bounded, prefix-stable prompt view (`64 KB – 128 KB`)** — New messages append at the bottom while older lines remain byte-for-byte frozen at the top, keeping LLM prompt cache hit rates above 99%.
3. **Sawtooth batch compression (`128 KB → 64 KB`)** — Only when the active view crosses `maxViewBytes` (default `128 KB`) does a single batch pass merge adjacent old entries into `≤ 512 B` hierarchical summary nodes (`id+span | summary`) down to `targetViewBytes` (`64 KB`).
4. **Auto-chunking for huge pastes** — Oversized single messages (e.g., a 64 KB–200 KB log or report) are automatically split into small UTF-8 chunks (`≤ 16 KB`) and fed through the compression pipeline, giving the AI a bounded summary map of the whole paste while keeping recalled chunks small.
5. **Exact recall (`expand` + `search`)** — The agent can step down any `id+span` tree node or run stopword-aware, newest-first full-text/regex search directly over `log.jsonl` to pull back exact original messages on demand.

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
node dist/proxy/bin.js --port 8787 --max-bytes 131072 --storage-dir ./.icw-proxy
```

Then point your client at it:

```bash
# OpenAI-compatible clients
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1

# Anthropic clients
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787

# Inspect live token savings & prefix-cache hit rate
curl http://127.0.0.1:8787/stats
```

What the proxy does automatically:
- Syncs conversation history into `log.jsonl` (scoped by `x-icw-session` header, default `"default"`, with accurate client-turn tracking even across auto-chunked huge pastes).
- Replaces oversized histories with the bounded `<context_window>` view before forwarding upstream.
- For non-streaming requests, injects `context_expand` / `context_search` / `context_read_range` and resolves them locally against disk before returning the final response.
- Exposes live per-session telemetry at `GET /stats` and returns `x-icw-view-bytes` / `x-icw-prefix-hit` response headers.

### 3. CLI (Any Language / Shell Scripts)

```bash
icw append user "Rotated webhook key to whsec_123"
icw view
icw search "whsec_"
icw expand 0 1
icw stats
icw sessions
icw export --format md
```

---

## Benchmarks

Three separate evaluations — **head-to-head live proxy eval**, **100-turn live LLM recall eval**, and **5,000-message systems benchmark** — all run against real code and live Claude Haiku responses.

### 1. Head-to-Head Live Proxy Eval: Sliding Window vs `billion-context` vs `ICW`

Real live **Claude Haiku** routed through each live proxy (`billion-context@0.1.219` configured with a fair 12K-token ceiling and multi-hop agent loop vs `icw-proxy` at a 12 KB → 6 KB ceiling with zero-LLM extractive summarization):

#### A. 20-Turn Engineering Chat (~24 KB raw) + 10 Exact Recall Questions + 64 KB Single-Message Paste

| Metric | Sliding Window (12 KB) | `billion-context@0.1.219` (model-driven) | **ICW (engine-driven, 0-LLM)** |
| --- | --- | --- | --- |
| **Exact Recall (10 facts)** | 5 / 10 (50%) | **10 / 10 (100%)** | **10 / 10 (100%)** |
| **Peak Prompt Size** | 11.5 KB | 41.8 KB (~16 KB baseline prompt) | **13.9 KB (3.0× smaller)** |
| **Total Prompt Bytes Sent** | 115 KB (Q&A only) | 750.3 KB | **310.2 KB (-58.7%)** |
| **Prefix Cache Hit (tight 12 KB cap)** | 99.6% | **96.3%** | 86.9% *(99.7% at 128 KB)* |
| **64 KB Single-Message Paste Peak** | Exceeds cap | 100.7 KB *(74.8s preflight)* | **16.5 KB** *(found hidden error)* |
| **Install Footprint / Cold Start** | — | 82+ pkgs · 131 MB · 225 ms | **0 deps · 204 KB · 40 ms** |

#### B. Deeper Reasoning Eval: State Updates (3 Latest Truths) + Multi-Hop (2-Hop & 3-Hop Across Distant Turns)

| Metric | Sliding Window (12 KB) | `billion-context@0.1.219` | **ICW (0-LLM)** |
| --- | --- | --- | --- |
| **State Updates (latest value wins)** | 3 / 3 | **3 / 3** | **3 / 3** |
| **Multi-Hop Synthesis (2-hop & 3-hop)** | 0 / 2 *(lost early link)* | **2 / 2** | **2 / 2** |
| **Peak Prompt Size** | 12.8 KB | 31.5 KB | **12.5 KB (2.5× smaller)** |
| **Total Prompt Bytes Sent** | — | 612.2 KB | **189.3 KB (-69.1%)** |
| **Main-LLM `compress` Tool Calls** | 0 | 10 | **0** |

> **Architectural takeaway:** `billion-context` (model-driven) and `ICW` (engine-driven) solve the same problem from opposite directions. `billion-context` shines on tight-window prefix hit (`96.3%`), native SSE streaming tool interception, and turnkey launchers for 20+ CLI agents. `ICW` shines on zero-dependency simplicity (`204 KB` / `40 ms`), zero system-prompt overhead (`59%–69%` fewer total prompt bytes sent), strict hard byte ceilings, and instant auto-chunking of huge single-message pastes.

### 2. 100-Turn Live LLM Recall Eval (`npm run eval:llm`)

Tested live with **Claude Haiku** over a 100-turn engineering conversation (`20.9 KB` raw, 10 specific facts planted across turns `#3..#75`, strict `10 KB` ceiling / `5 KB` target):

| Strategy | Context Sent | Batch Merges | Prefix Cache Stability | Correct Answers (10 Qs) | Avg Tool Calls |
| --- | --- | --- | --- | --- | --- |
| Sliding Window (10 KB tail) | 9.8 KB | — | — | **3 / 10 (30%)** | 0 |
| **ICW (`<context_window>` + tools)** | **5.4 KB** | 3 (`maxSpan=64`) | **97.0%** | **10 / 10 (100%)** | 1.0 |

### 3. Engine Systems Benchmark (`npm run bench`)

Measures storage overhead, bounded view ceiling (`128 KB → 64 KB`), byte-exact prefix stability, cumulative token reduction vs sending full history, and disk search/expand latency (local extractive summarizer):

| Messages | Raw Log | Active View (Peak) | Batch Merges | Byte-Exact Prefix Hit | Tokens Sent vs Naive | Append / Search / Expand |
| --- | --- | --- | --- | --- | --- | --- |
| 500 | 85.5 KB | 87.8 KB (87.8 KB) | 0 | **100.00%** | ~1.0x (99.6% cached) | 0.52 ms / 0.04 ms / <0.01 ms |
| 2,000 | 352.6 KB | 106.3 KB (128.0 KB) | 4 | **99.80%** | **-52.7%** (99.8% cached) | 0.50 ms / 0.12 ms / <0.01 ms |
| 5,000 | 890.3 KB | 82.2 KB (128.0 KB) | 13 | **99.74%** | **-79.5%** (99.9% cached) | 0.31 ms / 0.23 ms / <0.01 ms |

---

## Honest Trade-offs & Current Limitations

This is a real engineering trade-off, not magic — here is what you should know before using it:

1. **Time-ordered merging gets coarse at very high spans:** Adjacent messages are merged chronologically, not by semantic topic. After thousands of turns, a `0+4096` node summarizes unrelated topics into 512 bytes, so the model cannot see fine details without calling `search()` or `expand()`. That is why `context_search` is paired with `context_expand`.
2. **One prompt-cache miss per batch merge:** Keeping the prefix frozen gives >99% cache hits between merges at `128 KB`, at the cost of a single cache invalidation whenever the view crosses `maxViewBytes` and compresses back to `targetViewBytes`.
3. **Default summarizer is extractive:** Out of the box (zero API keys required), `ExtractiveSummarizer` truncates and joins text deterministically. For production semantic summaries, configure `AnthropicSummarizer`, `OpenAISummarizer` (also works with OpenRouter / Ollama / vLLM), or `createCustomSummarizer(...)`.
4. **Proxy streaming mode:** In `stream: true` requests, the proxy compresses outbound history to `<context_window>` and forwards the stream directly, but transparent multi-hop tool resolution (`context_search` / `context_expand`) currently runs on non-streaming requests only.

---

## Configuration

| Option / CLI Flag / Env | Default | Description |
| --- | --- | --- |
| `storageDir` / `--storage-dir` / `ICW_STORAGE_DIR` | in-memory / `./.icw` | Directory for `log.jsonl`, `nodes.json`, `view.json` |
| `maxViewBytes` / `--max-bytes` / `ICW_MAX_VIEW_BYTES` | `131072` (128 KB) | Ceiling that triggers a batch merge |
| `targetViewBytes` / `--target-bytes` / `ICW_TARGET_VIEW_BYTES` | `65536` (64 KB) | Target size after batch merge |
| `chunkBytes` / `--chunk-bytes` / `ICW_CHUNK_BYTES` | `16384` (16 KB) | Auto-chunk threshold for huge single messages |
| `maxSummaryBytes` | `512` | Max UTF-8 bytes per 1-line summary node |
| `keepRecentRaw` | `4` | Recent tail messages kept verbatim |
| `summarizer` / `--summarizer` / `ICW_SUMMARIZER` | `extractive` | `extractive`, `anthropic`, `openai`, or custom function |
| `--port` / `--host` / `ICW_PORT` / `ICW_HOST` | `8787` / `127.0.0.1` | Bind address for `icw-proxy` |

## License

MIT
