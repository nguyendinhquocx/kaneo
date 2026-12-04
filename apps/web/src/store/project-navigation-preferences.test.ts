// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  projectNavigationStorageKey,
  resetProjectNavigationCacheForTests,
  useProjectNavigationPreferences,
} from "./project-navigation-preferences";

describe("project navigation preferences", () => {
  beforeEach(() => {
    window.localStorage.clear();
    resetProjectNavigationCacheForTests();
  });

  afterEach(() => {
    window.localStorage.clear();
    resetProjectNavigationCacheForTests();
  });

  it("namespaces visibility by user and workspace", () => {
    expect(projectNavigationStorageKey("user-a", "workspace-x")).not.toBe(
      projectNavigationStorageKey("user-b", "workspace-x"),
    );
    expect(projectNavigationStorageKey("user-a", "workspace-x")).not.toBe(
      projectNavigationStorageKey("user-a", "workspace-y"),
    );
  });

  it("restores every navigation entry to visible defaults", () => {
    const hook = renderHook(() =>
      useProjectNavigationPreferences("user-a", "workspace-x"),
    );

    act(() => {
      hook.result.current.setViewHidden("sheet", true);
      hook.result.current.setViewHidden("docsApp", true);
    });
    expect(hook.result.current.hiddenViews).toEqual(["sheet", "docsApp"]);

    act(() => {
      hook.result.current.resetToDefaults();
    });
    expect(hook.result.current.hiddenViews).toEqual([]);
    expect(
      JSON.parse(
        window.localStorage.getItem(
          projectNavigationStorageKey("user-a", "workspace-x"),
        ) ?? "{}",
      ),
    ).toEqual({ hiddenViews: [] });
  });

  it("fails open to visible entries when localStorage is malformed", () => {
    window.localStorage.setItem(
      projectNavigationStorageKey("user-a", "workspace-x"),
      "not-json",
    );
    const hook = renderHook(() =>
      useProjectNavigationPreferences("user-a", "workspace-x"),
    );
    expect(hook.result.current.hiddenViews).toEqual([]);
  });
});
