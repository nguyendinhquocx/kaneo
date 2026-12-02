import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
        }) as Record<string, string>
      )[key] ?? key,
  }),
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

  it("orders the switcher tabs backlog -> tasks -> gantt -> docs -> mind map -> goals -> calendar", () => {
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
      "Docs",
      "Mind Map",
      "Goals",
      "Calendar",
    ].map((name) => {
      const tab = screen.getByRole("button", { name });
      return [...switcher.children].indexOf(tab);
    });
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(new Set(order).size).toBe(7);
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
