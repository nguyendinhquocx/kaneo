import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAllEmbeddedViewUrls,
  embeddedViewStorageKey,
  getEmbeddedViewUrl,
  resetEmbeddedViewCacheForTests,
  setEmbeddedViewUrl,
} from "@/store/embedded-view-preferences";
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
          frameError: "The service could not be loaded",
          frameSlowHint: "Slow hint",
        }) as Record<string, string>
      )[key] ?? key,
  }),
}));

afterEach(cleanup);

beforeEach(() => {
  window.localStorage.clear();
  resetEmbeddedViewCacheForTests();
});

afterEach(() => {
  window.localStorage.clear();
  resetEmbeddedViewCacheForTests();
  vi.useRealTimers();
});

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
    // Revision 1 T-r1: the sign-in hint sentence is gone; only buttons remain.
    expect(
      screen.queryByText(
        "If sign-in is requested, open the app in a new tab, sign in, then reload this frame.",
      ),
    ).toBeNull();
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

// ── Revision 1 T-r3: document restore persistence ──────────────────────────

const PERSISTENCE = {
  userId: "user-a",
  workspaceId: "workspace-x",
  view: "sheet" as const,
};
const SHEET_ROOT = "https://sheet.quoc.app/";
const SHEET_ORIGIN = "https://sheet.quoc.app";
const DOCS_ROOT = "https://docs.quoc.app/";
const DOCS_ORIGIN = "https://docs.quoc.app";

/** Dispatch a message event into the window with jsdom-proof fields: the
 * MessageEvent constructor in jsdom does not reliably take origin/source, so
 * they are stamped on afterwards. */
function dispatchBeacon(
  data: unknown,
  opts: { origin: string; source: MessageEventSource | null },
) {
  const event = new MessageEvent("message", { data });
  Object.defineProperty(event, "origin", { value: opts.origin });
  Object.defineProperty(event, "source", { value: opts.source });
  window.dispatchEvent(event);
}

