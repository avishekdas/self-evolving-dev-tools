import { afterEach, describe, expect, it, vi } from "vitest";
import { SelfModBanner } from "../src/SelfModBanner.js";
import { cleanup, clickElement, render } from "./test-utils.js";

afterEach(() => {
  cleanup();
});

describe("SelfModBanner", () => {
  it("renders nothing when status is idle", () => {
    const view = render(<SelfModBanner status="idle" enabled={true} />);
    expect(view.queryByTestId("self-mod-banner")).toBeNull();
    expect(view.container.textContent).toBe("");
  });

  it("renders staging banner with status role and detail", () => {
    const view = render(
      <SelfModBanner
        status="staging"
        enabled={true}
        detail="Creating branch self-mod/1700000000"
      />
    );

    const banner = view.getByTestId("self-mod-banner");
    expect(banner.getAttribute("role")).toBe("status");
    expect(banner.getAttribute("data-status")).toBe("staging");
    expect(view.getByText(/Staging/i)).toBeTruthy();
    expect(
      view.getByText("Creating branch self-mod/1700000000")
    ).toBeTruthy();
    expect(view.queryByTestId("self-mod-banner-dismiss")).toBeNull();
  });

  it("renders verifying banner with distinct label", () => {
    const view = render(
      <SelfModBanner
        status="verifying"
        enabled={true}
        detail="Running typecheck & build in isolated worktree"
      />
    );

    const banner = view.getByTestId("self-mod-banner");
    expect(banner.getAttribute("role")).toBe("status");
    expect(banner.getAttribute("data-status")).toBe("verifying");
    expect(view.getByText(/Verifying/i)).toBeTruthy();
    expect(
      view.getByText("Running typecheck & build in isolated worktree")
    ).toBeTruthy();
  });

  it("renders swapping banner with distinct label", () => {
    const view = render(
      <SelfModBanner
        status="swapping"
        enabled={true}
        detail="Draining blue server and promoting green"
      />
    );

    const banner = view.getByTestId("self-mod-banner");
    expect(banner.getAttribute("role")).toBe("status");
    expect(banner.getAttribute("data-status")).toBe("swapping");
    expect(view.getByText(/Swapping/i)).toBeTruthy();
    expect(
      view.getByText("Draining blue server and promoting green")
    ).toBeTruthy();
  });

  it("renders rolled_back alert banner with detail and interactive dismiss button", () => {
    const onDismiss = vi.fn();
    const view = render(
      <SelfModBanner
        status="rolled_back"
        enabled={true}
        detail="Green server failed /healthz check; restored baseline"
        onDismiss={onDismiss}
      />
    );

    const banner = view.getByTestId("self-mod-banner");
    expect(banner.getAttribute("role")).toBe("alert");
    expect(banner.getAttribute("data-status")).toBe("rolled_back");
    expect(view.getByText(/Rolled Back/i)).toBeTruthy();
    expect(
      view.getByText("Green server failed /healthz check; restored baseline")
    ).toBeTruthy();

    const dismissBtn = view.getByTestId("self-mod-banner-dismiss");
    clickElement(dismissBtn);
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("omits dismiss button on rolled_back when onDismiss is not provided", () => {
    const view = render(
      <SelfModBanner
        status="rolled_back"
        enabled={false}
        detail="Verification failed"
      />
    );

    expect(view.getByTestId("self-mod-banner").getAttribute("role")).toBe(
      "alert"
    );
    expect(view.queryByTestId("self-mod-banner-dismiss")).toBeNull();
  });
});
