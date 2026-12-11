import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// SPEC-2026-10-27-kaneo-subtask-board-focus-markers: keyboard drags own
// Space/Enter/ArrowUp/ArrowDown/Escape; the list keyboard handler must not
// run list actions while a drag is active, and idle behavior must survive.

const {
  reorderMock,
  navigateMock,
  updateStatusMock,
  createTaskMock,
  createRelationMock,
  createOwnerSubtaskMock,
  deleteTaskMock,
  bindingStatusFixture,
  toastErrorMock,
  toastSuccessMock,
} = vi.hoisted(() => ({
  reorderMock: vi.fn(),
  navigateMock: vi.fn(),
  updateStatusMock: vi.fn(),
  createTaskMock: vi.fn(),
  createRelationMock: vi.fn(),
  createOwnerSubtaskMock: vi.fn(),
  deleteTaskMock: vi.fn(),
  bindingStatusFixture: {
    bound: true,
    rootTaskId: "parent-1",
    resolved: true,
  },
  toastErrorMock: vi.fn(),
  toastSuccessMock: vi.fn(),
}));

type DndHandlers = {
  onDragStart?: (event?: unknown) => void;
  onDragEnd?: (event?: unknown) => void;
  onDragCancel?: (event?: unknown) => void;
  announcements?: Record<string, (event: unknown) => string>;
};

let dndHandlers: DndHandlers = {};

vi.mock("@/hooks/queries/agent-session/use-session-messages", () => ({
  useGetSessionMessageHistory: () => ({
    data: undefined,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useGetSessionMentionCandidates: () => ({ data: undefined }),
  useGetTaskDelegations: () => ({ data: undefined }),
  useGetChildTaskDelegations: () => ({ data: undefined }),
}));
vi.mock("@dnd-kit/core", () => ({
  DndContext: ({
    children,
    onDragStart,
    onDragEnd,
    onDragCancel,
    accessibility,
  }: {
    children: ReactNode;
    onDragStart?: (event?: unknown) => void;
    onDragEnd?: (event?: unknown) => void;
    onDragCancel?: (event?: unknown) => void;
    accessibility?: {
      announcements?: Record<string, (event: unknown) => string>;
    };
  }) => {
    dndHandlers = {
      onDragStart,
      onDragEnd,
      onDragCancel,
      announcements: accessibility?.announcements,
    };
    return <div data-testid="dnd-context">{children}</div>;
  },
}));

vi.mock("@dnd-kit/sortable", () => ({
  arrayMove: (
    items: string[],
    from: number,
    to: number,
  ): string[] => {
    const next = [...items];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    return next;
  },
  SortableContext: ({ children }: { children: ReactNode }) => (
    <div>{children}</div>
  ),
  verticalListSortingStrategy: undefined,
}));

vi.mock("./subtask-row", () => ({
  default: ({
    task,
    isSelected,
    isFocused,
    isTabStop,
    rowIndex,
    onToggleComplete,
    onNavigate,
  }: {
    task: { id: string; title: string };
    isSelected: boolean;
    isFocused: boolean;
    isTabStop: boolean;
    rowIndex: number;
    onToggleComplete: () => void;
    onNavigate: () => void;
  }) => (
    <div
      data-testid={`subtask-row-${task.id}`}
      data-selected={isSelected ? "true" : "false"}
      data-focused={isFocused ? "true" : "false"}
      data-subtask-row-focus-target="true"
      data-subtask-row-index={rowIndex}
      tabIndex={isTabStop ? 0 : -1}
    >
      <span>{task.title}</span>
      <button type="button" onClick={onToggleComplete}>
        toggle-{task.id}
      </button>
      <button type="button" onClick={onNavigate}>
        open-{task.id}
      </button>
    </div>
  ),
}));

vi.mock("@/hooks/queries/task-relation/use-get-task-relations", () => ({
  default: () => ({ data: relationsFixture, isSuccess: true }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "workspace-1" } }),
}));
vi.mock("@/hooks/queries/workspace-users/use-get-active-workspace-users", () => ({
  default: () => ({ data: { members: [] } }),
  useGetActiveWorkspaceUsers: () => ({ data: { members: [] } }),
}));
vi.mock("@/hooks/mutations/task/use-create-task", () => ({
  default: () => ({ mutateAsync: createTaskMock, isPending: false }),
}));
vi.mock("@/hooks/mutations/task/use-create-owner-subtask", () => ({
  default: () => ({ mutateAsync: createOwnerSubtaskMock, isPending: false }),
}));
vi.mock("@/hooks/queries/task/use-get-task", () => ({
  default: () => ({ data: parentTask, isSuccess: true }),
}));
vi.mock("@/hooks/queries/agent-session/use-get-task-binding-status", () => ({
  useGetTaskBindingStatus: () => ({
    data: bindingStatusFixture.resolved ? bindingStatusFixture : undefined,
    isSuccess: bindingStatusFixture.resolved,
  }),
}));
vi.mock("@/hooks/mutations/task-relation/use-create-task-relation", () => ({
  default: () => ({ mutateAsync: createRelationMock }),
}));
vi.mock("@/hooks/mutations/task-relation/use-reorder-subtasks", () => ({
  useReorderSubtasks: () => ({ mutate: reorderMock }),
}));
vi.mock("@/hooks/mutations/task/use-delete-task", () => ({
  useDeleteTask: () => ({ mutateAsync: deleteTaskMock }),
}));
vi.mock("@/hooks/mutations/task/use-update-task-status", () => ({
  useUpdateTaskStatus: () => ({ mutateAsync: updateStatusMock }),
}));
vi.mock("@/hooks/queries/column/use-get-columns", () => ({
  useGetColumns: () => ({
    data: [
      { id: "c1", slug: "to-do", isFinal: false },
      { id: "c2", slug: "done", isFinal: true },
    ],
  }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({ canManageTasks: () => true }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { error: toastErrorMock, success: toastSuccessMock },
}));
vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigateMock,
}));
vi.mock("@/components/share/share-capability", () => ({
  getShareCapability: () => null,
}));
vi.mock("@/query-client", () => ({
  default: { invalidateQueries: vi.fn() },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (!opts) return key;
      return `${key} ${opts.title ?? ""} ${opts.position ?? ""}/${opts.total ?? ""}`.trim();
    },
  }),
}));

