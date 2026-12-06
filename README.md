# Self-Evolving Dev Tools

A TypeScript monorepo implementing and production-hardening the three self-evolving developer tool projects inspired by Steve Sanderson's NDC Oslo 2026 talk — each delivered in **Phase A (As-Is Demo)** and **Phase B (Production-Hardened)** modes.

## Projects Overview

- **Shared Core (`packages/core`)**: Unified streaming `ModelProvider` and stateful `AgentSession` abstractions with adapters for OpenAI, Anthropic, Gemini, GitHub Copilot SDK, and a deterministic `MockModelProvider`; Zod-first `defineTool`; `ResilientModelProvider` (per-chunk stall watchdog, exponential backoff, circuit breaker); and reusable hardening primitives (`PathJail`, `ApprovalGate`, `OutputGuard`).
- **Project 1 — Coding Agent Harness (`packages/agent-harness`)**: A two-loop CLI coding agent with `read_file`/`write_file`/`shell`, context compaction (`none`, `naive`, `summarize`, and background epoch-guarded compaction), parallel depth-capped sub-agents, cross-session memory, and Phase B hardening (`execFile` command policy + env scrubbing, JSONL crash-safe session logs, SHA-256 optimistic file locks, token-budgeted memory retrieval, and a repeatable eval suite).
- **Project 2 — Self-Modifying PR Review Assistant + ELK + AHP (`packages/pr-assistant`)**: A React + `elkjs` interactive architecture diagram and PR review checklist app with isolated `git worktree` checkouts, an Agent Host Protocol (AHP) JSON-RPC 2.0 WebSocket server (`/ahp`) connectable from VS Code or the built-in secondary client, `node:sqlite` WAL persistence with buffered `lastSeenSeq` delta replay, transactional self-modification staging with a blue/green auto-rollback supervisor, and WS/AHP auth hardening.
- **Project 3 — Vibe OS: Hallucinated UI Desktop (`packages/vibe-os`)**: A Windows XP-inspired desktop shell where apps are generated on demand by per-window LLM actors using incremental DOM diffs, an Infinite App Catalog, and OS-style cross-app `open_file`/`save_file` dialogs — hardened in Phase B with `<iframe sandbox="allow-scripts">`, per-render CSP nonces, DOMPurify sanitization, `MessageChannel` + `sessionNonce` verification, Zod JSON diffs with retry feedback, deterministic compute tools (`math_eval`, `date_calc`, `query_records`), IndexedDB storage, and instant 0-LLM-call pinned app templates.

---

## Step-by-Step Instructions to Run the Applications

### Step 1: Prerequisites & Setup

Ensure you have **Node.js 24+** (`node --version`) and **npm 11+** installed.

```bash
# 1. Install dependencies across all workspaces
npm install

# 2. Typecheck & build all TypeScript project references
npm run build

# 3. (Optional) Verify the full test suite (415 tests)
npm test
```

### Step 2: Configure an LLM Provider (for Interactive Apps)

All scripted `demo:*` commands run **100% offline** using the built-in `MockModelProvider` (no API keys required).  
To run the interactive CLI or web applications against a live LLM, export `LLM_PROVIDER` and the corresponding API key in your terminal:

| Provider | Required Environment Variables | Optional Variables |
| :--- | :--- | :--- |
| **OpenAI** | `LLM_PROVIDER=openai`, `OPENAI_API_KEY=...` | `OPENAI_MODEL`, `OPENAI_BASE_URL` |
| **Anthropic** | `LLM_PROVIDER=anthropic`, `ANTHROPIC_API_KEY=...` | `ANTHROPIC_MODEL`, `ANTHROPIC_BASE_URL` |
| **Google Gemini** | `LLM_PROVIDER=gemini`, `GEMINI_API_KEY=...` | `GEMINI_MODEL`, `GEMINI_BASE_URL` |
| **GitHub Copilot SDK** | `LLM_PROVIDER=copilot` (requires `@github/copilot-sdk` auth) | `COPILOT_MODEL` |
| **Offline Mock (Default)** | `LLM_PROVIDER=mock` (or unset) | — |

