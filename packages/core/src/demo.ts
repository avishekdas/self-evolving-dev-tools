import { z } from "zod";
import { MockModelProvider } from "./adapters/mock.js";
import { createModelProviderFromEnv } from "./factory.js";
import { defineTool } from "./tool.js";
import type { Message, ModelProvider } from "./types.js";

async function runCoreDemo(): Promise<void> {
  const calcTool = defineTool({
    name: "multiply",
    description: "Multiply two numbers accurately.",
    capability: "read-only",
    schema: z.object({ a: z.number(), b: z.number() }),
    execute: async ({ a, b }) => String(a * b),
  });

  const isMock = !process.env.LLM_PROVIDER || process.env.LLM_PROVIDER === "mock";
  let provider: ModelProvider;

  if (isMock) {
    const mock = new MockModelProvider();
    mock.enqueue({
      chunks: ["Let me compute ", "6 * 7 using multiply..."],
      toolCalls: [{ id: "call_1", name: "multiply", arguments: { a: 6, b: 7 } }],
    });
    mock.enqueue({
      chunks: ["The answer is ", "42!"],
    });
    provider = mock;
  } else {
    provider = createModelProviderFromEnv();
  }

  console.log(`\n=== M0 Core Streaming & Tool Demo (provider: ${provider.providerName}) ===\n`);
  const messages: Message[] = [
    { role: "system", content: "You are a concise assistant. Use tools when helpful." },
    { role: "user", content: "What is 6 * 7?" },
  ];

  for (let step = 0; step < 5; step++) {
    process.stdout.write(`[Step ${step + 1}] Assistant: `);
    let finalContent = "";
    let toolCalls: { id: string; name: string; arguments: Record<string, unknown> }[] = [];
    let usage = { inputTokens: 0, outputTokens: 0 };

    for await (const event of provider.stream(messages, [calcTool])) {
      if (event.type === "delta") {
        process.stdout.write(event.text);
      } else if (event.type === "done") {
        finalContent = event.content;
        toolCalls = event.toolCalls;
        usage = event.usage;
      }
    }
    console.log(`\n  (usage: input=${usage.inputTokens}, output=${usage.outputTokens})`);

    messages.push({ role: "assistant", content: finalContent, toolCalls });

    if (toolCalls.length === 0) {
      break;
    }

    for (const call of toolCalls) {
      const result = await calcTool.executeRaw(call.arguments);
      console.log(`  [Tool ${call.name}] args=${JSON.stringify(call.arguments)} => ${result}`);
      messages.push({ role: "tool", toolCallId: call.id, content: result });
    }
  }

  console.log("\n=== M0 Core Demo Complete ===\n");
}

runCoreDemo().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
