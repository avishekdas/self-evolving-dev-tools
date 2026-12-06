import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  FilePickerRpcRequest,
  FilePickerRpcResponse,
} from "@self-evolving/vibe-os-shared";
import {
  DEFAULT_FILE_STORE_KEY,
  LocalStorageFileStore,
  validateFilename,
} from "../src/file-store.js";
import { FilePickerModal } from "../src/FilePickerModal.js";
import type { VibeFileStore } from "../src/types.js";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

interface MountedRoot {
  root: Root;
  container: HTMLDivElement;
}

const mountedRoots: MountedRoot[] = [];

function renderUi(ui: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push({ root, container });

  act(() => {
    root.render(ui);
  });

  return {
    container,
    getByRole(role: string, options?: { name?: string | RegExp }): HTMLElement {
      const candidates = Array.from(
        container.querySelectorAll<HTMLElement>(
          role === "button" ? `button, [role="button"]` : `[role="${role}"]`
        )
      );
      const match = candidates.find((el) => {
        if (!options?.name) return true;
        const label = (
          el.getAttribute("aria-label") ??
          el.textContent ??
          ""
        ).trim();
        return typeof options.name === "string"
          ? label === options.name
          : options.name.test(label);
      });
      if (!match) {
        throw new Error(
          `Unable to find element with role="${role}"${
            options?.name ? ` name=${String(options.name)}` : ""
          }`
        );
      }
      return match;
    },
    getByText(text: string | RegExp): HTMLElement {
      const all = Array.from(container.querySelectorAll<HTMLElement>("*"));
      for (const el of all) {
        const content = (el.textContent ?? "").trim();
        const matches =
          typeof text === "string" ? content === text : text.test(content);
        if (matches) {
          const childMatches = Array.from(el.children).some((child) => {
            const c = (child.textContent ?? "").trim();
            return typeof text === "string" ? c === text : text.test(c);
          });
          if (!childMatches) {
            return el;
          }
        }
      }
      throw new Error(`Unable to find element with text: ${String(text)}`);
    },
    getFilenameInput(): HTMLInputElement {
      const input = container.querySelector<HTMLInputElement>('input[type="text"]');
      if (!input) {
        throw new Error("Unable to find filename text input");
      }
      return input;
    },
  };
}

function cleanup(): void {
  while (mountedRoots.length > 0) {
    const item = mountedRoots.pop();
    if (!item) continue;
    act(() => {
      item.root.unmount();
    });
    item.container.remove();
  }
}

function clickElement(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

function setInputValue(el: HTMLInputElement, value: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    "value"
  );
  act(() => {
    descriptor?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function pressEscape(): void {
  act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
      })
    );
  });
}

afterEach(() => {
  cleanup();
});

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

describe("validateFilename", () => {
  it("accepts clean filenames and trims surrounding spaces", () => {
    expect(validateFilename("todo.md")).toEqual({ ok: true, normalized: "todo.md" });
    expect(validateFilename("notes-2026.txt")).toEqual({
      ok: true,
      normalized: "notes-2026.txt",
    });
    expect(validateFilename("budget_q1.json")).toEqual({
      ok: true,
      normalized: "budget_q1.json",
    });
    expect(validateFilename("  draft.txt  ")).toEqual({
      ok: true,
      normalized: "draft.txt",
    });
  });

  it("rejects empty or whitespace-only filenames", () => {
    expect(validateFilename("").ok).toBe(false);
    expect(validateFilename("   ").ok).toBe(false);
  });

  it("rejects path separators and traversal sequences", () => {
    expect(validateFilename("dir/file.txt").ok).toBe(false);
    expect(validateFilename("dir\\file.txt").ok).toBe(false);
    expect(validateFilename("../secret.txt").ok).toBe(false);
    expect(validateFilename("..").ok).toBe(false);
    expect(validateFilename("foo..bar.txt").ok).toBe(false);
    expect(validateFilename(".").ok).toBe(false);
  });

  it("rejects control characters", () => {
    expect(validateFilename("bad\x00name.txt").ok).toBe(false);
    expect(validateFilename("bad\nname.txt").ok).toBe(false);
    expect(validateFilename("bad\tname.txt").ok).toBe(false);
    expect(validateFilename("bad\x7fname.txt").ok).toBe(false);
  });

  it("rejects filenames longer than 128 characters", () => {
    const exact = "a".repeat(128);
    const tooLong = "a".repeat(129);
    expect(validateFilename(exact)).toEqual({ ok: true, normalized: exact });
    expect(validateFilename(tooLong).ok).toBe(false);
  });
});

