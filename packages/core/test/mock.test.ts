import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { MockModelProvider } from "../src/adapters/mock.js";
import { defineTool } from "../src/tool.js";
import { LLMError, type Message, type ModelEvent, type ToolCall } from "../src/types.js";

const echoTool = defineTool({
  name: "echo",
  description: "Echo input",
  schema: z.object({ text: z.string() }),
  execute: async ({ text }) => text,
});

async function collectEvents(iterable: AsyncIterable<ModelEvent>): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

describe("MockModelProvider", () => {
  it("exposes providerName as 'mock'", () => {
    const provider = new MockModelProvider();
    expect(provider.providerName).toBe("mock");
  });

  it("streams queued responses in FIFO order and defaults usage to estimated tokens", async () => {
    const provider = new MockModelProvider([
      { content: "first response" },
      { chunks: ["sec", "ond", " response"] },
    ]);

    const messages1: Message[] = [{ role: "user", content: "hello world" }];
    const events1 = await collectEvents(provider.stream(messages1, []));

    expect(events1).toHaveLength(2);
    expect(events1[0]).toEqual({ type: "delta", text: "first response" });
    expect(events1[1]).toMatchObject({
      type: "done",
      content: "first response",
      toolCalls: [],
    });
    if (events1[1]?.type === "done") {
      expect(events1[1].usage.inputTokens).toBeGreaterThan(0);
      expect(events1[1].usage.outputTokens).toBeGreaterThan(0);
    }

    const events2 = await collectEvents(provider.stream([{ role: "user", content: "next" }], []));
    expect(events2.slice(0, 3)).toEqual([
      { type: "delta", text: "sec" },
      { type: "delta", text: "ond" },
      { type: "delta", text: " response" },
    ]);
    expect(events2[3]).toMatchObject({
      type: "done",
      content: "second response",
      toolCalls: [],
    });

    expect(() => provider.assertAllConsumed()).not.toThrow();
  });

  it("emits tool_call events and respects explicit usage", async () => {
    const toolCall: ToolCall = {
      id: "call_1",
      name: "echo",
      arguments: { text: "hi" },
    };
    const provider = new MockModelProvider();
    provider.enqueue({
      content: "Calling tool",
      toolCalls: [toolCall],
      usage: { inputTokens: 42, outputTokens: 17 },
    });

    const events = await collectEvents(
      provider.stream([{ role: "user", content: "use echo" }], [echoTool])
    );

    expect(events).toEqual([
      { type: "delta", text: "Calling tool" },
      { type: "tool_call", call: toolCall },
      {
        type: "done",
        content: "Calling tool",
        toolCalls: [toolCall],
        usage: { inputTokens: 42, outputTokens: 17 },
      },
    ]);
  });

  it("complete() consumes stream(), invokes onDelta, and returns CompletionResult", async () => {
    const provider = new MockModelProvider([
      { chunks: ["hel", "lo"], usage: { inputTokens: 10, outputTokens: 5 } },
    ]);
    const deltas: string[] = [];

    const result = await provider.complete(
      [{ role: "user", content: "say hello" }],
      [echoTool],
      { onDelta: (chunk) => deltas.push(chunk) }
    );

    expect(deltas).toEqual(["hel", "lo"]);
    expect(result).toEqual({
      content: "hello",
      toolCalls: [],
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    expect(provider.calls).toHaveLength(1);
  });

  it("checks predicate routes before FIFO queue and supports concurrent order-independent matching", async () => {
    const provider = new MockModelProvider([{ content: "fallback-queue" }]);

    provider.route(
      (req) => req.messages.some((m) => m.content.includes("alpha")),
      { chunks: ["resp-", "alpha"], delayPerChunkMs: 10 },
      { once: true }
    );
    provider.route(
      (req) => req.messages.some((m) => m.content.includes("beta")),
      (req) => ({ content: `resp-beta:${req.tools.length}` }),
      { once: true }
    );

    const [betaRes, alphaRes, fallbackRes] = await Promise.all([
      provider.complete([{ role: "user", content: "task beta" }], [echoTool]),
      provider.complete([{ role: "user", content: "task alpha" }], []),
      provider.complete([{ role: "user", content: "task gamma" }], []),
    ]);

    expect(betaRes.content).toBe("resp-beta:1");
    expect(alphaRes.content).toBe("resp-alpha");
    expect(fallbackRes.content).toBe("fallback-queue");
    expect(() => provider.assertAllConsumed()).not.toThrow();
  });

  it("reuses persistent routes when once is not set, and consumes once routes exactly once", async () => {
    const provider = new MockModelProvider([{ content: "from-queue" }]);
    provider.route(
      (req) => req.messages.some((m) => m.content === "ping"),
      { content: "pong" }
    );
    provider.route(
      (req) => req.messages.some((m) => m.content === "one-shot"),
      { content: "first-only" },
      { once: true }
    );

    const p1 = await provider.complete([{ role: "user", content: "ping" }], []);
    const p2 = await provider.complete([{ role: "user", content: "ping" }], []);
    const o1 = await provider.complete([{ role: "user", content: "one-shot" }], []);
    const o2 = await provider.complete([{ role: "user", content: "one-shot" }], []);

    expect(p1.content).toBe("pong");
    expect(p2.content).toBe("pong");
    expect(o1.content).toBe("first-only");
    expect(o2.content).toBe("from-queue");
    expect(() => provider.assertAllConsumed()).not.toThrow();
  });

  it("records immutable snapshots of messages, tool names, and options in calls", async () => {
    const provider = new MockModelProvider([{ content: "ok" }]);
    const messages: Message[] = [{ role: "user", content: "initial" }];

    await provider.complete(messages, [echoTool], { model: "mock-1", maxTokens: 128 });
    messages.push({ role: "assistant", content: "mutated later" });
    messages[0]!.content = "mutated content";

    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]?.messages).toEqual([{ role: "user", content: "initial" }]);
    expect(provider.calls[0]?.toolNames).toEqual(["echo"]);
    expect(provider.calls[0]?.options).toMatchObject({ model: "mock-1", maxTokens: 128 });
  });

  it("assertAllConsumed() throws an informative error when queued or once routes remain", () => {
    const provider = new MockModelProvider([{ content: "unused-1" }, { content: "unused-2" }]);
    provider.route(() => true, { content: "unused-once" }, { once: true });
    provider.route(() => false, { content: "persistent-route" });

    expect(() => provider.assertAllConsumed()).toThrow(/2 queued.*1 once/i);
  });

  it("throws configured error from MockResponseSpec (e.g. LLMError)", async () => {
    const provider = new MockModelProvider([
      { error: new LLMError("Too many requests", "rate_limit", { statusCode: 429, retryAfterMs: 500 }) },
    ]);

    await expect(
      provider.complete([{ role: "user", content: "hi" }], [])
    ).rejects.toThrowError(LLMError);
  });

  it("throws when no matching route or queued response exists", async () => {
    const provider = new MockModelProvider();
    await expect(
      provider.complete([{ role: "user", content: "hi" }], [])
    ).rejects.toThrow(/no matching route or queued response/i);
  });

  it("supports stallAfterChunks and unblocks with abort error when signal aborts", async () => {
    const provider = new MockModelProvider([
      { chunks: ["a", "b", "c"], stallAfterChunks: 1 },
    ]);
    const controller = new AbortController();
    const received: string[] = [];

    const run = (async () => {
      for await (const event of provider.stream([{ role: "user", content: "stall" }], [], {
        signal: controller.signal,
      })) {
        if (event.type === "delta") {
          received.push(event.text);
          controller.abort(new Error("cancelled by test"));
        }
      }
    })();

    await expect(run).rejects.toThrow(/cancelled by test|aborted/i);
    expect(received).toEqual(["a"]);
  });

  it("supports delayPerChunkMs and aborts cleanly during chunk delay", async () => {
    vi.useFakeTimers();
    try {
      const provider = new MockModelProvider([
        { chunks: ["one", "two"], delayPerChunkMs: 100 },
      ]);
      const controller = new AbortController();

      const promise = collectEvents(
        provider.stream([{ role: "user", content: "slow" }], [], { signal: controller.signal })
      );

      await vi.advanceTimersByTimeAsync(50);
      controller.abort(new Error("aborted mid-delay"));

      await expect(promise).rejects.toThrow(/aborted/i);
    } finally {
      vi.useRealTimers();
    }
  });
});
