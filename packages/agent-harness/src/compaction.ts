import {
  LLMError,
  estimateMessagesTokens,
  type Message,
  type ModelProvider,
} from "@self-evolving/core";
import type { CompactionMode, CompactionResult, CompactionStrategy } from "./types.js";

export interface CompactionContext {
  provider: ModelProvider;
  maxContextTokens: number;
  model?: string;
  signal?: AbortSignal;
}

const SUMMARIZATION_SYSTEM_PROMPT = [
  "You are a conversation compaction assistant.",
  "Summarize the conversation history concisely while preserving all critical details:",
  "- User identity facts (name, role, preferences)",
  "- Key decisions and conclusions reached",
  "- Exact file paths, symbol names, commands, and tool outputs",
  "- Explicit constraints, requirements, and open tasks",
  "Output only the concise summary with no preamble.",
].join("\n");

function findLastUserMessageIndex(messages: readonly Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === "user") {
      return i;
    }
  }
  return -1;
}

function formatMessageForSummary(message: Message): string {
  const parts: string[] = [`[${message.role}]`];
  if (message.toolCallId) {
    parts.push(`(toolCallId=${message.toolCallId})`);
  }
  if (message.content) {
    parts.push(message.content);
  }
  if (message.toolCalls && message.toolCalls.length > 0) {
    parts.push(`toolCalls=${JSON.stringify(message.toolCalls)}`);
  }
  return parts.join(" ");
}

export class NoCompactionStrategy implements CompactionStrategy {
  public readonly name = "none";

  public async compact(
    messages: readonly Message[],
    context: CompactionContext
  ): Promise<CompactionResult> {
    const beforeTokens = estimateMessagesTokens(messages);
    if (beforeTokens > context.maxContextTokens) {
      throw new LLMError(
        "Input exceeds the maximum length (context overflow)",
        "context_overflow",
        { statusCode: 400, isRetryable: false }
      );
    }

    return {
      messages: [...messages],
      compacted: false,
      beforeTokens,
      afterTokens: beforeTokens,
      strategy: this.name,
    };
  }
}

export class NaiveTruncationStrategy implements CompactionStrategy {
  public readonly name = "naive";

  public async compact(
    messages: readonly Message[],
    context: CompactionContext
  ): Promise<CompactionResult> {
    const beforeTokens = estimateMessagesTokens(messages);
    if (beforeTokens <= context.maxContextTokens) {
      return {
        messages: [...messages],
        compacted: false,
        beforeTokens,
        afterTokens: beforeTokens,
        strategy: this.name,
      };
    }

    const systemMessages = messages.filter((m) => m.role === "system");
    const lastUserIndex = findLastUserMessageIndex(messages);
    const compactedMessages: Message[] = [...systemMessages];

    if (lastUserIndex !== -1) {
      compactedMessages.push(messages[lastUserIndex]!);
    }

    return {
      messages: compactedMessages,
      compacted: true,
      beforeTokens,
      afterTokens: estimateMessagesTokens(compactedMessages),
      strategy: this.name,
    };
  }
}

export class SummarizeCompactionStrategy implements CompactionStrategy {
  public readonly name = "summarize";

  public async compact(
    messages: readonly Message[],
    context: CompactionContext
  ): Promise<CompactionResult> {
    const beforeTokens = estimateMessagesTokens(messages);
    if (beforeTokens <= context.maxContextTokens) {
      return {
        messages: [...messages],
        compacted: false,
        beforeTokens,
        afterTokens: beforeTokens,
        strategy: this.name,
      };
    }

    const systemMessages: Message[] = [];
    const lastUserIndex = findLastUserMessageIndex(messages);
    const intermediateHistory: Message[] = [];

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i]!;
      if (msg.role === "system") {
        systemMessages.push(msg);
      } else if (i !== lastUserIndex) {
        intermediateHistory.push(msg);
      }
    }

    if (intermediateHistory.length === 0) {
      return {
        messages: [...messages],
        compacted: false,
        beforeTokens,
        afterTokens: beforeTokens,
        strategy: this.name,
      };
    }

    const transcript = intermediateHistory.map(formatMessageForSummary).join("\n\n");
    const summaryMessages: Message[] = [
      { role: "system", content: SUMMARIZATION_SYSTEM_PROMPT },
      {
        role: "user",
        content: `Summarize the following conversation history:\n\n${transcript}`,
      },
    ];

    const completion = await context.provider.complete(summaryMessages, [], {
      model: context.model,
      signal: context.signal,
    });

    const summary = completion.content.trim();
    const compactedMessages: Message[] = [
      ...systemMessages,
      { role: "assistant", content: `[Conversation Summary]\n${summary}` },
    ];

    if (lastUserIndex !== -1) {
      compactedMessages.push(messages[lastUserIndex]!);
    }

    return {
      messages: compactedMessages,
      compacted: true,
      beforeTokens,
      afterTokens: estimateMessagesTokens(compactedMessages),
      strategy: this.name,
    };
  }
}

export function createCompactionStrategy(mode: CompactionMode): CompactionStrategy {
  switch (mode) {
    case "none":
      return new NoCompactionStrategy();
    case "naive":
      return new NaiveTruncationStrategy();
    case "summarize":
      return new SummarizeCompactionStrategy();
    default: {
      const exhaustive: never = mode;
      throw new Error(`Unknown compaction mode: ${String(exhaustive)}`);
    }
  }
}
