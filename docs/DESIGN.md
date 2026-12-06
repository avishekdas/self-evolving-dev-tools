# Self-Evolving Dev Tools — Unified Architecture & Design Document (v2 — Post-Council Review)

> **North Star**: Faithfully recreate and then production-harden all three self-evolving developer tool projects from Steve Sanderson's NDC Oslo 2026 talk (*Coding Agent Harness*, *Self-Modifying PR Review Assistant + ELK + AHP*, and *Vibe OS*) inside a clean, strictly-typed, TDD-verified TypeScript monorepo.

---

## 1. Architectural Decisions & Constraints

| Decision | Choice | Rationale |
| :--- | :--- | :--- |
| **Delivery Strategy** | **Phased (Phase A: As-Is Demo → Phase B: Production-Hardened)** | Each project reaches a faithful, demoable stage-talk milestone first, then hardens every subsystem with production guarantees without losing demo clarity. |
| **Repository Layout** | **Single TypeScript Monorepo (`npm workspaces` + TS Project References `tsc -b`)** | Guarantees topological build order (`core` → `agent-harness` / `pr-assistant` / `vibe-os`). Vitest aliases workspace imports to `src/` so tests never run against stale `dist/`. |
| **Runtime & Tooling** | **Node.js 24 LTS (`v24.22.1`), TypeScript 5.x (strict ESM), Vitest, Zod, Vite + React 19** | Separate `tsconfig.node.json` (`NodeNext`) and `tsconfig.client.json` (`Bundler`, `react-jsx`) prevent ESM/Vite resolution conflicts. |
| **LLM & Agent Layer** | **Split `ModelProvider` (streaming) + `AgentSession` (stateful)** | Reconciles our custom `Agent` loop (`HarnessSession`) with `@github/copilot-sdk` (`CopilotSdkSession`, which owns its own inner loop) while supporting OpenAI/Anthropic/Gemini APIs and deterministic `MockModelProvider` for TDD. |
| **AHP & GitHub Fidelity** | **Spec-aligned AHP JSON-RPC 2.0 over WS + Bidirectional Client Tools + Secondary Test Client; Real GitHub PR fetch + Local Bare-Repo Fixture** | Connectable from live VS Code (`ws://127.0.0.1:3001/ahp`) and 100% testable/demoable offline. |

---

## 2. Monorepo Structure

