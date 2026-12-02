import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import MobileProjectNav from "./mobile-project-nav";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) =>
      (
        {
          mindMapPageTitle: "Mind Map",
          calendarPageTitle: "Calendar",
          pageTitle: "Goals",
          projectNavigationLabel: "Project navigation",
        } as Record<string, string>
      )[key] ?? key,
  }),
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

function renderNav(overrides?: {
  activeView?:
    | "backlog"
    | "board"
    | "gantt"
    | "docs"
    | "mindmap"
    | "goals"
    | "calendar";
  showMindMap?: boolean;
  onSelectGoals?: () => void;
  onSelectCalendar?: () => void;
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
    fireEvent.click(
      screen.getByRole("button", { name: "Project navigation" }),
    );

    const mindMap = screen.getByRole("button", { name: "Mind Map" });
    expect(mindMap).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Backlog" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Board" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Gantt" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Docs" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Goals" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Calendar" }),
    ).toBeInTheDocument();

    // Two-column grid for 7 views.
    expect(mindMap.parentElement).toHaveClass("grid-cols-2");

    // 44px coarse-pointer hit area is encoded on every view item.
    for (const name of [
      "Backlog",
      "Board",
      "Gantt",
      "Mind Map",
      "Docs",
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

    fireEvent.click(
      screen.getByRole("button", { name: "Project navigation" }),
    );
    expect(screen.getByRole("button", { name: "Backlog" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Board" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Gantt" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Docs" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Goals" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Calendar" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Mind Map" })).toBeNull();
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
        onSelectMindMap={onSelectMindMap}
        onSelectGoals={onSelectGoals}
        onSelectCalendar={onSelectCalendar}
        showMindMap
        onSelectProject={vi.fn()}
        onAddProject={vi.fn()}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Project navigation" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Mind Map" }));

    expect(onSelectMindMap).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Mind Map" })).toHaveClass(
      "border-border",
      "bg-secondary",
    );

    // New render for goals/calendar callbacks.
    cleanup();
    renderNav({ activeView: "goals", onSelectGoals });
    fireEvent.click(
      screen.getByRole("button", { name: "Project navigation" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Goals" }));
    expect(onSelectGoals).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Goals" })).toHaveClass(
      "border-border",
      "bg-secondary",
    );

    cleanup();
    renderNav({ activeView: "calendar", onSelectCalendar });
    fireEvent.click(
      screen.getByRole("button", { name: "Project navigation" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Calendar" }));
    expect(onSelectCalendar).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Calendar" })).toHaveClass(
      "border-border",
      "bg-secondary",
    );
  });
});
