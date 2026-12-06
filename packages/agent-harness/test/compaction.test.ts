import { describe, expect, it } from "vitest";
import {
  LLMError,
  MockModelProvider,
  estimateMessagesTokens,
  type Message,
} from "@self-evolving/core";
import {
  NaiveTruncationStrategy,
  NoCompactionStrategy,
  SummarizeCompactionStrategy,
  createCompactionStrategy,
} from "../src/compaction.js";

function buildLongConversation(): Message[] {
  return [
    { role: "system", content: "You are a helpful coding assistant." },
    { role: "user", content: "My name is Alice and I am working on /src/auth/login.ts." },
    {
      role: "assistant",
      content:
        "Hello Alice! I will keep /src/auth/login.ts in mind. Let me inspect the authentication flow and constraints in detail. " +
        "We must preserve backward compatibility with OAuth2 tokens and never log raw secrets. ".repeat(
          10
        ),
    },
    {
      role: "assistant",
      content: "Checking file contents.",
      toolCalls: [{ id: "tc-1", name: "read_file", arguments: { path: "/src/auth/login.ts" } }],
    },
    {
      role: "tool",
      toolCallId: "tc-1",
      content: "export function login() { return true; }\n".repeat(15),
    },
    { role: "user", content: "What is my name and what file are we editing?" },
  ];
}