```text
self-evolving-dev-tools/
├── package.json                         # npm workspaces root + topological build & test scripts
├── tsconfig.node.json                   # strict ESM NodeNext base (composite: true)
├── tsconfig.client.json                 # strict Vite/React Bundler base
├── vitest.config.ts                     # workspace-wide Vitest config with src/ resolve.alias
├── docs/
│   ├── DESIGN.md                        # This document (v2)
│   ├── DESIGN_REVIEW.md                 # Architecture + 3-Council review ledger
│   ├── IMPLEMENTATION_PLAN.md           # TDD milestone plan (Step 4)
│   └── SESSION_HANDOFF.md               # Rolling state ledger for ~60% context handoffs
├── packages/
│   ├── core/                            # Shared ModelProvider, AgentSession, Zod defineTool, Resilience, Hardening primitives
│   │   ├── src/
│   │   │   ├── protocol/                # Browser-safe subpath (@self-evolving/core/protocol): pure types & Zod schemas
│   │   │   ├── types.ts                 # Message, ToolCall, ModelProvider, AgentSession, LLMError, TokenUsage
│   │   │   ├── tool.ts                  # defineTool<TSchema> (Zod single source of truth + safeParse + JSON Schema)
│   │   │   ├── adapters/
│   │   │   │   ├── copilot-sdk.ts       # CopilotSdkSession wrapping @github/copilot-sdk
│   │   │   │   ├── openai.ts            # OpenAI / OpenAI-compatible streaming ModelProvider
│   │   │   │   ├── anthropic.ts         # Anthropic Messages streaming ModelProvider
│   │   │   │   ├── gemini.ts            # Google Gemini streaming ModelProvider
│   │   │   │   └── mock.ts              # Predicate-routed MockModelProvider (calls log, assertAllConsumed, faults)
│   │   │   ├── factory.ts               # createModelProviderFromEnv() / createAgentSessionFromEnv()
│   │   │   ├── resilience.ts            # Per-chunk stream stall watchdog + exp backoff w/ injected rng/sleep + circuit breaker
│   │   │   ├── tokens.ts                # Token estimator (prompt + completion tracking)
│   │   │   └── hardening/               # Reusable safety primitives (PathJail, OutputGuard, ApprovalGate)
│   │   └── test/
│   ├── agent-harness/                   # Project 1: Custom Coding Agent Harness
│   │   ├── src/
│   │   │   ├── agent.ts                 # HarnessSession / Agent (2 nested loops + serialized mutating tools)
│   │   │   ├── repl.ts                  # Outer interactive CLI REPL
│   │   │   ├── compaction.ts            # None / Naive / LLM Summary / Phase B background (historyEpoch + tool-group alignment)
│   │   │   ├── tools/
│   │   │   │   ├── core-tools.ts        # read_file (with startLine/endLine), write_file, shell
│   │   │   │   ├── subagent.ts          # spawn_subagent (host-enforced capability ceiling + maxDepth)
│   │   │   │   └── memory.ts            # store_memory + Phase B token-budgeted memory retrieval
│   │   │   ├── hardening/
│   │   │   │   ├── command-policy.ts    # execFile read-only allowlist + sandboxed workspace-write + env allowlist
│   │   │   │   ├── session-log.ts       # Per-session mutex JSONL + torn-line recovery + fsync atomic rewrite
│   │   │   │   └── file-locks.ts        # Authoritative SHA-256 + wx new-file + CONFLICT_DELETED + per-path mutex
│   │   │   └── eval/                    # Repeatable deterministic coding benchmark suite
│   │   └── test/
│   ├── pr-assistant/                    # Project 2: Self-Modifying PR Review Assistant + ELK + AHP
│   │   ├── shared/                      # Browser-safe wire types & Zod schemas (Diagram, Checklist, WS/AHP envelopes)
│   │   ├── server/
│   │   │   ├── src/
│   │   │   │   ├── index.ts             # 127.0.0.1 HTTP + WS upgrade router (/ws, /ahp, /healthz) + Origin/Host/Auth
│   │   │   │   ├── worktree.ts          # Serialized git queue + PR ref validation + ref-counted leases + TTL GC
│   │   │   │   ├── github.ts            # GitHub PR fetcher (REST/gh) + local bare-repo fixture provider
│   │   │   │   ├── review-tools.ts      # update_diagram, update_checklist, inspect_diff
│   │   │   │   ├── session-store.ts     # SessionStore interface: Phase A in-memory → Phase B node:sqlite WAL + seq log
│   │   │   │   ├── ahp/
│   │   │   │   │   ├── protocol.ts      # AHP JSON-RPC 2.0 (channels + sessions/* + client.<tool> tunneling)
│   │   │   │   │   ├── server.ts        # AHP WS server + buffered-subscribe-then-replay + bounded queues
│   │   │   │   │   └── client.ts        # Built-in secondary AHP CLI/test client
│   │   │   │   └── self-mod/            # Phase B transactional self-modification
│   │   │   │       ├── staging.ts       # self-mod/<ts> worktree + sandboxed tsc/build/smoke gate + live promotion
│   │   │   │       └── supervisor.ts    # Read-only green /healthz → blue drain → green promote / auto-rollback
│   │   │   └── test/
│   │   └── client/                      # Vite + React + elkjs frontend
│   │       ├── src/
│   │       │   ├── App.tsx              # Checklist sidebar + ELK Diagram + Chat + Self-Mod lifecycle banner
│   │       │   ├── ArchitectureDiagram.tsx # elkjs hierarchical layout + edge.sections + 12px hit targets + padding
│   │       │   ├── ChecklistSidebar.tsx # Color-coded yes/no/pending review criteria
│   │       │   ├── ChatPanel.tsx        # Streaming agent chat preserving drafts across AHP sync
│   │       │   └── ws-client.ts         # serverBootId + lastSeenSeq delta catch-up + import.meta.hot.dispose
│   │       └── test/
│   └── vibe-os/                         # Project 3: Vibe OS (Hallucinated UI Desktop)
│       ├── shared/                      # Browser-safe DiffOp Zod schema, RPC & postMessage envelopes, PinBinding types
│       ├── server/
│       │   ├── src/
│       │   │   ├── index.ts             # HTTP + WS server for per-window actors & app catalog
│       │   │   ├── vibe-session.ts      # Single-concurrency per-window actor + domVersion fencing + pendingRpcs
│       │   │   ├── catalog.ts           # Infinite App Catalog generator (3-7 apps)
│       │   │   ├── diff-parser.ts       # Phase A regex parser → DiffOp[] | Phase B Zod JSON ops + retry feedback
│       │   │   └── compute-tools.ts     # Phase B deterministic tools (math_eval, date_calc, query_records)
│       │   └── test/
│       └── client/                      # Vite + React Windows XP Desktop Shell
│           ├── src/
│           │   ├── Desktop.tsx          # XP wallpaper, icons, taskbar, Start menu, catalog search, z-index manager
│           │   ├── WindowFrame.tsx      # Draggable/resizable XP chrome (pointer-events guard while dragging, busy state)
│           │   ├── apply-diff-ops.ts    # Pure shared applyDiffOps(root, ops) + safe setAttr allowlist & live .value/.checked
│           │   ├── DirectSurface.tsx    # Phase A AppSurface (dev/demo flag)
│           │   ├── SandboxSurface.tsx   # Phase B <iframe sandbox="allow-scripts"> + CSP nonce + DOMPurify + MessageChannel
│           │   ├── iframe-runtime.ts    # Standalone iframe event bridge (preventDefault, formState, focus, applyOps)
│           │   ├── FilePickerModal.tsx  # OS-style Open/Save confirmation modal (localStorage → IndexedDB)
│           │   └── TemplatePinStore.ts  # Phase B re-sanitized HTML snapshot + declarative PinBinding executor
│           └── test/
```

