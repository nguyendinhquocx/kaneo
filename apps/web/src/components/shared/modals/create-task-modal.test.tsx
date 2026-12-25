import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectWithTasks } from "@/types/project";
import type Task from "@/types/task";
import CreateTaskModal from "./create-task-modal";

const createTaskMock = vi.hoisted(() => vi.fn());
const updateTaskMock = vi.hoisted(() => vi.fn());
const deleteTaskMock = vi.hoisted(() => vi.fn());
const createLabelMock = vi.hoisted(() => vi.fn());
const projectStoreMock = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-router", () => ({
  useLocation: () => ({
    pathname: "/workspace/workspace-1/project/project-1/board",
  }),
}));
vi.mock("@/store/project", () => ({ default: () => projectStoreMock() }));
vi.mock("@/hooks/mutations/task/use-create-task", () => ({
  default: () => ({ mutateAsync: createTaskMock }),
}));
vi.mock("@/hooks/mutations/task/use-update-task", () => ({
  useUpdateTask: () => ({ mutateAsync: updateTaskMock }),
  default: () => ({ mutateAsync: updateTaskMock }),
}));
vi.mock("@/hooks/mutations/task/use-delete-task", () => ({
  useDeleteTask: () => ({ mutateAsync: deleteTaskMock }),
}));
vi.mock("@/hooks/mutations/label/use-create-label", () => ({
  default: () => ({ mutateAsync: createLabelMock }),
}));
vi.mock("@/hooks/queries/label/use-get-labels-by-workspace", () => ({
  default: () => ({ data: [] }),
}));
vi.mock("@/hooks/queries/workspace/use-active-workspace", () => ({
  default: () => ({ data: { id: "workspace-1" } }),
}));
vi.mock(
  "@/hooks/queries/workspace-users/use-get-active-workspace-users",
  () => ({
    useGetActiveWorkspaceUsers: () => ({ data: { members: [] } }),
  }),
);
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canCreateTasks: () => true,
    canManageLabels: () => true,
  }),
}));
vi.mock("@/components/task/task-description-editor", () => ({
  default: ({
    value,
    onChange,
    placeholder,
  }: {
    value: string;
    onChange: (value: string) => void;
    placeholder: string;
  }) => (
    <textarea
      aria-label="Task description"
      value={value}
      onChange={(event) => onChange(event.target.value)}
      placeholder={placeholder}
    />
  ),
}));
vi.mock("@/components/ui/dialog", () => {
  const Wrapper = ({ children }: { children: ReactNode }) => <>{children}</>;
  return {
    Dialog: Wrapper,
    DialogContent: Wrapper,
    DialogDescription: Wrapper,
    DialogFooter: Wrapper,
    DialogHeader: Wrapper,
    DialogTitle: Wrapper,
  };
});
vi.mock("@/components/ui/popover", () => {
  const Wrapper = ({ children }: { children: ReactNode }) => <>{children}</>;
  return {
    Popover: Wrapper,
    PopoverTrigger: Wrapper,
    PopoverContent: Wrapper,
  };
});
vi.mock("@/components/ui/calendar", () => ({
  Calendar: () => null,
}));
vi.mock("@/lib/toast", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("react-i18next", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-i18next")>();
  return {
    ...actual,
    useTranslation: () => ({ t: (key: string) => key }),
  };
});

const project = {
  id: "project-1",
  slug: "project",
  columns: [{ id: "column-todo", slug: "to-do", tasks: [] }],
  archivedTasks: [],
  plannedTasks: [],
} as unknown as ProjectWithTasks;

const createdTask = {
  id: "task-new",
  title: "New task",
  number: 1,
  description: "",
  status: "column-todo",
  priority: "no-priority",
  startDate: null,
  dueDate: null,
  position: 0,
  createdAt: "2026-12-25T09:00:00.000Z",
  userId: null,
  assigneeId: null,
  assigneeName: null,
  projectId: "project-1",
  workMarkerCounts: {
    redCross: 0,
    boxedRedCross: 0,
    redCircle: 0,
    greenCheck: 0,
  },
} satisfies Task;

describe("CreateTaskModal cache synchronization", () => {
  let queryClient: QueryClient;
  let setProject: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    queryClient = new QueryClient();
    setProject = vi.fn();
    projectStoreMock.mockReturnValue({ project, setProject });
    createTaskMock.mockResolvedValue(createdTask);
  });

  afterEach(() => {
    cleanup();
    queryClient.clear();
    vi.clearAllMocks();
  });

  it("refetches the board instead of inventing contentRevision when neither source has one", async () => {
    const invalidateQueries = vi
      .spyOn(queryClient, "invalidateQueries")
      .mockResolvedValue(undefined);
    render(
      <QueryClientProvider client={queryClient}>
        <CreateTaskModal
          open
          onClose={vi.fn()}
          status="column-todo"
          projectId="project-1"
        />
      </QueryClientProvider>,
    );

    fireEvent.change(
      screen.getByPlaceholderText(
        "common:modals.createTask.taskTitlePlaceholder",
      ),
      { target: { value: "New task" } },
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "common:modals.createTask.createButton",
      }),
    );

    await waitFor(() => expect(createTaskMock).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(invalidateQueries).toHaveBeenCalledWith({
        queryKey: ["tasks", "project-1"],
      }),
    );
    expect(setProject).not.toHaveBeenCalled();
  });
});
