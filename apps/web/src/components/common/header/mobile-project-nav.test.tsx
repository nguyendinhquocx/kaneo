import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetProjectNavigationCacheForTests } from "@/store/project-navigation-preferences";
import MobileProjectNav from "./mobile-project-nav";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) =>
      (
        ({
          mindMapPageTitle: "Mind Map",
          calendarPageTitle: "Calendar",
          pageTitle: "Goals",
          projectNavigationLabel: "Project navigation",
          appGroupApps: "Apps",
          navCustomize: "Customize views",
          navCustomizeAction: "Customize navigation",
          navGroupViews: "Views",
          navRestoreDefaults: "Restore defaults",
        }) as Record<string, string>
      )[key] ?? key,
  }),
}));

vi.mock("@/components/providers/auth-provider/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: "u-1" } }),
}));

vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: () => ({
    data: [
      { id: "p-1", name: "Alpha", icon: "Folder" },
      { id: "p-2", name: "Beta", icon: "Folder" },
    ],
  }),
}));

afterEach(cleanup);

beforeEach(() => {
  window.localStorage.removeItem("kaneo:project-navigation:u-1:ws-1");
  resetProjectNavigationCacheForTests();
});

function renderNav(overrides?: {
  activeView?:
    | "backlog"
    | "board"
    | "gantt"
    | "docs"
    | "sheet"
    | "docsApp"
    | "mindmap"
    | "goals"
    | "calendar";
  showMindMap?: boolean;
  onSelectGoals?: () => void;
  onSelectCalendar?: () => void;
  onSelectSheet?: () => void;
  onSelectDocsApp?: () => void;
}) {
  return render(
    <MobileProjectNav
      workspaceId="ws-1"
      projectId="p-1"
      activeView={overrides?.activeView ?? "board"}
      onSelectBoard={vi.fn()}
      onSelectBacklog={vi.fn()}
      onSelectGantt={vi.fn()}
      onSelectDocs={vi.fn()}
      onSelectSheet={overrides?.onSelectSheet ?? vi.fn<() => void>()}
      onSelectDocsApp={overrides?.onSelectDocsApp ?? vi.fn<() => void>()}
      onSelectMindMap={vi.fn()}
      onSelectGoals={overrides?.onSelectGoals ?? vi.fn<() => void>()}
      onSelectCalendar={overrides?.onSelectCalendar ?? vi.fn<() => void>()}
      showMindMap={overrides?.showMindMap ?? true}
      onSelectProject={vi.fn()}
      onAddProject={vi.fn()}
    />,
  );
}