describe("EmbeddedFrame persistence (Revision 1 T-r3)", () => {
  it("restores the persisted URL on first mount and keeps the root as reset target", () => {
    setEmbeddedViewUrl(
      PERSISTENCE.userId,
      PERSISTENCE.workspaceId,
      "sheet",
      "https://sheet.quoc.app/d/0000000000000001",
    );
    renderFrame({
      src: SHEET_ROOT,
      externalUrl: SHEET_ROOT,
      persistence: PERSISTENCE,
    });
    expect(screen.getByTitle("Example frame")).toHaveAttribute(
      "src",
      "https://sheet.quoc.app/d/0000000000000001",
    );
  });

  it("falls back to the root when nothing (or a cross-origin URL) is stored", () => {
    window.localStorage.setItem(
      embeddedViewStorageKey(PERSISTENCE.userId, PERSISTENCE.workspaceId),
      JSON.stringify({ sheet: "https://evil.example/d/nope" }),
    );
    renderFrame({
      src: SHEET_ROOT,
      externalUrl: SHEET_ROOT,
      persistence: PERSISTENCE,
    });
    expect(screen.getByTitle("Example frame")).toHaveAttribute(
      "src",
      SHEET_ROOT,
    );
  });

  it("sends hello into the frame with the frame's origin as targetOrigin", async () => {
    vi.useFakeTimers();
    renderFrame({
      src: SHEET_ROOT,
      externalUrl: SHEET_ROOT,
      persistence: PERSISTENCE,
    });
    const frameWindow = (
      screen.getByTitle("Example frame") as HTMLIFrameElement
    ).contentWindow as Window;
    const postSpy = vi.spyOn(frameWindow, "postMessage");

    // Immediate post + retries spread over ~3s, all towards the frame origin.
    act(() => {
      vi.advanceTimersByTime(3200);
    });
    expect(postSpy.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const [payload, targetOrigin] of postSpy.mock.calls) {
      expect(payload).toEqual({ channel: "kaneo-embed", type: "hello" });
      expect(targetOrigin).toBe(SHEET_ORIGIN);
    }
  });

  it("persists a same-origin route beacon from the frame's own window", () => {
    renderFrame({
      src: SHEET_ROOT,
      externalUrl: SHEET_ROOT,
      persistence: PERSISTENCE,
    });
    const frameWindow = (
      screen.getByTitle("Example frame") as HTMLIFrameElement
    ).contentWindow as Window;

    dispatchBeacon(
      {
        channel: "kaneo-embed",
        type: "route",
        url: "https://sheet.quoc.app/d/0000000000000002",
      },
      { origin: SHEET_ORIGIN, source: frameWindow },
    );

    expect(
      getEmbeddedViewUrl(PERSISTENCE.userId, PERSISTENCE.workspaceId, "sheet"),
    ).toBe("https://sheet.quoc.app/d/0000000000000002");
  });

  it("ignores route beacons that are cross-origin, foreign-window or foreign-channel", () => {
    renderFrame({
      src: SHEET_ROOT,
      externalUrl: SHEET_ROOT,
      persistence: PERSISTENCE,
    });
    const frameWindow = (
      screen.getByTitle("Example frame") as HTMLIFrameElement
    ).contentWindow as Window;
    const otherWindow = {
      postMessage: () => {},
    } as unknown as MessageEventSource;

    // Cross-origin URL from the frame itself.
    dispatchBeacon(
      {
        channel: "kaneo-embed",
        type: "route",
        url: "https://evil.example/d/x",
      },
      { origin: SHEET_ORIGIN, source: frameWindow },
    );
    // Right URL, but claims a foreign origin (spoofed sender context).
    dispatchBeacon(
      {
        channel: "kaneo-embed",
        type: "route",
        url: "https://sheet.quoc.app/d/y",
      },
      { origin: "https://evil.example", source: frameWindow },
    );
    // Right origin, but a different window (another iframe/tab).
    dispatchBeacon(
      {
        channel: "kaneo-embed",
        type: "route",
        url: "https://sheet.quoc.app/d/z",
      },
      { origin: SHEET_ORIGIN, source: otherWindow },
    );
    // Unknown channel and unknown types are silently ignored.
    dispatchBeacon(
      { channel: "other", type: "route", url: "https://sheet.quoc.app/d/w" },
      { origin: SHEET_ORIGIN, source: frameWindow },
    );
    dispatchBeacon(
      {
        channel: "kaneo-embed",
        type: "unknown",
        url: "https://sheet.quoc.app/d/w",
      },
      { origin: SHEET_ORIGIN, source: frameWindow },
    );
    dispatchBeacon(null, { origin: SHEET_ORIGIN, source: frameWindow });

    expect(
      getEmbeddedViewUrl(PERSISTENCE.userId, PERSISTENCE.workspaceId, "sheet"),
    ).toBeNull();
    expect(
      window.localStorage.getItem(
        embeddedViewStorageKey(PERSISTENCE.userId, PERSISTENCE.workspaceId),
      ),
    ).toBeNull();
  });

  it("resets to the root and clears storage on a not-found beacon", () => {
    setEmbeddedViewUrl(
      PERSISTENCE.userId,
      PERSISTENCE.workspaceId,
      "sheet",
      "https://sheet.quoc.app/d/000000000000000a",
    );
    const { rerender } = renderFrame({
      src: SHEET_ROOT,
      externalUrl: SHEET_ROOT,
      persistence: PERSISTENCE,
    });
    const before = screen.getByTitle("Example frame");
    expect(before).toHaveAttribute(
      "src",
      "https://sheet.quoc.app/d/000000000000000a",
    );
    const frameWindow = (before as HTMLIFrameElement).contentWindow as Window;

    dispatchBeacon(
      {
        channel: "kaneo-embed",
        type: "not-found",
        url: "https://sheet.quoc.app/d/000000000000000a",
      },
      { origin: SHEET_ORIGIN, source: frameWindow },
    );
    rerender(
      <EmbeddedFrame
        src={SHEET_ROOT}
        title="Example frame"
        externalUrl={SHEET_ROOT}
        persistence={PERSISTENCE}
      />,
    );

    expect(
      getEmbeddedViewUrl(PERSISTENCE.userId, PERSISTENCE.workspaceId, "sheet"),
    ).toBeNull();
    const after = screen.getByTitle("Example frame");
    expect(after).not.toBe(before);
    expect(after).toHaveAttribute("src", SHEET_ROOT);
  });

  it("ignores a not-found beacon whose url fails the same-origin proof", () => {
    setEmbeddedViewUrl(
      PERSISTENCE.userId,
      PERSISTENCE.workspaceId,
      "sheet",
      "https://sheet.quoc.app/d/0000000000000001",
    );
    renderFrame({
      src: SHEET_ROOT,
      externalUrl: SHEET_ROOT,
      persistence: PERSISTENCE,
    });
    const frameWindow = (
      screen.getByTitle("Example frame") as HTMLIFrameElement
    ).contentWindow as Window;

    dispatchBeacon(
      {
        channel: "kaneo-embed",
        type: "not-found",
        url: "https://evil.example/d/x",
      },
      { origin: SHEET_ORIGIN, source: frameWindow },
    );
    dispatchBeacon(
      { channel: "kaneo-embed", type: "not-found" },
      { origin: SHEET_ORIGIN, source: frameWindow },
    );

    // The stored URL survives both malformed proofs and the frame keeps
    // rendering the restored document.
    expect(
      getEmbeddedViewUrl(PERSISTENCE.userId, PERSISTENCE.workspaceId, "sheet"),
    ).toBe("https://sheet.quoc.app/d/0000000000000001");
    expect(screen.getByTitle("Example frame")).toHaveAttribute(
      "src",
      "https://sheet.quoc.app/d/0000000000000001",
    );
  });

  it("ignores same-origin not-found paths outside the configured app route allowlist", () => {
    const savedSheet = "https://sheet.quoc.app/d/0000000000000001";
    setEmbeddedViewUrl(
      PERSISTENCE.userId,
      PERSISTENCE.workspaceId,
      "sheet",
      savedSheet,
    );
    renderFrame({
      src: SHEET_ROOT,
      externalUrl: SHEET_ROOT,
      persistence: PERSISTENCE,
    });
    const frameWindow = (
      screen.getByTitle("Example frame") as HTMLIFrameElement
    ).contentWindow as Window;

    dispatchBeacon(
      {
        channel: "kaneo-embed",
        type: "not-found",
        url: "https://sheet.quoc.app/share/path-token",
      },
      { origin: SHEET_ORIGIN, source: frameWindow },
    );

    expect(
      getEmbeddedViewUrl(PERSISTENCE.userId, PERSISTENCE.workspaceId, "sheet"),
    ).toBe(savedSheet);
    expect(screen.getByTitle("Example frame")).toHaveAttribute(
      "src",
      savedSheet,
    );
  });

  it("ignores Docs not-found that only names the app root or a conflicting file identity", () => {
    const docsPersistence = { ...PERSISTENCE, view: "docs-app" as const };
    const savedDocs = "https://docs.quoc.app/document/f-0000000000000001";
    setEmbeddedViewUrl(
      docsPersistence.userId,
      docsPersistence.workspaceId,
      "docs-app",
      savedDocs,
    );
    renderFrame({
      src: DOCS_ROOT,
      externalUrl: DOCS_ROOT,
      persistence: docsPersistence,
    });
    const frameWindow = (
      screen.getByTitle("Example frame") as HTMLIFrameElement
    ).contentWindow as Window;

    // A home/root not-found never proves the saved document was deleted,
    // and neither does a path naming a different file than the one saved.
    dispatchBeacon(
      { channel: "kaneo-embed", type: "not-found", url: DOCS_ROOT },
      { origin: DOCS_ORIGIN, source: frameWindow },
    );
    dispatchBeacon(
      {
        channel: "kaneo-embed",
        type: "not-found",
        url: "https://docs.quoc.app/document/f-00000000000000ff",
      },
      { origin: DOCS_ORIGIN, source: frameWindow },
    );

    expect(
      getEmbeddedViewUrl(
        docsPersistence.userId,
        docsPersistence.workspaceId,
        "docs-app",
      ),
    ).toBe(savedDocs);
    expect(screen.getByTitle("Example frame")).toHaveAttribute(
      "src",
      savedDocs,
    );
  });

  it("clears storage for a canonical Docs room not-found", () => {
    const docsPersistence = { ...PERSISTENCE, view: "docs-app" as const };
    const savedRoom =
      "https://docs.quoc.app/?room=r-0123456789abcdef12&file=f-0000000000000001";
    setEmbeddedViewUrl(
      docsPersistence.userId,
      docsPersistence.workspaceId,
      "docs-app",
      savedRoom,
    );
    renderFrame({
      src: DOCS_ROOT,
      externalUrl: DOCS_ROOT,
      persistence: docsPersistence,
    });
    const frameWindow = (
      screen.getByTitle("Example frame") as HTMLIFrameElement
    ).contentWindow as Window;

    dispatchBeacon(
      { channel: "kaneo-embed", type: "not-found", url: savedRoom },
      { origin: DOCS_ORIGIN, source: frameWindow },
    );

    expect(
      getEmbeddedViewUrl(
        docsPersistence.userId,
        docsPersistence.workspaceId,
        "docs-app",
      ),
    ).toBeNull();
  });

  it("ignores Docs not-found with a forbidden share query", () => {
    const docsPersistence = { ...PERSISTENCE, view: "docs-app" as const };
    const savedDocs = "https://docs.quoc.app/document/f-0000000000000001";
    setEmbeddedViewUrl(
      docsPersistence.userId,
      docsPersistence.workspaceId,
      "docs-app",
      savedDocs,
    );
    renderFrame({
      src: DOCS_ROOT,
      externalUrl: DOCS_ROOT,
      persistence: docsPersistence,
    });
    const frameWindow = (
      screen.getByTitle("Example frame") as HTMLIFrameElement
    ).contentWindow as Window;

    dispatchBeacon(
      {
        channel: "kaneo-embed",
        type: "not-found",
        url: `${savedDocs}?share=bearer-secret`,
      },
      { origin: DOCS_ORIGIN, source: frameWindow },
    );

    expect(
      getEmbeddedViewUrl(
        docsPersistence.userId,
        docsPersistence.workspaceId,
        "docs-app",
      ),
    ).toBe(savedDocs);
    expect(screen.getByTitle("Example frame")).toHaveAttribute(
      "src",
      savedDocs,
    );
  });

  it("adopts the latest reported document URL for reload and open-in-new-tab", () => {
    renderFrame({
      src: SHEET_ROOT,
      externalUrl: SHEET_ROOT,
      persistence: PERSISTENCE,
      showToolbar: true,
    });
    const frameWindow = (
      screen.getByTitle("Example frame") as HTMLIFrameElement
    ).contentWindow as Window;

    // The user opens workbook doc-1 inside the frame; the beacon reports it.
    act(() => {
      dispatchBeacon(
        {
          channel: "kaneo-embed",
          type: "route",
          url: "https://sheet.quoc.app/d/0000000000000001",
        },
        { origin: SHEET_ORIGIN, source: frameWindow },
      );
    });

    // Pinning prevents the beacon write from rewriting iframe src and
    // triggering a redundant second load; the externally visible link still
    // targets the current document.
    expect(screen.getByTitle("Example frame")).toHaveAttribute(
      "src",
      SHEET_ROOT,
    );
    expect(
      screen.getByRole("link", { name: "Open in new tab" }),
    ).toHaveAttribute("href", "https://sheet.quoc.app/d/0000000000000001");
    // ...and Reload remounts the frame at that document, not the mount root.
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    expect(screen.getByTitle("Example frame")).toHaveAttribute(
      "src",
      "https://sheet.quoc.app/d/0000000000000001",
    );
  });

  it("re-snapshots from the new context's storage when the persistence identity changes", () => {
    setEmbeddedViewUrl(
      "user-a",
      "ws-a",
      "sheet",
      "https://sheet.quoc.app/d/000000000000000b",
    );
    const { rerender } = renderFrame({
      src: SHEET_ROOT,
      externalUrl: SHEET_ROOT,
      persistence: { userId: "user-a", workspaceId: "ws-a", view: "sheet" },
    });
    expect(screen.getByTitle("Example frame")).toHaveAttribute(
      "src",
      "https://sheet.quoc.app/d/000000000000000b",
    );

    // Switch to a different user/workspace without a remount: the frame must
    // not keep user-a's document on screen nor beacon into user-b's storage.
    setEmbeddedViewUrl(
      "user-b",
      "ws-b",
      "sheet",
      "https://sheet.quoc.app/d/000000000000000c",
    );
    rerender(
      <EmbeddedFrame
        src={SHEET_ROOT}
        title="Example frame"
        externalUrl={SHEET_ROOT}
        persistence={{ userId: "user-b", workspaceId: "ws-b", view: "sheet" }}
      />,
    );

    expect(screen.getByTitle("Example frame")).toHaveAttribute(
      "src",
      "https://sheet.quoc.app/d/000000000000000c",
    );
    // user-a's stored URL is untouched by the context switch.
    expect(getEmbeddedViewUrl("user-a", "ws-a", "sheet")).toBe(
      "https://sheet.quoc.app/d/000000000000000b",
    );
  });

  it("keeps existing embeds byte-identical: no persistence means no restore and root open link", () => {
    // A stored URL exists but this frame carries no persistence — it must be
    // ignored (Calendar/Mind Map keep rendering exactly their configured src).
    setEmbeddedViewUrl(
      PERSISTENCE.userId,
      PERSISTENCE.workspaceId,
      "sheet",
      "https://sheet.quoc.app/d/0000000000000001",
    );
    renderFrame({
      src: SHEET_ROOT,
      externalUrl: "https://other.example/app/",
      showToolbar: true,
    });
    expect(screen.getByTitle("Example frame")).toHaveAttribute(
      "src",
      SHEET_ROOT,
    );
    expect(
      screen.getByRole("link", { name: "Open in new tab" }),
    ).toHaveAttribute("href", "https://other.example/app/");
  });

  it("uses the resolved document URL for the open-externally link when persisting", () => {
    setEmbeddedViewUrl(
      PERSISTENCE.userId,
      PERSISTENCE.workspaceId,
      "sheet",
      "https://sheet.quoc.app/d/0000000000000001",
    );
    renderFrame({
      src: SHEET_ROOT,
      externalUrl: SHEET_ROOT,
      persistence: PERSISTENCE,
      showToolbar: true,
    });
    expect(
      screen.getByRole("link", { name: "Open in new tab" }),
    ).toHaveAttribute("href", "https://sheet.quoc.app/d/0000000000000001");
  });

  it("clear-all on home navigation removes the restore target for both views", () => {
    setEmbeddedViewUrl(
      PERSISTENCE.userId,
      PERSISTENCE.workspaceId,
      "sheet",
      "https://sheet.quoc.app/d/0000000000000004",
    );
    setEmbeddedViewUrl(
      PERSISTENCE.userId,
      PERSISTENCE.workspaceId,
      "docs-app",
      "https://docs.quoc.app/document/f-0000000000000002",
    );
    clearAllEmbeddedViewUrls(PERSISTENCE.userId, PERSISTENCE.workspaceId);
    renderFrame({
      src: SHEET_ROOT,
      externalUrl: SHEET_ROOT,
      persistence: PERSISTENCE,
    });
    expect(screen.getByTitle("Example frame")).toHaveAttribute(
      "src",
      SHEET_ROOT,
    );
  });
});
