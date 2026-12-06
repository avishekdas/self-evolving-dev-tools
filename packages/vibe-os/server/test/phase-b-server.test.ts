import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { MockModelProvider } from "@self-evolving/core";
import type { VibeServerMessage } from "@self-evolving/vibe-os-shared";
import {
  VibeOsServer,
  VibeWindowActor,
  createComputeTools,
  parseJsonDiffOps,
} from "../src/index.js";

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

describe("M6.4 Phase B Server Integration (JSON Diffs + Retry + Compute Tools)", () => {
  const servers: VibeOsServer[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      await servers.pop()!.close();
    }
  });

  it("re-exports json-diff and compute-tools from server barrel index", () => {
    expect(typeof parseJsonDiffOps).toBe("function");
    expect(createComputeTools().map((t) => t.name)).toEqual([
      "math_eval",
      "date_calc",
      "query_records",
    ]);
  });

  it("wires compute tools (math_eval exact sqrt(12)) and Zod JSON diffs over VibeOsServer WS", async () => {
    const mock = new MockModelProvider();

    // 1. Initial render of Calculator
    mock.route(
      ({ messages }) =>
        messages.some((m) => m.content.includes("Calculator")) && messages.length <= 2,
      {
        content:
          '<div id="calc"><input id="calc-input" value="sqrt(12)" /><button id="btn-eq">=</button><div id="calc-display">0</div></div>',
      }
    );

    // 2. User clicks #btn-eq -> model invokes math_eval("sqrt(12)")
    mock.route(
      ({ messages }) =>
        messages.some((m) => m.content.includes("btn-eq")) &&
        !messages.some((m) => m.role === "tool"),
      {
        toolCalls: [
          {
            id: "tc-math-1",
            name: "math_eval",
            arguments: { expression: "sqrt(12)" },
          },
        ],
      }
    );

    // 3. After tool result arrives, model returns malformed JSON once -> actor sends retryPrompt
    mock.route(
      ({ messages }) =>
        messages.some((m) => m.role === "tool") &&
        !messages.some((m) => m.content.includes("Your previous JSON diff response was invalid")),
      {
        content: "{not valid json",
      }
    );

    // 4. Retry succeeds with valid Zod JSON DiffOp[] containing exact Math.sqrt(12)
    mock.route(
      ({ messages }) =>
        messages.some((m) => m.content.includes("Your previous JSON diff response was invalid")),
      ({ messages }) => {
        const toolMsg = messages.find((m) => m.role === "tool");
        const parsed = JSON.parse(toolMsg?.content ?? "{}") as { value?: number };
        return {
          content: JSON.stringify([
            {
              op: "replace",
              targetId: "calc-display",
              html: String(parsed.value),
            },
          ]),
        };
      }
    );

    const server = new VibeOsServer({ provider: mock, hardened: true });
    servers.push(server);
    const { wsUrl } = await server.listen(0, "127.0.0.1");

    const ws = new WebSocket(wsUrl);
    const msgs: VibeServerMessage[] = [];
    ws.on("message", (raw) => msgs.push(JSON.parse(String(raw)) as VibeServerMessage));
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });

    ws.send(JSON.stringify({ type: "open_window", windowId: "win-calc", appName: "Calculator" }));
    await waitForMsg(msgs, ws, (m) => m.type === "window_init" && m.windowId === "win-calc");

    ws.send(
      JSON.stringify({
        type: "ui_event",
        event: {
          windowId: "win-calc",
          eventType: "click",
          targetId: "btn-eq",
          baseDomVersion: 1,
          formState: { "calc-input": "sqrt(12)" },
        },
      })
    );

    const diffMsg = await waitForMsg(
      msgs,
      ws,
      (m) => m.type === "window_diff" && m.windowId === "win-calc"
    );
    expect(diffMsg.type).toBe("window_diff");
    if (diffMsg.type === "window_diff") {
      expect(diffMsg.targetDomVersion).toBe(2);
      expect(diffMsg.ops).toEqual([
        {
          op: "replace",
          targetId: "calc-display",
          html: String(Math.sqrt(12)),
        },
      ]);
    }

    // Confirm math_eval tool definition was exposed to the provider
    expect(mock.calls[0]?.toolNames).toEqual(
      expect.arrayContaining(["open_file", "save_file", "math_eval", "date_calc", "query_records"])
    );
    mock.assertAllConsumed();
    ws.close();
  });

  it("executes date_calc and query_records tools and rejects unsafe setAttr diffs with retry feedback", async () => {
    const mock = new MockModelProvider([
      { content: '<div id="dash"><button id="run">Run</button><div id="out"></div></div>' },
      {
        toolCalls: [
          {
            id: "tc-date",
            name: "date_calc",
            arguments: { op: "add", date: "2026-01-31", amount: 1, unit: "months" },
          },
          {
            id: "tc-query",
            name: "query_records",
            arguments: {
              records: [
                { name: "Alpha", score: 10 },
                { name: "Beta", score: 25 },
              ],
              where: [{ field: "score", operator: "gt", value: 15 }],
              aggregate: { op: "sum", field: "score" },
            },
          },
        ],
      },
      // Unsafe setAttr ("onclick") must trigger retry feedback
      {
        content: JSON.stringify([
          { op: "setAttr", targetId: "out", name: "onclick", value: "alert(1)" },
        ]),
      },
      // Valid retry output
      {
        content: JSON.stringify({
          ops: [{ op: "replace", targetId: "out", html: "2026-02-28 | sum=25" }],
        }),
      },
    ]);

    const emitted: VibeServerMessage[] = [];
    const actor = new VibeWindowActor({
      windowId: "win-dash",
      appName: "Dashboard",
      provider: mock,
      emit: (m) => emitted.push(m),
      diffMode: "json",
      enableComputeTools: true,
      maxDiffRetries: 2,
    });

    await actor.open();
    await actor.handleUiEvent({
      windowId: "win-dash",
      eventType: "click",
      targetId: "run",
      baseDomVersion: 1,
      formState: {},
    });

    const toolMessages = mock.calls[2]?.messages.filter((m) => m.role === "tool") ?? [];
    expect(toolMessages[0]?.content).toContain("2026-02-28");
    expect(toolMessages[1]?.content).toContain('"aggregate":25');

    const retryUserMsg = mock.calls[3]?.messages.at(-1)?.content ?? "";
    expect(retryUserMsg).toContain("Unsafe setAttr");

    const diff = emitted.find((m) => m.type === "window_diff");
    expect(diff).toEqual({
      type: "window_diff",
      windowId: "win-dash",
      targetDomVersion: 2,
      ops: [{ op: "replace", targetId: "out", html: "2026-02-28 | sum=25" }],
    });
    mock.assertAllConsumed();
  });

  it("emits window_error if JSON diff remains invalid after exhausting maxDiffRetries", async () => {
    const mock = new MockModelProvider([
      { content: '<div id="app"><button id="go">Go</button></div>' },
      { content: "not json 1" },
      { content: "not json 2" },
    ]);

    const emitted: VibeServerMessage[] = [];
    const actor = new VibeWindowActor({
      windowId: "win-err",
      appName: "Broken",
      provider: mock,
      emit: (m) => emitted.push(m),
      diffMode: "json",
      maxDiffRetries: 1,
    });

    await actor.open();
    await actor.handleUiEvent({
      windowId: "win-err",
      eventType: "click",
      targetId: "go",
      baseDomVersion: 1,
      formState: {},
    });

    const errMsg = emitted.find((m) => m.type === "window_error");
    expect(errMsg).toBeDefined();
    expect(actor.getState().domVersion).toBe(1);
    expect(actor.getState().busy).toBe(false);
    mock.assertAllConsumed();
  });
});
