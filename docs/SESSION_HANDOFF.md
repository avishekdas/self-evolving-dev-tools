# Session Handoff Ledger

## Active Milestone & Last Completed Boundary
- **Milestone**: M3 Complete → Ready for **M4 — Project 2 Phase B: Safe Transactional Self-Modification & Production AHP**
- **Last Completed Boundary**: Boundary 3 (Post-Milestone Gate for M3)

## Completed Files & Verified Commands
- `packages/core` (M0 + M2 hardening): `types.ts`, `tool.ts`, `tokens.ts`, `protocol/index.ts`, `adapters/*`, `resilience.ts`, `factory.ts`, `hardening/{path-jail,approval,output-guard}.ts`, `index.ts`, `demo.ts`.
- `packages/agent-harness` (M1 + M2 Phase B): `types.ts`, `agent.ts`, `compaction.ts`, `tools/*`, `repl.ts`, `hardening/*`, `eval/*`, `demo.ts`, `demo-phase-b.ts`.
- `packages/pr-assistant` (M3 Phase A):
  - `shared/src/index.ts` (browser-safe Zod wire contracts for Diagram, Checklist, `/ws`, and AHP JSON-RPC 2.0 + channel URIs).
  - `server/src/{types,worktree,github,review-tools,session-store,index,demo-phase-a}.ts` + `server/src/ahp/{protocol,server,client}.ts`.
  - `client/src/{ArchitectureDiagram,ChecklistSidebar,ChatPanel,App,main}.tsx` + `client/src/ws-client.ts`.
- Verified commands:
  - `npm run typecheck` (`tsc -b`): 0 errors across all 5 TS project references
  - `npm test`: 32 test files, 213/213 tests passed in 4.32s
  - `npm run build -w @self-evolving/pr-assistant-client`: Vite production build succeeded
  - `npm run demo:p2-phase-a`: passed cleanly
- Updated `docs/DESIGN.md` §8 (`M0_*`, `M1_AGENT`, `M2_HARD`, `M3_CLIENT`, `M3_SERVER` marked `built` / green) and `docs/IMPLEMENTATION_PLAN.md` (`M0`–`M3` checked `✅`).

## Exact Next Entry Point
- **M4 Parallel Lanes A, B, C** (100% disjoint, purely additive modules — zero wiring until `M4.4`):
  - Lane A: `packages/pr-assistant/server/src/sqlite-store.ts`, `src/ahp/replay.ts` (`node:sqlite` WAL + read-only mode + buffered-subscribe-then-replay)
  - Lane B: `packages/pr-assistant/server/src/self-mod/{staging,supervisor}.ts`, `packages/pr-assistant/client/src/SelfModBanner.tsx` (staging worktree + isolated verification + blue/green supervisor + auto-rollback)
  - Lane C: `packages/pr-assistant/server/src/security/ws-auth.ts`, `src/worktree-gc.ts` (Bearer/ticket auth with hashed `timingSafeEqual`, exact `Origin`/`Host` allowlists, lease-aware worktree GC)
- After Lanes A/B/C unit tests pass, execute `M4.4` Integration + `npm run demo:p2-phase-b`.

## Open Decisions / Environment Notes
- Node.js `v24.22.1`, npm `11.19.1`, Vitest `3.2.7`, React `19`, Vite `6`, `elkjs`.
- Note: WebSocket loopback tests (`ahp.test.ts`, `server-e2e.test.ts`) bind `127.0.0.1` ephemeral port `0` and require loopback socket access outside the sandbox.