---

## 3. Shared Core Architecture (`packages/core`)

### 3.1 Split `ModelProvider` (Streaming) & `AgentSession` (Stateful)
To avoid forcing stateful `@github/copilot-sdk` behind a stateless single-turn interface:

```typescript
export type Role = "system" | "user" | "assistant" | "tool";

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export class LLMError extends Error {
  constructor(
    message: string,
    public readonly code: "context_overflow" | "rate_limit" | "server_error" | "timeout" | "auth" | "invalid_request",
    public readonly options?: { statusCode?: number; retryAfterMs?: number; isRetryable?: boolean }
  ) { super(message); }
}

export type ModelEvent =
  | { type: "delta"; text: string }
  | { type: "tool_call"; call: ToolCall }
  | { type: "done"; content: string; toolCalls: ToolCall[]; usage: TokenUsage };

export interface ModelProvider {
  readonly providerName: string;
  stream(messages: Message[], tools: AnyToolDefinition[], options?: CompletionOptions): AsyncIterable<ModelEvent>;
  complete(messages: Message[], tools: AnyToolDefinition[], options?: CompletionOptions): Promise<CompletionResult>;
}

export interface AgentSession {
  send(userInput: string, options?: { signal?: AbortSignal }): AsyncIterable<AgentEvent>;
  abort(): void;
  getHistory(): readonly Message[];
}
```

- **`HarnessSession`** implements `AgentSession` using our custom two-loop `Agent` + any `ModelProvider`.
- **`CopilotSdkSession`** implements `AgentSession` wrapping `@github/copilot-sdk` (`CopilotClient`, `defineTool`, `createSession`, `sendAndWait` / streaming events), lazily imported so installations without Copilot credentials still build and test cleanly.

