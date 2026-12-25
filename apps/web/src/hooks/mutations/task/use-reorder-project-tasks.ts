import {
  type QueryKey,
  useIsFetching,
  useIsMutating,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import reorderProjectTasksBatch, {
  TaskReorderHttpError,
} from "@/fetchers/task/reorder-project-tasks";
import {
  buildTaskReorderRequest,
  PROJECT_TASK_REORDER_MUTATION_KEY,
  reorderProjectTasks,
  TaskReorderDataError,
  type TaskReorderIntent,
  type TaskReorderRequest,
} from "@/lib/task-reorder";
import { toast } from "@/lib/toast";
import type { ProjectBoardTask, ProjectWithTasks } from "@/types/project";

type ReorderProjectTasksInput = {
  projectId: string;
  taskId: string;
  intent: TaskReorderIntent;
  changedTasks: ProjectBoardTask[];
};

type ReorderProjectTasksContext = {
  previousQueries: Array<[QueryKey, ProjectWithTasks | undefined]>;
};

const preparedRequests = new WeakMap<
  ReorderProjectTasksInput,
  TaskReorderRequest
>();

function messageFromRawBody(rawBody: string, fallback: string): string {
  if (!rawBody.trim()) return fallback;
  try {
    const value: unknown = JSON.parse(rawBody);
    if (value && typeof value === "object") {
      const body = value as { message?: unknown; error?: unknown };
      if (typeof body.message === "string" && body.message.trim()) {
        return body.message;
      }
      if (typeof body.error === "string" && body.error.trim()) {
        return body.error;
      }
    }
  } catch {
    return rawBody;
  }
  return rawBody;
}

/**
 * A lane reorder is rendered optimistically, then persisted with the R4 batch
 * endpoint — one request per drag instead of one full PATCH per changed card
 * (the per-card fan-out exhausted the Postgres pool and serialized the next
 * drag behind pending writes). Every `tasks/<projectId>/...` query variant
 * (notably includeAgentAssignments=true|false) receives the same reorder while
 * retaining its own task projection fields. Per-task invalidations wait until
 * the batch settles so a slow request cannot flash the old lane.
 */
export function useProjectTaskReorderPending(projectId: string): boolean {
  const mutationPending =
    useIsMutating({
      mutationKey: [...PROJECT_TASK_REORDER_MUTATION_KEY, projectId],
      exact: true,
    }) > 0;
  // Keep the next drag disabled until the post-write authoritative task-list
  // fetch finishes. Otherwise a second drag could derive positions from the
  // old optimistic projection while the server-confirmed refresh is in flight.
  const taskListFetching =
    useIsFetching({
      queryKey: ["tasks", projectId],
    }) > 0;
  return mutationPending || taskListFetching;
}

export function useReorderProjectTasks(projectId: string) {
  const queryClient = useQueryClient();
  const { t } = useTranslation();

  return useMutation<
    unknown,
    Error,
    ReorderProjectTasksInput,
    ReorderProjectTasksContext
  >({
    mutationKey: [...PROJECT_TASK_REORDER_MUTATION_KEY, projectId],
    mutationFn: async (input) => {
      const request = preparedRequests.get(input);
      preparedRequests.delete(input);
      if (!request) throw new Error(t("tasks:move.reorderDataUnavailable"));
      return reorderProjectTasksBatch(input.projectId, request);
    },
    onMutate: (input) => {
      // useGetTasks keys include display flags, so exact ["tasks", id] misses
      // the cache the Board/List actually render. Build and validate the wire
      // snapshot from every cached lane before any optimistic normalization.
      const filters = { queryKey: ["tasks", input.projectId] as const };
      const previousQueries =
        queryClient.getQueriesData<ProjectWithTasks>(filters);
      const cachedProjects = previousQueries.filter(
        (entry): entry is [QueryKey, ProjectWithTasks] => Boolean(entry[1]),
      );
      if (cachedProjects.length === 0) {
        throw new Error(t("tasks:move.reorderDataUnavailable"));
      }

      let request: TaskReorderRequest | null = null;
      const optimisticProjects = cachedProjects.map(
        ([queryKey, previous], index) => {
          try {
            const result = reorderProjectTasks(previous, input.intent);
            const nextRequest = buildTaskReorderRequest(
              previous,
              result.changedTasks,
            );
            if (index === 0) request = nextRequest;
            return [queryKey, result.project] as const;
          } catch (error) {
            if (error instanceof TaskReorderDataError) {
              throw new Error(t("tasks:move.reorderDataUnavailable"));
            }
            throw error;
          }
        },
      );
      if (!request) throw new Error(t("tasks:move.reorderDataUnavailable"));
      preparedRequests.set(input, request);

      // cancelQueries aborts synchronously before its promise settles. All
      // snapshots above are already validated, so the cache changes atomically.
      void queryClient.cancelQueries(filters);
      for (const [queryKey, optimisticProject] of optimisticProjects) {
        queryClient.setQueryData(queryKey, optimisticProject);
      }
      return { previousQueries };
    },
    onError: (error, _variables, context) => {
      preparedRequests.delete(_variables);
      for (const [queryKey, previous] of context?.previousQueries ?? []) {
        if (previous) queryClient.setQueryData(queryKey, previous);
      }
      const message =
        error instanceof TaskReorderHttpError && error.status === 409
          ? t("tasks:move.reorderChanged")
          : error instanceof TaskReorderHttpError
            ? messageFromRawBody(
                error.rawBody,
                `${t("tasks:move.error")} (${error.status})`,
              )
            : error.message || t("tasks:move.error");
      toast.error(message);
    },
    onSettled: (_data, _error, variables) => {
      // Mark every projection stale after the batch. useGetTasks stays disabled
      // while this mutation is pending, then re-enables and refetches; the
      // project drag lock also observes that fetch so a second drag cannot use
      // stale lane positions.
      void Promise.all([
        queryClient.invalidateQueries({
          queryKey: ["tasks", variables.projectId],
        }),
        queryClient.invalidateQueries({ queryKey: ["projects"] }),
        queryClient.invalidateQueries({ queryKey: ["task", variables.taskId] }),
        queryClient.invalidateQueries({ queryKey: ["task-relations"] }),
        queryClient.invalidateQueries({
          queryKey: ["activities", variables.taskId],
        }),
        queryClient.invalidateQueries({ queryKey: ["notifications"] }),
      ]).catch(() => undefined);
    },
  });
}
