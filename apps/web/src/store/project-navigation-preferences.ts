import { useSyncExternalStore } from "react";

// SPEC-2026-12-04 T4: per-user/per-workspace navigation visibility prefs,
// stored local-only. Keys are namespaced by BOTH userId and workspaceId so
// two accounts on the same browser never share state, and switching accounts
// swaps state before the shell renders (the hook reads by key synchronously
// — no hydration effect, no flash of the wrong state). Values are
// intentionally not synced across devices.
//
// The store keeps only HIDDEN view keys. Every view key that is not listed
// — including keys added in a later release — defaults to visible, so new
// project views can never be lost behind an old stored whitelist. Hiding a
// view removes only its shortcut from the tab strip and the mobile picker;
// the route itself stays reachable by URL and project switches.

export type ProjectNavigationViewKey =
  | "backlog"
  | "board"
  | "gantt"
  | "docs"
  | "sheet"
  | "docsApp"
  | "mindmap"
  | "goals"
  | "calendar";

export const PROJECT_NAVIGATION_STORAGE_PREFIX = "kaneo:project-navigation";

export function projectNavigationStorageKey(
  userId: string,
  workspaceId: string,
) {
  return `${PROJECT_NAVIGATION_STORAGE_PREFIX}:${userId}:${workspaceId}`;
}

const cache = new Map<string, readonly string[]>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function notify() {
  for (const listener of listeners) {
    listener();
  }
}

function readFromStorage(key: string): readonly string[] {
  const cached = cache.get(key);
  if (cached) {
    return cached;
  }
  let hiddenViews: readonly string[] = [];
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage.getItem(key);
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (
          parsed &&
          typeof parsed === "object" &&
          Array.isArray((parsed as { hiddenViews?: unknown }).hiddenViews)
        ) {
          hiddenViews = (
            (parsed as { hiddenViews: unknown[] }).hiddenViews.filter(
              (viewKey): viewKey is string => typeof viewKey === "string",
            ) as string[]
          ).filter((viewKey, index, all) => all.indexOf(viewKey) === index);
        }
      }
    } catch {
      hiddenViews = [];
    }
  }
  cache.set(key, hiddenViews);
  return hiddenViews;
}

function writeToStorage(
  key: string,
  update: (current: readonly string[]) => readonly string[],
) {
  const next = update(readFromStorage(key));
  cache.set(key, next);
  if (typeof window !== "undefined") {
    try {
      window.localStorage.setItem(key, JSON.stringify({ hiddenViews: next }));
    } catch {
      // Storage can be full/blocked — in-memory state still applies.
    }
  }
  notify();
}

export function useProjectNavigationPreferences(
  userId: string | null | undefined,
  workspaceId: string,
) {
  const key = projectNavigationStorageKey(userId ?? "", workspaceId);
  const hiddenViews = useSyncExternalStore(
    subscribe,
    () => readFromStorage(key),
    () => [] as readonly string[],
  );

  const setViewHidden = (viewKey: ProjectNavigationViewKey, hidden: boolean) =>
    writeToStorage(key, (current) =>
      hidden
        ? current.includes(viewKey)
          ? current
          : [...current, viewKey]
        : current.filter((stored) => stored !== viewKey),
    );

  return {
    hiddenViews,
    isViewHidden: (viewKey: ProjectNavigationViewKey) =>
      hiddenViews.includes(viewKey),
    setViewHidden,
    resetToDefaults: () => writeToStorage(key, () => []),
  };
}

// Test hook: drop all cached state without touching stored values.
export function resetProjectNavigationCacheForTests() {
  cache.clear();
}