### 3.2 Zod-First `defineTool` (Fixing Contravariance & Validation)
```typescript
export interface AnyToolDefinition {
  name: string;
  description: string;
  jsonSchema: Record<string, unknown>;
  capability: "read-only" | "workspace-write";
  executeRaw(rawArgs: unknown): Promise<string>;
}

export function defineTool<TSchema extends z.ZodTypeAny>(spec: {
  name: string;
  description: string;
  schema: TSchema;
  capability?: "read-only" | "workspace-write";
  execute: (args: z.infer<TSchema>) => Promise<string>;
}): AnyToolDefinition;
```
`executeRaw` runs `schema.safeParse(rawArgs)` centrally and returns a structured validation error string to the LLM on invalid arguments instead of crashing or passing untyped garbage.

### 3.3 Provider Adapters, Resilience & Test Doubles
- **Adapters**: `OpenAIProvider`, `AnthropicProvider`, `GeminiProvider` (native Node 24 `fetch`, SSE streaming), `CopilotSdkSession`, and **`MockModelProvider`** (predicate-based routing for concurrent sub-agents/multi-window tests, call-log assertions, `assertAllConsumed()`, simulated 429/5xx/400 overflows and stream stalls).
- **`ResilientModelProvider` Decorator**: Wraps any `ModelProvider` with per-chunk `AbortController` stall watchdog (default 30s between chunks, not total call time), exponential backoff with injected `rng`/`sleep` (deterministic under `vi.useFakeTimers()`), and a circuit breaker (`closed` → `open` → `half-open`).

---

## 4. Project 1 Design: Custom Coding Agent Harness (`packages/agent-harness`)

### 4.1 Phase A — As-Is Demo Architecture
- **Core `Agent` (`HarnessSession`)**: Two nested loops (CLI REPL outer loop, tool-calling inner loop). Runs `read-only` tool calls concurrently via `Promise.all`; serializes `workspace-write` tool calls and interactive approval prompts to prevent TOCTOU and stdin races.
- **Core Tools**: `read_file` (supports optional `startLine`/`endLine` for line-range inspection), `write_file`, `shell`.
- **Compaction Modes**: `none` (triggers `LLMError("context_overflow")` against artificial `maxContextTokens`), `naive` (system + last user message), `summarize` (preserves all `system` messages, summarizes prior non-system turns via `ModelProvider`).
- **Sub-Agents (`spawn_subagent`)**: Spawns isolated `Agent` with `allowedModels`, focused prompt, and `maxDepth` recursion guard (default 2, excluding `spawn_subagent` at max depth).
- **Cross-Session Memory**: `store_memory` appends facts to `memories.txt`; `buildSystemPromptWithMemories` injects stored memories at startup.

### 4.2 Phase B — Production-Hardened Upgrades
1. **Hardened Path Jail (`packages/core/src/hardening/path-jail.ts`)**: Component-wise `lstat` walk rejecting dangling or escaping symlinks before `fs.realpath` boundary check; explicit write denylist for `.git/**`, `.env*`, `.agent-sessions/**`, and direct writes to `memories.txt`.
2. **Command Policy & Sandbox (`command-policy.ts`)**:
   - `read-only` commands execute via `execFile` (`shell: false`) against an explicit binary + safe-flag allowlist (blocking `;`, `&&`, `||`, `|`, `$(...)`, `-exec`, `git -c`).
   - `workspace-write` commands execute via pluggable `CommandExecutor` (`DockerSandboxExecutor` with `--network=none` + bind mount, or restricted host fallback) with **allowlist-only env scrubbing** (`PATH`, isolated `HOME`, `LANG`, `TERM` — zero API keys/tokens leaked).
3. **Approval Gate (`approval.ts`)**: Serialized `requestApproval(toolName, args, riskLevel)` invoked for file creations, overwrites, `workspace-write` shell commands, and `store_memory`.
4. **Proactive Background Compaction**:
   - Soft watermark (75% of `maxContextTokens` based on `inputTokens`), hard watermark (92%).
   - Uses monotonic `historyEpoch` CAS guard, single-flight `AbortController`, and cuts strictly on **complete turn / tool-group boundaries** (never splitting `assistant(toolCalls)` from `tool` results). Applies swap only at the start of the next turn if `baseEpoch === currentEpoch`; aborts in-flight compaction on hard compaction or shutdown.
