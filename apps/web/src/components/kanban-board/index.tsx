import {
  closestCorners,
  DndContext,
  type DragEndEvent,
  DragOverlay,
  type DragStartEvent,
  type DropAnimation,
  defaultDropAnimationSideEffects,
  KeyboardSensor,
  MouseSensor,
  TouchSensor,
  type UniqueIdentifier,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useReducedMotion } from "framer-motion";
import { useEffect, useState } from "react";
import { getShareCapability } from "@/components/share/share-capability";
import {
  useProjectTaskReorderPending,
  useReorderProjectTasks,
} from "@/hooks/mutations/task/use-reorder-project-tasks";
import { useMoveShareTask } from "@/hooks/mutations/task/use-update-task";
import { useRegisterShortcuts } from "@/hooks/use-keyboard-shortcuts";
import {
  reorderProjectTasks,
  resolveTaskReorderIntent,
} from "@/lib/task-reorder";
import useBulkSelectionStore from "@/store/bulk-selection";
import type { ProjectWithTasks } from "@/types/project";
import BulkToolbar from "../bulk-selection/bulk-toolbar";
import Column from "./column";
import TaskCard from "./task-card";

type KanbanBoardProps = {
  project: ProjectWithTasks;
  /** Unfiltered query source used to preserve hidden/filtered cards' lane ranks. */
  sourceProject?: ProjectWithTasks;
  disableDragDrop?: boolean;
  onTaskClick?: (taskId: string) => void;
};

