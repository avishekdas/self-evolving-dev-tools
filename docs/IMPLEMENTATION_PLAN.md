# Self-Evolving Dev Tools — TDD Milestone Implementation Plan (v2 — Post-Planner Review)

**Source of Truth**: `docs/DESIGN.md` (v2 — Post-Council Review) & `docs/DESIGN_REVIEW.md`  
**Methodology**: Strict Red → Green → Refactor TDD (Vitest), Contract-First → Disjoint Parallel Lanes → Integration Wiring, Milestone-Based Demoable Delivery, North Star Review Gate after every milestone, and ~60% Context Handoff Checkpoints.

---

## Global Execution Protocol

1. **Strict TDD Discipline**: Every task starts with failing Vitest tests (`Red`), minimal clean implementation (`Green`), and refactor (`Refactor`). Zero skipped or flaky tests.
2. **Zero-Collision Parallel Lanes**: Every milestone follows a strict 3-stage pattern:
   - **Stage 1 (`Mx.0` / `Mx.1` Sequential Contracts)**: Package scaffolding, shared wire types, and interfaces. Must pass `npm run typecheck`.
   - **Stage 2 (Parallel Lanes A / B / C)**: Strictly disjoint files with zero cross-lane wiring or shared-file edits. Safe for concurrent subagent execution.
   - **Stage 3 (`Mx.4` Integration, Wiring, Demo & North Star Gate)**: Wires lanes together, runs full `npm run typecheck && npm test`, executes the milestone's standardized `npm run demo:*` script, performs the North Star audit, and updates the live status diagram in `docs/DESIGN.md`.
3. **Live Progress Tracking (Mandatory)**:
   - **Step Checkmarks (`docs/IMPLEMENTATION_PLAN.md`)**: As each step (`Mx.0`, `Mx.1`, `Lane A/B/C`, `Mx.4`, Demo, North Star Review) is completed and verified green, immediately mark it with a green checkmark (`✅`) in this file (e.g., `- [ ] **M0.0**` → `- [x] ✅ **M0.0**`).
   - **Architecture Diagram Coloring (`docs/DESIGN.md` §8)**: At the end of every milestone (`M0`–`M6`), move that milestone's component node IDs from `class ... planned` to `class ... built` (green `#166534` / `#22c55e`) in the Unified Architecture & Deployment Diagram in `docs/DESIGN.md`.
4. **~60% Context Handoff Rule**:
   - Never interrupt an in-flight Red → Green cycle or active refactor.
   - **3 Safe Stop Boundaries**:
     1. *Post-Contract* (`Mx.0`/`Mx.1` passes `tsc -b`).
     2. *Post-Lanes / Pre-Integration* (Lanes A/B/C isolated unit tests are green, before `Mx.4` wiring — explicitly designated in `M0`, `M2`, `M3`, `M4`).
     3. *Post-Milestone Gate* (after `Mx.4` demo + North Star Review pass).
   - **Clean-State Precondition**: `npm run typecheck && npm test` must be 100% green (and committed to git) before writing `docs/SESSION_HANDOFF.md`.
   - **Fixed `docs/SESSION_HANDOFF.md` Template**:
     - `Active Milestone & Last Completed Boundary`
     - `Completed Files & Verified Commands` (exact `tsc -b` + `vitest` output summary)
     - `Exact Next Entry Point` (next step/lane, target files, first Red test)
     - `Open Decisions / Environment Notes`

---

## Milestone Overview & Dependency Graph

```mermaid
flowchart LR
    M0["M0: Monorepo & packages/core"] --> M1["M1: P1 Phase A (Agent Harness As-Is)"]
    M1 --> M2["M2: P1 Phase B (Hardened Harness)"]
    M2 --> M3["M3: P2 Phase A (PR Assistant + ELK + AHP)"]
    M3 --> M4["M4: P2 Phase B (Transactional Self-Mod + SQLite + Auth)"]
    M4 --> M5["M5: P3 Phase A (Vibe OS As-Is)"]
    M5 --> M6["M6: P3 Phase B (Sandboxed Vibe OS + Compute + Pinning)"]
```

---

## M0 — Monorepo Foundation & Shared Core (`packages/core`)

