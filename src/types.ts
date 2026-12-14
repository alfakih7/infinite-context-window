export type MessageRole = "system" | "user" | "assistant" | "tool" | (string & {});

export interface LogMessage {
  id: number;
  role: MessageRole;
  content: string;
  timestamp: string;
  meta?: Record<string, unknown>;
}

/**
 * A node in the binary summary tree covering messages [id, id + span - 1].
 * Leaf nodes have span === 1. Merged nodes have span === 2, 4, 8, ...
 */
export interface SummaryNode {
  id: number;
  span: number;
  summary: string;
  bytes: number;
  createdAt: string;
}

/**
 * An entry currently displayed inside the active prompt view.
 * - kind "raw": verbatim message from the append-only log (recent tail)
 * - kind "summary": compressed <= maxSummaryBytes node covering [id, id + span - 1]
 */
export interface ViewEntry {
  kind: "raw" | "summary";
  id: number;
  span: number;
  text: string;
  bytes: number;
}

export interface Summarizer {
  /** Summarize a single raw message into <= maxBytes. */
  summarizeLeaf(message: LogMessage, maxBytes: number): Promise<string>;
  /** Merge two adjacent summaries into a single summary <= maxBytes. */
  mergePair(
    left: { id: number; span: number; text: string },
    right: { id: number; span: number; text: string },
    maxBytes: number
  ): Promise<string>;
}

export interface EngineStats {
  totalMessages: number;
  viewEntries: number;
  viewBytes: number;
  maxViewBytes: number;
  targetViewBytes: number;
  maxSummaryBytes: number;
  batchMerges: number;
  maxSpan: number;
  turns: number;
  prefixStableTurns: number;
  estimatedCacheHitRate: number;
}

export interface ExpandResult {
  id: number;
  span: number;
  level: "messages" | "children";
  messages?: LogMessage[];
  children?: SummaryNode[];
}

export interface SearchHit {
  id: number;
  role: MessageRole;
  timestamp: string;
  snippet: string;
  content: string;
}

export interface EngineOptions {
  /** Directory where log.jsonl, nodes.json, and view.json are stored. */
  storageDir?: string;
  /** Ceiling in bytes before a batch merge triggers. Default: 128 * 1024 (128 KB). */
  maxViewBytes?: number;
  /** Target size in bytes after a batch merge pass. Default: 64 * 1024 (64 KB). */
  targetViewBytes?: number;
  /** Hard byte limit per 1-line summary node. Default: 512 bytes. */
  maxSummaryBytes?: number;
  /** Minimum number of most-recent entries kept unmerged at the tail. Default: 4. */
  keepRecentRaw?: number;
  /** Custom summarizer (Anthropic, OpenAI-compatible, or local extractive default). */
  /** Max UTF-8 bytes per chunk when auto-splitting huge single messages. */
  chunkBytes?: number;
  summarizer?: Summarizer;
}

export interface AppendResult {
  message: LogMessage;
  /** Number of chunks stored (1 for normal messages, >1 if auto-chunked). */
  chunksCreated: number;
  batchMerged: boolean;
  mergedPairs: number;
  prefixStable: boolean;
  stats: EngineStats;
}
