import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TaskReorderHttpError } from "@/fetchers/task/reorder-project-tasks";
import { useGetTasks } from "@/hooks/queries/task/use-get-tasks";
import {
  reorderProjectTasks,
  resolveTaskReorderIntent,
} from "@/lib/task-reorder";
import type { ProjectBoardTask, ProjectWithTasks } from "@/types/project";
import {
  useProjectTaskReorderPending,
  useReorderProjectTasks,
} from "./use-reorder-project-tasks";

const { getTasksMock, reorderBatch, toastError } = vi.hoisted(() => ({
  getTasksMock: vi.fn(),
  reorderBatch: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock("@/fetchers/task/get-tasks", () => ({ default: getTasksMock }));
vi.mock("@/fetchers/task/reorder-project-tasks", () => ({
  default: reorderBatch,
  TaskReorderHttpError: class TaskReorderHttpError extends Error {
    constructor(
      readonly status: number,
      readonly rawBody: string,
    ) {
      super(rawBody);
    }
  },
}));
vi.mock("@/components/share/share-capability", () => ({
  getShareCapability: () => null,
}));
vi.mock("@/lib/toast", () => ({ toast: { error: toastError } }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function task(id: string, position: number): ProjectBoardTask {
  return {
    id,
    projectId: "project-1",
    title: id,
    number: position + 1,
    description: null,
    status: "todo",
    priority: "no-priority",
    startDate: null,
    dueDate: null,
    position,
    contentRevision: position + 1,
    createdAt: "2026-10-28T00:00:00.000Z",
    userId: null,
    assigneeId: null,
    assigneeName: null,
    workMarkerCounts: {
      redCross: 0,
      boxedRedCross: 0,
      redCircle: 0,
      greenCheck: 0,
    },
    isSubtask: false,
    nextSubtaskPreview: null,
  };
}

function makeProject(): ProjectWithTasks {
  return {
    id: "project-1",
    name: "Project",
    slug: "PRJ",
    icon: null,
    description: null,
    workspaceId: "workspace-1",
    isPublic: false,
    showSubtaskCardsByDefault: true,
    showAssigneesByDefault: true,
    showPriorityByDefault: true,
    columns: [
      {
        id: "todo",
        slug: "todo",
        name: "To Do",
        icon: null,
        isFinal: false,
        tasks: [task("a", 0), task("b", 1), task("c", 2)],
      },
      {
        id: "doing",
        slug: "doing",
        name: "Doing",
        icon: null,
        isFinal: false,
        tasks: [],
      },
    ],
    plannedTasks: [],
    archivedTasks: [],
  } as ProjectWithTasks;
}

function ids(project: ProjectWithTasks) {
  return project.columns.map((column) => column.tasks.map((task) => task.id));
}

function getProjectFromCache(
  queryClient: QueryClient,
  queryKey: readonly unknown[],
): ProjectWithTasks {
  const project = queryClient.getQueryData<ProjectWithTasks>(queryKey);
  if (!project)
    throw new Error(`Missing project cache for ${queryKey.join("/")}`);
  return project;
}

function getMoveIntent(project: ProjectWithTasks) {
  const intent = resolveTaskReorderIntent(project, "b", "doing");
  if (!intent) throw new Error("Expected b → doing reorder intent");
  return intent;
}

function createWrapper(queryClient: QueryClient) {
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

describe("useReorderProjectTasks", () => {
  let queryClient: QueryClient;

  beforeEach(() => {
    queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    getTasksMock.mockReset();
    reorderBatch.mockReset();
    toastError.mockReset();
  });

  afterEach(() => {
    queryClient.clear();
  });

  it("updates the task-list projection while the batch request is in flight", async () => {
    const previous = makeProject();
    queryClient.setQueryData(["tasks", previous.id], previous);
    const intent = getMoveIntent(previous);
    const { changedTasks } = reorderProjectTasks(previous, intent);
    // R4: the whole lane persists as ONE batch request; the optimistic
    // projection applies immediately while the request is in flight.
    let resolveBatch!: () => void;
    reorderBatch.mockImplementation(
      () =>
        new Promise<unknown>((resolve) => {
          resolveBatch = () =>
            resolve({ updated: changedTasks.map((task) => ({ id: task.id })) });
        }),
    );
    const { result } = renderHook(() => useReorderProjectTasks(previous.id), {
      wrapper: createWrapper(queryClient),
    });

    let mutation!: Promise<unknown>;
    act(() => {
      mutation = result.current.mutateAsync({
        projectId: previous.id,
        taskId: "b",
        intent: intent,
        changedTasks,
      });
    });

    await waitFor(() => {
      expect(
        ids(getProjectFromCache(queryClient, ["tasks", previous.id])),
      ).toEqual([["a", "c"], ["b"]]);
    });
    expect(reorderBatch).toHaveBeenCalledTimes(1);
    expect(reorderBatch).toHaveBeenCalledWith("project-1", {
      snapshot: [
        {
          slug: "todo",
          isFinal: false,
          cards: [
            { id: "a", position: 0, expectedContentRevision: 1 },
            { id: "b", position: 1, expectedContentRevision: 2 },
            { id: "c", position: 2, expectedContentRevision: 3 },
          ],
        },
        { slug: "doing", isFinal: false, cards: [] },
      ],
      tasks: [
        {
          id: "c",
          status: "todo",
          position: 1,
          expectedContentRevision: 3,
          expectedSourceStatus: "todo",
        },
        {
          id: "b",
          status: "doing",
          position: 0,
          expectedContentRevision: 2,
          expectedSourceStatus: "todo",
        },
      ],
    });

    await act(async () => {
      resolveBatch();
      await mutation;
    });
    expect(
      ids(getProjectFromCache(queryClient, ["tasks", previous.id])),
    ).toEqual([["a", "c"], ["b"]]);
  });

  it("blocks task-list refetches during reorder and locks the next drag until fresh data arrives", async () => {
    const previous = makeProject();
    const intent = getMoveIntent(previous);
    const optimistic = reorderProjectTasks(previous, intent).project;
    const freshServerProject = {
      ...optimistic,
      columns: optimistic.columns.map((column) =>
        column.id === "doing"
          ? {
              ...column,
              tasks: [
                ...column.tasks,
                { ...task("remote-task", 3), status: "doing", position: 1 },
              ],
            }
          : column,
      ),
    } as ProjectWithTasks;

    getTasksMock.mockResolvedValueOnce(previous);
    const taskObserver = renderHook(() => useGetTasks(previous.id), {
      wrapper: createWrapper(queryClient),
    });
    await waitFor(() => expect(getTasksMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(taskObserver.result.current.data).toBeDefined());

    const lockObserver = renderHook(
      () => useProjectTaskReorderPending(previous.id),
      { wrapper: createWrapper(queryClient) },
    );
    expect(lockObserver.result.current).toBe(false);

    const { changedTasks } = reorderProjectTasks(previous, intent);
    let resolveBatch!: () => void;
    reorderBatch.mockImplementation(
      () =>
        new Promise<unknown>((resolve) => {
          resolveBatch = () =>
            resolve({ updated: changedTasks.map((row) => ({ id: row.id })) });
        }),
    );
    const reorderObserver = renderHook(
      () => useReorderProjectTasks(previous.id),
      { wrapper: createWrapper(queryClient) },
    );
    let mutation!: Promise<unknown>;
    act(() => {
      mutation = reorderObserver.result.current.mutateAsync({
        projectId: previous.id,
        taskId: "b",
        intent,
        changedTasks,
      });
    });

    await waitFor(() => expect(lockObserver.result.current).toBe(true));
    await waitFor(() => {
      const data = taskObserver.result.current.data;
      expect(data ? ids(data) : undefined).toEqual([["a", "c"], ["b"]]);
    });

    // An invalidation from any other source must not issue a GET that can
    // replace the optimistic projection while the server batch is pending.
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ["tasks", previous.id] });
    });
    expect(getTasksMock).toHaveBeenCalledTimes(1);

    let resolveFresh!: (project: ProjectWithTasks) => void;
    getTasksMock.mockImplementationOnce(
      () => new Promise((resolve) => (resolveFresh = resolve)),
    );
    await act(async () => {
      resolveBatch();
      await mutation;
    });

    // Mutation settlement enables the invalidated query; keep the drag lock
    // until its authoritative response has replaced the optimistic snapshot.
    await waitFor(() => expect(getTasksMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(lockObserver.result.current).toBe(true));
    expect(taskObserver.result.current.data?.columns[1].tasks).toHaveLength(1);

    await act(async () => resolveFresh(freshServerProject));
    await waitFor(() =>
      expect(
        taskObserver.result.current.data?.columns[1].tasks.map((row) => row.id),
      ).toEqual(["b", "remote-task"]),
    );
    await waitFor(() => expect(lockObserver.result.current).toBe(false));

    // A subsequent reorder now derives lane positions from the fresh response,
    // including tasks that arrived remotely during the first write.
    const latest = taskObserver.result.current.data;
    if (!latest) throw new Error("Expected the refreshed task projection");
    const nextIntent = resolveTaskReorderIntent(latest, "a", "remote-task");
    if (!nextIntent) throw new Error("Expected a → remote-task reorder intent");
    expect(nextIntent.targetTaskId).toBe("remote-task");
    const nextChanges = reorderProjectTasks(latest, nextIntent).changedTasks;
    expect(nextChanges.map((row) => row.id)).toContain("a");

    getTasksMock.mockResolvedValue(freshServerProject);
    reorderBatch.mockResolvedValue({
      updated: nextChanges.map((row) => ({ id: row.id })),
    });
    await act(async () =>
      reorderObserver.result.current.mutateAsync({
        projectId: previous.id,
        taskId: "a",
        intent: nextIntent,
        changedTasks: nextChanges,
      }),
    );
    expect(reorderBatch).toHaveBeenCalledTimes(2);

    taskObserver.unmount();
    lockObserver.unmount();
    reorderObserver.unmount();
  });

  it("keeps the project drag lock visible across Board/List observer unmounts", async () => {
    const previous = makeProject();
    queryClient.setQueryData(["tasks", previous.id, true], previous);
    const intent = getMoveIntent(previous);
    const { changedTasks } = reorderProjectTasks(previous, intent);
    let resolveBatch!: () => void;
    reorderBatch.mockImplementation(
      () =>
        new Promise<unknown>((resolve) => {
          resolveBatch = () =>
            resolve({ updated: changedTasks.map((task) => ({ id: task.id })) });
        }),
    );

    const boardObserver = renderHook(
      () => useReorderProjectTasks(previous.id),
      {
        wrapper: createWrapper(queryClient),
      },
    );
    let mutation!: Promise<unknown>;
    act(() => {
      mutation = boardObserver.result.current.mutateAsync({
        projectId: previous.id,
        taskId: "b",
        intent,
        changedTasks,
      });
    });
    await waitFor(() =>
      expect(boardObserver.result.current.isPending).toBe(true),
    );
    boardObserver.unmount();

    // A new List observer sees the existing project mutation and keeps its
    // drag handle disabled while the batch is in flight.
    const listObserver = renderHook(
      () => useProjectTaskReorderPending(previous.id),
      { wrapper: createWrapper(queryClient) },
    );
    await waitFor(() => expect(listObserver.result.current).toBe(true));

    await act(async () => {
      resolveBatch();
      await mutation;
    });
    await waitFor(() => expect(listObserver.result.current).toBe(false));
    listObserver.unmount();
  });

  it("optimistically updates task query variants keyed by includeAgentAssignments", async () => {
    const previous = makeProject();
    const withAssignments = {
      ...previous,
      columns: previous.columns.map((column) => ({
        ...column,
        tasks: column.tasks.map((row) => ({
          ...row,
          agentAssignment: {
            title: `agent-${row.id}`,
            host: "pi-laptop",
            online: true,
          },
        })),
      })),
    } as ProjectWithTasks;
    queryClient.setQueryData(["tasks", previous.id, false], previous);
    queryClient.setQueryData(["tasks", previous.id, true], withAssignments);
    const intent = getMoveIntent(previous);
    const { changedTasks } = reorderProjectTasks(previous, intent);
    reorderBatch.mockResolvedValue({
      updated: changedTasks.map((task) => ({ id: task.id })),
    });
    const { result } = renderHook(() => useReorderProjectTasks(previous.id), {
      wrapper: createWrapper(queryClient),
    });

    await act(() =>
      result.current.mutateAsync({
        projectId: previous.id,
        taskId: "b",
        intent: intent,
        changedTasks,
      }),
    );

    const plain = getProjectFromCache(queryClient, [
      "tasks",
      previous.id,
      false,
    ]);
    const assigned = getProjectFromCache(queryClient, [
      "tasks",
      previous.id,
      true,
    ]);
    expect(ids(plain)).toEqual([["a", "c"], ["b"]]);
    expect(ids(assigned)).toEqual([["a", "c"], ["b"]]);
    expect(assigned.columns[1].tasks[0].agentAssignment?.title).toBe("agent-b");
  });

  it("guards missing revision and position synchronously before optimistic cache writes", async () => {
    for (const missingField of ["contentRevision", "position"] as const) {
      const previous = makeProject();
      const incomplete = {
        ...previous,
        columns: previous.columns.map((column) =>
          column.slug === "todo"
            ? {
                ...column,
                tasks: column.tasks.map((row, index) =>
                  index === 0 ? { ...row, [missingField]: undefined } : row,
                ),
              }
            : column,
        ),
      } as unknown as ProjectWithTasks;
      queryClient.setQueryData(["tasks", previous.id], incomplete);
      const originalCache = getProjectFromCache(queryClient, [
        "tasks",
        previous.id,
      ]);
      const intent = getMoveIntent(incomplete);
      const { changedTasks } = reorderProjectTasks(incomplete, intent);
      const { result, unmount } = renderHook(
        () => useReorderProjectTasks(previous.id),
        { wrapper: createWrapper(queryClient) },
      );

      await expect(
        result.current.mutateAsync({
          projectId: previous.id,
          taskId: "b",
          intent,
          changedTasks,
        }),
      ).rejects.toThrow("tasks:move.reorderDataUnavailable");
      expect(getProjectFromCache(queryClient, ["tasks", previous.id])).toEqual(
        originalCache,
      );
      expect(reorderBatch).not.toHaveBeenCalled();
      unmount();
      queryClient.clear();
      queryClient = new QueryClient({
        defaultOptions: {
          queries: { retry: false },
          mutations: { retry: false },
        },
      });
      reorderBatch.mockReset();
      toastError.mockReset();
    }
  });

  it("uses a distinct stale-lane toast on 409 and preserves the real 400 server message", async () => {
    const previous = makeProject();
    queryClient.setQueryData(["tasks", previous.id], previous);
    const intent = getMoveIntent(previous);
    const { changedTasks } = reorderProjectTasks(previous, intent);
    const { result } = renderHook(() => useReorderProjectTasks(previous.id), {
      wrapper: createWrapper(queryClient),
    });

    reorderBatch.mockRejectedValueOnce(new TaskReorderHttpError(409, "stale"));
    await expect(
      result.current.mutateAsync({
        projectId: previous.id,
        taskId: "b",
        intent,
        changedTasks,
      }),
    ).rejects.toThrow("stale");
    expect(toastError).toHaveBeenLastCalledWith("tasks:move.reorderChanged");
    expect(
      ids(getProjectFromCache(queryClient, ["tasks", previous.id])),
    ).toEqual([["a", "b", "c"], []]);

    reorderBatch.mockRejectedValueOnce(
      new TaskReorderHttpError(400, '{"message":"Snapshot is malformed"}'),
    );
    await expect(
      result.current.mutateAsync({
        projectId: previous.id,
        taskId: "b",
        intent,
        changedTasks,
      }),
    ).rejects.toThrow("Snapshot is malformed");
    expect(toastError).toHaveBeenLastCalledWith("Snapshot is malformed");
  });

  it("rolls back every query variant and reports an error if any write fails", async () => {
    const previous = makeProject();
    const withAssignments = {
      ...previous,
      columns: previous.columns.map((column) => ({
        ...column,
        tasks: column.tasks.map((row) => ({
          ...row,
          agentAssignment: {
            title: `agent-${row.id}`,
            host: "pi-laptop",
            online: true,
          },
        })),
      })),
    } as ProjectWithTasks;
    queryClient.setQueryData(["tasks", previous.id, false], previous);
    queryClient.setQueryData(["tasks", previous.id, true], withAssignments);
    const intent = getMoveIntent(previous);
    const { changedTasks } = reorderProjectTasks(previous, intent);
    reorderBatch.mockRejectedValue(new Error("permission denied"));
    const { result } = renderHook(() => useReorderProjectTasks(previous.id), {
      wrapper: createWrapper(queryClient),
    });

    await expect(
      act(() =>
        result.current.mutateAsync({
          projectId: previous.id,
          taskId: "b",
          intent: intent,
          changedTasks,
        }),
      ),
    ).rejects.toThrow("permission denied");

    expect(
      ids(getProjectFromCache(queryClient, ["tasks", previous.id, false])),
    ).toEqual([["a", "b", "c"], []]);
    const assigned = getProjectFromCache(queryClient, [
      "tasks",
      previous.id,
      true,
    ]);
    expect(ids(assigned)).toEqual([["a", "b", "c"], []]);
    expect(assigned.columns[0].tasks[1].agentAssignment?.title).toBe("agent-b");
    expect(toastError).toHaveBeenCalledWith("permission denied");
  });
});
