# infinite-context-window

[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](#)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-339933.svg)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.7-3178C6.svg)](https://www.typescriptlang.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Bounded-memory context engine for long-running LLM agents. Ships as a **TypeScript SDK**, **CLI** (`icw`), and drop-in local **OpenAI / Anthropic HTTP proxy** (`icw-proxy`) with zero runtime dependencies.

Separates **permanent append-only storage** (`log.jsonl`) from a **prefix-stable active prompt view** (`64 KB–128 KB`) so prompts stay bounded without dropping history or invalidating KV prefix caches on every turn.

---

## Architecture

```mermaid
flowchart LR
    M["Incoming Messages"] --> C["Auto-Chunker (>16 KB)"]
    C --> L[("log.jsonl\n(Append-Only Verbatim)")]
    C --> V["Active View (64–128 KB)\nPrefix-Frozen Between Merges"]
    V -- "viewBytes > maxViewBytes" --> B["Sawtooth Batch Merge\n(id+span | <=512 B)"]
    B --> N[("nodes.json\nSummary Tree")]
    B --> V
    V --> LLM["LLM Prompt\n<context_window>"]
    LLM -- "context_search / expand" --> L
    L -- "Ephemeral Raw Recall" --> LLM
```

```text
Active view bytes
128 KB ──┐        /│        /│        /│   ← single batch merge (1 planned cache reset)
         │      /  │      /  │      /  │     top prefix stays byte-frozen between merges
 64 KB ──┴────/────┴────/────┴────/────┴──
```

See [ARCHITECTURE.md](ARCHITECTURE.md) for storage invariants, tree layout, and failure modes.

---

## Quick Start

```bash
npm install
npm run build
npm test
npm run demo
```

---

## Integration

### 1. TypeScript SDK (Any Agent Harness)

Embed directly inside your agent loop for full control over prompt assembly and tool dispatch:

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
  // Optional: AnthropicSummarizer, OpenAISummarizer, or createCustomSummarizer.
});

await memory.append("user", "Docker crashed on port 8080 with EADDRINUSE");
await memory.append("assistant", "Freed port 8080 and restarted container.");

const contextBlock = memory.renderView();
const tools = openAITools(); // or anthropicTools()
const result = handleContextToolCall(memory, "context_search", { query: "EADDRINUSE" });
```

### 2. Drop-In Local HTTP Proxy

Works with any existing OpenAI-compatible or Anthropic client without changing application code:

```bash
node dist/proxy/bin.js --port 8787 --max-bytes 131072 --storage-dir ./.icw-proxy
```

```bash
export OPENAI_BASE_URL=http://127.0.0.1:8787/v1
# or
export ANTHROPIC_BASE_URL=http://127.0.0.1:8787

curl http://127.0.0.1:8787/stats
```

- Scopes persistent sessions via `x-icw-session` (default `"default"`).
- Replaces unbounded history with `<context_window>` before forwarding upstream.
- Resolves `context_search`, `context_expand`, and `context_read_range` locally on non-streaming requests.
- Exposes live byte savings and prefix-hit telemetry at `GET /stats` (`x-icw-view-bytes`, `x-icw-prefix-hit`).

### 3. CLI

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

## Systems Micro-Benchmark

Reproducible locally with `npm run bench` (real disk I/O, offline extractive summarizer, `128 KB -> 64 KB` view bounds):

| Messages | Raw Log | Peak View | Batch Merges | Byte-Exact Prefix Hit | Cumulative Bytes Sent vs Naive | Append / Search / Expand |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 500 | 85.5 KB | 87.8 KB | 0 | 100.00% | ~1.0x | 0.52 ms / 0.04 ms / <0.01 ms |
| 2,000 | 352.6 KB | 128.0 KB | 4 | 99.80% | -52.7% | 0.50 ms / 0.12 ms / <0.01 ms |
| 5,000 | 890.3 KB | 128.0 KB | 13 | 99.74% | -79.5% | 0.31 ms / 0.23 ms / <0.01 ms |

---

## Configuration

| Option / CLI Flag / Env | Default | Description |
| --- | --- | --- |
| `storageDir` / `--storage-dir` / `ICW_STORAGE_DIR` | in-memory / `./.icw` | Directory for `log.jsonl`, `nodes.json`, `view.json` |
| `maxViewBytes` / `--max-bytes` / `ICW_MAX_VIEW_BYTES` | `131072` (128 KB) | View ceiling that triggers a batch merge |
| `targetViewBytes` / `--target-bytes` / `ICW_TARGET_VIEW_BYTES` | `65536` (64 KB) | Post-merge target view size |
| `chunkBytes` / `--chunk-bytes` / `ICW_CHUNK_BYTES` | `16384` (16 KB) | Auto-chunk threshold for oversized single messages |
| `maxSummaryBytes` | `512` | Max UTF-8 bytes per summary node |
| `keepRecentRaw` | `4` | Recent tail messages preserved verbatim |
| `summarizer` / `--summarizer` / `ICW_SUMMARIZER` | `extractive` | `extractive`, `anthropic`, `openai`, or custom |
| `--port` / `--host` / `ICW_PORT` / `ICW_HOST` | `8787` / `127.0.0.1` | Bind address for `icw-proxy` |

---

## Known Limitations

- **Chronological merging:** High-span nodes (`0+4096`) compress unrelated topics by time order; exact recall relies on `context_search` / `context_expand`.
- **One KV cache reset per sawtooth cycle:** High prefix locality between merges, with one planned invalidation whenever a batch merge triggers.
- **Extractive default:** Zero-API-key mode uses deterministic truncation; configure an LLM summarizer for higher-density semantic summaries.
- **Streaming proxy:** `stream: true` requests compress outbound history and stream through, while transparent local tool execution runs on non-streaming requests.

## License

[MIT](LICENSE)
