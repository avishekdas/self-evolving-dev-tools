# Building Vibe OS: A Zero-Code Hallucinated UI Desktop (As-Is & Production-Hardened)

In the final act of his NDC Oslo 2026 talk, Steve Sanderson pushes self-evolving software to a provocative extreme: instead of asking an AI to write code that you then build, ship, and run to draw a user interface, what if you skip the code entirely and let the AI generate and update the UI directly? He demonstrates this with **Vibe OS**, a Windows XP-styled desktop shell where every application—from Notepad and Calculator to Internet Explorer and an infinite app catalog—has zero application code behind it.

This guide documents how to recreate Vibe OS **as-is** in TypeScript/Node.js with the GitHub Copilot SDK, followed by **deep architectural upgrades** to turn the experiment's core ideas (such as user-described custom sidebars and tabs) into safe, deterministic, production-ready generative UI.

---

## 1. The Desktop Shell & Per-Window Copilot SDK Sessions

Vibe OS starts with a minimal Windows XP-inspired desktop shell: a taskbar, a launcher for built-in apps (`Notepad`, `Calculator`, `Settings`, `Internet Explorer`), and draggable window frames. Initially, opening any app renders only an empty gray box because no app logic exists.

To bring each window to life, opening a window spawns a dedicated **Copilot SDK session** on the backend (or over WebSocket/RPC from the browser):

1. **System Prompt**: Instructs the model to act as an application UI simulator, output **self-contained HTML** in a Windows XP visual style, assign **unique `id` attributes** to every interactive or mutable element, and follow included examples of available controls.
2. **Initial Render Prompt**: Sends the requested app name and the window's inner pixel dimensions, instructing the model to render *only* the interior content—never the outer window chrome.

Because the UI is generated fresh on each launch, opening `Calculator` twice produces two different layouts, which Steve notes is part of the fun of the prototype.

### Reference Window Session Manager (`src/vibeSession.ts`)

```typescript
export interface WindowSession {
  windowId: string;
  appName: string;
  history: Array<{ role: "system" | "user" | "assistant"; content: string }>;
}

export function createVibeSystemPrompt(): string {
  return [
    "You simulate a desktop application UI inside a Windows XP-style window.",
    "Return ONLY self-contained HTML for the window interior (never include outer window chrome).",
    "Use classic Windows XP styling (beveled buttons, Tahoma/Segoe UI, #ECE9D8 panels).",
    "CRITICAL: Assign a unique id attribute to every button, input, and container that may change.",
  ].join("\n");
}

export function buildInitialUiPrompt(appName: string, width: number, height: number): string {
  return `Produce an initial UI for the application "${appName}". Fit within ${width}x${height}px.`;
}
```

---

## 2. Event-Driven HTML Diff Engine (`click` / `change` -> `replace` / `append`)

Static HTML alone cannot compute `4 + 8 = 12`. To make the hallucinated UI interactive without writing per-app JavaScript, the shell attaches **one global DOM event listener** inside each window container:

- Clicking any button logs and forwards a `click` event with the target element's `id`.
- Editing any input or textarea forwards a `change` event with the element's `id` and current `value`.

On each event, the shell sends a prompt to that window's Copilot SDK session describing the user's action and asking for the **smallest possible HTML diff** using a custom selector syntax (`replace <selector> <html...>` or `append <selector> <html...>`). Because the session retains the full conversation history—`clicked 4`, `clicked +`, `clicked 8`, `clicked =`—the model knows the intermediate state and returns a diff updating the display to `12` (and even an approximate `sqrt(12)`).

### Reference Event Bridge & Deterministic Diff Applier (`src/diffEngine.ts`)

```typescript
export interface DiffCommand {
  op: "replace" | "append";
  selector: string;
  html: string;
}

export function parseDiffCommands(raw: string): DiffCommand[] {
  const commands: DiffCommand[] = [];
  const blockRegex = /^(replace|append)\s+([^\n]+)\n([\s\S]*?)(?=^(?:replace|append)\s+|(?![\s\S]))/gm;
  let match: RegExpExecArray | null;

  while ((match = blockRegex.exec(raw.trim())) !== null) {
    commands.push({
      op: match[1] as "replace" | "append",
      selector: match[2].trim(),
      html: match[3].trim(),
    });
  }
  return commands;
}

export function applyDiffsToWindow(container: HTMLElement, commands: DiffCommand[]): void {
  for (const cmd of commands) {
    const target = container.querySelector(cmd.selector);
    if (!target) continue;

    if (cmd.op === "replace") {
      target.outerHTML = cmd.html;
    } else if (cmd.op === "append") {
      target.insertAdjacentHTML("beforeend", cmd.html);
    }
  }
}

export function attachWindowEventBridge(
  container: HTMLElement,
  onUserEvent: (payload: { type: "click" | "change"; id: string; value?: string }) => void
): () => void {
  const handleClick = (e: Event) => {
    const el = (e.target as HTMLElement)?.closest("[id]");
    if (el) onUserEvent({ type: "click", id: el.id });
  };

  const handleChange = (e: Event) => {
    const el = e.target as HTMLInputElement | HTMLTextAreaElement;
    if (el?.id) onUserEvent({ type: "change", id: el.id, value: el.value });
  };

  container.addEventListener("click", handleClick);
  container.addEventListener("change", handleChange);

  return () => {
    container.removeEventListener("click", handleClick);
    container.removeEventListener("change", handleChange);
  };
}
```