describe("LocalStorageFileStore", () => {
  it("writes, lists sorted ascending, reads, and deletes files using injectable Storage", () => {
    const storage = createMemoryStorage();
    const store = new LocalStorageFileStore(storage);

    expect(store.listFiles()).toEqual([]);

    const savedZ = store.writeFile("zeta.txt", "last");
    const savedA = store.writeFile("alpha.md", "first");
    const savedM = store.writeFile("middle.json", '{"ok":true}');

    expect(savedA.filename).toBe("alpha.md");
    expect(savedA.content).toBe("first");
    expect(typeof savedA.updatedAt).toBe("string");

    const listed = store.listFiles();
    expect(listed.map((f) => f.filename)).toEqual([
      "alpha.md",
      "middle.json",
      "zeta.txt",
    ]);

    expect(store.readFile("middle.json")?.content).toBe('{"ok":true}');
    expect(store.readFile("missing.txt")).toBeNull();
    expect(store.readFile("../escape.txt")).toBeNull();

    // Persisted under default namespace key
    expect(storage.getItem(DEFAULT_FILE_STORE_KEY)).not.toBeNull();

    // Reloading from same storage preserves files
    const store2 = new LocalStorageFileStore(storage);
    expect(store2.listFiles().map((f) => f.filename)).toEqual([
      "alpha.md",
      "middle.json",
      "zeta.txt",
    ]);

    store.deleteFile("middle.json");
    expect(store.readFile("middle.json")).toBeNull();
    expect(store.listFiles().map((f) => f.filename)).toEqual([
      "alpha.md",
      "zeta.txt",
    ]);
    expect(savedZ.filename).toBe("zeta.txt");
    expect(savedM.filename).toBe("middle.json");
  });

  it("supports custom namespace key, handles corrupted storage, and throws on invalid filename in writeFile", () => {
    const storage = createMemoryStorage();
    storage.setItem("custom:files:v2", "{not valid json");
    const store = new LocalStorageFileStore(storage, "custom:files:v2");

    expect(store.listFiles()).toEqual([]);

    store.writeFile("notes.txt", "hello");
    expect(storage.getItem("custom:files:v2")).not.toBeNull();
    expect(storage.getItem(DEFAULT_FILE_STORE_KEY)).toBeNull();

    expect(() => store.writeFile("../evil.txt", "nope")).toThrow();
  });

  it("falls back to in-memory storage when Storage is null", () => {
    const store = new LocalStorageFileStore(null);
    store.writeFile("mem.txt", "in-memory");
    expect(store.readFile("mem.txt")?.content).toBe("in-memory");
    store.deleteFile("mem.txt");
    expect(store.readFile("mem.txt")).toBeNull();
  });
});