**Goal**: Establish the TS Project References monorepo, dual-environment Vitest harness, and shared `ModelProvider` / `AgentSession` / `defineTool` / `ResilientModelProvider` core.

### Sequential Contracts
- [x] ✅ **M0.0 (Workspace Bootstrap)**: Initialize git repo (`.gitignore`), root `package.json` (`npm workspaces`), `tsconfig.node.json` (`NodeNext`, `composite: true`), `tsconfig.client.json` (`Bundler`, `react-jsx`), dual-environment `vitest.config.ts` (workspace `src/` `resolve.alias`, `node` default + `jsdom` for `**/client/test/**`, `@testing-library/react`, `fake-indexeddb`), and `docs/SESSION_HANDOFF.md`.
- [x] ✅ **M0.1 (Core Contracts)**: Create `packages/core/package.json`, `tsconfig.json`, and implement TDD-first `src/types.ts`, `src/tool.ts` (`defineTool` + Zod contravariance erasure + `safeParse` + JSON Schema), `src/tokens.ts`, and browser-safe `src/protocol/index.ts` (`test/tool.test.ts`, `test/tokens.test.ts`). Verify `npm run typecheck`.

### Parallel Lanes (100% Disjoint)
- [x] ✅ **Lane B — Mock Provider & Resilience** (`packages/core/src/adapters/mock.ts`, `src/resilience.ts`):
  - *TDD*: `test/mock.test.ts`, `test/resilience.test.ts` — predicate-based routing, `calls` log, `assertAllConsumed()`, per-chunk stream stall watchdog (`vi.useFakeTimers()`), exponential backoff with injected `rng`/`sleep` on `429`/`5xx`, non-retry on `400 context_overflow`, circuit breaker transitions.
  - *Impl*: `MockModelProvider` and `ResilientModelProvider`.
- [x] ✅ **Lane C — Real Provider Adapters & Copilot SDK Session** (`packages/core/src/adapters/openai.ts`, `anthropic.ts`, `gemini.ts`, `copilot-sdk.ts`):
  - *TDD*: `test/adapters.test.ts` — SSE stream parsing & request formatting with mocked `fetch`, `CopilotSdkSession` (`AgentSession` streaming & tool wrapping with mocked `@github/copilot-sdk`), and lazy-import fallback when `@github/copilot-sdk` is absent (`AR-1`).
  - *Impl*: All 4 provider adapters.

> **Intra-Milestone ~60% Handoff Checkpoint**: Safe pause after Lanes B & C unit tests are green, before `M0.4`.

### Integration, Demo & Gate
- [x] ✅ **M0.4 Integration**: Implement `packages/core/src/factory.ts` (`createModelProviderFromEnv`, `createAgentSessionFromEnv` + `test/factory.test.ts`) and `src/index.ts` barrel exports.
- [x] ✅ **Demoable Piece**: `npm run demo:core` runs a streaming multi-step tool-calling session against `MockModelProvider` (or live provider via `LLM_PROVIDER=...`) printing streamed deltas, tool execution, and `{ inputTokens, outputTokens }`.
- [x] ✅ **North Star Review & Diagram Update**: Confirm `tsc -b` topological build, `vitest` runs against `src/` in <3s, and `@self-evolving/core/protocol` has zero Node imports; turn `M0_TYPES,M0_ADAPTERS,M0_RESIL,M0_PROTO` green (`built`) in `docs/DESIGN.md` §8.

---

## M1 — Project 1 Phase A: Custom Coding Agent Harness (As-Is Demo)

**Goal**: Faithfully recreate Steve Sanderson's NDC Oslo 2026 coding agent harness demo.

### Sequential Contracts
- [x] ✅ **M1.0 (Scaffold & Contracts)**: Create `packages/agent-harness/package.json`, `tsconfig.json`, and `src/types.ts` (defining `CompactionStrategy`, `AgentOptions`, and `SessionFactory` interface). Verify `npm run typecheck`.

### Parallel Lanes (100% Disjoint)
- [x] ✅ **Lane A — Nested-Loop Agent** (`packages/agent-harness/src/agent.ts`):
  - *TDD*: `test/agent.test.ts` — inner tool loop termination, `maxToolIterations` cap, concurrent `Promise.all` for `read-only` tools, serialized execution for `workspace-write` tools, `AgentSession` streaming events, and pluggable `CompactionStrategy` hook.
  - *Impl*: `Agent` (`HarnessSession`).