function KanbanBoard({
  project,
  sourceProject,
  disableDragDrop = false,
  onTaskClick,
}: KanbanBoardProps) {
  const queryClient = useQueryClient();
  const {
    setAvailableTasks,
    focusNext,
    focusPrevious,
    focusedTaskId,
    clearFocus,
  } = useBulkSelectionStore();
  const [activeId, setActiveId] = useState<UniqueIdentifier | null>(null);
  const reduceMotion = useReducedMotion() === true;
  const { mutate: moveShareTask, isPending: isShareMovePending } =
    useMoveShareTask();
  const isReorderPending = useProjectTaskReorderPending(project.id);
  const { mutate: reorderTasks } = useReorderProjectTasks(project.id);
  // A single drop is optimistic; while its batch is in flight, briefly lock
  // another drag so a failed older snapshot cannot erase a newer move.
  const isDragDisabled =
    disableDragDrop ||
    isReorderPending ||
    (Boolean(getShareCapability()) && isShareMovePending);
  const navigate = useNavigate();

  useEffect(() => {
    if (project?.columns) {
      const allTaskIds = project.columns.flatMap((column) =>
        column.tasks.map((task) => task.id),
      );
      setAvailableTasks(allTaskIds);
    }
  }, [project, setAvailableTasks]);

  useEffect(() => {
    clearFocus();
  }, [clearFocus]);

  useRegisterShortcuts({
    shortcuts: {
      j: () => {
        focusNext();
        const state = useBulkSelectionStore.getState();
        if (state.focusedTaskId) {
          navigate({ to: ".", search: { taskId: state.focusedTaskId } });
        }
      },
      k: () => {
        focusPrevious();
        const state = useBulkSelectionStore.getState();
        if (state.focusedTaskId) {
          navigate({ to: ".", search: { taskId: state.focusedTaskId } });
        }
      },
      Enter: () => {
        if (focusedTaskId && project) {
          if (onTaskClick) {
            onTaskClick(focusedTaskId);
            return;
          }
          // SPEC-2026-10-22: capability keyboard navigation stays on the
          // share surface.
          const capability = getShareCapability();
          if (capability?.resourceType === "task") {
            navigate({
              to: "/share/task/$token/task/$taskId",
              params: { token: capability.token, taskId: focusedTaskId },
            });
            return;
          }
          if (capability?.resourceType === "project") {
            navigate({
              to: "/share/project/$token/task/$taskId",
              params: { token: capability.token, taskId: focusedTaskId },
            });
            return;
          }
          navigate({
            to: "/dashboard/workspace/$workspaceId/project/$projectId/task/$taskId",
            params: {
              workspaceId: project.workspaceId,
              projectId: project.id,
              taskId: focusedTaskId,
            },
          });
        }
      },
    },
  });

  const sensors = useSensors(
    useSensor(MouseSensor, {
      activationConstraint: { distance: isDragDisabled ? 999999 : 8 },
    }),
    useSensor(TouchSensor, {
      activationConstraint: {
        delay: isDragDisabled ? 999999 : 250,
        tolerance: 10,
      },
    }),
    useSensor(KeyboardSensor),
  );

  const dropAnimation: DropAnimation | null = reduceMotion
    ? null
    : {
        sideEffects: defaultDropAnimationSideEffects({
          styles: {
            active: {
              opacity: "0.8",
            },
          },
        }),
        duration: 180,
        easing: "cubic-bezier(0.2, 0, 0, 1)",
      };

  const handleDragStart = (event: DragStartEvent) => {
    setActiveId(event.active.id);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over) {
      setActiveId(null);
      return;
    }

    const taskId = active.id.toString();
    const overId = over.id.toString();
    const capability = getShareCapability();
    const cachedProjectVariants = capability
      ? []
      : queryClient.getQueriesData<ProjectWithTasks>({
          queryKey: ["tasks", project.id],
        });
    const queryProject = capability
      ? project
      : (sourceProject ??
        cachedProjectVariants.find(([, cached]) => cached)?.[1] ??
        project);
    const intent = resolveTaskReorderIntent(queryProject, taskId, overId);
    if (!intent) {
      setActiveId(null);
      return;
    }

    const { project: optimisticProject, changedTasks } = reorderProjectTasks(
      queryProject,
      intent,
    );
    if (changedTasks.length === 0) {
      setActiveId(null);
      return;
    }

    if (capability) {
      const movedTask = optimisticProject.columns
        .flatMap((column) => column.tasks)
        .find((task) => task.id === taskId);
      if (movedTask) {
        moveShareTask({
          taskId,
          status: intent.destinationStatus,
          position: movedTask.position ?? 0,
        });
      }
      setActiveId(null);
      return;
    }

    reorderTasks({
      projectId: project.id,
      taskId,
      intent,
      changedTasks,
    });
    // The mutation applies the optimistic query projection synchronously; clear
    // the overlay in the same handler so it settles into the new lane, not back
    // to the old card position.
    setActiveId(null);
  };

  if (!project?.columns) {
    return (
      <div className="flex h-full w-full flex-col bg-linear-to-b from-muted/25 to-background">
        <header className="mb-6 mt-6 space-y-6 shrink-0 px-6">
          <div className="flex items-center justify-between">
            <div className="w-48 h-8 bg-muted/50 rounded-md animate-pulse" />
          </div>
        </header>

        <div className="relative min-h-0 flex-1">
          <div className="flex h-full flex-1 gap-4 overflow-x-auto px-4 pb-4 md:px-5">
            {[...Array(4)].map((_, i) => (
              <div
                key={`kanban-column-skeleton-${
                  // biome-ignore lint/suspicious/noArrayIndexKey: It's a skeleton
                  i
                }`}
                className="h-full min-w-80 w-full flex-1 rounded-xl border border-border/70 bg-card"
              >
                <div className="px-4 py-3 flex items-center justify-between">
                  <div className="w-24 h-5 bg-muted/50 rounded animate-pulse" />
                  <div className="w-8 h-5 bg-muted/50 rounded animate-pulse" />
                </div>

                <div className="px-2 pb-4 flex flex-col gap-3 flex-1">
                  {[...Array(3)].map((_, j) => (
                    <div
                      key={`kanban-task-skeleton-${
                        // biome-ignore lint/suspicious/noArrayIndexKey: It's a skeleton
                        j
                      }`}
                      className="p-4 bg-card rounded-lg border border-border/50 animate-pulse"
                    >
                      <div className="space-y-3">
                        <div className="w-2/3 h-4 bg-muted/70 rounded" />
                        <div className="w-1/2 h-3 bg-muted/70 rounded" />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>
    );
  }

  const activeTask = activeId
    ? project.columns
        .flatMap((col) => col.tasks)
        .find((task) => task.id === activeId)
    : null;

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCorners}
      onDragStart={handleDragStart}
      onDragEnd={handleDragEnd}
    >
      <div className="flex h-full w-full flex-col bg-linear-to-b from-muted/20 to-background">
        <div className="min-h-0 flex-1 overflow-x-auto [-webkit-overflow-scrolling:touch]">
          <div className="flex h-full min-w-max gap-4 px-4 py-4 md:px-5">
            {project.columns?.map((column) => (
              <div
                key={column.id}
                className="h-full max-w-96 min-w-80 shrink-0 flex-1"
              >
                <Column
                  column={column}
                  projectDisplayDefaults={project}
                  disableDragDrop={isDragDisabled}
                  onTaskClick={onTaskClick}
                />
              </div>
            ))}
          </div>
        </div>
      </div>
      <DragOverlay dropAnimation={dropAnimation}>
        {activeTask ? (
          <div className="transform rotate-1 scale-[1.03] shadow-lg">
            <div className="ring-2 ring-ring/35 rounded-lg">
              <TaskCard task={activeTask} projectDisplayDefaults={project} />
            </div>
          </div>
        ) : null}
      </DragOverlay>

      <BulkToolbar />
    </DndContext>
  );
}

export default KanbanBoard;
