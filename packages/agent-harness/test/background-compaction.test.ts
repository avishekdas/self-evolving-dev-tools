import { describe, expect, it } from "vitest";
import {
  MockModelProvider,
  estimateMessagesTokens,
  type CompletionOptions,
  type CompletionResult,
  type Message,
  type ModelProvider,
  type StreamChunk,
  type AnyToolDefinition,
} from "@self-evolving/core";
import {
  BackgroundCompactionManager,
  findSafeCompactionBoundary,
} from "../src/hardening/background-compaction.js";

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeConversation(): Message[] {
  return [
    { role: "system", content: "You are a helpful coding assistant." },
    { role: "user", content: "Investigate /src/auth/login.ts and fix token refresh." },
    {
      role: "assistant",
      content: "Reading /src/auth/login.ts now.",
      toolCalls: [{ id: "tc-1", name: "read_file", arguments: { path: "/src/auth/login.ts" } }],
    },
    {
      role: "tool",
      toolCallId: "tc-1",
      content: "export function refreshToken() { return 'old'; }\n".repeat(12),
    },
    {
      role: "assistant",
      content: "I found the bug in refreshToken(). " + "Details about OAuth2 flow. ".repeat(10),
    },
    { role: "user", content: "Great, please summarize the next steps." },
  ];
}