- [x] ✅ **Lane B — Core Tools & Cross-Session Memory** (`packages/agent-harness/src/tools/core-tools.ts`, `src/tools/memory.ts`):
  - *TDD*: `test/core-tools.test.ts`, `test/memory.test.ts` — `read_file` (full + `startLine`/`endLine`), `write_file` (auto-mkdir), `shell` execution in workspace, `store_memory` append, and `buildSystemPromptWithMemories` injection across restarts.
  - *Impl*: `core-tools.ts` and `memory.ts`.
- [x] ✅ **Lane C — Compaction & Parallel Sub-Agents** (`packages/agent-harness/src/compaction.ts`, `src/tools/subagent.ts`):
  - *TDD*: `test/compaction.test.ts`, `test/subagent.test.ts` — `none` throwing `context_overflow` past 1,000 tokens, `naive` amnesia, `summarize` preserving system prompt + user facts, `spawn_subagent` using injected `SessionFactory` (no circular import on `agent.ts`), `allowedModels` validation, parallel fan-out, and `maxDepth` recursion guard.
  - *Impl*: `compaction.ts` and `subagent.ts`.

### Integration, Demo & Gate
- [x] ✅ **M1.4 Integration**: Implement `src/repl.ts`, `src/index.ts`, and scripted demo runner wiring `Agent` + tools + compaction + sub-agents + memory.
- [x] ✅ **Demoable Piece**: `npm run demo:p1-phase-a` (interactive CLI + scripted walkthrough) reproducing all 5 stage demos: `readme.md` read, `index.js` Fibonacci generation/run, 1,000-token compaction (naive vs. summary), parallel 2-model code review sub-agents, and cross-session `"who and where am I"` memory.
- [x] ✅ **North Star Review, Diagram Update & Handoff**: Compare against `project-1` §§1–4; turn `M1_AGENT` green (`built`) in `docs/DESIGN.md` §8; update `docs/SESSION_HANDOFF.md`.

---

## M2 — Project 1 Phase B: Production-Hardened Agent Harness

**Goal**: Harden every Project 1 subsystem per `project-1` §5 and the Security/Protocols Council reviews.

### Parallel Lanes (100% Disjoint — Purely Additive Modules, Zero Wiring)
- [x] ✅ **Lane A — Path Jail, Command Policy & Approval Gate** (`packages/core/src/hardening/path-jail.ts`, `packages/core/src/hardening/approval.ts`, `packages/agent-harness/src/hardening/command-policy.ts`):
  - *TDD*: `test/path-jail.test.ts` (traversal `../`, escaping & **dangling symlinks**, protected paths `.git/`, `.env`, `memories.txt`), `test/command-policy.test.ts` (metacharacter chaining `&&`/`;`/`$()`, `git -c` & `find -exec` safe-flag rejection per `SEC-3`, `execFile` read-only allowlist, allowlist-only env scrubbing), `test/approval.test.ts` (serialized prompts, create + overwrite + `store_memory` gating).
  - *Impl*: All three standalone modules.
- [x] ✅ **Lane B — Output Guard, JSONL Persistence & Optimistic File Locks** (`packages/core/src/hardening/output-guard.ts`, `packages/agent-harness/src/hardening/session-log.ts`, `packages/agent-harness/src/hardening/file-locks.ts`):
  - *TDD*: `test/output-guard.test.ts` (spill >12k chars to `.agent-tmp/tool-<id>.log`, head/tail + `read_file` range follow-up), `test/session-log.test.ts` (mutex serialization, trailing torn-line crash recovery, `tmp + fsync + rename` compaction rewrite), `test/file-locks.test.ts` (`wx` new-file conflict, external edit SHA-256 mismatch, `CONFLICT_DELETED`, per-path mutex, sequential self-edit update).
  - *Impl*: All three standalone modules.
