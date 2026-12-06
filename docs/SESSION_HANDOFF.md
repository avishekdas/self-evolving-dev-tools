# Session Handoff Ledger

## Active Milestone & Last Completed Boundary
- **Milestone**: M0 Complete → Ready for **M1 — Project 1 Phase A: Custom Coding Agent Harness (As-Is Demo)**
- **Last Completed Boundary**: Boundary 3 (Post-Milestone Gate for M0)

## Completed Files & Verified Commands
- `packages/core`: `types.ts`, `tool.ts`, `tokens.ts`, `protocol/index.ts`, `adapters/{mock,openai,anthropic,gemini,copilot-sdk}.ts`, `resilience.ts`, `factory.ts`, `index.ts`, `demo.ts`.
- Verified commands:
  - `npm run build` (`tsc -b`): 0 errors
  - `npm run typecheck` (`tsc -b --noEmit`): 0 errors
  - `npm test`: 6 test files, 46/46 tests passed in 375ms
  - `npm run demo:core`: passed (streaming + tool execution + token usage)
- Updated `docs/DESIGN.md` §8 (`M0_TYPES,M0_ADAPTERS,M0_RESIL,M0_PROTO` marked `built` / green) and `docs/IMPLEMENTATION_PLAN.md` (`M0` checked `✅`).

## Exact Next Entry Point
- **M1.0 (Scaffold & Contracts)**: Create `packages/agent-harness/package.json`, `tsconfig.json`, `src/types.ts` (and add reference to root `tsconfig.json`), then launch **M1 Parallel Lanes A, B, C** (`agent.ts`, `core-tools.ts`+`memory.ts`, `compaction.ts`+`subagent.ts`).

## Open Decisions / Environment Notes
- Node.js `v24.22.1`, npm `11.19.1`, Vitest `3.2.7`.
- All unit/integration tests run 100% offline with zero external API calls.