describe("findSafeCompactionBoundary", () => {
  it("never splits an assistant(toolCalls) message from its tool result messages", () => {
    const messages: Message[] = [
      { role: "system", content: "System prompt" },
      { role: "user", content: "First user turn" },
      {
        role: "assistant",
        content: "Calling two tools",
        toolCalls: [
          { id: "tc-1", name: "read_file", arguments: { path: "a.ts" } },
          { id: "tc-2", name: "read_file", arguments: { path: "b.ts" } },
        ],
      },
      { role: "tool", toolCallId: "tc-1", content: "contents of a.ts" },
      { role: "tool", toolCallId: "tc-2", content: "contents of b.ts" },
    ];

    // Keeping 1 recent group must keep the entire [assistant(toolCalls), tool, tool] group intact
    const boundary = findSafeCompactionBoundary(messages, 1);

    expect(boundary.cutIndex).toBe(2);
    expect(boundary.systemMessages).toEqual([{ role: "system", content: "System prompt" }]);
    expect(boundary.toSummarize).toEqual([{ role: "user", content: "First user turn" }]);
    expect(boundary.keptMessages).toHaveLength(3);
    expect(boundary.keptMessages[0]?.role).toBe("assistant");
    expect(boundary.keptMessages[0]?.toolCalls).toHaveLength(2);
    expect(boundary.keptMessages[1]?.role).toBe("tool");
    expect(boundary.keptMessages[2]?.role).toBe("tool");
  });

  it("compacts an entire tool-call group together when a subsequent user turn is kept", () => {
    const messages: Message[] = [
      { role: "system", content: "System prompt" },
      { role: "user", content: "First user turn" },
      {
        role: "assistant",
        content: "Calling tool",
        toolCalls: [{ id: "tc-1", name: "read_file", arguments: { path: "a.ts" } }],
      },
      { role: "tool", toolCallId: "tc-1", content: "contents of a.ts" },
      { role: "user", content: "Second user turn" },
    ];

    const boundary = findSafeCompactionBoundary(messages, 1);

    expect(boundary.cutIndex).toBe(4);
    expect(boundary.toSummarize.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(boundary.keptMessages).toEqual([{ role: "user", content: "Second user turn" }]);
    expect(boundary.keptMessages[0]?.role).not.toBe("tool");
  });
});

describe("BackgroundCompactionManager", () => {
  it("triggers background compaction at soft watermark (75%) without blocking and applies swap on next turn while preserving new turns", async () => {
    const deferred = createDeferred<CompletionResult>();
    let capturedSignal: AbortSignal | undefined;

    const provider: ModelProvider = {
      name: "deferred-mock",
      async complete(
        _messages: readonly Message[],
        _tools?: readonly AnyToolDefinition[],
        options?: CompletionOptions
      ): Promise<CompletionResult> {
        capturedSignal = options?.signal;
        return deferred.promise;
      },
      async *stream(): AsyncIterable<StreamChunk> {
        yield { type: "done", content: "" };
      },
    };

    const manager = new BackgroundCompactionManager({
      softWatermark: 0.75,
      hardWatermark: 0.92,
      keepRecentGroups: 1,
    });

    const initialMessages = makeConversation();
    const initialTokens = estimateMessagesTokens(initialMessages);
    // Set maxContextTokens so utilization is ~80% (>= 0.75, < 0.92)
    const maxContextTokens = Math.ceil(initialTokens / 0.8);

    const scheduled = manager.maybeScheduleBackground(initialMessages, {
      provider,
      maxContextTokens,
    });

    expect(scheduled).toBe(true);
    expect(manager.hasInFlight).toBe(true);
    expect(capturedSignal).toBeDefined();
    expect(capturedSignal?.aborted).toBe(false);
    expect(manager.currentEpoch).toBe(0);

    // Single-flight: scheduling again while in-flight is a no-op
    expect(
      manager.maybeScheduleBackground(initialMessages, { provider, maxContextTokens })
    ).toBe(false);

    // Resolve background summarization
    deferred.resolve({
      content: "Summary: Investigating /src/auth/login.ts OAuth2 refreshToken bug.",
      toolCalls: [],
      usage: { inputTokens: 100, outputTokens: 20 },
    });
    await manager.waitForInFlight();

    expect(manager.hasInFlight).toBe(false);
    expect(manager.hasPendingSwap).toBe(true);

    // Simulate a new turn appended while background compaction was running
    const updatedMessages: Message[] = [
      ...initialMessages,
      { role: "assistant", content: "Next step: patch refreshToken and add unit tests." },
      { role: "user", content: "Proceed with patching it." },
    ];

    const swapResult = manager.applyPendingSwap(updatedMessages);

    expect(swapResult.applied).toBe(true);
    expect(manager.currentEpoch).toBe(1);
    expect(manager.hasPendingSwap).toBe(false);

    // System message preserved, summary inserted, kept tail + newly appended turns preserved
    expect(swapResult.messages[0]).toEqual(initialMessages[0]);
    expect(swapResult.messages[1]?.role).toBe("assistant");
    expect(swapResult.messages[1]?.content).toContain("refreshToken bug");
    expect(swapResult.messages.slice(-3)).toEqual([
      initialMessages[initialMessages.length - 1],
      { role: "assistant", content: "Next step: patch refreshToken and add unit tests." },
      { role: "user", content: "Proceed with patching it." },
    ]);
    expect(swapResult.afterTokens).toBeLessThan(swapResult.beforeTokens!);
  });

  it("aborts in-flight background compaction on hard watermark (92%) and rejects late-resolving swap via CAS epoch check", async () => {
    const bgDeferred = createDeferred<CompletionResult>();
    const bgSignals: AbortSignal[] = [];
    let callCount = 0;

    const provider: ModelProvider = {
      name: "race-mock",
      async complete(
        _messages: readonly Message[],
        _tools?: readonly AnyToolDefinition[],
        options?: CompletionOptions
      ): Promise<CompletionResult> {
        callCount++;
        if (callCount === 1) {
          if (options?.signal) bgSignals.push(options.signal);
          // Deliberately ignore AbortSignal to simulate a late-resolving background call
          return bgDeferred.promise;
        }
        return {
          content: "Hard compaction authoritative summary.",
          toolCalls: [],
          usage: { inputTokens: 50, outputTokens: 10 },
        };
      },
      async *stream(): AsyncIterable<StreamChunk> {
        yield { type: "done", content: "" };
      },
    };

    const manager = new BackgroundCompactionManager({
      softWatermark: 0.75,
      hardWatermark: 0.92,
    });

    const messages = makeConversation();

    // Schedule background compaction using inputTokens at 80%
    const scheduled = manager.maybeScheduleBackground(messages, {
      provider,
      maxContextTokens: 1000,
      inputTokens: 800,
    });
    expect(scheduled).toBe(true);
    expect(manager.currentEpoch).toBe(0);

    // Hard watermark hit (95%) while background compaction is still in-flight
    const hardResult = await manager.runHardCompaction(messages, {
      provider,
      maxContextTokens: 1000,
      inputTokens: 950,
    });

    expect(hardResult.compacted).toBe(true);
    expect(hardResult.strategy).toBe("hard-background");
    expect(bgSignals[0]?.aborted).toBe(true);
    expect(manager.currentEpoch).toBe(1);

    // Even if the aborted background call resolves late, CAS rejects it
    bgDeferred.resolve({
      content: "Stale background summary that must be discarded.",
      toolCalls: [],
      usage: { inputTokens: 50, outputTokens: 10 },
    });
    await Promise.resolve();
    await Promise.resolve();

    const swapResult = manager.applyPendingSwap(hardResult.messages);
    expect(swapResult.applied).toBe(false);
    expect(swapResult.messages).toEqual(hardResult.messages);
    expect(manager.currentEpoch).toBe(1);
  });

  it("discards an already-completed pending swap if hard compaction increments historyEpoch first", async () => {
    const provider = new MockModelProvider([
      { content: "Background summary (epoch 0)" },
      { content: "Hard compaction summary (epoch 1)" },
    ]);

    const manager = new BackgroundCompactionManager();
    const messages = makeConversation();

    const scheduled = manager.maybeScheduleBackground(messages, {
      provider,
      maxContextTokens: 1000,
      inputTokens: 800,
    });
    expect(scheduled).toBe(true);
    await manager.waitForInFlight();
    expect(manager.hasPendingSwap).toBe(true);

    // Hard compaction runs before applyPendingSwap is called
    const hardResult = await manager.runHardCompaction(messages, {
      provider,
      maxContextTokens: 1000,
      inputTokens: 960,
    });
    expect(hardResult.compacted).toBe(true);
    expect(manager.currentEpoch).toBe(1);
    expect(manager.hasPendingSwap).toBe(false);

    const swap = manager.applyPendingSwap(hardResult.messages);
    expect(swap.applied).toBe(false);
  });

  it("aborts in-flight background summarization cleanly via AbortSignal on shutdown()", async () => {
    let observedSignal: AbortSignal | undefined;
    const neverEnding = new Promise<CompletionResult>((_resolve, reject) => {
      // Will reject once aborted
      setTimeout(() => {
        if (observedSignal?.aborted) {
          reject(new Error("Aborted"));
        }
      }, 20);
    });

    const provider: ModelProvider = {
      name: "abort-check-mock",
      async complete(
        _messages: readonly Message[],
        _tools?: readonly AnyToolDefinition[],
        options?: CompletionOptions
      ): Promise<CompletionResult> {
        observedSignal = options?.signal;
        return new Promise<CompletionResult>((resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
          void neverEnding.then(resolve, reject);
        });
      },
      async *stream(): AsyncIterable<StreamChunk> {
        yield { type: "done", content: "" };
      },
    };

    const manager = new BackgroundCompactionManager();
    const messages = makeConversation();

    const scheduled = manager.maybeScheduleBackground(messages, {
      provider,
      maxContextTokens: 1000,
      inputTokens: 800,
    });
    expect(scheduled).toBe(true);
    expect(observedSignal?.aborted).toBe(false);

    manager.shutdown();

    expect(observedSignal?.aborted).toBe(true);
    expect(manager.hasInFlight).toBe(false);
    expect(manager.hasPendingSwap).toBe(false);
    await expect(manager.waitForInFlight()).resolves.toBeUndefined();
  });
});