- [x] ✅ **Lane C — Background Compaction, Token-Budgeted Memory & Sub-Agent Ceiling** (`packages/agent-harness/src/hardening/background-compaction.ts`, `src/hardening/memory-retriever.ts`, `src/hardening/scoped-subagent.ts`):
  - *TDD*: `test/background-compaction.test.ts` (`historyEpoch` CAS rejecting stale swap after hard compaction, tool-group boundary alignment, 75%/92% watermarks, abort on shutdown), `test/memory-budget.test.ts` (token-budgeted retrieval), `test/subagent-ceiling.test.ts` (host-enforced non-escalatable `read-only` ceiling).
  - *Impl*: All three standalone modules.

> **Intra-Milestone ~60% Handoff Checkpoint**: Safe pause after Lanes A, B, and C unit tests are green, before `M2.4`.

### Integration, Demo & Gate
- [x] ✅ **M2.4 Integration**: Export hardening primitives from `packages/core/src/index.ts`; wire Phase B modules into `core-tools.ts`, `memory.ts`, `subagent.ts`, `agent.ts`, and `repl.ts`; build repeatable `packages/agent-harness/src/eval/` benchmark suite.
- [x] ✅ **Demoable Piece**: `npm run demo:p1-phase-b` (hardened CLI walkthrough) + `npm run eval -w @self-evolving/agent-harness` passing all security, conflict, compaction, and multi-step benchmarks.
- [x] ✅ **North Star Review, Diagram Update & Handoff**: Audit against `project-1` §5 and `DESIGN_REVIEW.md` (`SEC-3`, `SEC-5`, `DS-2`, `AR-4`); turn `M2_HARD` green (`built`) in `docs/DESIGN.md` §8; update `docs/SESSION_HANDOFF.md`.

---

## M3 — Project 2 Phase A: Self-Modifying PR Review Assistant + ELK + AHP (As-Is Demo)

**Goal**: Build the interactive React + `elkjs` PR Review Assistant, `git worktree` isolation, self-hosting/self-modifying loop, and spec-aligned AHP WebSocket server + secondary test client.

### Sequential Contracts
- [x] ✅ **M3.0 (Shared Contracts & Scaffold)**: Create `packages/pr-assistant/shared` (browser-safe Zod schemas for `DiagramNode`, `DiagramEdge`, `ChecklistState`, `/ws` messages, AHP JSON-RPC 2.0 envelopes + tests), plus `server/package.json`, `server/tsconfig.json`, `server/src/types.ts` (`SessionStore`, `SessionEventBus` interfaces), and `client/package.json`, `client/tsconfig.json`, `client/vite.config.ts`. Verify `npm run typecheck`.

### Parallel Lanes (100% Disjoint)
- [x] ✅ **Lane A — Git Worktrees, GitHub Fetch & Review Tools** (`packages/pr-assistant/server/src/worktree.ts`, `github.ts`, `review-tools.ts`):
  - *TDD*: `test/worktree.test.ts` (temp bare repo with `-c commit.gpgsign=false`, PR number `/^\d+$/` validation, serialized git queue, ref-counted leases, startup `git worktree prune`), `test/github.test.ts` (local fixture + mocked REST), `test/review-tools.test.ts` (`update_diagram`, `update_checklist`, `inspect_diff`, explicit self-mod confirmation guard).
  - *Impl*: `worktree.ts`, `github.ts`, `review-tools.ts`.
- [x] ✅ **Lane B — Session Bus, AHP Server & Secondary AHP Client** (`packages/pr-assistant/server/src/session-store.ts`, `ahp/protocol.ts`, `ahp/server.ts`, `ahp/client.ts`):
  - *TDD*: `test/ahp.test.ts` (channel URI routing `ahp-root://`, `ahp-session:/<id>`, `sessions/list|subscribe|prompt`, bidirectional `client.<tool>` tunneling, multi-client broadcast sync on ephemeral port `0`, `serverBootId` handshake, bounded per-socket send queue eviction per `DS-1`).
  - *Impl*: In-memory `SessionStore`, `SessionEventBus`, AHP server, and secondary CLI/test client.
