import { DndContext, type DragEndEvent } from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { useNavigate } from "@tanstack/react-router";
import { AnimatePresence } from "framer-motion";
import { ChevronDown, ChevronRight, Plus } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { getShareCapability } from "@/components/share/share-capability";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import CircularProgress from "@/components/ui/circular-progress";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import getTaskRelations from "@/fetchers/task-relation/get-task-relations";
import useCreateTask from "@/hooks/mutations/task/use-create-task";
import { useDeleteTask } from "@/hooks/mutations/task/use-delete-task";
import { useUpdateTaskStatus } from "@/hooks/mutations/task/use-update-task-status";
import useCreateTaskRelation from "@/hooks/mutations/task-relation/use-create-task-relation";
import { useReorderSubtasks } from "@/hooks/mutations/task-relation/use-reorder-subtasks";
import { useGetColumns } from "@/hooks/queries/column/use-get-columns";
import useGetTaskRelations from "@/hooks/queries/task-relation/use-get-task-relations";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { useGetActiveWorkspaceUsers } from "@/hooks/queries/workspace-users/use-get-active-workspace-users";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { toast } from "@/lib/toast";
import { normalizeWorkMarkerCounts } from "@/lib/work-markers";
import queryClient from "@/query-client";
import type Task from "@/types/task";
import SubtaskRow from "./subtask-row";

type TaskSubtasksProps = {
  taskId: string;
  projectId: string;
  workspaceId: string;
};