Example (OpenAI):

```bash
export LLM_PROVIDER=openai
export OPENAI_API_KEY="your-api-key"
```

---

### Step 3: Run the Offline Scripted Demos (Fastest Walkthrough)

Each milestone has a standalone, self-contained demo script you can run immediately without API keys:

```bash
# Shared Core streaming + tool-calling demo
npm run demo:core

# Project 1: Coding Agent Harness (Phase A as-is & Phase B hardened + evals)
npm run demo:p1-phase-a
npm run demo:p1-phase-b
npm run eval -w @self-evolving/agent-harness

# Project 2: PR Review Assistant + ELK + AHP (Phase A & Phase B supervised self-mod)
npm run demo:p2-phase-a
npm run demo:p2-phase-b

# Project 3: Vibe OS (Phase A as-is & Phase B sandboxed + compute tools + pinning)
npm run demo:p3-phase-a
npm run demo:p3-phase-b
```

---

### Step 4: Run Project 1 — Coding Agent Harness (Interactive CLI REPL)

1. Export your `LLM_PROVIDER` and API key (see Step 2).
2. Start the interactive REPL in your current working directory:

```bash
npm run repl -w @self-evolving/agent-harness
```

Optional environment variables:
- `COMPACTION_MODE`: `summarize` (default), `naive`, or `none`
- `MAX_CONTEXT_TOKENS`: custom token ceiling to test compaction (e.g., `MAX_CONTEXT_TOKENS=1000`)

Type prompts at the `> ` prompt, or type `exit` / `quit` to leave.

---

### Step 5: Run Project 2 — PR Review Assistant + ELK + AHP (Web App)

1. **Terminal 1 — Start the backend server** (binds to `127.0.0.1:3001`):

```bash
npm run dev -w @self-evolving/pr-assistant-server
```

This exposes:
- Browser WebSocket: `ws://127.0.0.1:3001/ws`
- AHP JSON-RPC 2.0 WebSocket (for VS Code or secondary clients): `ws://127.0.0.1:3001/ahp`
- Health check: `http://127.0.0.1:3001/healthz`

*(Override the port with `PORT=3001` if needed.)*

2. **Terminal 2 — Start the Vite React frontend**:

```bash
npm run dev -w @self-evolving/pr-assistant-client
```

3. Open **`http://127.0.0.1:5173`** in your browser to inspect the interactive `elkjs` architecture diagram, review checklist, streaming chat, and self-modification banner.

---

### Step 6: Run Project 3 — Vibe OS: Hallucinated UI Desktop (Web App)

1. **Terminal 1 — Start the Vibe OS actor server** (binds to `127.0.0.1:3002`, **Phase B hardened mode enabled by default**):

```bash
npm run dev -w @self-evolving/vibe-os-server
```

This exposes:
- Desktop WebSocket: `ws://127.0.0.1:3002/ws`
- Health check: `http://127.0.0.1:3002/healthz`

*(Optional: set `VIBE_PHASE_A=1` to run the server in Phase A XML-diff demo mode, or override `PORT=3002`.)*

2. **Terminal 2 — Start the Vite React XP Desktop shell**:

```bash
npm run dev -w @self-evolving/vibe-os-client
```

3. Open **`http://127.0.0.1:5174`** in your browser:
   - Launch built-in apps (**Calculator**, **Notepad**, **To-Do Pro**) from the desktop icons or **Start** menu.
   - Search or invent new apps in the **Infinite App Catalog** panel.
   - Click the **Pin (`📍`)** button in any window titlebar to cache a sanitized snapshot with deterministic tool bindings in IndexedDB for instant 0-LLM-call re-opening.

---

## Documentation

- [docs/DESIGN.md](docs/DESIGN.md) — Unified architecture, security design, and live build status diagram
- [docs/DESIGN_REVIEW.md](docs/DESIGN_REVIEW.md) — Multi-council architecture & security review ledger
- [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md) — TDD milestone plan (`M0`–`M6`)
