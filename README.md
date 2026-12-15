# infinite-context-window

Bounded-memory context engine for LLM agents. Zero runtime dependencies. Ships as a TypeScript SDK, CLI (`icw`), and local OpenAI/Anthropic HTTP proxy (`icw-proxy`).

Separates **permanent storage** (`log.jsonl`) from the **active prompt view** (`64 KB–128 KB`) so prompts stay bounded without throwing away history or breaking KV prefix caching on every turn.

## How It Works

1. **Append-only log (`log.jsonl`)** — Every message is written verbatim to disk and never modified.
2. **Prefix-stable view** — New turns append at the bottom while older lines stay byte-identical at the top, preserving LLM prompt prefix caching between merges.
3. **Sawtooth batch compression (`128 KB → 64 KB`)** — When the active view crosses `maxViewBytes`, a single batch pass merges adjacent old entries into `≤ 512 B` summary nodes (`id+span | summary`) down to `targetViewBytes`.
4. **Auto-chunking** — Single messages larger than `chunkBytes` (default `16 KB`) are split on UTF-8/line boundaries and passed through the same compression pipeline.
5. **On-demand recall** — The model inspects compressed nodes via `context_expand` or searches `log.jsonl` via `context_search` (newest-first on tie scores) and `context_read_range`.

```text
Active view bytes
maxViewBytes    ──┐        /│        /│   ← single batch merge
                  │      /  │      /  │     (prefix stays frozen on turns in between)
targetViewBytes ──┴────/────┴────/────┴──
```

## Quick Start

```bash
npm install
npm run build
npm test
npm run demo
```

## Usage

### TypeScript SDK

```ts
import {
  InfiniteContextEngine,
  openAITools,
  handleContextToolCall,
} from "infinite-context-window";

const memory = new InfiniteContextEngine({
  storageDir: "./.icw",
  maxViewBytes: 128 * 1024,
  targetViewBytes: 64 * 1024,
  maxSummaryBytes: 512,
  // Defaults to offline extractive summarizer.
  // Optional LLM summarizers: AnthropicSummarizer, OpenAISummarizer, createCustomSummarizer.
});

await memory.append("user", "Docker crashed on port 8080 with EADDRINUSE");
await memory.append("assistant", "Freed port 8080 and restarted container.");

const contextBlock = memory.renderView();
const tools = openAITools(); // or anthropicTools()
const result = handleContextToolCall(memory, "context_search", { query: "EADDRINUSE" });
```

### Local HTTP Proxy (OpenAI & Anthropic)

```bash
node dist/proxy/bin.js --port 8787 --max-bytes 131072 --storage-dir ./.icw-proxy
```

```bash
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1
# or
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787

curl http://127.0.0.1:8787/stats
```

- Scopes sessions by `x-icw-session` (default `"default"`).
- Replaces unbounded history with `<context_window>` before forwarding upstream.
- Resolves `context_search`, `context_expand`, and `context_read_range` locally on non-streaming requests.
- Exposes live byte savings and prefix-hit telemetry at `GET /stats`.

### CLI

```bash
icw append user "Rotated webhook key to whsec_123"
icw view
icw search "whsec_"
icw expand 0 1
icw stats
icw sessions
icw export --format md
```

## Reproducible Micro-Benchmarks

Run locally via `npm run bench` (local extractive summarizer, `128 KB → 64 KB` bounds, real disk I/O):

| Messages | Raw Log | Peak View | Batch Merges | Byte-Exact Prefix Hit | Cumulative Bytes Sent vs Naive | Append / Search / Expand |
| --- | --- | --- | --- | --- | --- | --- |
| 500 | 85.5 KB | 87.8 KB | 0 | 100.00% | ~1.0x | 0.52 ms / 0.04 ms / <0.01 ms |
| 2,000 | 352.6 KB | 128.0 KB | 4 | 99.80% | -52.7% | 0.50 ms / 0.12 ms / <0.01 ms |
| 5,000 | 890.3 KB | 128.0 KB | 13 | 99.74% | -79.5% | 0.31 ms / 0.23 ms / <0.01 ms |

A small 100-turn smoke test against a live model (`npm run eval:llm`) is also included to verify end-to-end tool recall (`context_search` / `context_expand`) versus a 10 KB sliding window.

## Limitations

- **Chronological merging:** Summaries merge adjacent time windows, not semantic clusters. High-span nodes (`0+4096`) lose fine detail and rely on `context_search` / `context_expand` for exact recall.
- **One KV cache reset per cycle:** Prefix stays stable between merges, with one planned invalidation whenever a batch merge triggers.
- **Extractive default:** Out of the box, `ExtractiveSummarizer` runs offline with zero API calls; plug in `AnthropicSummarizer` or `OpenAISummarizer` for semantic summaries.
- **Streaming proxy:** `stream: true` requests compress outbound history and stream through, but transparent local tool loops run on non-streaming requests only.
- **Not yet evaluated on academic long-memory suites:** `bench/llm-eval.ts` is a lightweight 100-turn smoke check, not a full benchmark like LongMemEval or RULER.

## Configuration

| Option / Flag / Env | Default | Description |
| --- | --- | --- |
| `storageDir` / `--storage-dir` / `ICW_STORAGE_DIR` | in-memory / `./.icw` | Directory for `log.jsonl`, `nodes.json`, `view.json` |
| `maxViewBytes` / `--max-bytes` / `ICW_MAX_VIEW_BYTES` | `131072` (128 KB) | View ceiling that triggers a batch merge |
| `targetViewBytes` / `--target-bytes` / `ICW_TARGET_VIEW_BYTES` | `65536` (64 KB) | Target size after batch merge |
| `chunkBytes` / `--chunk-bytes` / `ICW_CHUNK_BYTES` | `16384` (16 KB) | Auto-chunk threshold for oversized single messages |
| `maxSummaryBytes` | `512` | Max UTF-8 bytes per summary line |
| `keepRecentRaw` | `4` | Recent tail messages kept verbatim |
| `summarizer` / `--summarizer` / `ICW_SUMMARIZER` | `extractive` | `extractive`, `anthropic`, `openai`, or custom |
| `--port` / `--host` / `ICW_PORT` / `ICW_HOST` | `8787` / `127.0.0.1` | Bind address for `icw-proxy` |

## License

MIT
