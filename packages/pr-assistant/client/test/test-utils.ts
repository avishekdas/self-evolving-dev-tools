import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

interface MountedRoot {
  root: Root;
  container: HTMLDivElement;
}

const mountedRoots: MountedRoot[] = [];

export interface RenderResult {
  container: HTMLDivElement;
  rerender: (ui: ReactElement) => void;
  unmount: () => void;
  getByTestId: (id: string) => HTMLElement;
  queryByTestId: (id: string) => HTMLElement | null;
  getByText: (text: string | RegExp) => HTMLElement;
  queryByText: (text: string | RegExp) => HTMLElement | null;
}

function findByText(container: HTMLElement, text: string | RegExp): HTMLElement | null {
  const all = Array.from(container.querySelectorAll<HTMLElement>("*"));
  for (const el of all) {
    // Prefer leaf-most or exact text match
    const content = el.textContent ?? "";
    const matches = typeof text === "string" ? content.trim() === text : text.test(content);
    if (matches) {
      // Check if a child also matches; if so, skip parent to return most specific node
      const childMatches = Array.from(el.children).some((child) => {
        const c = child.textContent ?? "";
        return typeof text === "string" ? c.trim() === text : text.test(c);
      });
      if (!childMatches) {
        return el;
      }
    }
  }
  return null;
}

export function render(ui: ReactElement): RenderResult {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  mountedRoots.push({ root, container });

  act(() => {
    root.render(ui);
  });

  const rerender = (nextUi: ReactElement) => {
    act(() => {
      root.render(nextUi);
    });
  };

  const unmount = () => {
    act(() => {
      root.unmount();
    });
    container.remove();
  };

  const queryByTestId = (id: string): HTMLElement | null =>
    container.querySelector<HTMLElement>(`[data-testid="${id}"]`);

  const getByTestId = (id: string): HTMLElement => {
    const el = queryByTestId(id);
    if (!el) {
      throw new Error(`Unable to find element with data-testid="${id}"`);
    }
    return el;
  };

  const queryByText = (text: string | RegExp): HTMLElement | null =>
    findByText(container, text);

  const getByText = (text: string | RegExp): HTMLElement => {
    const el = queryByText(text);
    if (!el) {
      throw new Error(`Unable to find element with text: ${String(text)}`);
    }
    return el;
  };

  return {
    container,
    rerender,
    unmount,
    getByTestId,
    queryByTestId,
    getByText,
    queryByText,
  };
}

export function cleanup(): void {
  while (mountedRoots.length > 0) {
    const item = mountedRoots.pop();
    if (!item) continue;
    act(() => {
      item.root.unmount();
    });
    item.container.remove();
  }
}

export function setInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string
): void {
  const proto =
    el instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  act(() => {
    descriptor?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

export function clickElement(el: Element): void {
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

export function submitForm(form: HTMLFormElement): void {
  act(() => {
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}

export async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

export async function waitFor(
  assertion: () => void,
  timeoutMs = 3000
): Promise<void> {
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      assertion();
      return;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError ?? new Error("waitFor timed out");
}