const parentTask = {
  id: "parent-1",
  title: "Parent",
  number: 1,
  status: "to-do",
  priority: "no-priority",
  projectId: "project-1",
  position: 0,
  userId: null,
  assigneeName: null,
  contentRevision: 1,
  agentHidden: false,
  effectiveAgentHidden: false,
  workMarkerCounts: {
    redCross: 0,
    boxedRedCross: 0,
    redCircle: 0,
    greenCheck: 0,
  },
};

function childTask(id: string, title: string) {
  return {
    ...parentTask,
    id,
    title,
    number: id === "child-1" ? 2 : 3,
    contentRevision: 2,
    workMarkerCounts: {
      redCross: 2,
      boxedRedCross: 0,
      redCircle: 0,
      greenCheck: 0,
    },
  };
}

const relationsFixture = [
  {
    id: "rel-1",
    relationType: "subtask",
    sourceTaskId: "parent-1",
    targetTaskId: "child-1",
    position: 0,
    createdAt: "",
    sourceTask: parentTask,
    targetTask: childTask("child-1", "First child"),
  },
  {
    id: "rel-2",
    relationType: "subtask",
    sourceTaskId: "parent-1",
    targetTaskId: "child-2",
    position: 1,
    createdAt: "",
    sourceTask: parentTask,
    targetTask: childTask("child-2", "Second child"),
  },
];

function pressKey(key: string, target?: Element) {
  const eventTarget = target ??
    document.querySelector('[data-subtask-row-focus-target="true"]');
  if (eventTarget instanceof HTMLElement) eventTarget.focus();
  if (eventTarget) {
    fireEvent.keyDown(eventTarget, { key, bubbles: true });
  }
}

async function renderSubtasks() {
  const { default: TaskSubtasks } = await import("./task-subtasks");
  const renderResult = render(
    <TaskSubtasks
      taskId="parent-1"
      projectId="project-1"
      workspaceId="workspace-1"
    />,
  );
  await waitFor(() => {
    expect(screen.getByTestId("subtask-row-child-1")).toBeInTheDocument();
  });
  return () =>
    renderResult.rerender(
      <TaskSubtasks
        taskId="parent-1"
        projectId="project-1"
        workspaceId="workspace-1"
      />,
    );
}