5. **Oversized Tool Output Guard (`output-guard.ts`)**: Spills outputs > 12,000 chars to `.agent-tmp/tool-<id>.log` and returns first 100 + last 100 lines + instruction to inspect ranges via `read_file(path, startLine, endLine)`.
6. **Atomic JSONL Session Persistence & Optimistic File Locks**:
   - Per-session async mutex for JSONL writes; truncates trailing torn line on crash recovery; compaction rewrites via `<file>.tmp.<pid>` + `fsync` + `rename` + dir `fsync`.
   - `FileLockTracker`: records `ENOENT` on `read_file` (`{ exists: false }`), uses `flag: "wx"` for new files, maps external deletions to `CONFLICT_DELETED`, serializes writes per canonical path, always validates authoritative SHA-256, and updates lock state immediately on successful write.
7. **Scoped Sub-Agents, Token-Budgeted Memory & Eval Suite**:
   - Host-enforced non-escalatable `capability` ceiling on `spawn_subagent` (default `"read-only"`).
   - Phase B token-budgeted memory retrieval (keyword/recency scoring within configurable token budget, replacing unbounded `memories.txt` injection).
   - Repeatable `eval/` benchmark suite verifying compaction retention, path jail, conflict detection, and multi-step tool tasks.

---

## 5. Project 2 Design: Self-Modifying PR Review Assistant + ELK + AHP (`packages/pr-assistant`)

### 5.1 Phase A — As-Is Demo Architecture
- **Shared Wire Contracts (`shared/`)**: Pure TypeScript + Zod schemas for `DiagramNode`, `DiagramEdge`, `ChecklistState`, `/ws` messages, and AHP JSON-RPC 2.0 envelopes (zero Node imports).
- **Backend (`server/`)**:
  - Binds strictly to `127.0.0.1` (default port `3001`, ephemeral port `0` in tests) serving `/ws`, `/ahp`, and `/healthz`.
  - **Worktree & GitHub Manager**: Strictly validates PR numbers (`/^\d+$/`), uses `execFile("git", [..., "--", ...])` with `shell: false`, runs a per-repo serialized git-mutation queue + single-flight checkout map + ref-counted worktree lease table (`acquireLease`/`releaseLease`) + startup `git worktree prune`. Supports real GitHub API (`gh`/REST) and a local bare-repo PR fixture mode.
  - **Review Tools & Self-Host Mode**: `update_diagram`, `update_checklist`, `inspect_diff`, plus workspace file tools. Entering self-mod mode requires explicit user toggle/confirmation (PR-review sessions cannot pivot into self-mod autonomously).
  - **Spec-Aligned AHP Server (`/ahp`)**:
    - Canonical internal `SessionEventBus` keyed by `sessionId`.
    - Supports AHP channel URIs (`ahp-root://`, `ahp-session:/<uuid>`, `ahp-chat:/<uuid>`) with top-level `channel` routing, convenience RPCs (`sessions/list`, `sessions/subscribe`, `sessions/prompt`), **and bidirectional client-tool registration/invocation** (namespaced `client.<tool>`, Zod-validated, output-guarded).
    - Bounded per-socket send queues; includes a built-in secondary AHP CLI/test client (`ahp/client.ts`).
- **Frontend (`client/`)**:
  - React + Vite HMR + `elkjs` (`elk.bundled.js`) with `"elk.hierarchyHandling": "INCLUDE_CHILDREN"` and compound parent `elk.padding: "[top=36,left=12,bottom=12,right=12]"` so child nodes never overlap parent titles.
  - Renders **both** recursive nested nodes (`e.stopPropagation()` on child clicks) **and** `edge.sections` `<path>`s with arrowheads, labels, and 12px transparent click hit-targets inside a `viewBox` scrollable/zoomable container, with `useEffect` cancellation guards.
  - Reconciles selection on diagram updates; preserves unsent chat drafts across external AHP updates; cleans up WS in `import.meta.hot.dispose`.

