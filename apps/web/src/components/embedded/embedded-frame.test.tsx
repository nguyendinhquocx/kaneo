import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import EmbeddedFrame from "./embedded-frame";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) =>
      (
        ({
          loading: "Loading...",
          retry: "Retry",
          reload: "Reload",
          openExternally: "Open in new tab",
          openExternallyForLogin: "Open in new tab to sign in",
          frameAuthHint:
            "If sign-in is requested, open the app in a new tab, sign in, then reload this frame.",
          frameError: "The service could not be loaded",
          frameSlowHint: "Slow hint",
        }) as Record<string, string>
      )[key] ?? key,
  }),
}));

afterEach(cleanup);

function renderFrame(props?: Partial<Parameters<typeof EmbeddedFrame>[0]>) {
  return render(
    <EmbeddedFrame
      src="https://example.test/app/"
      title="Example frame"
      externalUrl="https://example.test/app/"
      {...props}
    />,
  );
}

describe("EmbeddedFrame (SPEC-2026-12-04 T3)", () => {
  it("renders the iframe with src and title", () => {
    renderFrame();
    const frame = screen.getByTitle("Example frame");
    expect(frame).toHaveAttribute("src", "https://example.test/app/");
  });

  it("passes the allow permissions policy through when provided", () => {
    renderFrame({ allow: "clipboard-read; clipboard-write" });
    expect(screen.getByTitle("Example frame")).toHaveAttribute(
      "allow",
      "clipboard-read; clipboard-write",
    );
  });

  it("omits the allow attribute when the caller does not grant clipboard", () => {
    renderFrame();
    expect(screen.getByTitle("Example frame").getAttribute("allow")).toBeNull();
  });

  it("never adds a sandbox attribute", () => {
    renderFrame({ allow: "clipboard-read; clipboard-write" });
    expect(screen.getByTitle("Example frame").hasAttribute("sandbox")).toBe(
      false,
    );
  });

  it("shows an always-visible Reload + Open toolbar when enabled, before and after load", () => {
    const { rerender } = render(
      <EmbeddedFrame
        src="https://example.test/app/"
        title="Example frame"
        externalUrl="https://example.test/app/"
        showToolbar
      />,
    );

    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(
      screen.getByText(
        "If sign-in is requested, open the app in a new tab, sign in, then reload this frame.",
      ),
    ).toBeInTheDocument();
    const openLink = screen.getByRole("link", { name: "Open in new tab" });
    expect(openLink).toHaveAttribute("href", "https://example.test/app/");
    expect(openLink).toHaveAttribute("target", "_blank");
    expect(openLink).toHaveAttribute("rel", "noopener noreferrer");

    // After the frame reports loaded the toolbar stays.
    fireEvent.load(screen.getByTitle("Example frame"));
    rerender(
      <EmbeddedFrame
        src="https://example.test/app/"
        title="Example frame"
        externalUrl="https://example.test/app/"
        showToolbar
      />,
    );
    expect(screen.getByRole("button", { name: "Reload" })).toBeInTheDocument();
    expect(
      screen.getByRole("link", { name: "Open in new tab" }),
    ).toBeInTheDocument();
  });

  it("hides the toolbar for existing embeds (Calendar/Mind Map) by default", () => {
    renderFrame();
    expect(screen.queryByRole("button", { name: "Reload" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Open in new tab" })).toBeNull();
  });

  it("reloads the frame without a full page navigation", () => {
    renderFrame({ showToolbar: true });
    fireEvent.load(screen.getByTitle("Example frame"));
    const before = screen.getByTitle("Example frame");

    fireEvent.click(screen.getByRole("button", { name: "Reload" }));

    const after = screen.getByTitle("Example frame");
    expect(after).not.toBe(before);
    expect(after.getAttribute("src")).toBe("https://example.test/app/");
  });

  // NOTE: the onError error-state UI (Retry + Open actions) is pre-existing
  // behavior unchanged by SPEC-2026-12-04 T3 and is not DOM-testable here:
  // React 19 + jsdom never deliver manually dispatched "error" events to
  // iframe onError handlers (verified by probe: load fires, error does not,
  // regardless of bubbling or ErrorEvent). jsdom itself never fails an
  // iframe load, so there is no natural trigger either.
});
