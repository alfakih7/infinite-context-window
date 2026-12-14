import fs from "node:fs";
import path from "node:path";
import type { LogMessage, SummaryNode, ViewEntry } from "./types.js";

export interface PersistedViewState {
  entries: ViewEntry[];
  batchMerges: number;
  turns: number;
  prefixStableTurns: number;
}

/**
 * Disk-backed persistence:
 * - log.jsonl  (append-only immutable message log — never mutated or truncated)
 * - nodes.json (cached binary summary tree nodes keyed by "id+span")
 * - view.json  (active prefix-stable prompt view + metrics)
 *
 * When storageDir is omitted, runs fully in-memory.
 */
export class ContextStore {
  private readonly storageDir?: string;
  private readonly logPath?: string;
  private readonly nodesPath?: string;
  private readonly viewPath?: string;

  private messages: LogMessage[] = [];
  private nodes = new Map<string, SummaryNode>();
  private viewState: PersistedViewState = {
    entries: [],
    batchMerges: 0,
    turns: 0,
    prefixStableTurns: 0,
  };

  constructor(storageDir?: string) {
    this.storageDir = storageDir;
    if (storageDir) {
      fs.mkdirSync(storageDir, { recursive: true });
      this.logPath = path.join(storageDir, "log.jsonl");
      this.nodesPath = path.join(storageDir, "nodes.json");
      this.viewPath = path.join(storageDir, "view.json");
      this.loadFromDisk();
    }
  }

  static nodeKey(id: number, span: number): string {
    return `${id}+${span}`;
  }

  private loadFromDisk(): void {
    if (this.logPath && fs.existsSync(this.logPath)) {
      const raw = fs.readFileSync(this.logPath, "utf8");
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.messages.push(JSON.parse(trimmed) as LogMessage);
      }
    }
    if (this.nodesPath && fs.existsSync(this.nodesPath)) {
      const arr = JSON.parse(fs.readFileSync(this.nodesPath, "utf8")) as SummaryNode[];
      for (const node of arr) {
        this.nodes.set(ContextStore.nodeKey(node.id, node.span), node);
      }
    }
    if (this.viewPath && fs.existsSync(this.viewPath)) {
      this.viewState = JSON.parse(fs.readFileSync(this.viewPath, "utf8")) as PersistedViewState;
    }
  }

  appendMessage(msg: LogMessage): void {
    this.messages.push(msg);
    if (this.logPath) {
      fs.appendFileSync(this.logPath, JSON.stringify(msg) + "\n", "utf8");
    }
  }

  getMessage(id: number): LogMessage | undefined {
    if (id < 0 || id >= this.messages.length) return undefined;
    return this.messages[id];
  }

  getRange(startId: number, count: number): LogMessage[] {
    const start = Math.max(0, startId);
    const end = Math.min(this.messages.length, start + Math.max(0, count));
    return this.messages.slice(start, end);
  }

  getAllMessages(): readonly LogMessage[] {
    return this.messages;
  }

  getMessageCount(): number {
    return this.messages.length;
  }

  getNode(id: number, span: number): SummaryNode | undefined {
    return this.nodes.get(ContextStore.nodeKey(id, span));
  }

  setNode(node: SummaryNode, flush = true): void {
    this.nodes.set(ContextStore.nodeKey(node.id, node.span), node);
    if (flush) this.flushNodes();
  }

  flushNodesNow(): void {
    this.flushNodes();
  }

  getViewState(): PersistedViewState {
    return this.viewState;
  }

  setViewState(state: PersistedViewState): void {
    this.viewState = state;
    this.flushView();
  }

  private flushNodes(): void {
    if (!this.nodesPath) return;
    const tmp = `${this.nodesPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(Array.from(this.nodes.values()), null, 2), "utf8");
    fs.renameSync(tmp, this.nodesPath);
  }

  private flushView(): void {
    if (!this.viewPath) return;
    const tmp = `${this.viewPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.viewState, null, 2), "utf8");
    fs.renameSync(tmp, this.viewPath);
  }

  getStorageDir(): string | undefined {
    return this.storageDir;
  }
}