### 5.2 Phase B — Production-Hardened Upgrades
1. **Externalized State & Sequenced Event Replay (`session-store.ts`)**:
   - `SessionStore` interface backed by Node 24 built-in `node:sqlite` (`DatabaseSync`) in WAL mode (`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=1000; PRAGMA synchronous=NORMAL;`).
   - Handshake includes `serverBootId` (UUID per boot) and `lastSeenSeq`. Implements **buffered-subscribe-then-replay** + single-transaction `(snapshot, snapshotSeq)` read + `minRetainedSeq` check so reconnecting `/ws` and `/ahp` clients never lose, duplicate, or reorder events (and force a full snapshot after Phase A restarts).
2. **Transactional Git Self-Modification & Blue/Green Supervisor (`self-mod/`)**:
   - Snapshots `HEAD`, creates staging worktree on `self-mod/<timestamp>`.
   - Runs `VerificationRunner` (`tsc --noEmit`, `build`, smoke tests) in an **isolated env** (scrubbed dummy secrets, no live DB/network). Streams lifecycle state (`idle | staging | verifying | swapping | rolled_back`) to UI banner.
   - `Supervisor` boots green server in **read-only SQLite mode** on staging port (expand-only migrations) and polls `/healthz`. On pass: drains blue (stops accepting writes, flushes WAL, closes DB), promotes staging commit to live checkout so Vite HMR picks up frontend edits, and promotes green to read-write. On failure: automatically rolls back to last known-good commit and restarts blue.
   - `VerificationRunner` and `ProcessLauncher` are injectable seams for fast Vitest unit tests + one real child-process integration test.
3. **Auth, CSWSH/DNS-Rebinding Defense & Worktree GC**:
   - No `?token=` query auth. Both `/ws` and `/ahp` require `Authorization: Bearer` (non-browser clients) or short-lived single-use upgrade tickets (browser `/ws`), compared via SHA-256-hashed `crypto.timingSafeEqual`.
   - Exact `Origin` and `Host` header allowlists.
   - Background TTL / PR-closed worktree GC that skips any worktree with active leases (`leases > 0`) or active sessions.

---

## 6. Project 3 Design: Vibe OS — Hallucinated UI Desktop (`packages/vibe-os`)

### 6.1 Phase A — As-Is Demo Architecture
- **Shared Wire Contracts (`shared/`)**: Unified `DiffOp` Zod discriminated union (`replace`, `append`, `setAttr`, `remove`), `UiEvent` (with `baseDomVersion` + `formState`), `FilePickerRpc` envelopes, and `PinBinding` schema.
- **Backend (`server/`)**:
  - **Single-Concurrency Per-Window Actor (`vibe-session.ts`)**: Strictly one in-flight LLM turn per `windowId` with monotonic `domVersion` fencing (client drops stale diffs where `targetDomVersion <= currentDomVersion`).
  - **Diff Parser (`diff-parser.ts`)**: Phase A regex parser (`replace`/`append`) emits the exact same `DiffOp[]` type as Phase B's Zod JSON parser.
  - **Infinite App Catalog (`catalog.ts`)**: Generates 3–7 `{ name, icon, description }` apps for any search query.
  - **Tool-Wait File Picker RPC (`open_file`, `save_file`)**: Uses a `pendingRpcs(rpcId, windowId, toolCallId)` registry with a dedicated interactive timeout (2–5 min, decoupled from LLM stall timeout), explicit user-cancel response, immediate abort on `window_close`/`ws.close`, and per-window modal serialization.
