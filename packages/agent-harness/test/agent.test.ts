import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  MockModelProvider,
  defineTool,
  type AgentEvent,
  type Message,
} from "@self-evolving/core";
import { Agent, HarnessSession } from "../src/agent.js";
import type { CompactionStrategy } from "../src/types.js";

async function collectEvents(iterable: AsyncIterable<AgentEvent>): Promise<AgentEvent[]> {
  const events: AgentEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

describe("Agent", () => {
  it("exports HarnessSession as an alias for Agent and initializes default system prompt", () => {
    expect(HarnessSession).toBe(Agent);

    const provider = new MockModelProvider();
    const agent = new Agent({ provider });

    const history = agent.getHistory();
    expect(history).toEqual([{ role: "system", content: "do good please" }]);

    // Mutating returned history copy must not affect internal history
    (history as Message[]).push({ role: "user", content: "mutated" });
    expect(agent.getHistory()).toEqual([{ role: "system", content: "do good please" }]);
  });

  it("streams plain-text deltas, yields done with usage, and records history", async () => {
    const provider = new MockModelProvider([
      {
        chunks: ["Hello, ", "world!"],
        usage: { inputTokens: 12, outputTokens: 5 },
      },
    ]);

    const agent = new Agent({
      provider,
      systemPrompt: "You are a test assistant.",
      model: "test-model",
    });

    const events = await collectEvents(agent.send("Hi there"));

    expect(events).toEqual([
      { type: "delta", text: "Hello, " },
      { type: "delta", text: "world!" },
      {
        type: "done",
        content: "Hello, world!",
        usage: { inputTokens: 12, outputTokens: 5 },
      },
    ]);

    expect(provider.calls).toHaveLength(1);
    expect(provider.calls[0]?.options?.model).toBe("test-model");
    expect(agent.getHistory()).toEqual([
      { role: "system", content: "You are a test assistant." },
      { role: "user", content: "Hi there" },
      { role: "assistant", content: "Hello, world!" },
    ]);

    provider.assertAllConsumed();
  });

  it("supports multi-turn conversations and runTurn convenience method", async () => {
    const provider = new MockModelProvider([
      { content: "First reply" },
      { content: "Second reply" },
    ]);

    const agent = new Agent({ provider, systemPrompt: "sys" });

    const first = await agent.runTurn("Turn 1");
    const second = await agent.runTurn("Turn 2");

    expect(first).toBe("First reply");
    expect(second).toBe("Second reply");
    expect(agent.getHistory()).toEqual([
      { role: "system", content: "sys" },
      { role: "user", content: "Turn 1" },
      { role: "assistant", content: "First reply" },
      { role: "user", content: "Turn 2" },
      { role: "assistant", content: "Second reply" },
    ]);
  });

  it("executes a tool call and loops back to the provider for final answer", async () => {
    const echoTool = defineTool({
      name: "echo",
      description: "Echoes text",
      schema: z.object({ text: z.string() }),
      execute: async ({ text }) => `echoed:${text}`,
    });

    const provider = new MockModelProvider([
      {
        content: "",
        toolCalls: [{ id: "call-1", name: "echo", arguments: { text: "ping" } }],
      },
      {
        content: "Got echoed:ping",
      },
    ]);

    const agent = new Agent({ provider, tools: [echoTool] });
    const events = await collectEvents(agent.send("Run echo"));

    expect(events).toEqual([
      {
        type: "tool_start",
        call: { id: "call-1", name: "echo", arguments: { text: "ping" } },
      },
      {
        type: "tool_end",
        call: { id: "call-1", name: "echo", arguments: { text: "ping" } },
        result: "echoed:ping",
        isError: false,
      },
      { type: "delta", text: "Got echoed:ping" },
      {
        type: "done",
        content: "Got echoed:ping",
        usage: expect.any(Object),
      },
    ]);

    const history = agent.getHistory();
    expect(history).toEqual([
      { role: "system", content: "do good please" },
      { role: "user", content: "Run echo" },
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call-1", name: "echo", arguments: { text: "ping" } }],
      },
      { role: "tool", toolCallId: "call-1", content: "echoed:ping" },
      { role: "assistant", content: "Got echoed:ping" },
    ]);
  });

  it("runs read-only tool calls concurrently and preserves original call order", async () => {
    let active = 0;
    let maxActive = 0;

    const slowRead = defineTool({
      name: "slow_read",
      description: "Reads with delay",
      capability: "read-only",
      schema: z.object({ id: z.string(), delayMs: z.number() }),
      execute: async ({ id, delayMs }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, delayMs));
        active -= 1;
        return `read:${id}`;
      },
    });

    const provider = new MockModelProvider([
      {
        content: "",
        toolCalls: [
          { id: "r1", name: "slow_read", arguments: { id: "first", delayMs: 40 } },
          { id: "r2", name: "slow_read", arguments: { id: "second", delayMs: 10 } },
          { id: "r3", name: "slow_read", arguments: { id: "third", delayMs: 25 } },
        ],
      },
      { content: "All reads done" },
    ]);

    const agent = new Agent({ provider, tools: [slowRead] });
    const events = await collectEvents(agent.send("Read all"));

    expect(maxActive).toBeGreaterThan(1);

    const toolEnds = events.filter((e) => e.type === "tool_end");
    expect(toolEnds.map((e) => e.call.id)).toEqual(["r1", "r2", "r3"]);
    expect(toolEnds.map((e) => e.result)).toEqual(["read:first", "read:second", "read:third"]);

    const toolMessages = agent.getHistory().filter((m) => m.role === "tool");
    expect(toolMessages.map((m) => m.toolCallId)).toEqual(["r1", "r2", "r3"]);
  });

  it("serializes workspace-write tool calls so they never overlap", async () => {
    let active = 0;
    let maxActive = 0;
    const order: string[] = [];

    const writeTool = defineTool({
      name: "write_file",
      description: "Writes a file",
      capability: "workspace-write",
      schema: z.object({ id: z.string(), delayMs: z.number() }),
      execute: async ({ id, delayMs }) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push(`start:${id}`);
        await new Promise((r) => setTimeout(r, delayMs));
        order.push(`end:${id}`);
        active -= 1;
        return `written:${id}`;
      },
    });

    const provider = new MockModelProvider([
      {
        content: "",
        toolCalls: [
          { id: "w1", name: "write_file", arguments: { id: "1", delayMs: 25 } },
          { id: "w2", name: "write_file", arguments: { id: "2", delayMs: 10 } },
        ],
      },
      { content: "Writes done" },
    ]);

    const agent = new Agent({ provider, tools: [writeTool] });
    const events = await collectEvents(agent.send("Write both"));

    expect(maxActive).toBe(1);
    expect(order).toEqual(["start:1", "end:1", "start:2", "end:2"]);

    const toolEnds = events.filter((e) => e.type === "tool_end");
    expect(toolEnds.map((e) => e.call.id)).toEqual(["w1", "w2"]);
  });

  it("preserves original call order when mixing read-only and workspace-write tools", async () => {
    const readTool = defineTool({
      name: "read_x",
      description: "Read",
      capability: "read-only",
      schema: z.object({ v: z.string() }),
      execute: async ({ v }) => `r:${v}`,
    });
    const writeTool = defineTool({
      name: "write_x",
      description: "Write",
      capability: "workspace-write",
      schema: z.object({ v: z.string() }),
      execute: async ({ v }) => `w:${v}`,
    });

    const provider = new MockModelProvider([
      {
        content: "",
        toolCalls: [
          { id: "c1", name: "read_x", arguments: { v: "1" } },
          { id: "c2", name: "write_x", arguments: { v: "2" } },
          { id: "c3", name: "read_x", arguments: { v: "3" } },
        ],
      },
      { content: "Mixed done" },
    ]);

    const agent = new Agent({ provider, tools: [readTool, writeTool] });
    const events = await collectEvents(agent.send("Mix"));

    const toolStarts = events.filter((e) => e.type === "tool_start");
    const toolEnds = events.filter((e) => e.type === "tool_end");
    expect(toolStarts.map((e) => e.call.id)).toEqual(["c1", "c2", "c3"]);
    expect(toolEnds.map((e) => e.call.id)).toEqual(["c1", "c2", "c3"]);

    const toolMessages = agent.getHistory().filter((m) => m.role === "tool");
    expect(toolMessages.map((m) => m.toolCallId)).toEqual(["c1", "c2", "c3"]);
  });

  it("handles unknown tools and thrown tool errors gracefully with isError: true", async () => {
    const boomTool = defineTool({
      name: "boom",
      description: "Always throws",
      schema: z.object({}),
      execute: async () => {
        throw new Error("disk full");
      },
    });

    const provider = new MockModelProvider([
      {
        content: "",
        toolCalls: [
          { id: "u1", name: "nonexistent", arguments: {} },
          { id: "b1", name: "boom", arguments: {} },
        ],
      },
      { content: "Recovered from errors" },
    ]);

    const agent = new Agent({ provider, tools: [boomTool] });
    const events = await collectEvents(agent.send("Trigger errors"));

    const toolEnds = events.filter((e) => e.type === "tool_end");
    expect(toolEnds).toEqual([
      {
        type: "tool_end",
        call: { id: "u1", name: "nonexistent", arguments: {} },
        result: 'Error: Unknown tool "nonexistent"',
        isError: true,
      },
      {
        type: "tool_end",
        call: { id: "b1", name: "boom", arguments: {} },
        result: 'Error executing tool "boom": disk full',
        isError: true,
      },
    ]);

    const doneEvent = events.find((e) => e.type === "done");
    expect(doneEvent).toMatchObject({ type: "done", content: "Recovered from errors" });
  });

  it("stops with max iterations message when tool loop exceeds maxToolIterations", async () => {
    const noopTool = defineTool({
      name: "noop",
      description: "Noop",
      schema: z.object({}),
      execute: async () => "ok",
    });

    const provider = new MockModelProvider();
    provider.route(
      () => true,
      {
        content: "",
        toolCalls: [{ id: "loop-call", name: "noop", arguments: {} }],
      }
    );

    const agent = new Agent({
      provider,
      tools: [noopTool],
      maxToolIterations: 3,
    });

    const events = await collectEvents(agent.send("Loop forever"));

    expect(provider.calls).toHaveLength(3);
    expect(events[events.length - 1]).toEqual({
      type: "done",
      content: "Stopped: maximum tool-calling iterations reached.",
    });
  });

  it("invokes compaction strategy when configured and yields compaction event when compacted", async () => {
    const compactedMessages: Message[] = [
      { role: "system", content: "sys" },
      { role: "user", content: "compacted summary" },
    ];

    const compaction: CompactionStrategy = {
      name: "test-compact",
      compact: vi.fn(async () => ({
        messages: compactedMessages,
        compacted: true,
        beforeTokens: 500,
        afterTokens: 120,
        strategy: "test-compact",
      })),
    };

    const provider = new MockModelProvider([{ content: "After compaction" }]);

    const agent = new Agent({
      provider,
      systemPrompt: "sys",
      model: "m1",
      maxContextTokens: 400,
      compaction,
    });

    const events = await collectEvents(agent.send("Very long input"));

    expect(compaction.compact).toHaveBeenCalledTimes(1);
    expect(compaction.compact).toHaveBeenCalledWith(
      [
        { role: "system", content: "sys" },
        { role: "user", content: "Very long input" },
      ],
      expect.objectContaining({
        provider,
        maxContextTokens: 400,
        model: "m1",
      })
    );

    expect(events[0]).toEqual({
      type: "compaction",
      beforeTokens: 500,
      afterTokens: 120,
      strategy: "test-compact",
    });

    expect(provider.calls[0]?.messages).toEqual(compactedMessages);
  });

  it("does not yield compaction event when compaction reports compacted: false", async () => {
    const compaction: CompactionStrategy = {
      name: "noop-compact",
      compact: vi.fn(async (messages) => ({
        messages: [...messages],
        compacted: false,
        beforeTokens: 50,
        afterTokens: 50,
        strategy: "noop-compact",
      })),
    };

    const provider = new MockModelProvider([{ content: "Normal reply" }]);
    const agent = new Agent({
      provider,
      maxContextTokens: 1000,
      compaction,
    });

    const events = await collectEvents(agent.send("Short input"));
    expect(events.some((e) => e.type === "compaction")).toBe(false);
  });

  it("aborts an active turn via abort() and external AbortSignal", async () => {
    const provider = new MockModelProvider([
      { chunks: ["partial"], stallAfterChunks: 1 },
      { chunks: ["partial2"], stallAfterChunks: 1 },
    ]);

    const agent = new Agent({ provider });

    // Calling abort() when idle is a safe no-op
    expect(() => agent.abort()).not.toThrow();

    // 1. Abort via agent.abort()
    const received1: AgentEvent[] = [];
    await expect(async () => {
      for await (const event of agent.send("Stall 1")) {
        received1.push(event);
        if (event.type === "delta") {
          agent.abort();
        }
      }
    }).rejects.toThrow();
    expect(received1).toEqual([{ type: "delta", text: "partial" }]);

    // 2. Abort via external AbortSignal
    const controller = new AbortController();
    const received2: AgentEvent[] = [];
    await expect(async () => {
      for await (const event of agent.send("Stall 2", { signal: controller.signal })) {
        received2.push(event);
        if (event.type === "delta") {
          controller.abort();
        }
      }
    }).rejects.toThrow();
    expect(received2).toEqual([{ type: "delta", text: "partial2" }]);
  });
});