export default function TaskSubtasks({
  taskId,
  projectId,
  workspaceId,
}: TaskSubtasksProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();

  const navigateToTask = (targetTaskId: string) => {
    const capability = getShareCapability();
    if (capability) {
      navigate({
        to: "/share/project/$token/task/$taskId",
        params: { token: capability.token, taskId: targetTaskId },
      });
      return;
    }
    navigate({
      to: "/dashboard/workspace/$workspaceId/project/$projectId/task/$taskId",
      params: { workspaceId, projectId, taskId: targetTaskId },
    });
  };
  const [isOpen, setIsOpen] = useState(true);
  const [isAdding, setIsAdding] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [isCreatingSubtask, setIsCreatingSubtask] = useState(false);
  const createSubtaskInFlight = useRef(false);
  const [deleteTaskId, setDeleteTaskId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [focusedIndex, setFocusedIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement>(null);

  const { data: relations = [] } = useGetTaskRelations(taskId);
  const { data: workspace } = useActiveWorkspace();
  const { data: workspaceUsers } = useGetActiveWorkspaceUsers(
    workspace?.id ?? "",
  );
  const createTask = useCreateTask();
  const createRelation = useCreateTaskRelation();
  const reorderSubtasks = useReorderSubtasks();
  const { mutateAsync: deleteTask } = useDeleteTask();
  const { mutateAsync: updateTaskStatus } = useUpdateTaskStatus();
  const { data: columns = [] } = useGetColumns(projectId);
  const { canManageTasks } = useWorkspacePermission();
  const canEdit = canManageTasks();

  // Map the completion checkbox to the project's actual column slugs (the API
  // validates status against columns). A subtask counts as completed when its
  // status is a final column.
  const doneSlug = columns.find((c) => c.isFinal)?.slug ?? "done";
  const todoSlug = columns.find((c) => !c.isFinal)?.slug ?? "to-do";
  const isCompleted = (status: string) =>
    columns.length > 0
      ? (columns.find((c) => c.slug === status)?.isFinal ?? false)
      : status === "done";

  const subtasks = relations
    .filter(
      (rel) => rel.relationType === "subtask" && rel.sourceTaskId === taskId,
    )
    .map((rel) => ({ relation: rel, task: rel.targetTask }))
    .filter(
      (item): item is typeof item & { task: NonNullable<typeof item.task> } =>
        item.task !== null,
    )
    .sort((left, right) => left.relation.position - right.relation.position);

  const orderedSubtaskIds = subtasks.map(({ task: subtask }) => subtask.id);
  const saveSubtaskOrder = (ids: string[]) => {
    if (ids.every((id, index) => id === orderedSubtaskIds[index])) return;
    reorderSubtasks.mutate({
      taskId,
      projectId,
      orderedTargetTaskIds: ids,
    });
  };
  const handleSubtaskDragEnd = (event: DragEndEvent) => {
    const overId = event.over?.id;
    if (overId === undefined || event.active.id === overId) return;
    const from = orderedSubtaskIds.indexOf(String(event.active.id));
    const to = orderedSubtaskIds.indexOf(String(overId));
    if (from >= 0 && to >= 0) {
      saveSubtaskOrder(arrayMove(orderedSubtaskIds, from, to));
    }
  };

  // SPEC-2026-10-27-kaneo-subtask-board-focus-markers: while a keyboard drag
  // is active, dnd-kit owns Space/Enter/ArrowUp/ArrowDown/Escape. The list
  // key handler below must not interpret those keys as selection, open or
  // clear actions — and Escape must keep the pre-drag focus/selection.
  const [isDndActive, setIsDndActive] = useState(false);
  const subtaskTitleById = new Map(
    subtasks.map(({ task: subtask }) => [subtask.id, subtask.title]),
  );
  const dndAnnouncements = {
    onDragStart: ({ active }: { active: { id: string | number } }) =>
      t("tasks:subtasks.dragStart", {
        title: subtaskTitleById.get(String(active.id)) ?? "",
        position: orderedSubtaskIds.indexOf(String(active.id)) + 1,
        total: orderedSubtaskIds.length,
      }),
    onDragOver: ({
      active,
      over,
    }: {
      active: { id: string | number };
      over: { id: string | number } | null;
    }) => {
      if (!over) return undefined;
      return t("tasks:subtasks.dragMove", {
        title: subtaskTitleById.get(String(active.id)) ?? "",
        position: orderedSubtaskIds.indexOf(String(over.id)) + 1,
        total: orderedSubtaskIds.length,
      });
    },
    onDragEnd: ({
      active,
      over,
    }: {
      active: { id: string | number };
      over: { id: string | number } | null;
    }) => {
      const title = subtaskTitleById.get(String(active.id)) ?? "";
      if (!over) {
        return t("tasks:subtasks.dragCancel", { title });
      }
      return t("tasks:subtasks.dragEnd", {
        title,
        position: orderedSubtaskIds.indexOf(String(over.id)) + 1,
        total: orderedSubtaskIds.length,
      });
    },
    onDragCancel: ({ active }: { active: { id: string | number } }) =>
      t("tasks:subtasks.dragCancel", {
        title: subtaskTitleById.get(String(active.id)) ?? "",
      }),
  };

  const completedCount = subtasks.filter((s) =>
    isCompleted(s.task.status),
  ).length;
  const totalCount = subtasks.length;
  const hasSelection = selectedIds.size > 0;

  const toggleSelection = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
    setFocusedIndex(-1);
  }, []);

  const buildTaskObject = (subtask: (typeof subtasks)[number]): Task => ({
    id: subtask.task.id,
    title: subtask.task.title,
    number: subtask.task.number,
    description: null,
    status: subtask.task.status,
    priority: subtask.task.priority,
    startDate: null,
    dueDate: null,
    position: null,
    createdAt: "",
    userId: subtask.task.userId,
    assigneeId: subtask.task.userId,
    assigneeName: subtask.task.assigneeName,
    // Keep the current CAS token from the relation projection; falling back
    // to revision 1 makes every later checkbox click conflict forever.
    contentRevision:
      "contentRevision" in subtask.task &&
      typeof subtask.task.contentRevision === "number"
        ? subtask.task.contentRevision
        : undefined,
    // Relation rows carry marker counts; copy them so markers render next
    // to subtask titles without another fetch.
    workMarkerCounts: normalizeWorkMarkerCounts(subtask.task.workMarkerCounts),
    projectId: subtask.task.projectId,
  });

  const getTargetTasks = (currentTask: Task): Task[] => {
    if (hasSelection && selectedIds.has(currentTask.id)) {
      return subtasks
        .filter((s) => selectedIds.has(s.task.id))
        .map(buildTaskObject);
    }
    return [currentTask];
  };

  const handleToggleComplete = async (taskObj: Task) => {
    try {
      await updateTaskStatus({
        ...taskObj,
        status: isCompleted(taskObj.status) ? todoSlug : doneSlug,
      });
    } catch {
      // Do not dump raw API JSON (including currentContentRevision) into a
      // toast; the status popover already has a localized failure message.
      toast.error(t("tasks:popover.status.updateError"));
    }
  };

  const getAssignee = (userId: string | null) => {
    if (!userId || !workspaceUsers?.members) return null;
    return (
      workspaceUsers.members.find((member) => member.userId === userId) ?? null
    );
  };

  const getSelectionRadius = (index: number, isSelected: boolean) => {
    if (!isSelected) return "rounded-md";

    const prevSelected =
      index > 0 && selectedIds.has(subtasks[index - 1].task.id);
    const nextSelected =
      index < subtasks.length - 1 &&
      selectedIds.has(subtasks[index + 1].task.id);

    if (prevSelected && nextSelected) return "rounded-none";
    if (prevSelected) return "rounded-t-none rounded-b-md";
    if (nextSelected) return "rounded-t-md rounded-b-none";
    return "rounded-md";
  };

  // Keyboard navigation
  useEffect(() => {
    const container = containerRef.current;
    if (!container || totalCount === 0) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target?.closest(
          "input, textarea, [contenteditable='true'], .ProseMirror",
        )
      )
        return;

      if (!container.contains(document.activeElement) && focusedIndex === -1)
        return;

      // During an active keyboard drag these five keys drive the drag
      // exclusively. Escape must not clear the pre-drag selection/focus.
      if (
        isDndActive &&
        [" ", "Enter", "ArrowUp", "ArrowDown", "Escape"].includes(e.key)
      ) {
        return;
      }

      switch (e.key) {
        case "ArrowDown":
        case "j": {
          e.preventDefault();
          setFocusedIndex((prev) => (prev < totalCount - 1 ? prev + 1 : prev));
          break;
        }
        case "ArrowUp":
        case "k": {
          e.preventDefault();
          setFocusedIndex((prev) => (prev > 0 ? prev - 1 : prev));
          break;
        }
        case " ": {
          if (focusedIndex >= 0 && focusedIndex < totalCount) {
            e.preventDefault();
            toggleSelection(subtasks[focusedIndex].task.id);
          }
          break;
        }
        case "Enter": {
          if (focusedIndex >= 0 && focusedIndex < totalCount) {
            e.preventDefault();
            navigateToTask(subtasks[focusedIndex].task.id);
          }
          break;
        }
        case "Escape": {
          if (hasSelection) {
            e.preventDefault();
            clearSelection();
          } else if (focusedIndex >= 0) {
            e.preventDefault();
            setFocusedIndex(-1);
          }
          break;
        }
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [
    focusedIndex,
    totalCount,
    subtasks,
    hasSelection,
    clearSelection,
    navigate,
    workspaceId,
    projectId,
    toggleSelection,
    isDndActive,
  ]);

  const handleAddSubtask = async () => {
    if (!newTitle.trim() || createSubtaskInFlight.current) return;
    createSubtaskInFlight.current = true;
    setIsCreatingSubtask(true);
    let createdTask: { id: string } | null = null;

    try {
      const newTask = await createTask.mutateAsync({
        title: newTitle.trim(),
        description: "",
        projectId,
        status: "to-do",
        priority: "no-priority",
      });
      createdTask = { id: newTask.id };

      await createRelation.mutateAsync({
        sourceTaskId: taskId,
        targetTaskId: newTask.id,
        relationType: "subtask",
      });

      setNewTitle("");
      setIsAdding(false);
    } catch (error) {
      // Task and relation creation are separate endpoints. If the relation
      // failed, verify whether it committed before cleaning up the newly
      // created task; never leave an orphan card or delete a committed child.
      if (createdTask && !getShareCapability()) {
        try {
          const currentRelations = await getTaskRelations(taskId);
          const relationCommitted = currentRelations.some(
            (relation) =>
              relation.sourceTaskId === taskId &&
              relation.targetTaskId === createdTask?.id &&
              relation.relationType === "subtask",
          );
          if (relationCommitted) {
            setNewTitle("");
            setIsAdding(false);
            return;
          }
          await deleteTask(createdTask.id);
        } catch {
          // Preserve the child rather than risking deletion if the server
          // cannot confirm whether the relation write committed.
        }
      }
      // Normalize the server body before surfacing: HTTPException responses
      // are plain text, but the 500 fallback is JSON ("message": ...). Prefer
      // a parsed message, cap the length, keep the localized label as title
      // with the raw reason as the description line.
      const reason =
        error instanceof Error && error.message ? error.message : undefined;
      let detail: string | undefined;
      if (reason) {
        detail = reason;
        if (detail.startsWith("{")) {
          try {
            const parsed = JSON.parse(detail) as {
              message?: unknown;
              error?: unknown;
            };
            if (typeof parsed.message === "string") detail = parsed.message;
            else if (typeof parsed.error === "string") detail = parsed.error;
          } catch {
            // Plain text or non-JSON body — keep as-is.
          }
        }
        if (detail.length > 300) detail = `${detail.slice(0, 300)}…`;
      }
      toast.error(
        t("tasks:subtasks.createError"),
        detail ? { description: detail } : undefined,
      );
    } finally {
      createSubtaskInFlight.current = false;
      setIsCreatingSubtask(false);
    }
  };

  const handleDeleteTask = async () => {
    if (!deleteTaskId) return;
    try {
      await deleteTask(deleteTaskId);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["tasks", projectId] }),
        queryClient.invalidateQueries({ queryKey: ["task-relations"] }),
        queryClient.invalidateQueries({ queryKey: ["task"] }),
      ]);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(deleteTaskId);
        return next;
      });
      toast.success(t("tasks:subtasks.deleteSuccess"));
    } catch (error) {
      toast.error(
        error instanceof Error
          ? error.message
          : t("tasks:subtasks.deleteError"),
      );
    } finally {
      setDeleteTaskId(null);
    }
  };

  return (
    <>
      <Collapsible open={isOpen} onOpenChange={setIsOpen} className="w-full">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-1.5">
            <CollapsibleTrigger asChild>
              <button
                type="button"
                className="flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground transition-colors"
              >
                {isOpen ? (
                  <ChevronDown className="size-4" />
                ) : (
                  <ChevronRight className="size-4" />
                )}
                <span>{t("tasks:subtasks.title")}</span>
              </button>
            </CollapsibleTrigger>
            {totalCount > 0 && (
              <span className="flex items-center gap-1.5 ml-0.5">
                <CircularProgress
                  completed={completedCount}
                  total={totalCount}
                />
                <span className="text-xs text-muted-foreground">
                  {completedCount}/{totalCount}
                </span>
              </span>
            )}
          </div>
          {canEdit && (
            <Button
              variant="ghost"
              size="xs"
              className="text-muted-foreground"
              aria-label={t("tasks:subtasks.inputPlaceholder")}
              onClick={() => setIsAdding(true)}
            >
              <Plus className="size-3.5" />
            </Button>
          )}
        </div>

        <CollapsibleContent>
          <DndContext
            accessibility={{ announcements: dndAnnouncements }}
            onDragStart={() => setIsDndActive(true)}
            onDragEnd={(event) => {
              setIsDndActive(false);
              handleSubtaskDragEnd(event);
            }}
            onDragCancel={() => setIsDndActive(false)}
          >
            <SortableContext
              items={orderedSubtaskIds}
              strategy={verticalListSortingStrategy}
            >
              {/* biome-ignore lint/a11y/noStaticElementInteractions: keyboard nav managed via document listener */}
              <div
                ref={containerRef}
                className="flex flex-col mt-1"
                onMouseDown={() => {
                  if (focusedIndex === -1 && !hasSelection) {
                    setFocusedIndex(0);
                  }
                }}
              >
                <AnimatePresence initial={false}>
                  {subtasks.map((subtask, index) => {
                    const taskObj = buildTaskObject(subtask);
                    const isSelected = selectedIds.has(subtask.task.id);

                    return (
                      <SubtaskRow
                        key={subtask.task.id}
                        task={taskObj}
                        tasks={getTargetTasks(taskObj)}
                        projectId={projectId}
                        workspaceId={workspace?.id ?? workspaceId}
                        isSelected={isSelected}
                        isFocused={focusedIndex === index}
                        isCompleted={isCompleted(subtask.task.status)}
                        canEdit={canEdit}
                        selectionRadius={getSelectionRadius(index, isSelected)}
                        assignee={getAssignee(subtask.task.userId)}
                        onToggleComplete={() => handleToggleComplete(taskObj)}
                        onNavigate={() => navigateToTask(subtask.task.id)}
                        onDeleteClick={() => setDeleteTaskId(subtask.task.id)}
                      />
                    );
                  })}
                </AnimatePresence>
              </div>
            </SortableContext>
          </DndContext>

          {isAdding && (
            <div className="flex items-center gap-2 mt-2">
              <Input
                size="sm"
                placeholder={t("tasks:subtasks.inputPlaceholder")}
                value={newTitle}
                disabled={isCreatingSubtask}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                  setNewTitle(e.target.value)
                }
                onKeyDown={(e: React.KeyboardEvent<HTMLInputElement>) => {
                  if (e.key === "Enter") handleAddSubtask();
                  if (e.key === "Escape") {
                    if (isCreatingSubtask) return;
                    setIsAdding(false);
                    setNewTitle("");
                  }
                }}
                autoFocus
              />
              <Button
                size="xs"
                onClick={handleAddSubtask}
                disabled={!newTitle.trim() || isCreatingSubtask}
              >
                {t("tasks:subtasks.addAction")}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                disabled={isCreatingSubtask}
                onClick={() => {
                  setIsAdding(false);
                  setNewTitle("");
                }}
              >
                {t("common:actions.cancel")}
              </Button>
            </div>
          )}

          {!isAdding && totalCount === 0 && (
            <p className="text-xs text-muted-foreground px-2 py-1">
              {t("tasks:subtasks.empty")}
            </p>
          )}
        </CollapsibleContent>
      </Collapsible>

      <AlertDialog
        open={!!deleteTaskId}
        onOpenChange={(open) => !open && setDeleteTaskId(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("tasks:subtasks.deleteDialogTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t("tasks:subtasks.deleteDialogDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose>
              <Button variant="outline" size="sm">
                {t("common:actions.cancel")}
              </Button>
            </AlertDialogClose>
            <AlertDialogClose onClick={handleDeleteTask}>
              <Button variant="destructive" size="sm">
                {t("tasks:subtasks.deleteAction")}
              </Button>
            </AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