describe("compaction strategies", () => {
  describe("NoCompactionStrategy", () => {
    it("is a no-op when messages fit within maxContextTokens", async () => {
      const provider = new MockModelProvider();
      const strategy = new NoCompactionStrategy();
      const messages: Message[] = [
        { role: "system", content: "System" },
        { role: "user", content: "Hello" },
      ];
      const expectedTokens = estimateMessagesTokens(messages);

      const result = await strategy.compact(messages, {
        provider,
        maxContextTokens: expectedTokens + 10,
      });

      expect(strategy.name).toBe("none");
      expect(result.compacted).toBe(false);
      expect(result.strategy).toBe("none");
      expect(result.beforeTokens).toBe(expectedTokens);
      expect(result.afterTokens).toBe(expectedTokens);
      expect(result.messages).toEqual(messages);
      expect(result.messages).not.toBe(messages);
      expect(provider.calls).toHaveLength(0);
    });

    it("throws LLMError context_overflow when messages exceed maxContextTokens", async () => {
      const provider = new MockModelProvider();
      const strategy = new NoCompactionStrategy();
      const messages = buildLongConversation();

      await expect(
        strategy.compact(messages, {
          provider,
          maxContextTokens: 20,
        })
      ).rejects.toThrowError(LLMError);

      try {
        await strategy.compact(messages, {
          provider,
          maxContextTokens: 20,
        });
      } catch (err) {
        expect(err).toBeInstanceOf(LLMError);
        const llmErr = err as LLMError;
        expect(llmErr.message).toBe("Input exceeds the maximum length (context overflow)");
        expect(llmErr.code).toBe("context_overflow");
        expect(llmErr.statusCode).toBe(400);
        expect(llmErr.isRetryable).toBe(false);
      }
    });
  });

  describe("NaiveTruncationStrategy", () => {
    it("is a no-op when messages fit within maxContextTokens", async () => {
      const provider = new MockModelProvider();
      const strategy = new NaiveTruncationStrategy();
      const messages: Message[] = [
        { role: "system", content: "System" },
        { role: "user", content: "Hi" },
      ];
      const expectedTokens = estimateMessagesTokens(messages);

      const result = await strategy.compact(messages, {
        provider,
        maxContextTokens: expectedTokens,
      });

      expect(strategy.name).toBe("naive");
      expect(result.compacted).toBe(false);
      expect(result.strategy).toBe("naive");
      expect(result.beforeTokens).toBe(expectedTokens);
      expect(result.afterTokens).toBe(expectedTokens);
      expect(result.messages).toEqual(messages);
    });

    it("keeps all system messages and only the most recent user message on overflow", async () => {
      const provider = new MockModelProvider();
      const strategy = new NaiveTruncationStrategy();
      const messages: Message[] = [
        { role: "system", content: "Primary system prompt." },
        { role: "system", content: "Secondary system instructions." },
        { role: "user", content: "My name is Steve." },
        { role: "assistant", content: "Nice to meet you, Steve! ".repeat(30) },
        { role: "user", content: "What is my name?" },
      ];

      const beforeTokens = estimateMessagesTokens(messages);
      const result = await strategy.compact(messages, {
        provider,
        maxContextTokens: 50,
      });

      expect(result.compacted).toBe(true);
      expect(result.strategy).toBe("naive");
      expect(result.beforeTokens).toBe(beforeTokens);
      expect(result.afterTokens).toBe(estimateMessagesTokens(result.messages));
      expect(result.afterTokens).toBeLessThan(beforeTokens);
      expect(result.messages).toEqual([
        { role: "system", content: "Primary system prompt." },
        { role: "system", content: "Secondary system instructions." },
        { role: "user", content: "What is my name?" },
      ]);
      expect(provider.calls).toHaveLength(0);
    });
  });

  describe("SummarizeCompactionStrategy", () => {
    it("is a no-op when messages fit within maxContextTokens without calling provider", async () => {
      const provider = new MockModelProvider();
      const strategy = new SummarizeCompactionStrategy();
      const messages: Message[] = [
        { role: "system", content: "System" },
        { role: "user", content: "Hello" },
      ];
      const expectedTokens = estimateMessagesTokens(messages);

      const result = await strategy.compact(messages, {
        provider,
        maxContextTokens: expectedTokens + 5,
      });

      expect(strategy.name).toBe("summarize");
      expect(result.compacted).toBe(false);
      expect(result.strategy).toBe("summarize");
      expect(result.beforeTokens).toBe(expectedTokens);
      expect(result.afterTokens).toBe(expectedTokens);
      expect(result.messages).toEqual(messages);
      expect(provider.calls).toHaveLength(0);
    });

    it("summarizes intermediate history and rebuilds system + summary + last user message", async () => {
      const provider = new MockModelProvider([
        {
          content:
            "User is Alice editing /src/auth/login.ts. Constraint: preserve OAuth2 backward compatibility and never log secrets.",
        },
      ]);
      const strategy = new SummarizeCompactionStrategy();
      const messages = buildLongConversation();
      const beforeTokens = estimateMessagesTokens(messages);
      const controller = new AbortController();

      const result = await strategy.compact(messages, {
        provider,
        maxContextTokens: 60,
        model: "gpt-4o-mini",
        signal: controller.signal,
      });

      expect(result.compacted).toBe(true);
      expect(result.strategy).toBe("summarize");
      expect(result.beforeTokens).toBe(beforeTokens);
      expect(result.afterTokens).toBe(estimateMessagesTokens(result.messages));
      expect(result.afterTokens).toBeLessThan(beforeTokens);

      expect(result.messages).toEqual([
        { role: "system", content: "You are a helpful coding assistant." },
        {
          role: "assistant",
          content:
            "[Conversation Summary]\nUser is Alice editing /src/auth/login.ts. Constraint: preserve OAuth2 backward compatibility and never log secrets.",
        },
        { role: "user", content: "What is my name and what file are we editing?" },
      ]);

      expect(provider.calls).toHaveLength(1);
      const call = provider.calls[0]!;
      expect(call.toolNames).toEqual([]);
      expect(call.options?.model).toBe("gpt-4o-mini");
      expect(call.options?.signal).toBe(controller.signal);

      // Verify summarization prompt instructs preserving key facts
      const summarySystemMsg = call.messages.find((m) => m.role === "system");
      expect(summarySystemMsg).toBeDefined();
      expect(summarySystemMsg!.content.toLowerCase()).toMatch(/identity|user/);
      expect(summarySystemMsg!.content.toLowerCase()).toMatch(/decision/);
      expect(summarySystemMsg!.content.toLowerCase()).toMatch(/file path/);
      expect(summarySystemMsg!.content.toLowerCase()).toMatch(/constraint/);

      // Verify intermediate history (including tool messages) was sent to summarizer, excluding system and last user
      const summaryUserMsg = call.messages.find((m) => m.role === "user");
      expect(summaryUserMsg).toBeDefined();
      expect(summaryUserMsg!.content).toContain("Alice");
      expect(summaryUserMsg!.content).toContain("/src/auth/login.ts");
      expect(summaryUserMsg!.content).not.toContain(
        "What is my name and what file are we editing?"
      );
      provider.assertAllConsumed();
    });
  });

  describe("createCompactionStrategy", () => {
    it("creates the matching strategy for each CompactionMode", () => {
      const none = createCompactionStrategy("none");
      const naive = createCompactionStrategy("naive");
      const summarize = createCompactionStrategy("summarize");

      expect(none).toBeInstanceOf(NoCompactionStrategy);
      expect(none.name).toBe("none");

      expect(naive).toBeInstanceOf(NaiveTruncationStrategy);
      expect(naive.name).toBe("naive");

      expect(summarize).toBeInstanceOf(SummarizeCompactionStrategy);
      expect(summarize.name).toBe("summarize");
    });
  });
});
