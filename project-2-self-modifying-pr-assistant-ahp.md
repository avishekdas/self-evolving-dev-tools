# Building a Self-Modifying PR Review Assistant with ELK and Agent Host Protocol (As-Is & Production-Hardened)

When a team's pull request volume doubles from 200 to over 400 PRs per month, reading every diff line-by-line becomes unsustainable. In his NDC Oslo 2026 talk, Steve Sanderson argues that AI coding changes the economics of developer tooling: instead of waiting for market-wide tools, you can build a bespoke PR Review Assistant in an hour—one that explains unfamiliar PRs through interactive architecture diagrams, modifies its own source code on command, and exposes an **Agent Host Protocol (AHP)** endpoint so external clients like VS Code can share the exact same agent sessions.

This guide documents how to recreate Steve Sanderson's Self-Modifying PR Review Assistant and AHP integration **as-is** using TypeScript/Node.js, the GitHub Copilot SDK, React, and the ELK layout engine, followed by **deep architectural upgrades** for safe Git-backed self-modification and production AHP state persistence.

---

## 1. System Architecture: React + ELK Frontend and Worktree-Backed Backend

The application pairs a local React web UI with a Node.js/TypeScript backend over WebSockets. Rather than cloning a fresh repository for every PR or overwriting your main checkout, the backend isolates each PR inside a local **Git worktree**, fetches PR metadata via **GitHub APIs**, and drives analysis through **GitHub Copilot SDK** sessions.

| Layer | Technology / Mechanism | Responsibility |
| :--- | :--- | :--- |
| **Frontend** | React + `elkjs` + Vite HMR | Renders interactive architecture diagrams, chat panel, and checklist sidebar; hot-reloads UI edits instantly |
| **Transport** | WebSocket (`ws`) | Streams agent messages, diagram graph updates, and checklist state between backend and browser |
| **Backend** | Node.js / TypeScript HTTP + WS server | Manages PR workspaces, exposes Copilot SDK tools, and serves the AHP WebSocket endpoint |
| **PR Isolation** | `git worktree` + GitHub APIs | Checks out PR branches locally without disrupting other active reviews |
| **Self-Hosting** | App workspace mode | Opens the Review Assistant's own repository as a workspace so the agent can inspect and edit itself |

### Reference Backend Entry Point (`server/src/index.ts`)

The server starts a single HTTP listener that handles browser WebSocket connections for the React UI and—as demonstrated later in the talk—mounts an AHP WebSocket endpoint on the same server.

```typescript
import http from "node:http";
import { WebSocketServer } from "ws";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as path from "node:path";

const execFileAsync = promisify(execFile);

export interface DiagramNode {
  id: string;
  label: string;
  children?: DiagramNode[];
  metadata?: Record<string, string>;
}

export interface DiagramEdge {
  id: string;
  source: string;
  target: string;
  label?: string;
}

export interface ReviewState {
  prNumber: number;
  worktreePath: string;
  diagram: { nodes: DiagramNode[]; edges: DiagramEdge[] };
  checklist: Record<string, "yes" | "no" | "pending">;
}

export async function createPrWorktree(
  repoDir: string,
  prNumber: number,
  branchRef: string
): Promise<string> {
  const worktreePath = path.resolve(repoDir, ".worktrees", `pr-${prNumber}`);
  await execFileAsync("git", ["fetch", "origin", `pull/${prNumber}/head:${branchRef}`], {
    cwd: repoDir,
  });
  await execFileAsync("git", ["worktree", "add", worktreePath, branchRef], {
    cwd: repoDir,
  });
  return worktreePath;
}

const server = http.createServer();
const uiWss = new WebSocketServer({ noServer: true });
const ahpWss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  if (req.url === "/ws") {
    uiWss.handleUpgrade(req, socket, head, (ws) => uiWss.emit("connection", ws, req));
  } else if (req.url === "/ahp") {
    ahpWss.handleUpgrade(req, socket, head, (ws) => ahpWss.emit("connection", ws, req));
  } else {
    socket.destroy();
  }
});

server.listen(3001, () => {
  console.log("PR Review Assistant listening on http://localhost:3001 (UI: /ws, AHP: /ahp)");
});
```