- [x] ✅ **Lane C — React + `elkjs` Frontend** (`packages/pr-assistant/client/src/*`):
  - *TDD*: `test/ArchitectureDiagram.test.tsx` (nodes, nested children with `elk.padding`, `edge.sections` `<path>`s + arrowheads + 12px click hit-targets, `e.stopPropagation()`, selection reconciliation, cancellation guard), `test/ChecklistSidebar.test.tsx` (green/red/slate badges), `test/ChatPanel.test.tsx` (preserves unsent draft across external AHP updates per `FE-1`), `test/ws-client.test.ts` (`serverBootId` snapshot reset, reconnect, `import.meta.hot.dispose`).
  - *Impl*: `ArchitectureDiagram.tsx`, `ChecklistSidebar.tsx`, `ChatPanel.tsx`, `ws-client.ts`, `App.tsx`.

> **Intra-Milestone ~60% Handoff Checkpoint**: Safe pause after Lanes A, B, and C unit tests are green, before `M3.4`.

### Integration, Demo & Gate
- [x] ✅ **M3.4 Integration**: Implement `packages/pr-assistant/server/src/index.ts` (`127.0.0.1:3001`, `/ws`, `/ahp`, `/healthz`) wiring Lanes A & B, plus end-to-end integration test.
- [x] ✅ **Demoable Piece**: `npm run demo:p2-phase-a` boots the server on a local bare-repo PR fixture + Vite client + scripted secondary AHP client showing interactive ELK diagram drill-down, live self-mod HMR tweak, and real-time multi-client checklist sync (also connectable from VS Code).
- [x] ✅ **North Star Review, Diagram Update & Handoff**: Compare against `project-2` §§1–4 and `FE-1`; turn `M3_CLIENT,M3_SERVER` green (`built`) in `docs/DESIGN.md` §8; update `docs/SESSION_HANDOFF.md`.

---

## M4 — Project 2 Phase B: Safe Transactional Self-Modification & Production AHP

**Goal**: Add crash-safe SQLite WAL persistence, buffered reconnect replay, transactional Git self-modification with auto-rollback, auth/origin/host hardening, and worktree GC.

### Parallel Lanes (100% Disjoint — Purely Additive Modules, Zero Wiring)
- [x] ✅ **Lane A — SQLite WAL Store & Buffered Replay** (`packages/pr-assistant/server/src/sqlite-store.ts`, `src/ahp/replay.ts`):
  - *TDD*: `test/sqlite-store.test.ts` (Node 24 `node:sqlite` WAL persistence across restarts, read-only mode rejecting writes per `DS-4`, single-transaction `(snapshot, snapshotSeq)` read, `minRetainedSeq` gap fallback), `test/replay-sync.test.ts` (buffered-subscribe-then-replay verifying zero dropped/duplicated/reordered events under concurrent emits).
  - *Impl*: `SqliteSessionStore` and `ReplayController`.
- [x] ✅ **Lane B — Transactional Self-Mod Staging, Supervisor & UI Banner** (`packages/pr-assistant/server/src/self-mod/staging.ts`, `src/self-mod/supervisor.ts`, `packages/pr-assistant/client/src/SelfModBanner.tsx`):
  - *TDD*: `test/staging.test.ts` (`self-mod/<ts>` worktree creation, isolated-env `VerificationRunner` stripping live secrets & blocking `.git/hooks`/`config` writes per `SEC-2`, compiler error feedback, live checkout promotion), `test/supervisor.test.ts` (unit tests with injected `ProcessLauncher` + real OS child-process test with `good-server.mjs` and `crash-server.mjs` on ephemeral ports verifying read-only green `/healthz` → blue drain → green promote and auto-rollback in <1s per `DS-4`), `test/SelfModBanner.test.tsx`.
  - *Impl*: `staging.ts`, `supervisor.ts`, `SelfModBanner.tsx`.
- [x] ✅ **Lane C — WS/AHP Security Middleware & Lease-Aware Worktree GC** (`packages/pr-assistant/server/src/security/ws-auth.ts`, `src/worktree-gc.ts`):
  - *TDD*: `test/security-ws.test.ts` (reject `?token=` query auth, enforce `Authorization: Bearer` / single-use upgrade ticket on `/ws` and `/ahp` with hashed `timingSafeEqual`, exact `Origin` & `Host` allowlists, tunneled tool allowlist & output cap), `test/worktree-gc.test.ts` (TTL cleanup skipping worktrees with active leases).
  - *Impl*: `ws-auth.ts` and `worktree-gc.ts`.

