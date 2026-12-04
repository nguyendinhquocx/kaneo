import { useIsMutating, useQuery } from "@tanstack/react-query";
import { getShareCapability } from "@/components/share/share-capability";
import {
  getShareFullProject,
  type ShareFullProjectPayload,
  type ShareFullTask,
} from "@/fetchers/share/share-full-api";
import getTasks from "@/fetchers/task/get-tasks";
import { PROJECT_TASK_REORDER_MUTATION_KEY } from "@/lib/task-reorder";
import { ZERO_WORK_MARKER_COUNTS } from "@/lib/work-markers";
import type { ProjectWithTasks } from "@/types/project";
import type Task from "@/types/task";

function mapShareTask(task: ShareFullTask): Task {
  return {
    id: task.id,
    title: task.title,
    number: task.number,
    description: task.description,
    status: task.status,
    priority: task.priority,
    startDate: task.startDate ? task.startDate.toString() : null,
    dueDate: task.dueDate ? task.dueDate.toString() : null,
    position: task.position,
    createdAt: task.createdAt.toString(),
    userId: task.assigneeId,
    assigneeId: task.assigneeId,
    assigneeName: null,
    // Public DTOs never carry markers: guests always see zero counts.
    workMarkerCounts: { ...ZERO_WORK_MARKER_COUNTS },
    // SPEC-2026-11-10 T3: guest writers need the content CAS token.
    contentRevision: task.contentRevision,
    projectId: task.projectId,
    labels: (task.labels ?? []).map((label) => ({
      id: label.id,
      name: label.name,
      color: label.color ?? "",
    })),
  };
}

export function mapShareFullProjectPayload(
  payload: ShareFullProjectPayload,
): ProjectWithTasks {
  return {
    id: payload.id,
    name: payload.name,
    slug: payload.slug,
    icon: payload.icon,
    description: payload.description,
    workspaceId: "",
    isPublic: true,
    // Guests never receive the project display default; the share surface
    // keeps child cards visible exactly as before.
    showSubtaskCardsByDefault: true,
    showAssigneesByDefault: true,
    showPriorityByDefault: true,
    columns: payload.columns.map((column) => ({
      ...column,
      tasks: column.tasks.map((task) => ({
        ...mapShareTask(task),
        isSubtask: task.isSubtask ?? false,
        nextSubtaskPreview: task.nextSubtaskPreview ?? null,
      })),
    })),
    archivedTasks: payload.archivedTasks.map((task) => ({
      ...mapShareTask(task),
      isSubtask: task.isSubtask ?? false,
      nextSubtaskPreview: task.nextSubtaskPreview ?? null,
    })),
    plannedTasks: payload.plannedTasks.map((task) => ({
      ...mapShareTask(task),
      isSubtask: task.isSubtask ?? false,
      nextSubtaskPreview: task.nextSubtaskPreview ?? null,
    })),
  } as unknown as ProjectWithTasks;
}

export function useGetTasks(
  projectId: string,
  initialShareProject?: ProjectWithTasks,
  includeAgentAssignments = false,
) {
  const capability = getShareCapability();
  const isProjectReorderPending =
    useIsMutating({
      mutationKey: [...PROJECT_TASK_REORDER_MUTATION_KEY, projectId],
      exact: true,
    }) > 0;
  return useQuery({
    queryKey: capability
      ? ["share-full", capability.token]
      : ["tasks", projectId, includeAgentAssignments],
    queryFn: async () => {
      if (capability) {
        const payload = await getShareFullProject(capability.token);
        return mapShareFullProjectPayload(payload);
      }
      return getTasks(projectId, includeAgentAssignments);
    },
    initialData: capability ? initialShareProject : undefined,
    staleTime: capability ? 10_000 : 0,
    refetchInterval: capability
      ? (query) => (query.state.error ? false : 10_000)
      : 30_000,
    // A list refetch can replace the full task projection. Pause polling,
    // focus/reconnect fetches, and external invalidations while a reorder owns
    // the optimistic lanes; the pending mutation marks this query stale on
    // settle, so it refetches immediately after the write is confirmed.
    enabled:
      (Boolean(projectId) || Boolean(capability)) &&
      (Boolean(capability) || !isProjectReorderPending),
    retry: capability ? false : undefined,
  });
}
