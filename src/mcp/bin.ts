#!/usr/bin/env node
import path from "node:path";
import { AnthropicSummarizer, ExtractiveSummarizer, OpenAISummarizer } from "../summarizer.js";
import type { Summarizer } from "../types.js";
import { InfiniteContextMcpServer } from "./server.js";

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

const storageDir = process.env.ICW_STORAGE_DIR ?? path.resolve(process.cwd(), ".icw");
const maxViewBytes = process.env.ICW_MAX_VIEW_BYTES
  ? Number(process.env.ICW_MAX_VIEW_BYTES)
  : 128 * 1024;
const targetViewBytes = process.env.ICW_TARGET_VIEW_BYTES
  ? Number(process.env.ICW_TARGET_VIEW_BYTES)
  : Math.floor(maxViewBytes / 2);

const server = new InfiniteContextMcpServer({
  storageDir,
  maxViewBytes,
  targetViewBytes,
  summarizer: buildSummarizerFromEnv(),
});

server.serveStdio();