> **Intra-Milestone ~60% Handoff Checkpoint**: Safe pause after Lanes A, B, and C unit tests are green, before `M4.4`.

### Integration, Demo & Gate
- [x] ✅ **M4.4 Integration**: Wire `SqliteSessionStore`, `ReplayController`, `ws-auth.ts`, `worktree-gc.ts`, read-only boot + drain hooks into `server/src/index.ts` and `ahp/server.ts`, and mount `SelfModBanner.tsx` in `client/src/App.tsx`.
- [x] ✅ **Demoable Piece**: `npm run demo:p2-phase-b` runs the supervised PR Assistant demonstrating: (1) broken self-mod edit rejected/rolled back while preserving SQLite state; (2) valid self-mod edit swapping cleanly with `lastSeenSeq` delta replay.
- [x] ✅ **North Star Review, Diagram Update & Handoff**: Audit against `project-2` §5 and `SEC-2`, `SEC-4`, `DS-1`, `DS-4`; turn `M4_HARD` green (`built`) in `docs/DESIGN.md` §8; update `docs/SESSION_HANDOFF.md`.

---

## M5 — Project 3 Phase A: Vibe OS Hallucinated UI Desktop (As-Is Demo)

**Goal**: Recreate Steve Sanderson's Windows XP zero-code hallucinated UI desktop with per-window sessions, event-driven HTML diffs, Infinite App Catalog, and cross-app `open_file`/`save_file`.

### Sequential Contracts
- [x] ✅ **M5.0 (Shared Contracts & Scaffold)**: Create `packages/vibe-os/shared` (browser-safe Zod schemas for `DiffOp`, `UiEvent` + `formState`, `FilePickerRpc`, `CatalogApp`, `PinBinding` + tests), plus `server/package.json`, `server/tsconfig.json`, `client/package.json`, `client/tsconfig.json`, `client/vite.config.ts`. Verify `npm run typecheck`.

### Parallel Lanes (100% Disjoint)
- [x] ✅ **Lane A — Per-Window Actor Server, Diff Parser & Catalog** (`packages/vibe-os/server/src/vibe-session.ts`, `diff-parser.ts`, `catalog.ts`):
  - *TDD*: `test/diff-parser.test.ts` (Phase A `replace`/`append` regex → `DiffOp[]`), `test/vibe-session.test.ts` (single-concurrency per-window actor, `domVersion` fencing, `pendingRpcs` timeout/cancel/disconnect cleanup, modal queue), `test/catalog.test.ts` (3–7 generated apps).
  - *Impl*: `vibe-session.ts`, `diff-parser.ts`, `catalog.ts`.
- [x] ✅ **Lane B — XP Desktop Shell & Pure Diff Applier** (`packages/vibe-os/client/src/apply-diff-ops.ts`, `DirectSurface.tsx`, `Desktop.tsx`, `WindowFrame.tsx`):
  - *TDD*: `test/apply-diff-ops.test.ts` (`replace`, `append`, `remove`, `setAttr` updating live `.value`/`.checked`), `test/Desktop.test.tsx` (launcher, taskbar minimize/restore, window clamping, busy indicator, `submit`/`<a>` `preventDefault`, ignoring `click` on `<input type="text">`/`<textarea>` & dropping stale `domVersion` diffs per `FE-2`, `formState` attachment on click; accepts modal slot prop).
  - *Impl*: XP shell and Phase A `DirectSurface` (gated behind explicit demo flag).
- [x] ✅ **Lane C — OS File Picker Modal & Cross-App Storage** (`packages/vibe-os/client/src/FilePickerModal.tsx`, `file-store.ts`):
  - *TDD*: `test/FilePickerModal.test.tsx` (explicit user confirmation required, cancel emits `{ status: "cancelled" }`, filename validation, `localStorage` save/load round-trip).
  - *Impl*: `FilePickerModal.tsx` and `localStorage` store.

