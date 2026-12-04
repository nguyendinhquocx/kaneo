// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  clearAllEmbeddedViewUrls,
  clearEmbeddedViewUrl,
  EMBEDDED_VIEW_STORAGE_PREFIX,
  embeddedViewStorageKey,
  getEmbeddedViewUrl,
  httpUrlOrigin,
  normalizeEmbeddedViewUrl,
  resetEmbeddedViewCacheForTests,
  setEmbeddedViewUrl,
} from "./embedded-view-preferences";

const SHEET_ORIGIN = "https://sheet.quoc.app";
const DOCS_ORIGIN = "https://docs.quoc.app";

describe("embedded view preferences", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetEmbeddedViewCacheForTests();
  });

  afterEach(() => {
    window.localStorage.clear();
    resetEmbeddedViewCacheForTests();
  });

  it("namespaces storage by user and workspace", () => {
    expect(embeddedViewStorageKey("user-a", "workspace-x")).toBe(
      `${EMBEDDED_VIEW_STORAGE_PREFIX}:user-a:workspace-x`,
    );
    expect(embeddedViewStorageKey("user-a", "workspace-x")).not.toBe(
      embeddedViewStorageKey("user-b", "workspace-x"),
    );
    expect(embeddedViewStorageKey("user-a", "workspace-x")).not.toBe(
      embeddedViewStorageKey("user-a", "workspace-y"),
    );
  });

  it("stores and restores the last URL per view", () => {
    setEmbeddedViewUrl(
      "user-a",
      "workspace-x",
      "sheet",
      "https://sheet.quoc.app/d/0000000000000001",
    );
    expect(getEmbeddedViewUrl("user-a", "workspace-x", "sheet")).toBe(
      "https://sheet.quoc.app/d/0000000000000001",
    );
    // The two views keep separate values under the same key.
    setEmbeddedViewUrl(
      "user-a",
      "workspace-x",
      "docs-app",
      "https://docs.quoc.app/document/f-0000000000000002",
    );
    expect(getEmbeddedViewUrl("user-a", "workspace-x", "sheet")).toBe(
      "https://sheet.quoc.app/d/0000000000000001",
    );
    expect(getEmbeddedViewUrl("user-a", "workspace-x", "docs-app")).toBe(
      "https://docs.quoc.app/document/f-0000000000000002",
    );
  });

  it("isolates state per user and per workspace", () => {
    setEmbeddedViewUrl(
      "user-a",
      "workspace-x",
      "sheet",
      "https://sheet.quoc.app/d/0000000000000003",
    );
    expect(getEmbeddedViewUrl("user-b", "workspace-x", "sheet")).toBeNull();
    expect(getEmbeddedViewUrl("user-a", "workspace-y", "sheet")).toBeNull();
  });

  it("clears one view without touching the other", () => {
    setEmbeddedViewUrl(
      "user-a",
      "workspace-x",
      "sheet",
      "https://sheet.quoc.app/d/0000000000000004",
    );
    setEmbeddedViewUrl(
      "user-a",
      "workspace-x",
      "docs-app",
      "https://docs.quoc.app/document/f-0000000000000002",
    );
    clearEmbeddedViewUrl("user-a", "workspace-x", "sheet");
    expect(getEmbeddedViewUrl("user-a", "workspace-x", "sheet")).toBeNull();
    expect(getEmbeddedViewUrl("user-a", "workspace-x", "docs-app")).toBe(
      "https://docs.quoc.app/document/f-0000000000000002",
    );
  });

  it("clears both views for the workspace on home navigation", () => {
    setEmbeddedViewUrl(
      "user-a",
      "workspace-x",
      "sheet",
      "https://sheet.quoc.app/d/0000000000000004",
    );
    setEmbeddedViewUrl(
      "user-a",
      "workspace-x",
      "docs-app",
      "https://docs.quoc.app/document/f-0000000000000002",
    );
    setEmbeddedViewUrl(
      "user-a",
      "workspace-y",
      "sheet",
      "https://sheet.quoc.app/d/0000000000000005",
    );
    clearAllEmbeddedViewUrls("user-a", "workspace-x");
    expect(getEmbeddedViewUrl("user-a", "workspace-x", "sheet")).toBeNull();
    expect(getEmbeddedViewUrl("user-a", "workspace-x", "docs-app")).toBeNull();
    // Another workspace is untouched.
    expect(getEmbeddedViewUrl("user-a", "workspace-y", "sheet")).toBe(
      "https://sheet.quoc.app/d/0000000000000005",
    );
  });

  it("refuses to store non-http(s) URLs", () => {
    setEmbeddedViewUrl("user-a", "workspace-x", "sheet", "javascript:alert(1)");
    setEmbeddedViewUrl("user-a", "workspace-x", "sheet", "data:text/html,x");
    setEmbeddedViewUrl("user-a", "workspace-x", "sheet", "not a url");
    expect(getEmbeddedViewUrl("user-a", "workspace-x", "sheet")).toBeNull();
    // Nothing was ever written for the rejected values.
    expect(
      window.localStorage.getItem(
        embeddedViewStorageKey("user-a", "workspace-x"),
      ),
    ).toBeNull();
  });

  it("strips share/token query values and fragments before storage", () => {
    setEmbeddedViewUrl(
      "user-a",
      "workspace-x",
      "docs-app",
      "https://docs.quoc.app/document/f-0000000000000001?token=query-secret&room=r-0123456789abcdef12&file=f-0000000000000001#access_token=fragment-secret",
    );
    expect(getEmbeddedViewUrl("user-a", "workspace-x", "docs-app")).toBe(
      "https://docs.quoc.app/document/f-0000000000000001?room=r-0123456789abcdef12&file=f-0000000000000001",
    );
    const raw = window.localStorage.getItem(
      embeddedViewStorageKey("user-a", "workspace-x"),
    );
    expect(raw).not.toContain("query-secret");
    expect(raw).not.toContain("fragment-secret");
  });

  it("rejects a 64-hex Sheet share token masquerading as a document path", () => {
    const shareToken = "a".repeat(64);
    setEmbeddedViewUrl(
      "user-a",
      "workspace-x",
      "sheet",
      `https://sheet.quoc.app/d/${shareToken}`,
    );
    expect(getEmbeddedViewUrl("user-a", "workspace-x", "sheet")).toBeNull();
    expect(
      window.localStorage.getItem(
        embeddedViewStorageKey("user-a", "workspace-x"),
      ),
    ).toBeNull();
  });

  it("scrubs legacy token query/fragment values from existing storage on read", () => {
    const key = embeddedViewStorageKey("user-a", "workspace-x");
    window.localStorage.setItem(
      key,
      JSON.stringify({
        sheet:
          "https://sheet.quoc.app/d/0000000000000006?token=sheet-secret#fragment=sheet-fragment",
        "docs-app":
          "https://docs.quoc.app/share/path-bearer-token?token=legacy-secret#token=old-secret",
      }),
    );
    resetEmbeddedViewCacheForTests();

    // Reading Sheet must also migrate/scrub the not-yet-opened Docs entry.
    expect(getEmbeddedViewUrl("user-a", "workspace-x", "sheet")).toBe(
      "https://sheet.quoc.app/d/0000000000000006",
    );
    expect(getEmbeddedViewUrl("user-a", "workspace-x", "docs-app")).toBeNull();
    const raw = window.localStorage.getItem(key);
    for (const secret of [
      "sheet-secret",
      "sheet-fragment",
      "path-bearer-token",
      "legacy-secret",
      "old-secret",
    ]) {
      expect(raw).not.toContain(secret);
    }
  });

  it("keeps only Docs room/file route parameters; Sheet needs only its path", () => {
    expect(
      normalizeEmbeddedViewUrl(
        "https://docs.quoc.app/?room=r-0123456789abcdef12&file=f-0000000000000001&token=secret&session=s1#token=t1",
        "docs-app",
      ),
    ).toBe(
      "https://docs.quoc.app/?room=r-0123456789abcdef12&file=f-0000000000000001",
    );
    expect(
      normalizeEmbeddedViewUrl(
        "https://docs.quoc.app/share/path-bearer-token",
        "docs-app",
      ),
    ).toBeNull();
    expect(
      normalizeEmbeddedViewUrl(
        "https://docs.quoc.app/document/f-0000000000000001?share=capability-token",
        "docs-app",
      ),
    ).toBeNull();
    expect(
      normalizeEmbeddedViewUrl(
        "https://sheet.quoc.app/d/0000000000000007?token=secret&name=owner#access=secret",
        "sheet",
      ),
    ).toBe("https://sheet.quoc.app/d/0000000000000007");
  });

  it("rejects cross-origin and dangerous values on read", () => {
    // Simulate a hand-edited localStorage entry.
    window.localStorage.setItem(
      embeddedViewStorageKey("user-a", "workspace-x"),
      JSON.stringify({
        sheet: "https://evil.example/d/steal",
        "docs-app": "javascript:alert(1)",
      }),
    );
    // Same-origin guard against the frame's root origin.
    expect(
      getEmbeddedViewUrl("user-a", "workspace-x", "sheet", SHEET_ORIGIN),
    ).toBeNull();
    // Non-http(s) scheme is refused even without an expected origin.
    expect(getEmbeddedViewUrl("user-a", "workspace-x", "docs-app")).toBeNull();
    // A matching origin passes the same guard.
    window.localStorage.setItem(
      embeddedViewStorageKey("user-a", "workspace-x"),
      JSON.stringify({ sheet: "https://sheet.quoc.app/d/0000000000000008" }),
    );
    // Direct storage edits bypass the write path — drop the read cache first,
    // mirroring what a fresh page load sees.
    resetEmbeddedViewCacheForTests();
    expect(
      getEmbeddedViewUrl("user-a", "workspace-x", "sheet", SHEET_ORIGIN),
    ).toBe("https://sheet.quoc.app/d/0000000000000008");
  });

  it("fails open to no restore when localStorage is malformed", () => {
    window.localStorage.setItem(
      embeddedViewStorageKey("user-a", "workspace-x"),
      "not-json{",
    );
    expect(getEmbeddedViewUrl("user-a", "workspace-x", "sheet")).toBeNull();
    expect(
      getEmbeddedViewUrl("user-a", "workspace-x", "docs-app", DOCS_ORIGIN),
    ).toBeNull();
    // And the store keeps working afterwards.
    setEmbeddedViewUrl(
      "user-a",
      "workspace-x",
      "sheet",
      "https://sheet.quoc.app/d/0000000000000009",
    );
    expect(
      getEmbeddedViewUrl("user-a", "workspace-x", "sheet", SHEET_ORIGIN),
    ).toBe("https://sheet.quoc.app/d/0000000000000009");
  });

  it("parses http(s) origins only", () => {
    expect(httpUrlOrigin("https://sheet.quoc.app/d/x")).toBe(SHEET_ORIGIN);
    expect(httpUrlOrigin("http://sheet.quoc.app/")).toBe(
      "http://sheet.quoc.app",
    );
    expect(httpUrlOrigin("javascript:alert(1)")).toBeNull();
    expect(httpUrlOrigin("data:text/html,x")).toBeNull();
    expect(httpUrlOrigin("blob:https://sheet.quoc.app/id")).toBeNull();
    expect(httpUrlOrigin("::::")).toBeNull();
  });
});