---

## 2. Interactive Architecture Diagrams with ELK & Copilot SDK Tools

To help a reviewer internalize unfamiliar changes rapidly—such as swapping an FFI library dependency or adding a Rust runtime cache—the agent emits a structured graph of nodes and edges rather than walls of text. The React frontend passes that graph to `elkjs`, which computes hierarchical box coordinates and edge routing automatically.

### Making the Diagram Interactive

In the talk, Steve demonstrates two key interactions on the diagram:

1. **Click-to-Inspect**: Clicking a node or edge reveals which dependency or wiring changed in the PR.
2. **Drill-Down Prompts**: Asking `"which APIs: add sub-items"` instructs the agent to inspect the relevant code and invoke an `update_diagram` tool that nests child nodes inside the target parent node, prompting `elkjs` to re-layout the hierarchy in real time.

### Reference ELK Layout Component (`client/src/ArchitectureDiagram.tsx`)

```typescript
import React, { useEffect, useState } from "react";
import ELK, { ElkNode } from "elkjs/lib/elk.bundled.js";

const elk = new ELK();

interface Props {
  graph: {
    nodes: { id: string; label: string; children?: { id: string; label: string }[] }[];
    edges: { id: string; source: string; target: string; label?: string }[];
  };
  onSelectNode: (nodeId: string) => void;
}

export function ArchitectureDiagram({ graph, onSelectNode }: Props) {
  const [layout, setLayout] = useState<ElkNode | null>(null);

  useEffect(() => {
    const elkGraph: ElkNode = {
      id: "root",
      layoutOptions: {
        "elk.algorithm": "layered",
        "elk.direction": "RIGHT",
        "elk.spacing.nodeNode": "32",
        "elk.padding": "[top=24,left=24,bottom=24,right=24]",
      },
      children: graph.nodes.map((n) => ({
        id: n.id,
        width: 220,
        height: n.children?.length ? 70 + n.children.length * 36 : 60,
        labels: [{ text: n.label }],
        children: n.children?.map((c) => ({
          id: c.id,
          width: 180,
          height: 28,
          labels: [{ text: c.label }],
        })),
      })),
      edges: graph.edges.map((e) => ({
        id: e.id,
        sources: [e.source],
        targets: [e.target],
      })),
    };

    elk.layout(elkGraph).then(setLayout);
  }, [graph]);

  if (!layout) return <div>Computing architecture layout...</div>;

  return (
    <svg width={layout.width ?? 900} height={layout.height ?? 600}>
      {layout.children?.map((node) => (
        <g
          key={node.id}
          transform={`translate(${node.x ?? 0}, ${node.y ?? 0})`}
          onClick={() => onSelectNode(node.id)}
          style={{ cursor: "pointer" }}
        >
          <rect width={node.width} height={node.height} rx={6} fill="#1e293b" stroke="#64748b" />
          <text x={12} y={24} fill="#f8fafc" fontSize={13}>
            {node.labels?.[0]?.text ?? node.id}
          </text>
          {node.children?.map((child) => (
            <g key={child.id} transform={`translate(${child.x ?? 0}, ${child.y ?? 0})`}>
              <rect width={child.width} height={child.height} rx={4} fill="#334155" />
              <text x={8} y={18} fill="#e2e8f0" fontSize={11}>
                {child.labels?.[0]?.text ?? child.id}
              </text>
            </g>
          ))}
        </g>
      ))}
    </svg>
  );
}
```

---

## 3. The Self-Modifying Loop: Propose, Implement, Hot Reload, Iterate

Because the tool is built solely for your own workflow, you do not need PRs, approvals, or release cycles to add features. Steve demonstrates this by pointing the Review Assistant at **its own repository** and running a four-step self-modification loop:

1. **Design Proposal on the Diagram**: Prompt `"propose how to add a review checklist sidebar to left of chat — you can hardcode criteria for now"`. The agent adds proposed frontend and backend boxes to the ELK architecture diagram so you can review the design before any file changes.
2. **Direct Implementation**: Prompt `"implement it all, no tests for now"`. The agent edits React components and backend files. Because Vite hot-reloads the frontend, the new checklist sidebar appears immediately in the browser; because the Node.js backend does not hot-reload, restart the backend process to pick up new backend tools or routes.
3. **Tool Verification**: Prompt `"mark security in checklist as yes"` to verify the agent wired an `update_checklist` tool into its Copilot SDK session.
4. **Instant Visual Iteration**: Prompt `"use a green BG for yes, red for no in checklist"`. The agent updates the React styling and HMR applies the color-coded badges live.

### Wiring Self-Modification & Checklist Tools in Copilot SDK

Inside the backend session for the app's own workspace, register `update_diagram` and `update_checklist` alongside file-editing tools so the agent can both plan visually and mutate application state:

```typescript
export function createReviewAssistantTools(
  state: ReviewState,
  broadcastState: () => void
) {
  return [
    {
      name: "update_diagram",
      description: "Update the interactive ELK architecture diagram shown in the UI.",
      parameters: {
        type: "object",
        properties: {
          nodes: { type: "array" },
          edges: { type: "array" },
        },
        required: ["nodes", "edges"],
      },
      execute: async (args: { nodes: DiagramNode[]; edges: DiagramEdge[] }) => {
        state.diagram = { nodes: args.nodes, edges: args.edges };
        broadcastState();
        return "Diagram updated.";
      },
    },
    {
      name: "update_checklist",
      description: "Set the status of a PR review checklist item.",
      parameters: {
        type: "object",
        properties: {
          item: { type: "string" },
          status: { type: "string", enum: ["yes", "no", "pending"] },
        },
        required: ["item", "status"],
      },
      execute: async (args: { item: string; status: "yes" | "no" | "pending" }) => {
        state.checklist[args.item] = args.status;
        broadcastState();
        return `Checklist "${args.item}" set to ${args.status}.`;
      },
    },
  ];
}
```

---

## 4. Exposing Agent Host Protocol (AHP) for Multi-Client Sync

Building a local-only tool risks hitting a dead end as workflows scale to hundreds or thousands of agents running across laptops, containers, VMs, and cloud hosts. **Agent Host Protocol (AHP)**—used across VS Code, GitHub Copilot, and the Copilot desktop app—decouples the UI from where the agent runs.

Unlike simpler protocols such as Agent Client Protocol (ACP) that only model remote agent turns, AHP models the **entire computer environment**: an environment contains agents, agents own sessions, and clients can interact with remote filesystems, shells, and automations while also tunneling **local tools** defined by each client application.

### Reference AHP WebSocket Bridge (`server/src/ahp.ts`)

In the talk, Steve implements an AHP WebSocket server against the public AHP specification and mounts it on `/ahp`. The handler below illustrates the core session-routing pattern that keeps both the React UI and external AHP clients synchronized on the same agent session:

```typescript
import type { WebSocket, WebSocketServer } from "ws";

export interface AhpSessionRouter {
  listSessions(): Array<{ id: string; title: string }>;
  sendPrompt(sessionId: string, prompt: string): Promise<void>;
  subscribe(sessionId: string, listener: (event: unknown) => void): () => void;
}

export function attachAhpServer(ahpWss: WebSocketServer, router: AhpSessionRouter) {
  ahpWss.on("connection", (ws: WebSocket) => {
    const unsubscribers: Array<() => void> = [];

    ws.on("message", async (raw) => {
      const msg = JSON.parse(raw.toString());

      if (msg.method === "sessions/list") {
        ws.send(JSON.stringify({ id: msg.id, result: { sessions: router.listSessions() } }));
      } else if (msg.method === "sessions/subscribe") {
        const unsub = router.subscribe(msg.params.sessionId, (event) => {
          ws.send(JSON.stringify({ method: "sessions/event", params: event }));
        });
        unsubscribers.push(unsub);
        ws.send(JSON.stringify({ id: msg.id, result: { ok: true } }));
      } else if (msg.method === "sessions/prompt") {
        await router.sendPrompt(msg.params.sessionId, msg.params.prompt);
        ws.send(JSON.stringify({ id: msg.id, result: { accepted: true } }));
      }
    });

    ws.on("close", () => unsubscribers.forEach((fn) => fn()));
  });
}
```

