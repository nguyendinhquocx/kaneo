import {
  type QueryKey,
  useIsFetching,
  useIsMutating,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import reorderProjectTasksBatch from "@/fetchers/task/reorder-project-tasks";
import {
  PROJECT_TASK_REORDER_MUTATION_KEY,
  reorderProjectTasks,
  type TaskReorderIntent,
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
    mutationFn: async ({ projectId, changedTasks }) => {
      return reorderProjectTasksBatch(
        projectId,
        changedTasks.map((task) => ({
          id: task.id,
          status: task.status,
          position: task.position ?? 0,
        })),
      );
    },
    onMutate: ({ projectId, intent }) => {
      // useGetTasks keys include display flags, so exact ["tasks", id] misses
      // the cache the Board/List actually render. Start cancellation first —
      // cancelQueries aborts synchronously before its promise settles — then
      // snapshot + update every projection in this same event turn for the
      // immediate Trello-style drop response.
      const filters = { queryKey: ["tasks", projectId] as const };
      void queryClient.cancelQueries(filters);
      const previousQueries =
        queryClient.getQueriesData<ProjectWithTasks>(filters);
      for (const [queryKey, previous] of previousQueries) {
        if (!previous) continue;
        const { project: optimisticProject } = reorderProjectTasks(
          previous,
          intent,
        );
        queryClient.setQueryData(queryKey, optimisticProject);
      }
      return { previousQueries };
    },
    onError: (error, _variables, context) => {
      for (const [queryKey, previous] of context?.previousQueries ?? []) {
        if (previous) queryClient.setQueryData(queryKey, previous);
      }
      toast.error(error.message || t("tasks:move.error"));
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
