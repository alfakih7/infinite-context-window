import type { LogMessage, Summarizer } from "./types.js";

export function clampUtf8Bytes(input: string, maxBytes: number): string {
  const clean = input.replace(/\s+/g, " ").trim();
  if (Buffer.byteLength(clean, "utf8") <= maxBytes) {
    return clean;
  }
  const ellipsis = "...";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(ellipsis, "utf8"));
  let out = "";
  let used = 0;
  for (const ch of clean) {
    const b = Buffer.byteLength(ch, "utf8");
    if (used + b > budget) break;
    out += ch;
    used += b;
  }
  return out.trimEnd() + ellipsis;
}

/**
 * Zero-dependency deterministic summarizer.
 * Useful for local dev, unit tests, and offline harnesses without an API key.
 */
export class ExtractiveSummarizer implements Summarizer {
  async summarizeLeaf(message: LogMessage, maxBytes: number): Promise<string> {
    const prefix = `${message.role}: `;
    return clampUtf8Bytes(prefix + message.content, maxBytes);
  }

  async mergePair(
    left: { id: number; span: number; text: string },
    right: { id: number; span: number; text: string },
    maxBytes: number
  ): Promise<string> {
    const half = Math.max(32, Math.floor((maxBytes - 3) / 2));
    const a = clampUtf8Bytes(left.text, half);
    const b = clampUtf8Bytes(right.text, half);
    return clampUtf8Bytes(`${a} | ${b}`, maxBytes);
  }
}

export interface AnthropicSummarizerOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

/**
 * Uses Anthropic Messages API directly via fetch (zero extra SDK dependency).
 */
export class AnthropicSummarizer implements Summarizer {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;

  constructor(options: AnthropicSummarizerOptions = {}) {
    const key = options.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!key) {
      throw new Error("AnthropicSummarizer requires apiKey or ANTHROPIC_API_KEY");
    }
    this.apiKey = key;
    this.model = options.model ?? "claude-haiku-4-5-20251001";
    this.baseUrl = (options.baseUrl ?? "https://api.anthropic.com").replace(/\/$/, "");
  }

  private async ask(prompt: string, maxBytes: number): Promise<string> {
    const res = await fetch(`${this.baseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": this.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: this.model,
        max_tokens: 180,
        temperature: 0,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`Anthropic summarizer failed (${res.status}): ${body}`);
    }
    const data = (await res.json()) as { content?: Array<{ type: string; text?: string }> };
    const text = data.content?.find((c) => c.type === "text")?.text ?? "";
    return clampUtf8Bytes(text, maxBytes);
  }

  async summarizeLeaf(message: LogMessage, maxBytes: number): Promise<string> {
    return this.ask(
      `Summarize this single message into ONE compact line under ${maxBytes} bytes. Keep concrete names, IDs, file paths, errors, and decisions. Output ONLY the line.\n\n[${message.role}] ${message.content}`,
      maxBytes
    );
  }

  async mergePair(
    left: { id: number; span: number; text: string },
    right: { id: number; span: number; text: string },
    maxBytes: number
  ): Promise<string> {
    return this.ask(
      `Merge these two adjacent history summaries into ONE compact line under ${maxBytes} bytes. Preserve concrete identifiers, errors, topics, and decisions so an agent knows whether to expand in. Output ONLY the line.\n\nA (${left.id}+${left.span}): ${left.text}\nB (${right.id}+${right.span}): ${right.text}`,
      maxBytes
    );
  }
}

export interface OpenAISummarizerOptions {
  apiKey?: string;
  model?: string;
  baseUrl?: string;
}

/**
 * Works with OpenAI, OpenRouter, Ollama, vLLM, Groq, or any OpenAI-compatible endpoint.
 */
export class OpenAISummarizer implements Summarizer {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;

  constructor(options: OpenAISummarizerOptions = {}) {
    this.apiKey = options.apiKey ?? process.env.OPENAI_API_KEY ?? "";
    this.model = options.model ?? "gpt-4o-mini";
    this.baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(/\/$/, "");
  }

  private async ask(prompt: string, maxBytes: number): Promise<string> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (this.apiKey) headers["authorization"] = `Bearer ${this.apiKey}`;
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: this.model,
        max_tokens: 180,
        temperature: 0,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`OpenAI-compatible summarizer failed (${res.status}): ${body}`);
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    const text = data.choices?.[0]?.message?.content ?? "";
    return clampUtf8Bytes(text, maxBytes);
  }

  async summarizeLeaf(message: LogMessage, maxBytes: number): Promise<string> {
    return this.ask(
      `Summarize this single message into ONE compact line under ${maxBytes} bytes. Keep concrete names, IDs, file paths, errors, and decisions. Output ONLY the line.\n\n[${message.role}] ${message.content}`,
      maxBytes
    );
  }

  async mergePair(
    left: { id: number; span: number; text: string },
    right: { id: number; span: number; text: string },
    maxBytes: number
  ): Promise<string> {
    return this.ask(
      `Merge these two adjacent history summaries into ONE compact line under ${maxBytes} bytes. Preserve concrete identifiers, errors, topics, and decisions so an agent knows whether to expand in. Output ONLY the line.\n\nA (${left.id}+${left.span}): ${left.text}\nB (${right.id}+${right.span}): ${right.text}`,
      maxBytes
    );
  }
}

/**
 * Helper to build a Summarizer from a single callback function.
 */
export function createCustomSummarizer(
  fn: (text: string, maxBytes: number) => Promise<string> | string
): Summarizer {
  return {
    async summarizeLeaf(message, maxBytes) {
      return clampUtf8Bytes(await fn(`[${message.role}] ${message.content}`, maxBytes), maxBytes);
    },
    async mergePair(left, right, maxBytes) {
      return clampUtf8Bytes(await fn(`${left.text}\n${right.text}`, maxBytes), maxBytes);
    },
  };
}