describe("TaskSubtasks keyboard DnD isolation", () => {
  beforeEach(() => {
    dndHandlers = {};
    parentTask.effectiveAgentHidden = false;
    parentTask.contentRevision = 1;
    bindingStatusFixture.bound = true;
    bindingStatusFixture.resolved = true;
    bindingStatusFixture.rootTaskId = "parent-1";
    reorderMock.mockReset();
    navigateMock.mockReset();
    updateStatusMock.mockReset();
    createTaskMock.mockReset();
    createRelationMock.mockReset();
    createOwnerSubtaskMock.mockReset();
    deleteTaskMock.mockReset();
    toastErrorMock.mockReset();
    toastSuccessMock.mockReset();
  });

  afterEach(() => {
    cleanup();
    dndHandlers = {};
  });

  it("prevents a second child create while its relation write is pending", { timeout: 20_000 }, async () => {
    let resolveCreate!: (value: unknown) => void;
    createOwnerSubtaskMock.mockImplementation(
      () => new Promise((resolve) => { resolveCreate = resolve; }),
    );
    await renderSubtasks();

    fireEvent.click(
      screen.getByRole("button", { name: "tasks:subtasks.inputPlaceholder" }),
    );
    fireEvent.change(screen.getByPlaceholderText("tasks:subtasks.inputPlaceholder"), {
      target: { value: "New child" },
    });
    const addButton = screen.getByRole("button", { name: "tasks:subtasks.addAction" });
    fireEvent.click(addButton);

    await waitFor(() => expect(createOwnerSubtaskMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(addButton).toBeDisabled());
    fireEvent.click(addButton);
    expect(createOwnerSubtaskMock).toHaveBeenCalledTimes(1);

    await act(async () => resolveCreate({ task: { id: "child-new" } }));
  });

  it("offers hidden creation only at the binding root and sends the flag", { timeout: 20_000 }, async () => {
    createOwnerSubtaskMock.mockResolvedValue({ replayed: false });
    await renderSubtasks();
    fireEvent.click(
      screen.getByRole("button", { name: "tasks:subtasks.inputPlaceholder" }),
    );
    const toggle = screen.getByRole("button", {
      name: /tasks:subtasks.hideFromAgent/,
    });
    expect(toggle).toBeEnabled();
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    const titleInput = screen.getByPlaceholderText("tasks:subtasks.inputPlaceholder");
    const addButton = screen.getByRole("button", { name: "tasks:subtasks.addAction" });
    const cancelButton = screen.getByRole("button", { name: "common:actions.cancel" });
    const controlRow = titleInput.closest("div.grid");
    expect(controlRow).not.toBeNull();
    expect(toggle.parentElement).toBe(controlRow);
    expect(addButton.parentElement).toBe(controlRow);
    expect(cancelButton.parentElement).toBe(controlRow);
    expect(Array.from(controlRow!.children)).toEqual([
      titleInput.parentElement,
      toggle,
      addButton,
      cancelButton,
    ]);
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    fireEvent.change(screen.getByPlaceholderText("tasks:subtasks.inputPlaceholder"), {
      target: { value: "Private child" },
    });
    fireEvent.click(screen.getByRole("button", { name: "tasks:subtasks.addAction" }));
    await waitFor(() => {
      expect(createOwnerSubtaskMock).toHaveBeenCalledWith(
        expect.objectContaining({
          title: "Private child",
          agentHidden: true,
          expectedParentContentRevision: 1,
          clientActionKey: expect.any(String),
        }),
      );
    });
  });

  it("does not expose the root-only privacy toggle until its binding context resolves", { timeout: 20_000 }, async () => {
    bindingStatusFixture.resolved = false;
    await renderSubtasks();
    fireEvent.click(
      screen.getByRole("button", { name: "tasks:subtasks.inputPlaceholder" }),
    );
    expect(
      screen.queryByRole("button", { name: /tasks:subtasks.hideFromAgent/ }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "tasks:subtasks.addAction" })).toBeDisabled();
  });

  it("returns focus to the plus trigger after Escape and Cancel", { timeout: 20_000 }, async () => {
    await renderSubtasks();
    const trigger = screen.getByRole("button", {
      name: "tasks:subtasks.inputPlaceholder",
    });
    fireEvent.click(trigger);
    const input = screen.getByPlaceholderText("tasks:subtasks.inputPlaceholder");
    fireEvent.change(input, { target: { value: "Discard draft" } });
    fireEvent.keyDown(input, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByPlaceholderText("tasks:subtasks.inputPlaceholder"))
        .not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    });

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("button", { name: "common:actions.cancel" }));
    await waitFor(() => {
      expect(screen.queryByPlaceholderText("tasks:subtasks.inputPlaceholder"))
        .not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
    });
  });

  it("locks the privacy toggle for inherited-hidden and shared nested parents", { timeout: 20_000 }, async () => {
    parentTask.effectiveAgentHidden = true;
    await renderSubtasks();
    fireEvent.click(
      screen.getByRole("button", { name: "tasks:subtasks.inputPlaceholder" }),
    );
    const inherited = screen.getByRole("button", {
      name: /tasks:subtasks.hiddenByParent/,
    });
    expect(inherited).toHaveAttribute("aria-pressed", "true");
    expect(inherited).toBeDisabled();
    expect(
      screen.queryByText("tasks:subtasks.hiddenByParent"),
    ).not.toBeInTheDocument();

    cleanup();
    parentTask.effectiveAgentHidden = false;
    bindingStatusFixture.rootTaskId = "different-root";
    await renderSubtasks();
    fireEvent.click(
      screen.getByRole("button", { name: "tasks:subtasks.inputPlaceholder" }),
    );
    const sharedNested = screen.getByRole("button", {
      name: /tasks:subtasks.hiddenOnlyUnderRoot/,
    });
    expect(sharedNested).toHaveAttribute("aria-pressed", "false");
    expect(sharedNested).toBeDisabled();
    expect(
      screen.queryByText("tasks:subtasks.hiddenOnlyUnderRoot"),
    ).not.toBeInTheDocument();
  });

  it("retries an uncertain submit with the same action key", { timeout: 20_000 }, async () => {
    createOwnerSubtaskMock
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockResolvedValueOnce({ replayed: true });
    const rerender = await renderSubtasks();
    fireEvent.click(
      screen.getByRole("button", { name: "tasks:subtasks.inputPlaceholder" }),
    );
    fireEvent.change(screen.getByPlaceholderText("tasks:subtasks.inputPlaceholder"), {
      target: { value: "Retry child" },
    });
    const add = screen.getByRole("button", { name: "tasks:subtasks.addAction" });
    fireEvent.click(add);
    await waitFor(() => expect(createOwnerSubtaskMock).toHaveBeenCalledTimes(1));
    const firstKey = createOwnerSubtaskMock.mock.calls[0][0].clientActionKey;
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "tasks:subtasks.retryCreate" })).toBeEnabled(),
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "tasks:subtasks.uncertainCreate",
    );
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText("tasks:subtasks.inputPlaceholder")).toBeDisabled();
    expect(createOwnerSubtaskMock.mock.calls[0][0].expectedParentContentRevision).toBe(1);
    // Model a successful refetch after the first request committed but its
    // response was lost: retry keeps the semantic key while using current CAS.
    parentTask.contentRevision = 2;
    rerender();
    fireEvent.click(screen.getByRole("button", { name: "tasks:subtasks.retryCreate" }));
    await waitFor(() => expect(createOwnerSubtaskMock).toHaveBeenCalledTimes(2));
    expect(createOwnerSubtaskMock.mock.calls[1][0].clientActionKey).toBe(firstKey);
    expect(createOwnerSubtaskMock.mock.calls[1][0].expectedParentContentRevision).toBe(2);
  });

  it("passes the relation card contentRevision when ticking a subtask", { timeout: 20_000 }, async () => {
    await renderSubtasks();
    fireEvent.click(screen.getByRole("button", { name: "toggle-child-1" }));

    await waitFor(() => {
      expect(updateStatusMock).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "child-1",
          status: "done",
          contentRevision: 2,
        }),
      );
    });
  });

  it("keeps idle Space selection and Escape clear working before any drag", { timeout: 20_000 }, async () => {
    await renderSubtasks();

    fireEvent.mouseDown(screen.getByTestId("subtask-row-child-1"));
    expect(
      screen.getByTestId("subtask-row-child-1").dataset.focused,
    ).toBe("true");
    pressKey(" ");
    expect(
      screen.getByTestId("subtask-row-child-1").dataset.selected,
    ).toBe("true");

    pressKey("Escape");
    expect(
      screen.getByTestId("subtask-row-child-1").dataset.selected,
    ).toBe("false");
    expect(
      screen.getByTestId("subtask-row-child-1").dataset.focused,
    ).toBe("false");
  });

  it("gives Space/Enter/Arrows/Escape to dnd-kit while a drag is active", { timeout: 20_000 }, async () => {
    await renderSubtasks();

    fireEvent.mouseDown(screen.getByTestId("subtask-row-child-1"));
    expect(
      screen.getByTestId("subtask-row-child-1").dataset.focused,
    ).toBe("true");

    act(() => {
      dndHandlers.onDragStart?.({ active: { id: "child-1" } });
    });

    pressKey(" ");
    expect(
      screen.getByTestId("subtask-row-child-1").dataset.selected,
    ).toBe("false");
    pressKey("Enter");
    expect(navigateMock).not.toHaveBeenCalled();
    pressKey("ArrowDown");
    // Focus index did not move — dnd-kit owns the arrow keys.
    expect(
      screen.getByTestId("subtask-row-child-1").dataset.focused,
    ).toBe("true");
    pressKey("Escape");
    expect(
      screen.getByTestId("subtask-row-child-1").dataset.selected,
    ).toBe("false");

    act(() => {
      dndHandlers.onDragEnd?.({
        active: { id: "child-1" },
        over: { id: "child-2" },
      });
    });

    // After drop, reorder persists the new order and list keys work again.
    expect(reorderMock).toHaveBeenCalledWith({
      taskId: "parent-1",
      projectId: "project-1",
      orderedTargetTaskIds: ["child-2", "child-1"],
    });

    fireEvent.mouseDown(screen.getByTestId("subtask-row-child-1"));
    pressKey(" ");
    expect(
      screen.getByTestId("subtask-row-child-1").dataset.selected,
    ).toBe("true");
  });

  it("keeps pre-drag selection through Escape during an active drag", { timeout: 20_000 }, async () => {
    await renderSubtasks();

    fireEvent.mouseDown(screen.getByTestId("subtask-row-child-1"));
    pressKey(" ");
    expect(
      screen.getByTestId("subtask-row-child-1").dataset.selected,
    ).toBe("true");

    act(() => {
      dndHandlers.onDragStart?.({ active: { id: "child-2" } });
    });
    pressKey("Escape");
    // Selection made before the drag survives the Escape key press.
    expect(
      screen.getByTestId("subtask-row-child-1").dataset.selected,
    ).toBe("true");

    act(() => {
      dndHandlers.onDragCancel?.();
    });
    pressKey("Escape");
    expect(
      screen.getByTestId("subtask-row-child-1").dataset.selected,
    ).toBe("false");
  });

  it("announces task title and position on lift, move and drop", { timeout: 20_000 }, async () => {
    await renderSubtasks();

    const start = dndHandlers.announcements?.onDragStart?.({
      active: { id: "child-1" },
    });
    expect(start).toContain("First child");
    expect(start).toContain("1/2");

    const move = dndHandlers.announcements?.onDragOver?.({
      active: { id: "child-1" },
      over: { id: "child-2" },
    });
    expect(move).toContain("2/2");

    const end = dndHandlers.announcements?.onDragEnd?.({
      active: { id: "child-1" },
      over: { id: "child-2" },
    });
    expect(end).toContain("First child");
    expect(end).toContain("2/2");

    const cancel = dndHandlers.announcements?.onDragCancel?.({
      active: { id: "child-1" },
    });
    expect(cancel).toContain("First child");
  });
});
