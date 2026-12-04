// SPEC-2026-12-04 Revision 1 T-r3: last embedded app URL per user and
// workspace, stored local-only so /sheet and /docs-app restore the exact
// file the user had open across tab switches and full page reloads.
//
// Same discipline as project-navigation-preferences.ts: keys are namespaced
// by BOTH userId and workspaceId so two accounts on the same browser never
// share state, values are plain JSON in localStorage, and corrupt storage
// fails open to "no restore" instead of throwing. Not synced across devices.
//
// Security guard: only http(s) URLs are ever stored, and reads can require
// the stored URL to be same-origin with the embedded frame's root. The
// write path is fed exclusively by EmbeddedFrame, which accepts a "route"
// beacon only when it comes from the frame's own window AND carries a
// same-origin http(s) URL — so cross-origin, javascript:, data: or blob:
// URLs can never reach storage, and a hand-edited localStorage value is
// rejected again on read.

export type EmbeddedViewKey = "sheet" | "docs-app";

const EMBEDDED_VIEW_ORIGINS: Record<EmbeddedViewKey, string> = {
  sheet: "https://sheet.quoc.app",
  "docs-app": "https://docs.quoc.app",
};

const EMBEDDED_VIEW_KEYS: readonly EmbeddedViewKey[] = ["sheet", "docs-app"];

function hasSafeEmbeddedPath(pathname: string, view: EmbeddedViewKey): boolean {
  if (view === "sheet") {
    return (
      pathname === "/" ||
      pathname === "/index.html" ||
      /^\/d\/[0-9a-f]{16}$/i.test(pathname)
    );
  }

  // Only owner workspace routes belong in Kaneo restore state. Opaque share
  // tokens or future capability paths must never become a stored frame URL.
  return (
    pathname === "/" ||
    pathname === "/home" ||
    pathname === "/embed" ||
    pathname === "/document/new" ||
    /^\/document\/f-[0-9a-f]{16}$/i.test(pathname)
  );
}

export const EMBEDDED_VIEW_STORAGE_PREFIX = "embedded-view-preferences:v1";

export function embeddedViewStorageKey(
  userId: string,
  workspaceId: string,
): string {
  return `${EMBEDDED_VIEW_STORAGE_PREFIX}:${userId}:${workspaceId}`;
}

/**
 * Origin of an http(s) URL, or null for anything that must never become an
 * iframe src (unparseable input, non-http(s) schemes such as javascript:,
 * data:, blob:). The single guard used on both the write path and reads.
 */
export function httpUrlOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

/** Canonical frame URL safe for local persistence and external reopening.
 * Document identity lives in the path for Sheet/Docs; Docs room URLs need
 * only `room` + `file`. Dropping every other query key and every fragment
 * prevents bearer/share tokens from becoming durable Kaneo localStorage while
 * preserving the document currently open. */
export function normalizeEmbeddedViewUrl(
  value: string,
  view: EmbeddedViewKey,
  expectedOrigin?: string,
): string | null {
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return null;
    const allowedOrigin = expectedOrigin ?? EMBEDDED_VIEW_ORIGINS[view];
    if (parsed.origin !== allowedOrigin) return null;
    if (!hasSafeEmbeddedPath(parsed.pathname, view)) return null;
    // Share URLs carry bearer credentials. They are not an owner workspace
    // restore target and must be discarded rather than partially canonicalized.
    if (view === "docs-app" && parsed.searchParams.has("share")) return null;
    parsed.username = "";
    parsed.password = "";

    const allowedQueryKeys =
      view === "docs-app" ? new Set(["room", "file"]) : new Set<string>();
    const safeParams = new URLSearchParams();
    for (const [key, entry] of parsed.searchParams) {
      if (!allowedQueryKeys.has(key)) continue;
      if (key === "room" && !/^r-[0-9a-f]{18}$/i.test(entry)) return null;
      if (key === "file" && !/^f-[0-9a-f]{16}$/i.test(entry)) return null;
      safeParams.append(key, entry);
    }
    parsed.search = safeParams.toString();
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return null;
  }
}

/** Strict shape for a `not-found` message. Only a canonical file route may
 * clear a stored restore target: the Sheet document path itself, the Docs
 * document path itself, or a Docs room URL carrying exactly one room + one
 * file param. Home/embed/draft roots and any conflicting query identity are
 * never evidence that a saved document was deleted (round-8 review). */
