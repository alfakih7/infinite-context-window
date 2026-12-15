import { ContextStore } from "./store.js";
import { clampUtf8Bytes, ExtractiveSummarizer } from "./summarizer.js";
import type {
  AppendResult,
  EngineOptions,
  EngineStats,
  LogMessage,
  MessageRole,
  SearchHit,
  Summarizer,
  SummaryNode,
  ViewEntry,
  ExpandResult,
} from "./types.js";

function formatEntryLine(entry: ViewEntry): string {
  if (entry.kind === "raw") {
    return `${entry.id}| ${entry.text}`;
  }
  return `${entry.id}+${entry.span}| ${entry.text}`;
}

function byteLen(s: string): number {
  return Buffer.byteLength(s, "utf8");
}

function splitIntoUtf8Chunks(text: string, maxChunkBytes: number): string[] {
  if (byteLen(text) <= maxChunkBytes) return [text];
  const chunks: string[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    let lo = cursor + 1;
    let hi = Math.min(text.length, cursor + maxChunkBytes);
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (byteLen(text.slice(cursor, mid)) <= maxChunkBytes) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    let end = lo;
    if (end < text.length) {
      const windowStart = Math.max(cursor + Math.floor((end - cursor) * 0.7), cursor + 1);
      const nl = text.lastIndexOf("\n", end);
      const sp = text.lastIndexOf(" ", end);
      if (nl >= windowStart) end = nl + 1;
      else if (sp >= windowStart) end = sp + 1;
    }
    chunks.push(text.slice(cursor, end));
    cursor = end;
  }
  return chunks;
}


/**
 * InfiniteContextEngine
 *
 * Keeps every message permanently in an append-only log while maintaining
 * a bounded, prefix-stable prompt view using sawtooth batch merges
 * (maxViewBytes -> targetViewBytes) and exact on-demand recall via expand() + search().
 */
export class InfiniteContextEngine {
  private readonly store: ContextStore;
  private readonly summarizer: Summarizer;
  private readonly maxViewBytes: number;
  private readonly targetViewBytes: number;
  private readonly maxSummaryBytes: number;
  private readonly keepRecentRaw: number;
  private readonly chunkBytes: number;

  constructor(options: EngineOptions = {}) {
    this.maxViewBytes = options.maxViewBytes ?? 128 * 1024;
    this.targetViewBytes = options.targetViewBytes ?? Math.floor(this.maxViewBytes / 2);
    this.maxSummaryBytes = options.maxSummaryBytes ?? 512;
    this.keepRecentRaw = Math.max(1, options.keepRecentRaw ?? 4);
    this.chunkBytes = Math.max(this.maxSummaryBytes * 2, options.chunkBytes ?? Math.min(16 * 1024, Math.floor(this.targetViewBytes / 2)));

    if (this.targetViewBytes >= this.maxViewBytes) {
      throw new Error("targetViewBytes must be strictly less than maxViewBytes");
    }

    this.store = new ContextStore(options.storageDir);
    this.summarizer = options.summarizer ?? new ExtractiveSummarizer();
  }

  /**
   * Append a new message to the immutable log and add it to the bottom of the view.
   * Oversized single messages (> chunkBytes) are automatically split into smaller chunks
   * and fed through the compression pipeline so the view stays bounded while preserving
   * a summary map of the entire message and keeping recall chunks small.
   */
  async append(
    role: MessageRole,
    content: string,
    meta?: Record<string, unknown>
  ): Promise<AppendResult> {
    if (byteLen(content) > this.chunkBytes) {
      const parts = splitIntoUtf8Chunks(content, this.chunkBytes);
      const groupId = `chunked-${this.store.getMessageCount()}`;
      let lastRes: AppendResult | undefined;
      let anyBatchMerged = false;
      let totalMergedPairs = 0;

      for (let i = 0; i < parts.length; i++) {
        const header = `[part ${i + 1}/${parts.length} of ${groupId}] `;
        const res = await this.appendSingle(role, header + parts[i]!, {
          ...meta,
          groupId,
          chunkIndex: i + 1,
          totalChunks: parts.length,
        });
        if (res.batchMerged) anyBatchMerged = true;
        totalMergedPairs += res.mergedPairs;
        lastRes = res;
      }

      return {
        message: lastRes!.message,
        chunksCreated: parts.length,
        batchMerged: anyBatchMerged,
        mergedPairs: totalMergedPairs,
        prefixStable: !anyBatchMerged,
        stats: this.stats(),
      };
    }

    return this.appendSingle(role, content, meta);
  }