describe("FilePickerModal", () => {
  it("never auto-executes save_file or open_file on mount", () => {
    const store = new LocalStorageFileStore(createMemoryStorage());
    store.writeFile("existing.txt", "hello");
    const onRespond = vi.fn<(res: FilePickerRpcResponse) => void>();

    const saveReq: FilePickerRpcRequest = {
      rpcId: "rpc-1",
      windowId: "win-1",
      toolCallId: "tc-1",
      kind: "save_file",
      suggestedFilename: "auto.txt",
      content: "should not auto-save",
    };

    renderUi(<FilePickerModal request={saveReq} store={store} onRespond={onRespond} />);
    expect(onRespond).not.toHaveBeenCalled();
    expect(store.readFile("auto.txt")).toBeNull();

    cleanup();

    const openReq: FilePickerRpcRequest = {
      rpcId: "rpc-2",
      windowId: "win-1",
      toolCallId: "tc-2",
      kind: "open_file",
      suggestedFilename: "existing.txt",
    };

    renderUi(<FilePickerModal request={openReq} store={store} onRespond={onRespond} />);
    expect(onRespond).not.toHaveBeenCalled();
  });

  it("renders Save File dialog with preview, persists file on Save, and emits ok response", () => {
    const store = new LocalStorageFileStore(createMemoryStorage());
    store.writeFile("budget_q1.json", '{"total": 100}');
    const onRespond = vi.fn<(res: FilePickerRpcResponse) => void>();

    const request: FilePickerRpcRequest = {
      rpcId: "rpc-save-1",
      windowId: "win-notes",
      toolCallId: "tc-save-1",
      kind: "save_file",
      suggestedFilename: "todo.md",
      content: "- Buy milk\n- Ship M5",
      prompt: "Save your todo list",
    };

    const view = renderUi(
      <FilePickerModal request={request} store={store} onRespond={onRespond} />
    );

    const dialog = view.getByRole("dialog", { name: "Save File" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(view.getByText("Save your todo list")).toBeTruthy();
    expect(view.getByText("budget_q1.json")).toBeTruthy();
    expect(view.getByText(/- Buy milk/)).toBeTruthy();

    const input = view.getFilenameInput();
    expect(input.value).toBe("todo.md");

    clickElement(view.getByRole("button", { name: "Save" }));

    expect(store.readFile("todo.md")?.content).toBe("- Buy milk\n- Ship M5");
    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond).toHaveBeenCalledWith({
      rpcId: "rpc-save-1",
      windowId: "win-notes",
      status: "ok",
      filename: "todo.md",
    });
  });

  it("renders Open File dialog, lets user click a file from the list, and emits file content on Open", () => {
    const store = new LocalStorageFileStore(createMemoryStorage());
    store.writeFile("notes-2026.txt", "Meeting notes");
    store.writeFile("todo.md", "- Task A");
    const onRespond = vi.fn<(res: FilePickerRpcResponse) => void>();

    const request: FilePickerRpcRequest = {
      rpcId: "rpc-open-1",
      windowId: "win-editor",
      toolCallId: "tc-open-1",
      kind: "open_file",
    };

    const view = renderUi(
      <FilePickerModal request={request} store={store} onRespond={onRespond} />
    );

    const dialog = view.getByRole("dialog", { name: "Open File" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");

    clickElement(view.getByText("notes-2026.txt"));

    const input = view.getFilenameInput();
    expect(input.value).toBe("notes-2026.txt");

    clickElement(view.getByRole("button", { name: "Open" }));

    expect(onRespond).toHaveBeenCalledTimes(1);
    expect(onRespond).toHaveBeenCalledWith({
      rpcId: "rpc-open-1",
      windowId: "win-editor",
      status: "ok",
      filename: "notes-2026.txt",
      content: "Meeting notes",
    });
  });

  it("shows inline validation error (role=alert) for invalid filenames without calling onRespond", () => {
    const store = new LocalStorageFileStore(createMemoryStorage());
    const onRespond = vi.fn<(res: FilePickerRpcResponse) => void>();

    const request: FilePickerRpcRequest = {
      rpcId: "rpc-save-invalid",
      windowId: "win-1",
      toolCallId: "tc-invalid",
      kind: "save_file",
      suggestedFilename: "../escape.txt",
      content: "data",
    };

    const view = renderUi(
      <FilePickerModal request={request} store={store} onRespond={onRespond} />
    );

    clickElement(view.getByRole("button", { name: "Save" }));

    const alert = view.getByRole("alert");
    expect(alert.textContent).toBeTruthy();
    expect(onRespond).not.toHaveBeenCalled();
    expect(store.listFiles()).toEqual([]);

    // Fixing the filename clears the error and allows saving
    setInputValue(view.getFilenameInput(), "valid.txt");
    clickElement(view.getByRole("button", { name: "Save" }));
    expect(store.readFile("valid.txt")?.content).toBe("data");
    expect(onRespond).toHaveBeenCalledWith({
      rpcId: "rpc-save-invalid",
      windowId: "win-1",
      status: "ok",
      filename: "valid.txt",
    });
  });

  it("shows inline error (role=alert) when opening a nonexistent file without calling onRespond", () => {
    const store = new LocalStorageFileStore(createMemoryStorage());
    const onRespond = vi.fn<(res: FilePickerRpcResponse) => void>();

    const request: FilePickerRpcRequest = {
      rpcId: "rpc-open-missing",
      windowId: "win-1",
      toolCallId: "tc-missing",
      kind: "open_file",
      suggestedFilename: "does-not-exist.txt",
    };

    const view = renderUi(
      <FilePickerModal request={request} store={store} onRespond={onRespond} />
    );

    clickElement(view.getByRole("button", { name: "Open" }));

    const alert = view.getByRole("alert");
    expect(alert.textContent).toMatch(/not found/i);
    expect(onRespond).not.toHaveBeenCalled();
  });

  it("calls onRespond with cancelled status when Cancel button is clicked or Escape is pressed", () => {
    const store = new LocalStorageFileStore(createMemoryStorage());
    const onRespond = vi.fn<(res: FilePickerRpcResponse) => void>();

    const request: FilePickerRpcRequest = {
      rpcId: "rpc-cancel-1",
      windowId: "win-1",
      toolCallId: "tc-cancel-1",
      kind: "open_file",
    };

    const view = renderUi(
      <FilePickerModal request={request} store={store} onRespond={onRespond} />
    );

    clickElement(view.getByRole("button", { name: "Cancel" }));
    expect(onRespond).toHaveBeenCalledWith({
      rpcId: "rpc-cancel-1",
      windowId: "win-1",
      status: "cancelled",
    });

    onRespond.mockClear();
    pressEscape();
    expect(onRespond).toHaveBeenCalledWith({
      rpcId: "rpc-cancel-1",
      windowId: "win-1",
      status: "cancelled",
    });
  });

  it("supports cross-app save in one window and open in another window via shared store", () => {
    const store = new LocalStorageFileStore(createMemoryStorage());
    const onSaveRespond = vi.fn<(res: FilePickerRpcResponse) => void>();

    const saveView = renderUi(
      <FilePickerModal
        request={{
          rpcId: "rpc-x-1",
          windowId: "win-app-a",
          toolCallId: "tc-x-1",
          kind: "save_file",
          suggestedFilename: "shared.md",
          content: "# Cross-app payload",
        }}
        store={store}
        onRespond={onSaveRespond}
      />
    );

    clickElement(saveView.getByRole("button", { name: "Save" }));
    expect(onSaveRespond).toHaveBeenCalledWith({
      rpcId: "rpc-x-1",
      windowId: "win-app-a",
      status: "ok",
      filename: "shared.md",
    });

    cleanup();

    const onOpenRespond = vi.fn<(res: FilePickerRpcResponse) => void>();
    const openView = renderUi(
      <FilePickerModal
        request={{
          rpcId: "rpc-x-2",
          windowId: "win-app-b",
          toolCallId: "tc-x-2",
          kind: "open_file",
        }}
        store={store}
        onRespond={onOpenRespond}
      />
    );

    clickElement(openView.getByText("shared.md"));
    clickElement(openView.getByRole("button", { name: "Open" }));
    expect(onOpenRespond).toHaveBeenCalledWith({
      rpcId: "rpc-x-2",
      windowId: "win-app-b",
      status: "ok",
      filename: "shared.md",
      content: "# Cross-app payload",
    });
  });

  it("works with an async VibeFileStore implementation", async () => {
    const backing = new LocalStorageFileStore(createMemoryStorage());
    backing.writeFile("async-note.txt", "Async body");

    const asyncStore: VibeFileStore = {
      listFiles: async () => backing.listFiles(),
      readFile: async (name) => backing.readFile(name),
      writeFile: async (name, content) => backing.writeFile(name, content),
      deleteFile: async (name) => backing.deleteFile(name),
    };

    const onRespond = vi.fn<(res: FilePickerRpcResponse) => void>();
    const view = renderUi(
      <FilePickerModal
        request={{
          rpcId: "rpc-async-1",
          windowId: "win-async",
          toolCallId: "tc-async-1",
          kind: "open_file",
        }}
        store={asyncStore}
        onRespond={onRespond}
      />
    );

    await act(async () => {
      await Promise.resolve();
    });

    clickElement(view.getByText("async-note.txt"));
    clickElement(view.getByRole("button", { name: "Open" }));

    await act(async () => {
      await Promise.resolve();
    });

    expect(onRespond).toHaveBeenCalledWith({
      rpcId: "rpc-async-1",
      windowId: "win-async",
      status: "ok",
      filename: "async-note.txt",
      content: "Async body",
    });
  });
});
