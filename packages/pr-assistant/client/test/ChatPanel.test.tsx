import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatMessage } from "@self-evolving/pr-assistant-shared";
import { ChatPanel } from "../src/ChatPanel.js";
import { cleanup, render, setInputValue, submitForm } from "./test-utils.js";

afterEach(() => {
  cleanup();
});

const initialMessages: ChatMessage[] = [
  {
    id: "m1",
    role: "user",
    content: "Summarize the diff",
    timestamp: "2026-01-01T00:00:00Z",
    source: "web",
  },
  {
    id: "m2",
    role: "assistant",
    content: "This PR introduces the ELK diagram renderer.",
    timestamp: "2026-01-01T00:00:02Z",
    source: "ahp",
  },
];

describe("ChatPanel", () => {
  it("renders messages with role and source badges and optional streaming text", () => {
    const view = render(
      <ChatPanel
        messages={initialMessages}
        streamingText="Analyzing edge routing..."
        onSend={() => {}}
      />
    );

    expect(view.getByText("Summarize the diff")).toBeTruthy();
    expect(view.getByText("This PR introduces the ELK diagram renderer.")).toBeTruthy();
    expect(view.getByTestId("chat-source-m1").textContent).toBe("web");
    expect(view.getByTestId("chat-source-m2").textContent).toBe("ahp");
    expect(view.getByTestId("chat-streaming").textContent).toContain(
      "Analyzing edge routing..."
    );
  });

  it("preserves unsent draft text when messages prop updates from external AHP events", () => {
    const onSend = vi.fn();
    const view = render(<ChatPanel messages={initialMessages} onSend={onSend} />);

    const input = view.getByTestId("chat-draft-input") as HTMLTextAreaElement;
    setInputValue(input, "Wait, check the padding on compound nodes");
    expect(input.value).toBe("Wait, check the padding on compound nodes");

    // External AHP message arrives and triggers a rerender with new messages
    const nextMessages: ChatMessage[] = [
      ...initialMessages,
      {
        id: "m3",
        role: "assistant",
        content: "Checklist updated via AHP.",
        timestamp: "2026-01-01T00:00:05Z",
        source: "ahp",
      },
    ];
    view.rerender(<ChatPanel messages={nextMessages} onSend={onSend} />);

    expect(view.getByText("Checklist updated via AHP.")).toBeTruthy();
    expect((view.getByTestId("chat-draft-input") as HTMLTextAreaElement).value).toBe(
      "Wait, check the padding on compound nodes"
    );

    // Explicit submit sends the draft and clears the input
    const form = view.getByTestId("chat-form") as HTMLFormElement;
    submitForm(form);

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith("Wait, check the padding on compound nodes");
    expect((view.getByTestId("chat-draft-input") as HTMLTextAreaElement).value).toBe("");
  });

  it("ignores empty or whitespace-only submissions", () => {
    const onSend = vi.fn();
    const view = render(<ChatPanel messages={[]} onSend={onSend} />);

    const input = view.getByTestId("chat-draft-input") as HTMLTextAreaElement;
    setInputValue(input, "   \n  ");
    submitForm(view.getByTestId("chat-form") as HTMLFormElement);

    expect(onSend).not.toHaveBeenCalled();
  });
});
