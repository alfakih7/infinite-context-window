import {
  InfiniteContextEngine,
  anthropicTools,
  handleContextToolCall,
  openAITools,
} from "../src/index.js";

async function main() {
  // 1. Create an engine (persists to ./.icw-example on disk)
  const memory = new InfiniteContextEngine({
    storageDir: "./.icw-example",
    maxViewBytes: 128 * 1024,
    targetViewBytes: 64 * 1024,
    maxSummaryBytes: 512,
  });

  // 2. Append messages as your agent runs
  await memory.append("user", "Docker build failed on port 8080 due to EADDRINUSE.");
  await memory.append("assistant", "Killed stale container on 8080 and rebuilt image.");

  // 3. Inject bounded view into your LLM system or user prompt
  const promptBlock = memory.renderView();
  console.log(promptBlock);

  // 4. Pass ready-made tools to OpenAI or Anthropic
  console.log("OpenAI tools:", openAITools().map((t) => t.function.name));
  console.log("Anthropic tools:", anthropicTools().map((t) => t.name));

  // 5. Handle any model tool call in 1 line
  const result = handleContextToolCall(memory, "context_search", { query: "EADDRINUSE" });
  console.log("Tool result:", result);
}

void main();
