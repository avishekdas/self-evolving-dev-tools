import { afterEach, describe, expect, it } from "vitest";
import type { ChecklistState } from "@self-evolving/pr-assistant-shared";
import { ChecklistSidebar } from "../src/ChecklistSidebar.js";
import { cleanup, render } from "./test-utils.js";

afterEach(() => {
  cleanup();
});

describe("ChecklistSidebar", () => {
  it("renders all three status badges (yes, no, pending), labels, notes, and summary counts", () => {
    const checklist: ChecklistState = {
      items: [
        {
          id: "c1",
          label: "Unit tests added",
          status: "yes",
          note: "All 12 tests passing",
        },
        {
          id: "c2",
          label: "No breaking API changes",
          status: "no",
          note: "Removed legacy endpoint /v1/foo",
        },
        {
          id: "c3",
          label: "Security review completed",
          status: "pending",
        },
      ],
    };

    const view = render(<ChecklistSidebar checklist={checklist} />);

    expect(view.getByText("Unit tests added")).toBeTruthy();
    expect(view.getByText("All 12 tests passing")).toBeTruthy();
    expect(view.getByText("No breaking API changes")).toBeTruthy();
    expect(view.getByText("Removed legacy endpoint /v1/foo")).toBeTruthy();
    expect(view.getByText("Security review completed")).toBeTruthy();

    const yesBadge = view.getByTestId("checklist-badge-c1");
    const noBadge = view.getByTestId("checklist-badge-c2");
    const pendingBadge = view.getByTestId("checklist-badge-c3");

    expect(yesBadge.getAttribute("data-status")).toBe("yes");
    expect(noBadge.getAttribute("data-status")).toBe("no");
    expect(pendingBadge.getAttribute("data-status")).toBe("pending");

    const summary = view.getByTestId("checklist-summary");
    expect(summary.textContent).toContain("1 passed");
    expect(summary.textContent).toContain("1 failed");
    expect(summary.textContent).toContain("1 pending");
  });

  it("renders an empty state when there are no checklist items", () => {
    const view = render(<ChecklistSidebar checklist={{ items: [] }} />);
    expect(view.getByTestId("checklist-empty")).toBeTruthy();
    expect(view.getByTestId("checklist-summary").textContent).toContain("0 passed");
  });
});
