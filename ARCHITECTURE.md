# Architecture

`infinite-context-window` treats long-running agent memory as a **storage and cache-locality problem** rather than a prompt-stuffing problem.

## Core Invariants

1. **Lossless source of truth (`log.jsonl`)**
   Every incoming message is assigned a monotonic integer ID (`0, 1, 2, ...`) and appended verbatim to `log.jsonl`. Existing log entries are never edited or deleted.

2. **Bounded active prompt (`targetViewBytes <= viewBytes <= maxViewBytes`)**
   The active prompt rendered into `<context_window>` is materialized separately (`view.json`). Between compression passes, new lines append strictly at the bottom; earlier lines remain byte-identical.

3. **Sawtooth batch compression**
   Re-summarizing on every turn invalidates the LLM provider's KV prefix cache on every request. Instead, the engine defers compression until `viewBytes > maxViewBytes` (default `128 KB`), then merges adjacent old entries in one batch pass until `viewBytes <= targetViewBytes` (default `64 KB`).

   - **Between merges:** prefix match is ~100% (only the appended tail is uncached).
   - **On merge:** one planned prefix cache reset buys another `64 KB` of append-only turns.

4. **Hierarchical summary tree (`nodes.json`)**
   Merged nodes are addressed by `(id, span)` where `span` is a power-of-two range (`id+2`, `id+4`, `id+8`, ...). Each node stores a `<= 512 B` summary plus pointers to its left/right children, enabling step-down inspection (`context_expand`) or direct verbatim reads (`context_read_range`).

5. **Oversized message auto-chunking**
   A single 100 KB log paste breaks naive message-level truncation. Messages larger than `chunkBytes` (default `16 KB`) are split along newline/space UTF-8 boundaries into sequential chunks and fed through the same append + sawtooth pipeline.

## On-Demand Recall

Compressed summaries trade detail for size. Exact recovery is handled out-of-band via three stateless tools over `log.jsonl`:

- `context_search(query, { limit, regex })` — stopword-aware token scoring with newest-first tie breaking (`id DESC`), plus regex mode. Returned snippets are capped to keep tool responses bounded.
- `context_expand(id, span, raw)` — steps down one binary-tree level into two half-span children, or reads exact raw messages when `raw=true` or `span=1`.
- `context_read_range(startId, count)` — reads contiguous raw turns around a known message ID.

Because tool outputs belong only to the active reasoning hop, recalled raw payloads do not permanently bloat future turns.

## On-Disk Layout

```text
<storageDir>/
├── log.jsonl        # Append-only verbatim message log
├── nodes.json       # Hierarchical summary tree index
├── view.json        # Current active <context_window> entries
└── proxy-meta.json  # Client turn sync cursor (when running via icw-proxy)
```

## Trade-Offs & Failure Modes

- **Chronological merging:** Adjacent time ranges are merged regardless of topic. Very large spans (`0+4096`) become coarse indexes, shifting exact retrieval responsibility to `context_search`.
- **Single-process file store:** State is backed by local JSON/JSONL files; concurrent writers to the same `storageDir` are not locked.
- **Extractive default:** Without a configured LLM summarizer, `ExtractiveSummarizer` performs deterministic truncation/joining with zero API overhead. Semantic density improves significantly when paired with `AnthropicSummarizer`, `OpenAISummarizer`, or `createCustomSummarizer`.
- **Proxy streaming mode:** `icw-proxy` compresses outbound history for both streaming and non-streaming requests, while transparent multi-hop local tool execution is implemented for non-streaming calls.
