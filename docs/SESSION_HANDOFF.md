# Session Handoff Ledger

## Active Milestone & Last Completed Boundary
- **Milestone**: M1 Complete → Ready for **M2 — Project 1 Phase B: Production-Hardened Agent Harness**
- **Last Completed Boundary**: Boundary 3 (Post-Milestone Gate for M1)

## Completed Files & Verified Commands
- `packages/core` (M0): `types.ts`, `tool.ts`, `tokens.ts`, `protocol/index.ts`, `adapters/{mock,openai,anthropic,gemini,copilot-sdk}.ts`, `resilience.ts`, `factory.ts`, `index.ts`, `demo.ts`.
- `packages/agent-harness` (M1): `types.ts`, `agent.ts`, `compaction.ts`, `tools/{core-tools,memory,subagent}.ts`, `repl.ts`, `index.ts`, `demo.ts`.
- Verified commands:
  - `npm run typecheck` (`tsc -b`): 0 errors
  - `npm test`: 12 test files, 94/94 tests passed in 702ms
  - `npm run demo:core` & `npm run demo:p1-phase-a`: both passed
- Updated `docs/DESIGN.md` §8 (`M0_*` and `M1_AGENT` marked `built` / green) and `docs/IMPLEMENTATION_PLAN.md` (`M0` and `M1` checked `✅`).

## Exact Next Entry Point
- **M2 Parallel Lanes A, B, C** (100% disjoint, purely additive hardening modules — zero wiring until `M2.4`):
  - Lane A: `packages/core/src/hardening/{path-jail,approval}.ts`, `packages/agent-harness/src/hardening/command-policy.ts`
  - Lane B: `packages/core/src/hardening/output-guard.ts`, `packages/agent-harness/src/hardening/{session-log,file-locks}.ts`
  - Lane C: `packages/agent-harness/src/hardening/{background-compaction,memory-retriever,scoped-subagent}.ts`
- After Lanes A/B/C unit tests pass, execute `M2.4` Integration + `eval/` suite + `npm run demo:p1-phase-b`.

## Open Decisions / Environment Notes
- Node.js `v24.22.1`, npm `11.19.1`, Vitest `3.2.7`.
- All 94 tests run offline in <1s.