With this single bridge in place, even `Internet Explorer` works against a fictional, hallucinated web—searching `"NDC Oslo"` returns synthesized results and clickable links that navigate to further generated pages.

---

## 3. Infinite App Catalog & Cross-App File Persistence

Steve extends Vibe OS with two capabilities that showcase why generative UI is compelling beyond novelty:

### Infinite App Catalog

A desktop search bar sends the user's query to an agent with the instruction: *"Make up 3 to 7 desktop apps matching the user's query"* (returning app names and icons). Searching `"copilot ultimate for cats"` generates niche entries like **Cat Pilot**, which immediately launches into its own interactive window session when clicked.

### Cross-App Persistent Load / Save File Pickers

Relying solely on conversation history means state disappears when the window closes or the context compacts. To persist data, Steve equips each window's Copilot SDK session with `open_file` and `save_file` tools that trigger OS-style file-picker dialogs backed by browser `localStorage`:

1. In **Notepad**, type a to-do list (`1. build vibe...`) and click **Save** (`todo.md`). The agent invokes `save_file`, persisting the text to `localStorage`.
2. Close or restart, search for and open **To-Do Pro** (a completely different hallucinated app), and click **File -> Open** to load `todo.md`.
3. Because there is no rigid binary file format, **To-Do Pro** reads the raw markdown text and renders it as an interactive clickable checklist.

| Feature | Mechanism in Vibe OS | Demonstrated Behavior |
| :--- | :--- | :--- |
| **App Launcher** | LLM generates 3–7 `{ name, icon }` entries | `"copilot ultimate for cats"` -> **Cat Pilot** |
| **File Save** | `save_file` tool + modal picker -> `localStorage` | Notepad saves `todo.md` |
| **File Load** | `open_file` tool + modal picker <- `localStorage` | **To-Do Pro** parses `todo.md` into a clickable checklist |

---

## 4. Deep Architectural Upgrades: Hardening Generative UI for Real Applications

Steve concludes that while nobody should ship an entire blank-box operating system, the underlying pattern is genuinely practical for **user-customizable sidebars, tabs, and micro-tools** inside real applications—where a user describes a workflow they want, the app generates a UI bound to real data, and the user can save layouts that work. To use this pattern safely in production, apply four architectural upgrades.

| Subsystem | As-Is Prototype | Production Architectural Upgrade |
| :--- | :--- | :--- |
| **HTML Rendering** | Raw `outerHTML` / `insertAdjacentHTML` in host DOM | Sandboxed `<iframe sandbox="allow-scripts">` + DOMPurify + strict CSP |
| **Diff Protocol** | Custom regex-parsed `replace` / `append` text | Zod-validated JSON Patch / structured op schema |
| **Computation** | LLM guesses arithmetic (`sqrt(12)`) | Deterministic host tools (`math_eval`, `query_records`) bound to UI actions |
| **State & Reuse** | `localStorage` + fresh layout every launch | IndexedDB / backend storage + pinned UI template caching |

### 1. Strict DOM Sandboxing & XSS Prevention

Injecting LLM-generated HTML directly into the host page's DOM allows prompt-injected or hallucinated `<script>` tags, `onerror=` handlers, or `javascript:` links to access cookies, auth tokens, and parent APIs:

- **Sanitize Every Fragment**: Pass all initial HTML and every diff fragment through `DOMPurify.sanitize(html, { FORBID_TAGS: ["script", "iframe", "object"], FORBID_ATTR: ["onerror", "onload", "onclick"] })` before touching the DOM.
- **Isolate in a Sandboxed Iframe**: Render each generative widget inside `<iframe sandbox="allow-scripts">` (without `allow-same-origin`) and communicate exclusively via `window.postMessage` using a strict Content Security Policy (`default-src 'none'; style-src 'unsafe-inline'`).

### 2. Typed JSON Diff Schema & Deterministic Compute Tools

Regex-parsing custom `replace` / `append` blocks breaks easily when the model outputs extra prose or nested selectors. Replace it with structured JSON outputs validated by Zod (`{ ops: [{ op: "replace" | "append" | "setAttr", selector: string, html?: string, attr?: Record<string, string> }] }`). Equally important, attach **deterministic tools** to the session—such as a math evaluator, date calculator, or typed data-query tool—so the model delegates calculations to real code before emitting the UI diff.

### 3. Pinning & Caching Successful UIs

Re-generating the same sidebar on every page load is slow, expensive, and disorienting when buttons move around. Implement Steve's suggested workflow: once a user generates a custom tab or sidebar they like, let them **Pin / Save** the verified HTML template plus its event-to-tool bindings in IndexedDB or your backend database so subsequent opens render instantaneously and deterministically.
