import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetProjectNavigationCacheForTests } from "@/store/project-navigation-preferences";
import ProjectLayout from "./project-layout";

const locationPathname = vi.hoisted(() => vi.fn());
const navigateSpy = vi.hoisted(() => vi.fn());
const scrollIntoViewSpy = vi.hoisted(() => vi.fn());
const embeddedConfigMock = vi.hoisted(() => vi.fn());

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) =>
      (
        ({
          mindMapPageTitle: "Mind Map",
          calendarPageTitle: "Calendar",
          pageTitle: "Goals",
          navCustomize: "Customize views",
          navCustomizeAction: "Customize navigation",
          navGroupViews: "Views",
          navRestoreDefaults: "Restore defaults",
          appGroupApps: "Apps",
        }) as Record<string, string>
      )[key] ?? key,
  }),
}));

vi.mock("@/components/providers/auth-provider/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: "u-1" } }),
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigateSpy,
  useLocation: () => ({ pathname: locationPathname() }),
}));

vi.mock("@/components/common/layout", () => {
  const Layout = ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  );
  const Header = ({ children }: { children: React.ReactNode }) => (
    <div data-testid="layout-header">{children}</div>
  );
  const Content = ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  );
  return { default: Object.assign(Layout, { Header, Content }) };
});

vi.mock("@/components/common/header/mobile-project-nav", () => ({
  default: (props: { activeView: string }) => (
    <div data-testid="mobile-nav-mock" data-active-view={props.activeView} />
  ),
}));

vi.mock("@/components/common/header/project-crumb-select", () => ({
  default: (props: { onSelectProject?: (projectId: string) => void }) => (
    <button
      type="button"
      data-testid="crumb-project"
      onClick={() => props.onSelectProject?.("p-2")}
    />
  ),
}));

vi.mock("@/components/common/header/workspace-crumb-select", () => ({
  default: () => <div />,
}));

vi.mock("@/components/shared/modals/create-project-modal", () => ({
  default: () => null,
}));

vi.mock("@/components/ui/kbd", () => ({
  KbdSequence: () => <span />,
}));

vi.mock("@/components/ui/sidebar", () => ({
  SidebarTrigger: () => <button type="button" data-testid="sidebar-trigger" />,
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  TooltipProvider: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

vi.mock("@/hooks/queries/project/use-get-project", () => ({
  default: () => ({ data: { name: "P" } }),
}));

vi.mock(
  "@/hooks/queries/embedded-integration/use-embedded-services-config",
  () => ({ default: (...args: unknown[]) => embeddedConfigMock(...args) }),
);

vi.mock("@/hooks/use-project-websocket", () => ({
  useProjectWebSocket: () => {},
}));

let originalScrollIntoView:
  | typeof HTMLElement.prototype.scrollIntoView
  | undefined;

afterEach(() => {
  cleanup();
  if (originalScrollIntoView) {
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: originalScrollIntoView,
    });
  } else {
    Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  }
  scrollIntoViewSpy.mockClear();
});

beforeEach(() => {
  originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: scrollIntoViewSpy,
  });
  navigateSpy.mockClear();
  embeddedConfigMock.mockReturnValue({
    data: { wisemapping: { enabled: true } },
    isSuccess: true,
  });
  window.localStorage.removeItem("kaneo:project-navigation:u-1:ws-1");
  resetProjectNavigationCacheForTests();
});

describe("ProjectLayout mind map view", () => {
  it("detects the mindmap route and keeps the view switcher visible", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/mindmap",
    );

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    expect(screen.getByTestId("mobile-nav-mock")).toHaveAttribute(
      "data-active-view",
      "mindmap",
    );

    const switcherButton = screen.getByRole("button", { name: "Mind Map" });
    expect(switcherButton).toBeInTheDocument();

    // Mobile picker and desktop switcher are mutually exclusive breakpoints.
    const switcher = switcherButton.parentElement as HTMLElement;
    expect(switcher.className).toContain("hidden");
    expect(switcher.className).toContain("md:inline-flex");
    expect(switcher.className).not.toContain("sm:inline-flex");
  });

  it("reveals the active Mind Map tab when embedded config enables it after route load", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/mindmap",
    );
    embeddedConfigMock.mockReturnValue({ data: undefined, isSuccess: false });

    const { rerender } = render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    expect(screen.queryByRole("button", { name: "Mind Map" })).toBeNull();
    expect(scrollIntoViewSpy).not.toHaveBeenCalled();

    embeddedConfigMock.mockReturnValue({
      data: { wisemapping: { enabled: true } },
      isSuccess: true,
    });
    rerender(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    expect(screen.getByRole("button", { name: "Mind Map" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
    expect(scrollIntoViewSpy).toHaveBeenCalledWith({
      block: "nearest",
      inline: "nearest",
    });
  });

  it("hides the Mind Map switcher when the workspace toggle is off", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/board",
    );
    embeddedConfigMock.mockReturnValue({
      data: { wisemapping: { enabled: false } },
      isSuccess: true,
    });

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    expect(screen.queryByRole("button", { name: "Mind Map" })).toBeNull();
    expect(screen.getByRole("button", { name: "Docs" })).toBeInTheDocument();
  });

  it("fails closed on a config refresh error even when stale config enables Mind Map", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/board",
    );
    embeddedConfigMock.mockReturnValue({
      data: { wisemapping: { enabled: true } },
      isError: true,
      isSuccess: false,
    });

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    expect(screen.queryByRole("button", { name: "Mind Map" })).toBeNull();
  });

  it("defaults to the board view on non-view routes", () => {
    locationPathname.mockReturnValue("/dashboard/workspace/ws-1/project/p-1");

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    expect(screen.getByTestId("mobile-nav-mock")).toHaveAttribute(
      "data-active-view",
      "board",
    );
    expect(
      screen.getByRole("button", { name: "Mind Map" }),
    ).toBeInTheDocument();
  });
});

