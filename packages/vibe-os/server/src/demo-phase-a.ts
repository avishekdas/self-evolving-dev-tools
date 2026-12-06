import { WebSocket } from "ws";
import { MockModelProvider } from "@self-evolving/core";
import type { VibeServerMessage } from "@self-evolving/vibe-os-shared";
import { VibeOsServer } from "./index.js";

function waitForServerMsg(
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

export async function runVibeOsPhaseADemo(): Promise<void> {
  console.log("\n=== M5 Project 3 Phase A: Vibe OS Hallucinated UI Desktop Demo ===\n");

  const mock = new MockModelProvider();
  mock.route(
    ({ messages }) => messages.some((m) => m.content.includes("Calculator")) && messages.length <= 2,
    {
      content: `<div id="calc"><div id="display">0</div><button id="btn-eq">=</button></div>`,
    }
  );
  mock.route(
    ({ messages }) => messages.some((m) => m.content.includes("btn-eq")),
    {
      content: `<replace id="display">12</replace>`,
    }
  );
  mock.route(
    ({ messages }) => messages.some((m) => m.content.includes("copilot ultimate for cats")),
    {
      content: JSON.stringify([
        { id: "cat-pilot", name: "Cat Pilot", icon: "🐱", description: "Copilot Ultimate for Cats — AI treat scheduler & laser routing" },
        { id: "purr-studio", name: "Purr Studio", icon: "🐾", description: "Zero-code catnap & birdwatching dashboard" },
        { id: "meowsql", name: "MeowSQL", icon: "🐟", description: "Tuna inventory query explorer" },
      ]),
    }
  );
  mock.route(
    ({ messages }) => messages.some((m) => m.content.includes("Notepad")) && messages.length <= 2,
    {
      content: `<div id="notepad"><textarea id="editor"></textarea><button id="btn-save">Save</button><div id="status"></div></div>`,
    }
  );
  mock.route(
    ({ messages }) => messages.some((m) => m.content.includes("btn-save")) && !messages.some((m) => m.role === "tool"),
    {
      toolCalls: [
        {
          id: "tc-save",
          name: "save_file",
          arguments: {
            suggestedFilename: "todo.md",
            content: "- Demo Calculator (4 + 8 = 12)\n- Launch Cat Pilot\n- Open todo.md in To-Do Pro",
          },
        },
      ],
    }
  );
  mock.route(
    ({ messages }) => messages.some((m) => m.content.includes("btn-save")) && messages.some((m) => m.role === "tool"),
    {
      content: `<replace id="status">Saved todo.md via OS File Picker</replace>`,
    }
  );
  mock.route(
    ({ messages }) => messages.some((m) => m.content.includes("To-Do Pro")) && messages.length <= 2,
    {
      content: `<div id="todo-pro"><button id="btn-open">Open List</button><ul id="todo-list"></ul></div>`,
    }
  );
  mock.route(
    ({ messages }) => messages.some((m) => m.content.includes("btn-open")) && !messages.some((m) => m.role === "tool"),
    {
      toolCalls: [
        { id: "tc-open", name: "open_file", arguments: { suggestedFilename: "todo.md" } },
      ],
    }
  );
  mock.route(
    ({ messages }) => messages.some((m) => m.content.includes("btn-open")) && messages.some((m) => m.role === "tool"),
    {
      content: `<replace id="todo-list"><li>Demo Calculator (4 + 8 = 12)</li><li>Launch Cat Pilot</li><li>Open todo.md in To-Do Pro</li></replace>`,
    }
  );

  const server = new VibeOsServer({ provider: mock });
  try {
    const { host, port, wsUrl } = await server.listen(0, "127.0.0.1");
    console.log(`1) Vibe OS server listening on http://${host}:${port} (${wsUrl})`);

    const ws = new WebSocket(wsUrl);
    const msgs: VibeServerMessage[] = [];
    ws.on("message", (raw) => msgs.push(JSON.parse(String(raw)) as VibeServerMessage));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    // Demo 1: Calculator (4 + 8 = 12)
    ws.send(JSON.stringify({ type: "open_window", windowId: "win-calc", appName: "Calculator" }));
    await waitForServerMsg(msgs, ws, (m) => m.type === "window_init" && m.windowId === "win-calc");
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
    const calcDiff = await waitForServerMsg(
      msgs,
      ws,
      (m) => m.type === "window_diff" && m.windowId === "win-calc"
    );
    console.log(
      `2) Calculator (4 + 8 = 12) -> targetDomVersion=${calcDiff.type === "window_diff" ? calcDiff.targetDomVersion : "?"}, ops=${JSON.stringify(calcDiff.type === "window_diff" ? calcDiff.ops : [])}`
    );

    // Demo 2: Infinite App Catalog ("copilot ultimate for cats" -> Cat Pilot)
    ws.send(
      JSON.stringify({
        type: "catalog_search",
        requestId: "cat-1",
        query: "copilot ultimate for cats",
      })
    );
    const catRes = await waitForServerMsg(
      msgs,
      ws,
      (m) => m.type === "catalog_results" && m.requestId === "cat-1"
    );
    if (catRes.type === "catalog_results") {
      console.log(
        `3) Infinite App Catalog ("copilot ultimate for cats") -> ${catRes.apps.map((a) => `${a.icon} ${a.name}`).join(", ")}`
      );
    }

    // Demo 3: Cross-App todo.md save in Notepad -> open in To-Do Pro
    const osStorage = new Map<string, string>();
    ws.send(JSON.stringify({ type: "open_window", windowId: "win-np", appName: "Notepad" }));
    await waitForServerMsg(msgs, ws, (m) => m.type === "window_init" && m.windowId === "win-np");
    ws.send(
      JSON.stringify({
        type: "ui_event",
        event: {
          windowId: "win-np",
          eventType: "click",
          targetId: "btn-save",
          baseDomVersion: 1,
          formState: { editor: "- Demo Calculator (4 + 8 = 12)\n- Launch Cat Pilot\n- Open todo.md in To-Do Pro" },
        },
      })
    );
    const saveRpc = await waitForServerMsg(
      msgs,
      ws,
      (m) => m.type === "file_picker_request" && m.rpc.windowId === "win-np"
    );
    if (saveRpc.type === "file_picker_request") {
      osStorage.set("todo.md", saveRpc.rpc.content ?? "");
      ws.send(
        JSON.stringify({
          type: "file_picker_response",
          response: { rpcId: saveRpc.rpc.rpcId, windowId: "win-np", status: "ok", filename: "todo.md" },
        })
      );
    }
    await waitForServerMsg(msgs, ws, (m) => m.type === "window_diff" && m.windowId === "win-np");
    console.log(`4) Notepad saved "todo.md" via OS File Picker RPC (${osStorage.get("todo.md")?.split("\n").length} items)`);

    ws.send(JSON.stringify({ type: "open_window", windowId: "win-todo", appName: "To-Do Pro" }));
    await waitForServerMsg(msgs, ws, (m) => m.type === "window_init" && m.windowId === "win-todo");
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
    const openRpc = await waitForServerMsg(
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
            content: osStorage.get("todo.md") ?? "",
          },
        })
      );
    }
    const todoDiff = await waitForServerMsg(
      msgs,
      ws,
      (m) => m.type === "window_diff" && m.windowId === "win-todo"
    );
    console.log(
      `5) To-Do Pro opened "todo.md" -> ${JSON.stringify(todoDiff.type === "window_diff" ? todoDiff.ops : [])}`
    );

    ws.close();
    console.log("\n=== Vibe OS Phase A Demo Completed Successfully ===\n");
  } finally {
    await server.close();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  runVibeOsPhaseADemo().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