describe("MobileProjectNav view picker", () => {
  it("exposes an accessible name on the picker trigger", () => {
    renderNav();
    const trigger = screen.getByRole("button", {
      name: "Project navigation",
    });
    expect(trigger).toBeInTheDocument();
  });

  it("shows all seven views on a two-column grid including Mind Map, Goals and Calendar", () => {
    renderNav();

    // The trigger is an icon-only button; open the popover.
    fireEvent.click(screen.getByRole("button", { name: "Project navigation" }));

    const mindMap = screen.getByRole("button", { name: "Mind Map" });
    expect(mindMap).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Backlog" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tasks" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Gantt" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Vault" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Goals" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Calendar" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sheet" })).toBeInTheDocument();
    // "Docs" is the external app item in the Apps group.
    expect(screen.getByRole("button", { name: "Docs" })).toBeInTheDocument();

    // Two-column grid for 7 views.
    expect(mindMap.parentElement).toHaveClass("grid-cols-2");

    // 44px coarse-pointer hit area is encoded on every view item.
    for (const name of [
      "Backlog",
      "Tasks",
      "Gantt",
      "Mind Map",
      "Vault",
      "Goals",
      "Calendar",
    ]) {
      expect(screen.getByRole("button", { name })).toHaveClass(
        "pointer-coarse:min-h-[44px]",
      );
    }
  });

  it("shows five views when Mind Map is disabled", () => {
    renderNav({ showMindMap: false });

    fireEvent.click(screen.getByRole("button", { name: "Project navigation" }));
    expect(screen.getByRole("button", { name: "Backlog" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Tasks" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Gantt" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Vault" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Goals" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Calendar" }),
    ).toBeInTheDocument();
    // App shortcuts stay available regardless of the Mind Map toggle.
    expect(screen.getByRole("button", { name: "Sheet" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Docs" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mind Map" })).toBeNull();
  });

  it("shows the internal docs list as Vault and keeps the Apps group separate", () => {
    renderNav();

    fireEvent.click(screen.getByRole("button", { name: "Project navigation" }));

    // Vault is the internal docs view item; Docs is the external app item.
    const vault = screen.getByRole("button", { name: "Vault" });
    const docsApp = screen.getByRole("button", { name: "Docs" });
    expect(vault).toBeInTheDocument();
    expect(docsApp).toBeInTheDocument();
    expect(docsApp.closest("div.space-y-1")).not.toBe(
      vault.closest("div.space-y-1"),
    );
    expect(screen.getByText("Apps")).toBeInTheDocument();

    // App shortcuts keep the same 44px coarse hit target as views.
    for (const name of ["Sheet", "Docs"]) {
      expect(screen.getByRole("button", { name })).toHaveClass(
        "pointer-coarse:min-h-[44px]",
      );
    }
  });

  it("marks the active Sheet/Docs app item and routes through their callbacks", () => {
    const onSelectSheet = vi.fn();
    const onSelectDocsApp = vi.fn();
    renderNav({
      activeView: "sheet",
      onSelectSheet,
      onSelectDocsApp,
    });

    fireEvent.click(screen.getByRole("button", { name: "Project navigation" }));
    fireEvent.click(screen.getByRole("button", { name: "Sheet" }));
    expect(onSelectSheet).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Sheet" })).toHaveClass(
      "border-border",
      "bg-secondary",
    );

    cleanup();
    renderNav({ activeView: "docsApp", onSelectDocsApp });
    fireEvent.click(screen.getByRole("button", { name: "Project navigation" }));
    fireEvent.click(screen.getByRole("button", { name: "Docs" }));
    expect(onSelectDocsApp).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Docs" })).toHaveClass(
      "border-border",
      "bg-secondary",
    );
  });

  it("keeps hidden views out of shortcuts and restores them through the grouped customize menu", () => {
    window.localStorage.setItem(
      "kaneo:project-navigation:u-1:ws-1",
      JSON.stringify({ hiddenViews: ["calendar", "sheet"] }),
    );
    resetProjectNavigationCacheForTests();

    renderNav();
    fireEvent.click(screen.getByRole("button", { name: "Project navigation" }));

    // Shortcuts removed from View + Apps groups.
    expect(screen.queryByRole("button", { name: "Calendar" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Sheet" })).toBeNull();
    expect(screen.getByRole("button", { name: "Vault" })).toBeInTheDocument();

    // The dedicated action stays at the end of the View group and opens a
    // grouped checklist rather than crowding the navigation picker inline.
    fireEvent.click(
      screen.getByRole("button", { name: "Customize navigation" }),
    );
    expect(screen.getAllByText("Views")).toHaveLength(2);
    expect(screen.getAllByText("Apps")).toHaveLength(2);
    const sheetToggle = screen.getByRole("menuitemcheckbox", { name: "Sheet" });
    expect(sheetToggle).toHaveAttribute("aria-checked", "false");
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Vault" }),
    ).toHaveAttribute("aria-checked", "true");

    // Reset restores every shortcut, including entries hidden earlier.
    fireEvent.click(screen.getByRole("menuitem", { name: "Restore defaults" }));
    expect(screen.getByRole("button", { name: "Sheet" })).toBeInTheDocument();
  });

  it("routes Mind Map, Goals and Calendar selection through their callbacks", () => {
    const onSelectMindMap = vi.fn();
    const onSelectGoals = vi.fn();
    const onSelectCalendar = vi.fn();
    render(
      <MobileProjectNav
        workspaceId="ws-1"
        projectId="p-1"
        activeView="mindmap"
        onSelectBoard={vi.fn()}
        onSelectBacklog={vi.fn()}
        onSelectGantt={vi.fn()}
        onSelectDocs={vi.fn()}
        onSelectSheet={vi.fn()}
        onSelectDocsApp={vi.fn()}
        onSelectMindMap={onSelectMindMap}
        onSelectGoals={onSelectGoals}
        onSelectCalendar={onSelectCalendar}
        showMindMap
        onSelectProject={vi.fn()}
        onAddProject={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Project navigation" }));
    fireEvent.click(screen.getByRole("button", { name: "Mind Map" }));

    expect(onSelectMindMap).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Mind Map" })).toHaveClass(
      "border-border",
      "bg-secondary",
    );

    // New render for goals/calendar callbacks.
    cleanup();
    renderNav({ activeView: "goals", onSelectGoals });
    fireEvent.click(screen.getByRole("button", { name: "Project navigation" }));
    fireEvent.click(screen.getByRole("button", { name: "Goals" }));
    expect(onSelectGoals).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Goals" })).toHaveClass(
      "border-border",
      "bg-secondary",
    );

    cleanup();
    renderNav({ activeView: "calendar", onSelectCalendar });
    fireEvent.click(screen.getByRole("button", { name: "Project navigation" }));
    fireEvent.click(screen.getByRole("button", { name: "Calendar" }));
    expect(onSelectCalendar).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Calendar" })).toHaveClass(
      "border-border",
      "bg-secondary",
    );
  });
});