describe("ProjectLayout goals/calendar views (SPEC-2026-12-02 T3/T4)", () => {
  it("scrolls the active Goals/Calendar tab into view on direct route load", () => {
    for (const view of ["goals", "calendar"] as const) {
      scrollIntoViewSpy.mockClear();
      locationPathname.mockReturnValue(
        `/dashboard/workspace/ws-1/project/p-1/${view}`,
      );

      const { unmount } = render(
        <ProjectLayout projectId="p-1" workspaceId="ws-1">
          <div>content</div>
        </ProjectLayout>,
      );

      const label = view === "goals" ? "Goals" : "Calendar";
      expect(screen.getByRole("button", { name: label })).toHaveAttribute(
        "aria-current",
        "true",
      );
      expect(scrollIntoViewSpy).toHaveBeenCalledWith({
        block: "nearest",
        inline: "nearest",
      });
      unmount();
    }
  });

  it("reveals the active tab again when a project switch keeps the same view", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/goals",
    );

    const { rerender } = render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);

    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-2/goals",
    );
    rerender(
      <ProjectLayout projectId="p-2" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );
    expect(scrollIntoViewSpy).toHaveBeenCalledTimes(2);
  });

  it("detects the goals route and shows the Goals tab", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/goals",
    );

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    expect(screen.getByTestId("mobile-nav-mock")).toHaveAttribute(
      "data-active-view",
      "goals",
    );
    const goalsTab = screen.getByRole("button", { name: "Goals" });
    expect(goalsTab).toHaveAttribute("aria-current", "true");
  });

  it("detects the calendar route and shows the Calendar tab", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/calendar",
    );

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    expect(screen.getByTestId("mobile-nav-mock")).toHaveAttribute(
      "data-active-view",
      "calendar",
    );
    const calendarTab = screen.getByRole("button", { name: "Calendar" });
    expect(calendarTab).toHaveAttribute("aria-current", "true");
  });

  it("orders the switcher tabs backlog -> tasks -> gantt -> vault -> mind map -> goals -> calendar -> sheet -> docs", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/board",
    );

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    const switcher = screen.getByRole("button", {
      name: "Goals",
    }).parentElement as HTMLElement;
    const order = [
      "Backlog",
      "Tasks",
      "Gantt",
      "Vault",
      "Mind Map",
      "Goals",
      "Calendar",
      "Sheet",
      "Docs",
    ].map((name) => {
      const tab = screen.getByRole("button", { name });
      return [...switcher.children].indexOf(tab);
    });
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(new Set(order).size).toBe(9);
  });

  it("keeps Docs across a project switch (list, never a stale document id)", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/docs",
    );

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    fireEvent.click(screen.getByTestId("crumb-project"));
    expect(navigateSpy).toHaveBeenCalledTimes(1);
    const call = navigateSpy.mock.calls[0]?.[0] as {
      to: string;
      search: Record<string, unknown>;
    };
    expect(call.to).toContain("/docs");
    expect(call.to).not.toContain("docs-app");
    expect(call.to).not.toContain("p-1");
    expect(call.search).toEqual({});
  });

  it("keeps Goals across a project switch", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/goals",
    );

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    fireEvent.click(screen.getByTestId("crumb-project"));
    const call = navigateSpy.mock.calls[0]?.[0] as { to: string };
    expect(call.to).toContain("/goals");
  });

  it("keeps Calendar across a project switch", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/calendar",
    );

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    fireEvent.click(screen.getByTestId("crumb-project"));
    const call = navigateSpy.mock.calls[0]?.[0] as { to: string };
    expect(call.to).toContain("/calendar");
  });
});

