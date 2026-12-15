#!/usr/bin/env node
import path from "node:path";
import { AnthropicSummarizer, ExtractiveSummarizer, OpenAISummarizer } from "../summarizer.js";
import type { Summarizer } from "../types.js";
import { InfiniteContextProxy } from "./server.js";

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq !== -1) {
      out[arg.slice(2, eq)] = arg.slice(eq + 1);
    } else if (i + 1 < argv.length && !argv[i + 1]!.startsWith("--")) {
      out[arg.slice(2)] = argv[++i]!;
    } else {
      out[arg.slice(2)] = true;
    }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help || process.argv.includes("-h")) {
  console.log(`Usage: icw-proxy [options]

Options:
  --port <num>               Listen port (default: $ICW_PORT or 8787)
  --host <addr>              Bind host (default: $ICW_HOST or 127.0.0.1)
  --storage-dir <path>       Session persistence directory (default: ./.icw-proxy)
  --max-bytes <num>          Active view ceiling in bytes (default: 131072 = 128 KB)
  --target-bytes <num>       Post-compression target in bytes (default: max-bytes / 2)
  --chunk-bytes <num>        Auto-chunk threshold for huge single pastes (default: 16384)
  --summarizer <mode>        extractive | anthropic | openai (default: extractive)
  --model <name>             Summarizer model name (when using anthropic or openai)
  --openai-upstream <url>    Upstream OpenAI base URL (default: https://api.openai.com)
  --anthropic-upstream <url> Upstream Anthropic base URL (default: https://api.anthropic.com)
  --help                     Show this help message
`);
  process.exit(0);
}

function buildSummarizer(providerRaw: string, model?: string): Summarizer {
  const provider = providerRaw.toLowerCase();
  if (provider === "anthropic") {
    return new AnthropicSummarizer({ model });
  }
  if (provider === "openai") {
    return new OpenAISummarizer({
      model,
      baseUrl: process.env.OPENAI_BASE_URL,
    });
  }
  return new ExtractiveSummarizer();
}

const port = Number(args.port ?? process.env.ICW_PORT ?? 8787);
const host = String(args.host ?? process.env.ICW_HOST ?? "127.0.0.1");
const storageDir = path.resolve(String(args["storage-dir"] ?? process.env.ICW_STORAGE_DIR ?? ".icw-proxy"));
const maxViewBytes = Number(args["max-bytes"] ?? process.env.ICW_MAX_VIEW_BYTES ?? 128 * 1024);
const targetViewBytes = Number(
  args["target-bytes"] ?? process.env.ICW_TARGET_VIEW_BYTES ?? Math.floor(maxViewBytes / 2)
);
const chunkBytes = args["chunk-bytes"]
  ? Number(args["chunk-bytes"])
  : process.env.ICW_CHUNK_BYTES
    ? Number(process.env.ICW_CHUNK_BYTES)
    : undefined;
const summarizerMode = String(args.summarizer ?? process.env.ICW_SUMMARIZER ?? "extractive");
const summarizerModel = typeof args.model === "string" ? args.model : process.env.ICW_MODEL;

const proxy = new InfiniteContextProxy({
  storageDir,
  openaiUpstream: String(args["openai-upstream"] ?? process.env.ICW_OPENAI_UPSTREAM ?? "https://api.openai.com"),
  anthropicUpstream: String(
    args["anthropic-upstream"] ?? process.env.ICW_ANTHROPIC_UPSTREAM ?? "https://api.anthropic.com"
  ),
  summarizer: buildSummarizer(summarizerMode, summarizerModel),
  engineOptions: { maxViewBytes, targetViewBytes, ...(chunkBytes ? { chunkBytes } : {}) },
});

proxy.listen(port, host).then(({ url }) => {
  console.log(`infinite-context-window proxy listening on ${url}`);
  console.log(`  OpenAI base URL   : ${url}/v1`);
  console.log(`  Anthropic base URL: ${url}`);
  console.log(`  Live telemetry    : ${url}/stats`);
  console.log(`  Storage dir       : ${storageDir}`);
  console.log(`  View bounds       : ${Math.round(targetViewBytes / 1024)} KB -> ${Math.round(maxViewBytes / 1024)} KB (${summarizerMode})`);
});