export function isStrictNotFoundUrl(
  value: string,
  view: EmbeddedViewKey,
  expectedOrigin?: string,
): boolean {
  const normalized = normalizeEmbeddedViewUrl(value, view, expectedOrigin);
  if (!normalized) return false;
  const parsed = new URL(normalized);
  if (view === "sheet") {
    return /^\/d\/[0-9a-f]{16}$/i.test(parsed.pathname) && parsed.search === "";
  }
  if (/^\/document\/f-[0-9a-f]{16}$/i.test(parsed.pathname)) {
    return parsed.search === "";
  }
  if (parsed.pathname === "/") {
    return (
      parsed.searchParams.getAll("room").length === 1 &&
      parsed.searchParams.getAll("file").length === 1 &&
      [...parsed.searchParams.keys()].every(
        (key) => key === "room" || key === "file",
      )
    );
  }
  return false;
}

type EmbeddedViewRecord = { [view in EmbeddedViewKey]?: unknown };

const cache = new Map<string, EmbeddedViewRecord>();

function readFromStorage(key: string): EmbeddedViewRecord {
  const cached = cache.get(key);
  if (cached) {
    return cached;
  }
  let record: EmbeddedViewRecord = {};
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          record = parsed as EmbeddedViewRecord;
        }
      }
    } catch {
      record = {};
    }
  }
  cache.set(key, record);
  return record;
}

function writeToStorage(
  key: string,
  update: (current: EmbeddedViewRecord) => EmbeddedViewRecord,
) {
  const next = update(readFromStorage(key));
  cache.set(key, next);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(key, JSON.stringify(next));
    } catch {
      // Storage can be full/blocked — in-memory state still applies.
    }
  }
}

/** Stored restore URL for one embedded view, or null. `expectedOrigin`, when
 * given, rejects values that are not same-origin with the frame's root —
 * a corrupt or hand-edited entry can therefore never steer the iframe. */
export function getEmbeddedViewUrl(
  userId: string,
  workspaceId: string,
  view: EmbeddedViewKey,
  expectedOrigin?: string,
): string | null {
  const key = embeddedViewStorageKey(userId, workspaceId);
  const stored = readFromStorage(key);
  // Canonicalize the whole record on any read. Reading Sheet must also scrub
  // a legacy Docs token (and vice versa), so credentials cannot remain at rest
  // merely because the other view has not been opened yet.
  const canonical: EmbeddedViewRecord = {};
  for (const keyOfView of EMBEDDED_VIEW_KEYS) {
    const value = stored[keyOfView];
    if (typeof value !== "string") continue;
    const normalized = normalizeEmbeddedViewUrl(
      value,
      keyOfView,
      keyOfView === view ? expectedOrigin : undefined,
    );
    if (normalized) canonical[keyOfView] = normalized;
  }
  if (JSON.stringify(canonical) !== JSON.stringify(stored)) {
    writeToStorage(key, () => canonical);
  }
  const result = canonical[view];
  return typeof result === "string" ? result : null;
}

export function setEmbeddedViewUrl(
  userId: string,
  workspaceId: string,
  view: EmbeddedViewKey,
  url: string,
) {
  // Never store unsafe schemes, cross-origin URLs, or credential-like query
  // and fragment values. Document identity remains in path / room+file.
  const normalized = normalizeEmbeddedViewUrl(url, view);
  if (!normalized) {
    return;
  }
  writeToStorage(embeddedViewStorageKey(userId, workspaceId), (current) => ({
    ...current,
    [view]: normalized,
  }));
}

export function clearEmbeddedViewUrl(
  userId: string,
  workspaceId: string,
  view: EmbeddedViewKey,
) {
  writeToStorage(embeddedViewStorageKey(userId, workspaceId), (current) => {
    if (typeof current[view] !== "string") {
      return current;
    }
    const next = { ...current };
    delete next[view];
    return next;
  });
}

/** Both views for this user + workspace — used when the owner navigates back
 * to the workspace home, which resets the embedded apps to their roots. */
export function clearAllEmbeddedViewUrls(userId: string, workspaceId: string) {
  writeToStorage(embeddedViewStorageKey(userId, workspaceId), () => ({}));
}

// Test hook: drop all cached state without touching stored values.
export function resetEmbeddedViewCacheForTests() {
  cache.clear();
}