  private async appendSingle(
    role: MessageRole,
    content: string,
    meta?: Record<string, unknown>
  ): Promise<AppendResult> {
    const id = this.store.getMessageCount();
    const message: LogMessage = {
      id,
      role,
      content,
      timestamp: new Date().toISOString(),
      ...(meta ? { meta } : {}),
    };

    this.store.appendMessage(message);

    const state = this.store.getViewState();
    const text = `[${role}] ${content}`;
    const rawEntry: ViewEntry = {
      kind: "raw",
      id,
      span: 1,
      text,
      bytes: byteLen(`${id}| ${text}\n`),
    };

    const entries = [...state.entries, rawEntry];
    let batchMerged = false;
    let mergedPairs = 0;

    if (this.computeViewBytes(entries) > this.maxViewBytes) {
      mergedPairs = await this.runBatchMerge(entries);
      batchMerged = mergedPairs > 0;
    }

    const turns = state.turns + 1;
    const prefixStable = !batchMerged;
    const prefixStableTurns = state.prefixStableTurns + (prefixStable ? 1 : 0);
    const batchMerges = state.batchMerges + (batchMerged ? 1 : 0);

    this.store.setViewState({
      entries,
      batchMerges,
      turns,
      prefixStableTurns,
    });

    return {
      message,
      chunksCreated: 1,
      batchMerged,
      mergedPairs,
      prefixStable,
      stats: this.stats(),
    };
  }

  /**
   * Batch-compress older entries from the top of the view down to targetViewBytes.
   *
   * Strategy:
   * 1. First convert oversized old raw entries (outside keepRecentRaw) into leaf summaries (span 1).
   * 2. Then repeatedly merge the oldest compatible adjacent pair (same span, aligned boundary)
   *    into a parent node (span * 2), or if no equal-span pair exists, promote the smallest
   *    oldest pair so the view is guaranteed to shrink toward targetViewBytes.
   */
  private async runBatchMerge(entries: ViewEntry[]): Promise<number> {
    let operations = 0;

    // Step 1: Compact old raw entries into leaf summaries (<= maxSummaryBytes)
    const compactableLimit = Math.max(0, entries.length - this.keepRecentRaw);
    for (let i = 0; i < compactableLimit && this.computeViewBytes(entries) > this.targetViewBytes; i++) {
      const e = entries[i];
      if (!e || e.kind !== "raw") continue;
      const leaf = await this.ensureLeafNode(e.id, false);
      entries[i] = {
        kind: "summary",
        id: leaf.id,
        span: 1,
        text: leaf.summary,
        bytes: byteLen(`${leaf.id}+1| ${leaf.summary}\n`),
      };
      operations++;
    }

    // Step 2: Merge adjacent summary pairs in binary tree order until <= targetViewBytes
    while (this.computeViewBytes(entries) > this.targetViewBytes) {
      const reducibleLen = Math.max(0, entries.length - this.keepRecentRaw);
      if (reducibleLen < 2) {
        // Even with keepRecentRaw, if entries still exceed target and we have >=2 entries total,
        // allow compressing older entries leaving at least 1 newest entry intact.
        if (entries.length < 2) break;
      }

      const limit = reducibleLen >= 2 ? reducibleLen : entries.length - 1;
      const pairIdx = this.pickMergePairIndex(entries, limit);
      if (pairIdx === -1) break;

      const left = entries[pairIdx]!;
      const right = entries[pairIdx + 1]!;

      // Ensure both sides have cached summary nodes before merging
      const leftNode = await this.ensureEntrySummaryNode(left, false);
      const rightNode = await this.ensureEntrySummaryNode(right, false);

      const mergedSpan = leftNode.span + rightNode.span;
      let parent = this.store.getNode(leftNode.id, mergedSpan);
      if (!parent) {
        const mergedText = clampUtf8Bytes(
          await this.summarizer.mergePair(
            { id: leftNode.id, span: leftNode.span, text: leftNode.summary },
            { id: rightNode.id, span: rightNode.span, text: rightNode.summary },
            this.maxSummaryBytes
          ),
          this.maxSummaryBytes
        );
        parent = {
          id: leftNode.id,
          span: mergedSpan,
          summary: mergedText,
          bytes: byteLen(mergedText),
          createdAt: new Date().toISOString(),
        };
        this.store.setNode(parent, false);
      }

      const mergedEntry: ViewEntry = {
        kind: "summary",
        id: parent.id,
        span: parent.span,
        text: parent.summary,
        bytes: byteLen(`${parent.id}+${parent.span}| ${parent.summary}\n`),
      };

      entries.splice(pairIdx, 2, mergedEntry);
      operations++;
    }

    if (operations > 0) this.store.flushNodesNow();
    return operations;
  }