### Connecting VS Code as an AHP Client

1. Open VS Code User Settings (`settings.json`) and enable remote agent hosts, pointing to your Review Assistant's AHP WebSocket URL (e.g., `ws://localhost:3001/ahp`).
2. Press `Ctrl+Shift+A` in VS Code to open the Agents window.
3. Select the connected `review assistant` host and open an active PR session.
4. Messages sent in your React UI immediately appear in VS Code, and prompts issued in VS Code (such as `"mark all checklist items as done"`) invoke the backend's `update_checklist` tool and update the React sidebar in real time.

---

## 5. Deep Architectural Upgrades: Safe Self-Modification & Production AHP

Steve's prototype relies on unguarded file edits, manual backend restarts, and in-memory state. To run a self-modifying, AHP-enabled tool reliably every day, apply the following architectural upgrades.

| Subsystem | As-Is Prototype | Production Architectural Upgrade |
| :--- | :--- | :--- |
| **Self-Modification** | Agent edits live working tree directly; manual restart | Isolated `self-mod/<id>` branch/worktree + `tsc`/test gate + supervisor auto-rollback |
| **State & Checklists** | In-memory objects lost on backend restart | SQLite / event-sourced persistence decoupled from code reloads |
| **AHP Transport** | Unauthenticated local `ws://` endpoint | `wss://` with bearer/mTLS auth, origin validation, and capability scoping |
| **Multi-Client Sync** | Simple broadcast; no reconnect replay | Monotonic sequence numbers + snapshot-plus-delta catch-up on reconnect |
| **Worktree Lifecycle** | Worktrees accumulate on disk | TTL/PR-closed garbage collector + disk quota enforcement |

### 1. Safe Git-Backed Self-Modification with Auto-Rollback

If the agent introduces a TypeScript syntax error or crashes the backend during a self-edit, a naive setup bricks itself. Replace direct edits with a **transactional supervisor loop**:

1. **Branch & Worktree Isolation**: Before any self-modification turn, snapshot `HEAD` and create a dedicated branch (`self-mod/<timestamp>`) or staging worktree.
2. **Verification Gate**: After the agent finishes editing, automatically run `npm run typecheck` (`tsc --noEmit`), `npm run build`, and smoke tests in the staging worktree. Reject and feed compiler errors back to the agent if any check fails.
3. **Blue/Green Restart & Healthcheck**: A lightweight outer process supervisor starts the newly built backend on a staging port (or swaps processes) and polls `/healthz` for 5 seconds. If `/healthz` fails or the process exits non-zero, the supervisor automatically runs `git checkout` back to the last known-good commit and restarts the stable build.

### 2. Production AHP & Persistent State

Because backend restarts are routine in a self-modifying app, **state must never live only in process memory**:

- **Externalize State to SQLite**: Store PR metadata, diagram JSON, checklist items, and AHP session histories in SQLite (with WAL mode enabled). When the backend restarts after a self-modification, all active React and VS Code sessions resume seamlessly.
- **Sequenced Event Log for Multi-Client Sync**: Assign a monotonically increasing `seq` number to every session event and state mutation. When VS Code, a browser tab, or a mobile AHP client reconnects, it sends `lastSeenSeq` and receives only missed deltas—eliminating race conditions and stale UI state.
- **AHP Security & Scoped Tool Tunneling**: Terminate AHP over `wss://` with short-lived signed tokens, and enforce an explicit allowlist of which tunneled client tools an agent session is permitted to invoke.