- **Frontend (`client/`)**:
  - Windows XP shell (`Desktop.tsx`, `WindowFrame.tsx`): Bliss-inspired backdrop, taskbar with minimize/restore & Start menu, clamped draggable/resizable windows, XP `"Working..."` busy indicator.
  - **Unified `AppSurface` & `applyDiffOps`**: Shared `applyDiffOps(root, ops)` handles `replace`, `append`, `remove`, and `setAttr` (updating live `.value`/`.checked` properties). Phase A renders via `DirectSurface.tsx` (gated behind explicit demo flag).
  - **Smart Event Bridge**: Intercepts `submit` and `<a href>` with `e.preventDefault()`; ignores `click` on text inputs/textareas; attaches live `formState` snapshot of all `[id]` inputs to every `click`/`submit` event so Notepad text is never lost when clicking Save.
  - **OS-Style `FilePickerModal.tsx`**: Always requires explicit user confirmation (never auto-executes LLM file ops), validates filenames, backed by `localStorage` in Phase A.

### 6.2 Phase B — Production-Hardened Upgrades
1. **Strict DOM Sandboxing (`SandboxSurface.tsx` + `iframe-runtime.ts`)**:
   - `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" allow="">` (explicitly omits `allow-same-origin`, `allow-forms`, `allow-top-navigation`, `allow-popups`).
   - Per-render **cryptographic CSP nonce** strictly on the host-injected bridge `<script>`:
     `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-<nonce>'; form-action 'none'; base-uri 'none'; object-src 'none'; connect-src 'none';`
   - All initial HTML and diff fragments sanitized with `DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, ALLOW_UNKNOWN_PROTOCOLS: false, FORBID_TAGS: ["form", "base", "meta", "link", "iframe", "object", "embed", "script", "template"] })`.
   - `setAttrOp` restricted to a strict safe-attribute allowlist (`class`, `value`, `checked`, `disabled`, `placeholder`, `title`, `aria-*`, `data-*`).
   - Dedicated `MessageChannel` (plus `event.source === iframe.contentWindow` and per-window `sessionNonce` verification). Iframe emits `{ type: "focus" }` on `pointerdown`; host disables iframe `pointer-events` during window drag/resize.
2. **Typed JSON Diff Schema & Deterministic Compute Tools**:
   - Zod-validated JSON `DiffOp[]` with automatic validation-error retry feedback to the LLM.
   - Safe deterministic host tools (`math_eval` recursive-descent parser — no `eval()`, `date_calc`, `query_records`).
3. **IndexedDB Storage & Pin/Save Template Caching (`TemplatePinStore.ts`)**:
   - Upgrades cross-app storage to IndexedDB (with `localStorage` fallback in tests) and re-sanitizes HTML on load.
   - Pinning stores `{ appName, htmlSnapshot, bindings: PinBinding[] }` where each `PinBinding` declaratively maps `{ event, selector, tool, argSelectors, targetSelector }`. Re-opening renders instantaneously (0 LLM calls); matching events run deterministic host tools in <5ms; unmatched events gracefully fall back to the window's LLM session.

---

## 7. Cross-Cutting Engineering & Testing Standards

- **Strict Red → Green → Refactor (Vitest)**: Every module starts with failing tests before implementation.
- **Zero-Flake Offline Suite**: Ephemeral port `0` for HTTP/WS servers, pure `Transport` seams + event-driven `waitForMessage` helpers (zero `setTimeout` sleeps), injected `rng`/`sleep` + `vi.useFakeTimers()`, temp bare Git repos with `-c commit.gpgsign=false`, and 3-layer iframe testing (`DOMPurify`/`applyDiffOps` unit tests, mocked `postMessage` host bridge tests, direct `iframe-runtime.ts` DOM tests).
- **Live Provider Smoke Tests**: Gated behind `LIVE_LLM_TESTS=1`.
- **Context Handoff (~60% Rule)**: `docs/SESSION_HANDOFF.md` updated at every clean task/milestone boundary (never mid-edit or mid-red-test).

---

## 8. Unified Architecture & Deployment Diagram (Live Build Status)

> **Live Status Legend**: Slate nodes (`planned`) are not yet built; Green nodes (`built`) are implemented, tested, and verified at their milestone gate. At the end of each milestone (`M0`–`M6`), move that milestone's node IDs from `class ... planned` to `class ... built`.

