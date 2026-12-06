import { describe, expect, it } from "vitest";
import { MockModelProvider } from "@self-evolving/core";
import type {
  FilePickerRpcRequest,
  UiEvent,
  VibeServerMessage,
} from "@self-evolving/vibe-os-shared";
import { VibeSessionManager, VibeWindowActor } from "../src/vibe-session.js";

function makeUiEvent(overrides: Partial<UiEvent> = {}): UiEvent {
  return {
    windowId: "win-1",
    eventType: "click",
    targetId: "btn-1",
    baseDomVersion: 1,
    formState: {},
    ...overrides,
  };
}

describe("VibeWindowActor", () => {
  it("initializes window with domVersion = 1, emits window_busy and window_init", async () => {
    const provider = new MockModelProvider([
      { content: "```html\n<div id=\"root\"><span id=\"val\">0</span></div>\n```" },
    ]);
    const messages: VibeServerMessage[] = [];

    const actor = new VibeWindowActor({
      windowId: "win-1",
      appName: "Counter",
      provider,
      emit: (msg) => messages.push(msg),
    });

    await actor.open();

    expect(actor.getState()).toMatchObject({
      windowId: "win-1",
      appName: "Counter",
      domVersion: 1,
      busy: false,
      closed: false,
      pendingRpcCount: 0,
    });

    expect(messages).toEqual([
      { type: "window_busy", windowId: "win-1", busy: true },
      {
        type: "window_init",
        windowId: "win-1",
        appName: "Counter",
        html: '<div id="root"><span id="val">0</span></div>',
        domVersion: 1,
      },
      { type: "window_busy", windowId: "win-1", busy: false },
    ]);
    provider.assertAllConsumed();
  });

  it("increments domVersion monotonically on diffs and drops stale baseDomVersion events", async () => {
    const provider = new MockModelProvider([
      { content: '<div id="root"><span id="val">0</span></div>' },
      { content: '<replace id="val">1</replace>' },
      { content: '<replace id="val">2</replace>' },
    ]);
    const messages: VibeServerMessage[] = [];

    const actor = new VibeWindowActor({
      windowId: "win-1",
      appName: "Counter",
      provider,
      emit: (msg) => messages.push(msg),
    });

    await actor.open();
    await actor.handleUiEvent(makeUiEvent({ baseDomVersion: 1, targetId: "inc" }));
    expect(actor.getState().domVersion).toBe(2);

    // Stale event with baseDomVersion = 1 should be dropped without calling provider
    await actor.handleUiEvent(makeUiEvent({ baseDomVersion: 1, targetId: "inc" }));
    expect(actor.getState().domVersion).toBe(2);
    expect(provider.calls).toHaveLength(2);

    // Fresh event with baseDomVersion = 2 should proceed
    await actor.handleUiEvent(makeUiEvent({ baseDomVersion: 2, targetId: "inc" }));
    expect(actor.getState().domVersion).toBe(3);

    const diffs = messages.filter((m) => m.type === "window_diff");
    expect(diffs).toEqual([
      {
        type: "window_diff",
        windowId: "win-1",
        targetDomVersion: 2,
        ops: [{ op: "replace", targetId: "val", html: "1" }],
      },
      {
        type: "window_diff",
        windowId: "win-1",
        targetDomVersion: 3,
        ops: [{ op: "replace", targetId: "val", html: "2" }],
      },
    ]);
    provider.assertAllConsumed();
  });

  it("enforces single-concurrency per window without overlapping LLM turns", async () => {
    let activeCalls = 0;
    let maxConcurrentCalls = 0;

    const provider = new MockModelProvider();
    provider.enqueue({ content: '<div id="root">v1</div>' });
    provider.enqueue(async () => {
      activeCalls++;
      maxConcurrentCalls = Math.max(maxConcurrentCalls, activeCalls);
      await new Promise((r) => setTimeout(r, 30));
      activeCalls--;
      return { content: '<replace id="root">v2</replace>' };
    });

    const messages: VibeServerMessage[] = [];
    const actor = new VibeWindowActor({
      windowId: "win-1",
      appName: "Counter",
      provider,
      emit: (msg) => messages.push(msg),
    });

    await actor.open();

    // Fire two events concurrently with baseDomVersion = 1
    const p1 = actor.handleUiEvent(makeUiEvent({ baseDomVersion: 1, targetId: "btn-a" }));
    const p2 = actor.handleUiEvent(makeUiEvent({ baseDomVersion: 1, targetId: "btn-b" }));
    await Promise.all([p1, p2]);

    // First turn bumped domVersion to 2, so second event became stale and was dropped
    // without emitting a spurious second window_busy cycle
    expect(maxConcurrentCalls).toBe(1);
    expect(provider.calls).toHaveLength(2);
    expect(actor.getState().domVersion).toBe(2);
    expect(actor.getState().busy).toBe(false);
    const busyEvents = messages.filter((m) => m.type === "window_busy");
    // 2 for open() + 2 for first handleUiEvent() = 4 total
    expect(busyEvents).toHaveLength(4);
    provider.assertAllConsumed();
  });

  it("supports open_file tool-wait RPC and resumes LLM turn with file content", async () => {
    const provider = new MockModelProvider([
      { content: '<div id="editor"><textarea id="doc"></textarea></div>' },
      {
        content: "",
        toolCalls: [
          {
            id: "tc-open-1",
            name: "open_file",
            arguments: { prompt: "Select a note", suggestedFilename: "notes.txt" },
          },
        ],
      },
      { content: '<set-attr id="doc" name="value" value="Hello from disk" />' },
    ]);

    const messages: VibeServerMessage[] = [];
    let capturedRpc: FilePickerRpcRequest | undefined;

    const actor = new VibeWindowActor({
      windowId: "win-1",
      appName: "Notes",
      provider,
      filePickerTimeoutMs: 2_000,
      emit: (msg) => {
        messages.push(msg);
        if (msg.type === "file_picker_request") {
          capturedRpc = msg.rpc;
          queueMicrotask(() => {
            actor.resolveFilePickerRpc({
              rpcId: msg.rpc.rpcId,
              windowId: "win-1",
              status: "ok",
              filename: "notes.txt",
              content: "Hello from disk",
            });
          });
        }
      },
    });

    await actor.open();
    await actor.handleUiEvent(makeUiEvent({ baseDomVersion: 1, targetId: "btn-open" }));

    expect(capturedRpc).toMatchObject({
      windowId: "win-1",
      toolCallId: "tc-open-1",
      kind: "open_file",
      prompt: "Select a note",
      suggestedFilename: "notes.txt",
    });

    // Verify tool message sent back to LLM contained the file content
    const thirdCallMessages = provider.calls[2]?.messages ?? [];
    const toolMsg = thirdCallMessages.find((m) => m.role === "tool" && m.toolCallId === "tc-open-1");
    expect(toolMsg?.content).toContain("Hello from disk");
    expect(toolMsg?.content).toContain("notes.txt");

    expect(actor.getState().domVersion).toBe(2);
    expect(actor.getState().pendingRpcCount).toBe(0);
    provider.assertAllConsumed();
  });

  it("handles explicit user cancel on file picker cleanly", async () => {
    const provider = new MockModelProvider([
      { content: '<div id="editor"><span id="status">Idle</span></div>' },
      {
        content: "",
        toolCalls: [
          {
            id: "tc-save-1",
            name: "save_file",
            arguments: { suggestedFilename: "draft.md", content: "# Draft" },
          },
        ],
      },
      { content: '<replace id="status">Save cancelled</replace>' },
    ]);

    const actor = new VibeWindowActor({
      windowId: "win-1",
      appName: "Notes",
      provider,
      filePickerTimeoutMs: 2_000,
      emit: (msg) => {
        if (msg.type === "file_picker_request") {
          queueMicrotask(() => {
            actor.resolveFilePickerRpc({
              rpcId: msg.rpc.rpcId,
              windowId: "win-1",
              status: "cancelled",
            });
          });
        }
      },
    });

    await actor.open();
    await actor.handleUiEvent(makeUiEvent({ baseDomVersion: 1, targetId: "btn-save" }));

    const thirdCallMessages = provider.calls[2]?.messages ?? [];
    const toolMsg = thirdCallMessages.find((m) => m.role === "tool" && m.toolCallId === "tc-save-1");
    expect(toolMsg?.content).toBe("User cancelled file picker");
    expect(actor.getState().domVersion).toBe(2);
    expect(actor.getState().busy).toBe(false);
    provider.assertAllConsumed();
  });

  it("serializes two file picker tool calls in a single turn", async () => {
    const provider = new MockModelProvider([
      { content: '<div id="app">Ready</div>' },
      {
        content: "",
        toolCalls: [
          { id: "tc-1", name: "open_file", arguments: { prompt: "First file" } },
          { id: "tc-2", name: "save_file", arguments: { suggestedFilename: "out.txt", content: "hi" } },
        ],
      },
      { content: '<replace id="app">Both done</replace>' },
    ]);

    const emittedRpcs: FilePickerRpcRequest[] = [];
    let firstResolved = false;

    const actor = new VibeWindowActor({
      windowId: "win-1",
      appName: "Converter",
      provider,
      filePickerTimeoutMs: 2_000,
      emit: (msg) => {
        if (msg.type === "file_picker_request") {
          emittedRpcs.push(msg.rpc);
          if (msg.rpc.toolCallId === "tc-1") {
            // Second RPC must NOT have been emitted yet
            expect(emittedRpcs).toHaveLength(1);
            setTimeout(() => {
              firstResolved = true;
              actor.resolveFilePickerRpc({
                rpcId: msg.rpc.rpcId,
                windowId: "win-1",
                status: "ok",
                filename: "in.txt",
                content: "raw",
              });
            }, 20);
          } else if (msg.rpc.toolCallId === "tc-2") {
            expect(firstResolved).toBe(true);
            queueMicrotask(() => {
              actor.resolveFilePickerRpc({
                rpcId: msg.rpc.rpcId,
                windowId: "win-1",
                status: "ok",
                filename: "out.txt",
              });
            });
          }
        }
      },
    });

    await actor.open();
    await actor.handleUiEvent(makeUiEvent({ baseDomVersion: 1, targetId: "btn-convert" }));

    expect(emittedRpcs.map((r) => r.toolCallId)).toEqual(["tc-1", "tc-2"]);
    expect(actor.getState().domVersion).toBe(2);
    provider.assertAllConsumed();
  });

  it("enforces dedicated interactive timeout on pending file picker RPC", async () => {
    const provider = new MockModelProvider([
      { content: '<div id="app">Ready</div>' },
      {
        content: "",
        toolCalls: [
          { id: "tc-timeout", name: "open_file", arguments: { prompt: "Pick a file" } },
        ],
      },
    ]);

    const messages: VibeServerMessage[] = [];
    const actor = new VibeWindowActor({
      windowId: "win-1",
      appName: "Notes",
      provider,
      filePickerTimeoutMs: 50,
      emit: (msg) => messages.push(msg),
    });

    await actor.open();
    await actor.handleUiEvent(makeUiEvent({ baseDomVersion: 1, targetId: "btn-open" }));

    const errors = messages.filter((m) => m.type === "window_error");
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toMatch(/timed out/i);
    expect(actor.getState().pendingRpcCount).toBe(0);
    expect(actor.getState().busy).toBe(false);
  });

  it("immediately aborts pending RPCs and clears timers on close() with zero leaked promises", async () => {
    const provider = new MockModelProvider([
      { content: '<div id="app">Ready</div>' },
      {
        content: "",
        toolCalls: [
          { id: "tc-abort", name: "open_file", arguments: { prompt: "Pick a file" } },
        ],
      },
    ]);

    let rpcEmitted = false;
    const actor = new VibeWindowActor({
      windowId: "win-1",
      appName: "Notes",
      provider,
      filePickerTimeoutMs: 60_000,
      emit: (msg) => {
        if (msg.type === "file_picker_request") {
          rpcEmitted = true;
          // Close the window immediately while RPC is pending
          actor.close();
        }
      },
    });

    await actor.open();
    const start = Date.now();
    await actor.handleUiEvent(makeUiEvent({ baseDomVersion: 1, targetId: "btn-open" }));
    const elapsed = Date.now() - start;

    expect(rpcEmitted).toBe(true);
    expect(elapsed).toBeLessThan(500);
    expect(actor.getState().closed).toBe(true);
    expect(actor.getState().pendingRpcCount).toBe(0);
    expect(actor.getState().busy).toBe(false);
  });
});

