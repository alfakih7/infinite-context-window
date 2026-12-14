#!/usr/bin/env node
import path from "node:path";
import { AnthropicSummarizer, ExtractiveSummarizer, OpenAISummarizer } from "../summarizer.js";
import type { Summarizer } from "../types.js";
import { InfiniteContextProxy } from "./server.js";

function buildSummarizerFromEnv(): Summarizer {
  const provider = (process.env.ICW_SUMMARIZER ?? "extractive").toLowerCase();
  if (provider === "anthropic") {
    return new AnthropicSummarizer({ model: process.env.ICW_MODEL });
  }
  if (provider === "openai") {
    return new OpenAISummarizer({
      model: process.env.ICW_MODEL,
      baseUrl: process.env.OPENAI_BASE_URL,
    });
  }
  return new ExtractiveSummarizer();
}

const port = Number(process.env.ICW_PORT ?? 8787);
const host = process.env.ICW_HOST ?? "127.0.0.1";
const storageDir = process.env.ICW_STORAGE_DIR ?? path.resolve(process.cwd(), ".icw-proxy");
const maxViewBytes = process.env.ICW_MAX_VIEW_BYTES
  ? Number(process.env.ICW_MAX_VIEW_BYTES)
  : 128 * 1024;
const targetViewBytes = process.env.ICW_TARGET_VIEW_BYTES
  ? Number(process.env.ICW_TARGET_VIEW_BYTES)
  : Math.floor(maxViewBytes / 2);

const proxy = new InfiniteContextProxy({
  storageDir,
  openaiUpstream: process.env.ICW_OPENAI_UPSTREAM ?? "https://api.openai.com",
  anthropicUpstream: process.env.ICW_ANTHROPIC_UPSTREAM ?? "https://api.anthropic.com",
  summarizer: buildSummarizerFromEnv(),
  engineOptions: { maxViewBytes, targetViewBytes },
});

proxy.listen(port, host).then(({ url }) => {
  console.log(`infinite-context-window proxy listening on ${url}`);
  console.log(`  OpenAI base URL   : ${url}/v1`);
  console.log(`  Anthropic base URL: ${url}`);
  console.log(`  Storage dir       : ${storageDir}`);
});