```mermaid
flowchart TB
    subgraph DEV["Local Developer Workstation (Node.js 24 LTS / 127.0.0.1)"]
        direction TB

        subgraph CORE["M0: Shared Core (@self-evolving/core)"]
            direction LR
            M0_TYPES["ModelProvider, AgentSession & Zod defineTool"]
            M0_ADAPTERS["Adapters: Copilot SDK, OpenAI, Anthropic, Gemini, Mock"]
            M0_RESIL["ResilientModelProvider (Stall Watchdog, Backoff, Circuit Breaker)"]
            M0_PROTO["Browser-Safe Protocol (@self-evolving/core/protocol)"]
        end

        subgraph P1["Project 1: Coding Agent Harness (CLI Process)"]
            direction LR
            M1_AGENT["M1: HarnessSession (2-Loop Agent), REPL, Core Tools, Compaction, Sub-Agents, Memory"]
            M2_HARD["M2: PathJail, CommandPolicy/Sandbox, ApprovalGate, OutputGuard, JSONL Log, FileLocks, BgCompaction, Eval Suite"]
        end

        subgraph P2["Project 2: PR Review Assistant (Vite Client + Supervised Node Server :3001)"]
            direction TB
            M3_CLIENT["M3: React + elkjs Diagram UI + Checklist + Chat (Vite HMR)"]
            M3_SERVER["M3: HTTP/WS Server (/ws, /ahp) + Git Worktrees + Review Tools + Secondary AHP Client"]
            M4_HARD["M4: node:sqlite WAL + Buffered Seq Replay + Transactional Self-Mod Supervisor + WS/AHP Auth + Worktree GC"]
            VSCODE["External Client: VS Code Remote Agent Host (/ahp)"]
        end

        subgraph P3["Project 3: Vibe OS (Vite XP Desktop + Node Actor Server)"]
            direction TB
            M5_CLIENT["M5: Windows XP Desktop Shell + DirectSurface + FilePickerModal (localStorage)"]
            M5_SERVER["M5: Per-Window Actor Server + Diff Parser + Infinite App Catalog + File RPC"]
            M6_HARD["M6: Sandboxed Iframe + CSP Nonce + DOMPurify + Zod JSON Diffs + Compute Tools + IndexedDB & Pinning"]
        end

        subgraph EXT["External / Local Infrastructure"]
            direction LR
            LLMS["LLM APIs / GitHub Copilot"]
            GIT["Local Git Repos, Worktrees & GitHub API"]
            STORAGE["Local Disk: .agent-sessions/, memories.txt, SQLite WAL, Browser Storage"]
        end
    end

    M0_TYPES --> M0_ADAPTERS
    M0_ADAPTERS --> M0_RESIL
    M0_RESIL --> LLMS

    M1_AGENT --> M0_RESIL
    M2_HARD --> M1_AGENT
    M2_HARD --> STORAGE

    M3_CLIENT <-->|"WS /ws"| M3_SERVER
    VSCODE <-->|"JSON-RPC 2.0 /ahp"| M3_SERVER
    M3_SERVER --> M0_RESIL
    M3_SERVER --> GIT
    M4_HARD --> M3_SERVER
    M4_HARD --> STORAGE

    M5_CLIENT <-->|"WS /events & RPC"| M5_SERVER
    M5_SERVER --> M0_RESIL
    M6_HARD --> M5_CLIENT
    M6_HARD --> M5_SERVER
    M5_CLIENT --> STORAGE

    classDef planned fill:#1e293b,stroke:#64748b,color:#e2e8f0
    classDef built fill:#166534,stroke:#22c55e,color:#ffffff
    classDef external fill:#0f172a,stroke:#475569,stroke-dasharray: 5 5,color:#94a3b8

    class M0_TYPES,M0_ADAPTERS,M0_RESIL,M0_PROTO,M1_AGENT built
    class M2_HARD,M3_CLIENT,M3_SERVER,M4_HARD,M5_CLIENT,M5_SERVER,M6_HARD planned
    class LLMS,GIT,STORAGE,VSCODE external
```