describe("VibeSessionManager", () => {
  it("manages multiple isolated windows, routes events/RPCs, and closes all cleanly", async () => {
    const provider = new MockModelProvider([
      { content: '<div id="a">App A</div>' },
      { content: '<div id="b">App B</div>' },
      { content: '<replace id="a">App A updated</replace>' },
    ]);

    const messages: VibeServerMessage[] = [];
    const manager = new VibeSessionManager({
      provider,
      emit: (msg) => messages.push(msg),
    });

    await manager.openWindow({ windowId: "win-a", appName: "App A" });
    await manager.openWindow({ windowId: "win-b", appName: "App B" });

    expect(manager.getWindowState("win-a")?.domVersion).toBe(1);
    expect(manager.getWindowState("win-b")?.domVersion).toBe(1);

    await manager.handleUiEvent(
      makeUiEvent({ windowId: "win-a", baseDomVersion: 1, targetId: "a" })
    );
    expect(manager.getWindowState("win-a")?.domVersion).toBe(2);
    expect(manager.getWindowState("win-b")?.domVersion).toBe(1);

    manager.closeWindow("win-a");
    expect(manager.getWindowState("win-a")).toBeUndefined();
    expect(manager.getWindowState("win-b")?.closed).toBe(false);

    manager.closeAll();
    expect(manager.getWindowState("win-b")).toBeUndefined();
    provider.assertAllConsumed();
  });
});