  /**
   * Prefer the oldest aligned equal-span pair (strict power-of-two binary tree merge).
   * Falls back to the oldest equal-span pair, then the oldest smallest-span pair.
   */
  private pickMergePairIndex(entries: ViewEntry[], limit: number): number {
    // Pass A: oldest aligned power-of-two pair (left.span === right.span && left.id % (2 * span) === 0)
    for (let i = 0; i < limit - 1; i++) {
      const a = entries[i]!;
      const b = entries[i + 1]!;
      if (a.span === b.span && a.id % (a.span * 2) === 0 && a.id + a.span === b.id) {
        return i;
      }
    }
    // Pass B: any oldest equal-span contiguous pair
    for (let i = 0; i < limit - 1; i++) {
      const a = entries[i]!;
      const b = entries[i + 1]!;
      if (a.span === b.span && a.id + a.span === b.id) {
        return i;
      }
    }
    // Pass C: oldest contiguous pair with smallest combined span
    let bestIdx = -1;
    let bestSpan = Infinity;
    for (let i = 0; i < limit - 1; i++) {
      const a = entries[i]!;
      const b = entries[i + 1]!;
      if (a.id + a.span !== b.id) continue;
      const combined = a.span + b.span;
      if (combined < bestSpan) {
        bestSpan = combined;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  private async ensureLeafNode(id: number, flush = true): Promise<SummaryNode> {
    const existing = this.store.getNode(id, 1);
    if (existing) return existing;
    const msg = this.store.getMessage(id);
    if (!msg) {
      throw new Error(`Message #${id} not found in log`);
    }
    const summary = clampUtf8Bytes(
      await this.summarizer.summarizeLeaf(msg, this.maxSummaryBytes),
      this.maxSummaryBytes
    );
    const node: SummaryNode = {
      id,
      span: 1,
      summary,
      bytes: byteLen(summary),
      createdAt: new Date().toISOString(),
    };
    this.store.setNode(node, flush);
    return node;
  }

  private async ensureEntrySummaryNode(entry: ViewEntry, flush = true): Promise<SummaryNode> {
    if (entry.span === 1 && entry.kind === "raw") {
      return this.ensureLeafNode(entry.id, flush);
    }
    const existing = this.store.getNode(entry.id, entry.span);
    if (existing) return existing;
    const node: SummaryNode = {
      id: entry.id,
      span: entry.span,
      summary: clampUtf8Bytes(entry.text, this.maxSummaryBytes),
      bytes: byteLen(entry.text),
      createdAt: new Date().toISOString(),
    };
    this.store.setNode(node, flush);
    return node;
  }

  private computeViewBytes(entries: readonly ViewEntry[]): number {
    let total = 0;
    for (const e of entries) total += e.bytes;
    return total;
  }

  /**
   * Render the active prompt view ready to inject into any LLM system/user prompt.
   */
  renderView(options?: { wrapTag?: string; includeInstructions?: boolean }): string {
    const tag = options?.wrapTag ?? "context_window";
    const includeInstructions = options?.includeInstructions ?? true;
    const { entries } = this.store.getViewState();
    const lines = entries.map(formatEntryLine).join("\n");
    const header = includeInstructions
      ? `<!-- Lines marked "id+span|" are summaries of messages [id..id+span-1]. Use expand(id, span) to drill down or search(query) for exact matches. -->\n`
      : "";
    return `<${tag}>\n${header}${lines}\n</${tag}>`;
  }

  /**
   * Return the raw ViewEntry list for custom prompt formatters.
   */
  getViewEntries(): readonly ViewEntry[] {
    return this.store.getViewState().entries;
  }

  /**
   * Drill down into a summary node (id, span):
   * - If span <= 1 (or rawMode = true), returns the exact original message(s) from the append-only log.
   * - If span > 1 and child summary nodes exist, returns the two half-span children;
   *   otherwise returns the exact original messages for that range.
   */
  expand(id: number, span = 1, raw = false): ExpandResult {
    const safeSpan = Math.max(1, Math.floor(span));
    if (safeSpan === 1 || raw) {
      return {
        id,
        span: safeSpan,
        level: "messages",
        messages: this.store.getRange(id, safeSpan),
      };
    }

    const half = Math.floor(safeSpan / 2);
    const left = this.store.getNode(id, half);
    const right = this.store.getNode(id + half, safeSpan - half);

    if (left && right) {
      return {
        id,
        span: safeSpan,
        level: "children",
        children: [left, right],
      };
    }

    return {
      id,
      span: safeSpan,
      level: "messages",
      messages: this.store.getRange(id, safeSpan),
    };
  }

  /**
   * Fast full-text or regex search across the entire append-only disk log.
   * Pairs with expand() so needles buried deep in old merged summaries stay 100% findable.
   */
  search(query: string, options?: { limit?: number; regex?: boolean; caseSensitive?: boolean }): SearchHit[] {
    const limit = Math.max(1, options?.limit ?? 10);
    const caseSensitive = options?.caseSensitive ?? false;
    const q = query.trim();
    if (!q) return [];

    const all = this.store.getAllMessages();

    if (options?.regex) {
      const re = new RegExp(q, caseSensitive ? "" : "i");
      const hits: SearchHit[] = [];
      for (let i = all.length - 1; i >= 0 && hits.length < limit; i--) {
        const msg = all[i]!;
        const m = re.exec(msg.content);
        if (!m) continue;
        const start = Math.max(0, m.index - 60);
        const end = Math.min(msg.content.length, m.index + m[0].length + 100);
        const snippet =
          (start > 0 ? "..." : "") +
          msg.content.slice(start, end).replace(/\s+/g, " ") +
          (end < msg.content.length ? "..." : "");
        hits.push({ id: msg.id, role: msg.role, timestamp: msg.timestamp, snippet, content: msg.content });
      }
      return hits;
    }

    const STOPWORDS = new Set([
      "the", "is", "are", "was", "were", "be", "been", "to", "of", "in", "for",
      "on", "at", "by", "an", "and", "or", "it", "as", "with", "from", "that",
      "this", "our", "your", "what", "which", "where", "when", "who", "how",
      "does", "did", "do", "has", "have", "had", "can", "could", "would", "should",
    ]);
    const norm = (s: string) => (caseSensitive ? s : s.toLowerCase());
    const needle = norm(q);
    const rawTokens = Array.from(
      new Set(
        needle
          .split(/[^a-z0-9_.-]+/i)
          .map((t) => t.trim())
          .filter((t) => t.length >= 2)
      )
    );
    const meaningful = rawTokens.filter((t) => !STOPWORDS.has(t.toLowerCase()));
    const tokens = meaningful.length > 0 ? meaningful : rawTokens;

    const scored: Array<{ msg: LogMessage; score: number; idx: number }> = [];
    for (let i = 0; i < all.length; i++) {
      const msg = all[i]!;
      const hay = norm(msg.content);
      const exactIdx = hay.indexOf(needle);
      if (exactIdx !== -1) {
        scored.push({ msg, score: 1000 + tokens.length * 10, idx: exactIdx });
        continue;
      }
      if (tokens.length === 0) continue;
      if (tokens.length === 1) {
        const pos = hay.indexOf(tokens[0]!);
        if (pos !== -1) scored.push({ msg, score: 500, idx: pos });
        continue;
      }
      let matched = 0;
      let firstIdx = -1;
      for (const tok of tokens) {
        const pos = hay.indexOf(tok);
        if (pos !== -1) {
          matched++;
          if (firstIdx === -1 || pos < firstIdx) firstIdx = pos;
        }
      }
      // Require majority of query tokens (>= 2, or all if 2 tokens) so multi-word LLM queries hit accurately
      const minRequired = tokens.length === 2 ? 2 : Math.max(2, Math.ceil(tokens.length * 0.6));
      if (matched >= minRequired) {
        scored.push({ msg, score: matched * 100 + (matched === tokens.length ? 50 : 0), idx: firstIdx });
      }
    }

    scored.sort((a, b) => b.score - a.score || b.msg.id - a.msg.id);

    return scored.slice(0, limit).map(({ msg, idx }) => {
      const start = Math.max(0, idx - 60);
      const end = Math.min(msg.content.length, idx + Math.max(q.length, 24) + 100);
      const snippet =
        (start > 0 ? "..." : "") +
        msg.content.slice(start, end).replace(/\s+/g, " ") +
        (end < msg.content.length ? "..." : "");
      return { id: msg.id, role: msg.role, timestamp: msg.timestamp, snippet, content: msg.content };
    });
  }

  getMessage(id: number): LogMessage | undefined {
    return this.store.getMessage(id);
  }

  getRange(startId: number, count: number): LogMessage[] {
    return this.store.getRange(startId, count);
  }

  getAllMessages(): readonly LogMessage[] {
    return this.store.getAllMessages();
  }

  exportMarkdown(): string {
    const all = this.store.getAllMessages();
    const lines = ["# Infinite Context Window — Session Export", ""];
    for (const m of all) {
      lines.push(`### #${m.id} (${m.role}) — ${m.timestamp}`);
      lines.push("");
      lines.push(m.content);
      lines.push("");
    }
    return lines.join("\n");
  }

  stats(): EngineStats {
    const state = this.store.getViewState();
    let maxSpan = 0;
    for (const e of state.entries) {
      if (e.span > maxSpan) maxSpan = e.span;
    }
    const estimatedCacheHitRate =
      state.turns === 0 ? 1 : Number((state.prefixStableTurns / state.turns).toFixed(4));

    return {
      totalMessages: this.store.getMessageCount(),
      viewEntries: state.entries.length,
      viewBytes: this.computeViewBytes(state.entries),
      maxViewBytes: this.maxViewBytes,
      targetViewBytes: this.targetViewBytes,
      maxSummaryBytes: this.maxSummaryBytes,
      batchMerges: state.batchMerges,
      maxSpan,
      turns: state.turns,
      prefixStableTurns: state.prefixStableTurns,
      estimatedCacheHitRate,
    };
  }
}
