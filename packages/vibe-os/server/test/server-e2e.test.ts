import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { MockModelProvider } from "@self-evolving/core";
import type { VibeServerMessage } from "@self-evolving/vibe-os-shared";
import { VibeOsServer } from "../src/index.js";

function waitForMsg(
  messages: VibeServerMessage[],
  ws: WebSocket,
  predicate: (m: VibeServerMessage) => boolean,
  timeoutMs = 3000
): Promise<VibeServerMessage> {
  const existing = messages.find(predicate);
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMsg);
      reject(new Error("Timed out waiting for VibeServerMessage"));
    }, timeoutMs);
    const onMsg = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(String(raw)) as VibeServerMessage;
      if (predicate(parsed)) {
        clearTimeout(timer);
        ws.off("message", onMsg);
        resolve(parsed);
      }
    };
    ws.on("message", onMsg);
  });
}

describe("M5.4 VibeOsServer end-to-end integration", () => {
  const servers: VibeOsServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it("runs Calculator (4 + 8 = 12), Infinite App Catalog (Cat Pilot), and cross-app todo.md save/open RPC", async () => {
    const mock = new MockModelProvider();

    // 1. Calculator open_window
    mock.route(
      ({ messages }) => messages.some((m) => m.content.includes("Calculator")) && messages.length <= 2,
      {
        content: `<div id="calc"><div id="display">0</div><button id="btn-eq">=</button></div>`,
      }
    );
    // 2. Calculator ui_event (4 + 8 = 12)
    mock.route(
      ({ messages }) => messages.some((m) => m.content.includes("btn-eq")),
      {
        content: `<replace id="display">12</replace>`,
      }
    );
    // 3. Catalog search ("copilot ultimate for cats" -> Cat Pilot)
    mock.route(
      ({ messages }) => messages.some((m) => m.content.includes("copilot ultimate for cats")),
      {
        content: JSON.stringify([
          { id: "cat-pilot", name: "Cat Pilot", icon: "🐱", description: "Copilot Ultimate for Cats" },
          { id: "purr-ide", name: "Purr IDE", icon: "🐾", description: "Code editor for feline developers" },
          { id: "laser-ops", name: "Laser Ops", icon: "🔴", description: "Red dot trajectory planner" },
        ]),
      }
    );
    // 4. Notepad open_window
    mock.route(
      ({ messages }) => messages.some((m) => m.content.includes("Notepad")) && messages.length <= 2,
      {
        content: `<div id="notepad"><textarea id="editor"></textarea><button id="btn-save">Save</button></div>`,
      }
    );
    // 5. Notepad save click -> save_file RPC -> diff confirmation
    mock.route(
      ({ messages }) => messages.some((m) => m.content.includes("btn-save")) && !messages.some((m) => m.role === "tool"),
      {
        toolCalls: [
          {
            id: "tc-save",
            name: "save_file",
            arguments: { suggestedFilename: "todo.md", content: "- Buy catnip\n- Ship Vibe OS" },
          },
        ],
      }
    );
    mock.route(
      ({ messages }) => messages.some((m) => m.content.includes("btn-save")) && messages.some((m) => m.role === "tool"),
      {
        content: `<replace id="status">Saved todo.md</replace>`,
      }
    );
    // 6. To-Do Pro open_window
    mock.route(
      ({ messages }) => messages.some((m) => m.content.includes("To-Do Pro")) && messages.length <= 2,
      {
        content: `<div id="todo"><button id="btn-open">Open</button><ul id="items"></ul></div>`,
      }
    );
    // 7. To-Do Pro open click -> open_file RPC -> renders items from todo.md
    mock.route(
      ({ messages }) => messages.some((m) => m.content.includes("btn-open")) && !messages.some((m) => m.role === "tool"),
      {
        toolCalls: [
          {
            id: "tc-open",
            name: "open_file",
            arguments: { suggestedFilename: "todo.md" },
          },
        ],
      }
    );
    mock.route(
      ({ messages }) => messages.some((m) => m.content.includes("btn-open")) && messages.some((m) => m.role === "tool"),
      {
        content: `<replace id="items"><li>Buy catnip</li><li>Ship Vibe OS</li></replace>`,
      }
    );

    const server = new VibeOsServer({ provider: mock });
    servers.push(server);
    const { wsUrl } = await server.listen(0, "127.0.0.1");

    const ws = new WebSocket(wsUrl);
    const msgs: VibeServerMessage[] = [];
    ws.on("message", (raw) => msgs.push(JSON.parse(String(raw)) as VibeServerMessage));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    // Calculator flow
    ws.send(JSON.stringify({ type: "open_window", windowId: "win-calc", appName: "Calculator" }));
    const calcInit = await waitForMsg(
      msgs,
      ws,
      (m) => m.type === "window_init" && m.windowId === "win-calc"
    );
    expect(calcInit.type === "window_init" && calcInit.domVersion).toBe(1);

    ws.send(
      JSON.stringify({
        type: "ui_event",
        event: {
          windowId: "win-calc",
          eventType: "click",
          targetId: "btn-eq",
          baseDomVersion: 1,
          formState: { expression: "4 + 8" },
        },
      })
    );
    const calcDiff = await waitForMsg(
      msgs,
      ws,
      (m) => m.type === "window_diff" && m.windowId === "win-calc"
    );
    expect(calcDiff.type === "window_diff" && calcDiff.ops).toEqual([
      { op: "replace", targetId: "display", html: "12" },
    ]);

    // Catalog search flow
    ws.send(
      JSON.stringify({
        type: "catalog_search",
        requestId: "req-cat",
        query: "copilot ultimate for cats",
      })
    );
    const catRes = await waitForMsg(
      msgs,
      ws,
      (m) => m.type === "catalog_results" && m.requestId === "req-cat"
    );
    expect(catRes.type === "catalog_results" && catRes.apps[0]?.name).toBe("Cat Pilot");

    // Cross-app Notepad -> save todo.md -> To-Do Pro -> open todo.md
    const sharedFiles = new Map<string, string>();
    ws.send(JSON.stringify({ type: "open_window", windowId: "win-np", appName: "Notepad" }));
    await waitForMsg(msgs, ws, (m) => m.type === "window_init" && m.windowId === "win-np");

    ws.send(
      JSON.stringify({
        type: "ui_event",
        event: {
          windowId: "win-np",
          eventType: "click",
          targetId: "btn-save",
          baseDomVersion: 1,
          formState: { editor: "- Buy catnip\n- Ship Vibe OS" },
        },
      })
    );
    const saveRpc = await waitForMsg(
      msgs,
      ws,
      (m) => m.type === "file_picker_request" && m.rpc.windowId === "win-np"
    );
    expect(saveRpc.type).toBe("file_picker_request");
    if (saveRpc.type === "file_picker_request") {
      sharedFiles.set(saveRpc.rpc.suggestedFilename ?? "todo.md", saveRpc.rpc.content ?? "");
      ws.send(
        JSON.stringify({
          type: "file_picker_response",
          response: {
            rpcId: saveRpc.rpc.rpcId,
            windowId: "win-np",
            status: "ok",
            filename: "todo.md",
          },
        })
      );
    }
    await waitForMsg(msgs, ws, (m) => m.type === "window_diff" && m.windowId === "win-np");

    ws.send(JSON.stringify({ type: "open_window", windowId: "win-todo", appName: "To-Do Pro" }));
    await waitForMsg(msgs, ws, (m) => m.type === "window_init" && m.windowId === "win-todo");
    ws.send(
      JSON.stringify({
        type: "ui_event",
        event: {
          windowId: "win-todo",
          eventType: "click",
          targetId: "btn-open",
          baseDomVersion: 1,
          formState: {},
        },
      })
    );
    const openRpc = await waitForMsg(
      msgs,
      ws,
      (m) => m.type === "file_picker_request" && m.rpc.windowId === "win-todo"
    );
    if (openRpc.type === "file_picker_request") {
      ws.send(
        JSON.stringify({
          type: "file_picker_response",
          response: {
            rpcId: openRpc.rpc.rpcId,
            windowId: "win-todo",
            status: "ok",
            filename: "todo.md",
            content: sharedFiles.get("todo.md") ?? "",
          },
        })
      );
    }
    const todoDiff = await waitForMsg(
      msgs,
      ws,
      (m) => m.type === "window_diff" && m.windowId === "win-todo"
    );
    expect(todoDiff.type === "window_diff" && todoDiff.ops[0]).toEqual({
      op: "replace",
      targetId: "items",
      html: "<li>Buy catnip</li><li>Ship Vibe OS</li>",
    });

    ws.close();
  });
});