describe("ProjectLayout sheet/docs-app views (SPEC-2026-12-04 T3)", () => {
  it("detects the sheet route and shows the Sheet tab", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/sheet",
    );

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    expect(screen.getByTestId("mobile-nav-mock")).toHaveAttribute(
      "data-active-view",
      "sheet",
    );
    const sheetTab = screen.getByRole("button", { name: "Sheet" });
    expect(sheetTab).toHaveAttribute("aria-current", "true");
  });

  it("detects the docs-app route and shows the Docs app tab", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/docs-app",
    );

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    expect(screen.getByTestId("mobile-nav-mock")).toHaveAttribute(
      "data-active-view",
      "docsApp",
    );
    const docsAppTab = screen.getByRole("button", { name: "Docs" });
    expect(docsAppTab).toHaveAttribute("aria-current", "true");
    // Exact-segment matching: /docs-app must NOT light up the Vault tab.
    expect(screen.getByRole("button", { name: "Vault" })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("keeps Sheet across a project switch", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/sheet",
    );

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    fireEvent.click(screen.getByTestId("crumb-project"));
    const call = navigateSpy.mock.calls[0]?.[0] as { to: string };
    expect(call.to).toContain("/sheet");
    expect(call.to).not.toContain("p-1");
  });

  it("keeps the Docs app across a project switch without leaking the segment into /docs", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/docs-app",
    );

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    fireEvent.click(screen.getByTestId("crumb-project"));
    const call = navigateSpy.mock.calls[0]?.[0] as { to: string };
    expect(call.to).toContain("/docs-app");
    expect(call.to.endsWith("/docs")).toBe(false);
  });

  it("shows the internal docs list tab as Vault, not Docs", () => {
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/docs",
    );

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );

    expect(screen.getByRole("button", { name: "Vault" })).toHaveAttribute(
      "aria-current",
      "true",
    );
  });
});

describe("ProjectLayout navigation visibility prefs (SPEC-2026-12-04 T4)", () => {
  function renderLayout(
    pathname = "/dashboard/workspace/ws-1/project/p-1/board",
  ) {
    locationPathname.mockReturnValue(pathname);
    return render(
      <ProjectLayout projectId="p-1" workspaceId="ws-1">
        <div>content</div>
      </ProjectLayout>,
    );
  }

  function setStoredHiddenViews(hiddenViews: string[]) {
    window.localStorage.setItem(
      "kaneo:project-navigation:u-1:ws-1",
      JSON.stringify({ hiddenViews }),
    );
    resetProjectNavigationCacheForTests();
  }

  it("shows every view shortcut by default, including Sheet and Docs", () => {
    renderLayout();

    for (const name of [
      "Backlog",
      "Tasks",
      "Gantt",
      "Vault",
      "Mind Map",
      "Goals",
      "Calendar",
      "Sheet",
      "Docs",
    ]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
  });

  it("removes only the shortcut when a view is hidden locally", () => {
    setStoredHiddenViews(["docs", "sheet"]);
    renderLayout();

    expect(screen.queryByRole("button", { name: "Vault" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Sheet" })).toBeNull();
    // The rest of the strip stays.
    expect(screen.getByRole("button", { name: "Tasks" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Docs" })).toBeInTheDocument();
  });

  it("keeps the customize entry point reachable with every shortcut hidden", () => {
    setStoredHiddenViews([
      "backlog",
      "board",
      "gantt",
      "docs",
      "sheet",
      "docsApp",
      "mindmap",
      "goals",
      "calendar",
    ]);
    renderLayout();

    const customize = screen.getByRole("button", {
      name: "Customize views",
    });
    expect(customize).toBeInTheDocument();
    expect(screen.getByText("Customize views")).toBeInTheDocument();

    fireEvent.click(customize);
    // Every view is listed in the menu, including hidden ones.
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Vault" }),
    ).toHaveAttribute("aria-checked", "false");
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Tasks" }),
    ).toHaveAttribute("aria-checked", "false");
    expect(screen.getByText("Views")).toBeInTheDocument();
    expect(screen.getByText("Apps")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("menuitem", { name: "Restore defaults" }));
    expect(screen.getByRole("button", { name: "Sheet" })).toBeInTheDocument();
  });

  it("keeps a hidden view routable: an active hidden view does not crash the strip", () => {
    setStoredHiddenViews(["docs"]);
    renderLayout("/dashboard/workspace/ws-1/project/p-1/docs");

    // The hidden view's shortcut is gone, but the shell still resolves the
    // route (mobile nav receives the active view; no shortcut re-appears).
    expect(screen.getByTestId("mobile-nav-mock")).toHaveAttribute(
      "data-active-view",
      "docs",
    );
    expect(screen.queryByRole("button", { name: "Vault" })).toBeNull();
    expect(screen.getByRole("button", { name: "Tasks" })).toBeInTheDocument();
  });

  it("does not leak prefs across workspaces (key is userId+workspaceId scoped)", () => {
    setStoredHiddenViews(["sheet"]);
    locationPathname.mockReturnValue(
      "/dashboard/workspace/ws-1/project/p-1/board",
    );

    render(
      <ProjectLayout projectId="p-1" workspaceId="ws-OTHER">
        <div>content</div>
      </ProjectLayout>,
    );

    expect(screen.getByRole("button", { name: "Sheet" })).toBeInTheDocument();
  });
});