### Integration, Demo & Gate
- [x] ✅ **M5.4 Integration**: Implement `packages/vibe-os/server/src/index.ts` (HTTP/WS server) and wire `FilePickerModal` + `file-store.ts` into `Desktop.tsx`.
- [x] ✅ **Demoable Piece**: `npm run demo:p3-phase-a` launches Vibe OS desktop demonstrating Calculator (`4 + 8 = 12`), Infinite App Catalog (`"copilot ultimate for cats"` → **Cat Pilot**), and cross-app `todo.md` save in Notepad → open in **To-Do Pro**.
- [x] ✅ **North Star Review, Diagram Update & Handoff**: Compare against `project-3` §§1–3 and `DS-3`, `FE-2`; turn `M5_CLIENT,M5_SERVER` green (`built`) in `docs/DESIGN.md` §8; update `docs/SESSION_HANDOFF.md`.

---

## M6 — Project 3 Phase B: Production-Hardened Generative UI

**Goal**: Harden Vibe OS with strict iframe/CSP/DOMPurify sandboxing, Zod JSON diffs, deterministic compute tools, and IndexedDB + Pin/Save template caching.

### Parallel Lanes (100% Disjoint — Purely Additive Modules, Zero Wiring)
- [x] ✅ **Lane A — Sandboxed Iframe, CSP Nonce & DOMPurify** (`packages/vibe-os/client/src/sanitizer.ts`, `iframe-runtime.ts`, `SandboxSurface.tsx`):
  - *TDD*: `test/sanitizer.test.ts` (blocks `<script>`, `onerror`, SVG `xlink:href`, `javascript:`, `<base>`, `<meta>`, `<form>`, `<iframe>`, `<template>`, `formaction`, unauthorized `setAttr` attributes per `SEC-1`), `test/iframe-runtime.test.ts` (direct DOM tests for `preventDefault`, `formState`, `focus` on `pointerdown`, `applyOps`), `test/SandboxSurface.test.tsx` (verifies `sandbox="allow-scripts"`, CSP nonce without `'unsafe-inline'`, drops spoofed `origin: "null"` `MessageEvent`s with mismatched `source`/`sessionNonce` per `SEC-1`).
  - *Impl*: `sanitizer.ts`, `iframe-runtime.ts`, `SandboxSurface.tsx`.
- [x] ✅ **Lane B — Typed JSON Diffs & Deterministic Compute Tools** (`packages/vibe-os/server/src/json-diff.ts`, `compute-tools.ts`):
  - *TDD*: `test/json-diff.test.ts` (Zod `DiffOp[]` validation + retry-with-error feedback on malformed JSON), `test/compute-tools.test.ts` (`math_eval` exact `sqrt(12)`, precedence, division-by-zero, zero `eval()`; `date_calc`; `query_records`).
  - *Impl*: `json-diff.ts` and `compute-tools.ts`.
- [x] ✅ **Lane C — IndexedDB Storage & Pinned Template Cache** (`packages/vibe-os/client/src/idb-file-store.ts`, `TemplatePinStore.ts`):
  - *TDD*: `test/TemplatePinStore.test.ts` (injects `sanitize` fn; tests save/load re-sanitized HTML snapshot, instant 0-LLM-call open, declarative `PinBinding` matching → <5ms deterministic tool execution, unmatched event fallback to LLM session; IndexedDB persistence via `fake-indexeddb`).
  - *Impl*: `idb-file-store.ts` and `TemplatePinStore.ts`.

### Integration, Demo & Gate
- [x] ✅ **M6.4 Integration**: Wire `SandboxSurface` + drag `pointer-events` guard + Pin/Save button into `WindowFrame.tsx` and `Desktop.tsx`, wire `json-diff.ts` + `compute-tools.ts` into `vibe-session.ts`, and connect `TemplatePinStore` with `sanitizer.ts`.
- [x] ✅ **Demoable Piece**: `npm run demo:p3-phase-b` launches hardened Vibe OS in strict sandboxed iframe mode: (1) Calculator computes exact `Math.sqrt(12)` via `math_eval`; (2) injected XSS payload is stripped/blocked by DOMPurify + CSP nonce; (3) pinning an app and re-opening renders instantaneously with deterministic tool bindings and 0 LLM calls.
- [x] ✅ **Final North Star Review & Diagram Update**: Full monorepo `npm run typecheck && npm test` green across all 4 packages (`core`, `agent-harness`, `pr-assistant`, `vibe-os`), verification of all 3 project North Stars, and turn `M6_HARD` green (`built`) in `docs/DESIGN.md` §8 (all components green!).
