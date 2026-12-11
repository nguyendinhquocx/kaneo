import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectBoardTask } from "@/types/project";
import BacklogTaskRow from "./backlog-task-row";

const state = vi.hoisted(() => ({
  navigate: vi.fn(),
  shareCapability: null as unknown,
  userShowAssignees: true,
}));

vi.mock("@dnd-kit/sortable", () => ({
  useSortable: () => ({
    attributes: {},
    listeners: {},
    setNodeRef: vi.fn(),
    transform: null,
    transition: undefined,
    isDragging: false,
  }),
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => state.navigate,
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));
vi.mock("@/components/share/share-capability", () => ({
  getShareCapability: () => state.shareCapability,
}));
vi.mock("@/hooks/mutations/task/use-delete-task", () => ({
  useDeleteTask: () => ({ mutateAsync: vi.fn() }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "ws-1" } }),
}));
vi.mock(
  "@/hooks/queries/workspace-users/use-get-active-workspace-users",
  () => ({
    useGetActiveWorkspaceUsers: () => ({
      data: {
        members: [
          {
            userId: "user-1",
            user: { name: "Owner One", image: "" },
          },
        ],
      },
    }),
  }),
);
vi.mock("@/store/backlog-bulk-selection", () => ({
  default: () => ({
    toggleSelection: vi.fn(),
    isSelected: () => false,
    isFocused: () => false,
  }),
}));
vi.mock("@/store/project", () => ({
  default: () => ({
    project: { id: "proj-1", slug: "P", workspaceId: "ws-1" },
  }),
}));
vi.mock("@/store/user-preferences", () => ({
  useUserPreferencesStore: () => ({
    showAssignees: state.userShowAssignees,
    showPriority: false,
    showDueDates: false,
    showLabels: false,
    showTaskNumbers: false,
  }),
}));
vi.mock("@/lib/toast", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/query-client", () => ({
  default: { invalidateQueries: vi.fn() },
}));
vi.mock(
  "../kanban-board/task-card-context-menu/task-card-context-menu-content",
  () => ({
    default: () => null,
  }),
);
vi.mock("../kanban-board/task-labels", () => ({ default: () => null }));
vi.mock("../ui/context-menu", () => ({
  ContextMenu: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  ContextMenuTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));

afterEach(() => {
  cleanup();
  state.navigate.mockClear();
  state.shareCapability = null;
  state.userShowAssignees = true;
});

function makeTask(overrides: Partial<ProjectBoardTask> = {}): ProjectBoardTask {
  return {
    id: "task-1",
    title: "Bound task",
    number: 7,
    description: null,
    status: "planned",
    priority: null,
    startDate: null,
    dueDate: null,
    position: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    userId: "user-1",
    assigneeId: null,
    assigneeName: null,
    projectId: "proj-1",
    isSubtask: false,
    nextSubtaskPreview: null,
    agentAssignment: {
      title: "Worker session",
      host: "pi-laptop",
      online: true,
    },
    ...overrides,
  } as ProjectBoardTask;
}

describe("BacklogTaskRow agent assignment (SPEC-2026-12-06 T1)", () => {
  it("renders the direct agent indicator beside the human assignee when the project preference is on", () => {
    render(<BacklogTaskRow task={makeTask()} showAgentAssignments={true} />);
    expect(screen.getByText("Bound task")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Worker session/ }),
    ).toBeInTheDocument();
    // Human assignee stays a separate surface (avatar initials fallback).
    expect(screen.getByText("OO")).toBeInTheDocument();
  });

  it("renders no badge when the project preference is off", () => {
    render(<BacklogTaskRow task={makeTask()} showAgentAssignments={false} />);
    expect(screen.queryByRole("button", { name: /Worker session/ })).toBeNull();
    expect(screen.getByText("Bound task")).toBeInTheDocument();
  });

  it("renders no placeholder for an unassigned task", () => {
    render(
      <BacklogTaskRow
        task={makeTask({ agentAssignment: null })}
        showAgentAssignments={true}
      />,
    );
    expect(screen.queryByRole("button", { name: /Worker session/ })).toBeNull();
  });

  it("never renders the badge on a share surface even if data is present", () => {
    state.shareCapability = { token: "tok", resourceType: "project" };
    render(<BacklogTaskRow task={makeTask()} showAgentAssignments={true} />);
    expect(screen.queryByRole("button", { name: /Worker session/ })).toBeNull();
  });

  it("indicator click/Enter never opens the task; row Enter still does", () => {
    render(<BacklogTaskRow task={makeTask()} showAgentAssignments={true} />);
    const indicator = screen.getByRole("button", { name: /Worker session/ });

    fireEvent.click(indicator);
    expect(state.navigate).not.toHaveBeenCalled();

    fireEvent.keyDown(indicator, { key: "Enter" });
    expect(state.navigate).not.toHaveBeenCalled();

    fireEvent.keyDown(indicator, { key: " " });
    expect(state.navigate).not.toHaveBeenCalled();

    fireEvent.pointerDown(indicator);
    expect(state.navigate).not.toHaveBeenCalled();

    const row = screen.getByText("Bound task");
    fireEvent.keyDown(row, { key: "Enter" });
    expect(state.navigate).toHaveBeenCalledWith(
      expect.objectContaining({ search: { taskId: "task-1" } }),
    );
  });
});
