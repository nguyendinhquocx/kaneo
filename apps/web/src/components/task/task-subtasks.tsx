import { DndContext, type DragEndEvent } from "@dnd-kit/core";
import {
  arrayMove,
  SortableContext,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { useNavigate } from "@tanstack/react-router";
import { AnimatePresence } from "framer-motion";
import { ChevronDown, ChevronRight, Eye, EyeOff, Plus } from "lucide-react";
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
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Input } from "@/components/ui/input";
import getTaskRelations from "@/fetchers/task-relation/get-task-relations";
import useCreateTask from "@/hooks/mutations/task/use-create-task";
import useCreateOwnerSubtask from "@/hooks/mutations/task/use-create-owner-subtask";
import { useDeleteTask } from "@/hooks/mutations/task/use-delete-task";
import { useUpdateTaskStatus } from "@/hooks/mutations/task/use-update-task-status";
import useCreateTaskRelation from "@/hooks/mutations/task-relation/use-create-task-relation";
import { useReorderSubtasks } from "@/hooks/mutations/task-relation/use-reorder-subtasks";
import { useGetColumns } from "@/hooks/queries/column/use-get-columns";
import { useGetTaskBindingStatus } from "@/hooks/queries/agent-session/use-get-task-binding-status";
import type { TaskDelegationView } from "@/fetchers/agent-session/session-messages";
import { useGetChildTaskDelegations } from "@/hooks/queries/agent-session/use-session-messages";
import useGetTask from "@/hooks/queries/task/use-get-task";
import useGetTaskRelations from "@/hooks/queries/task-relation/use-get-task-relations";
import useActiveWorkspace from "@/hooks/queries/workspace/use-active-workspace";
import { useGetActiveWorkspaceUsers } from "@/hooks/queries/workspace-users/use-get-active-workspace-users";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { normalizeErrorDetail } from "@/lib/normalize-error-detail";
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
  const [newAgentHidden, setNewAgentHidden] = useState(false);
  const [isCreatingSubtask, setIsCreatingSubtask] = useState(false);
  const [hasUncertainCreate, setHasUncertainCreate] = useState(false);
  const createSubtaskInFlight = useRef(false);
  const createSubtaskActionKey = useRef<string | null>(null);
  const [deleteTaskId, setDeleteTaskId] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [focusedIndex, setFocusedIndex] = useState(-1);
  const containerRef = useRef<HTMLDivElement>(null);
  const addSubtaskTriggerRef = useRef<HTMLButtonElement>(null);
  const shareCapability = getShareCapability();

  const relationsQuery = useGetTaskRelations(taskId);
  const { data: relations = [] } = relationsQuery;
  const { data: workspace } = useActiveWorkspace();
  const { data: workspaceUsers } = useGetActiveWorkspaceUsers(
    workspace?.id ?? "",
  );
  const createTask = useCreateTask();
  const createRelation = useCreateTaskRelation();
  const createOwnerSubtaskMutation = useCreateOwnerSubtask();
  const parentTaskQuery = useGetTask(taskId);
  const { data: parentTask } = parentTaskQuery;
  const bindingStatusQuery = useGetTaskBindingStatus(taskId);
  // SPEC-2026-12-06 T5: exact-root delegation chips for direct subtasks
  // only (never ancestor-aggregated onto this parent row/board badge).
  const childDelegationsQuery = useGetChildTaskDelegations(taskId);
  const delegationByRootTaskId = new Map<string, TaskDelegationView>();
  for (const grant of childDelegationsQuery.data?.delegations ?? []) {
    // Server orders newest-first; first wins so a re-granted root keeps
    // its live chip instead of an older terminal grant shadowing it.
    if (!delegationByRootTaskId.has(grant.rootTaskId)) {
      delegationByRootTaskId.set(grant.rootTaskId, grant);
    }
  }
  const { data: bindingStatus } = bindingStatusQuery;
  const visibilityContextResolved =
    !shareCapability &&
    relationsQuery.isSuccess &&
    parentTaskQuery.isSuccess &&
    bindingStatusQuery.isSuccess;
  const showAgentHiddenToggle = !shareCapability && visibilityContextResolved;
  const hasParentRelation = relations.some(
    (relation) =>
      relation.relationType === "subtask" &&
      relation.targetTaskId === taskId,
  );
  const isBoundRoot =
    visibilityContextResolved &&
    bindingStatus?.bound === true &&
    bindingStatus.rootTaskId === taskId;
  const isTopLevelRoot =
    visibilityContextResolved &&
    !hasParentRelation &&
    bindingStatus?.bound === false;
  const isRootCard = isBoundRoot || isTopLevelRoot;
  const parentEffectivelyHidden = parentTask?.effectiveAgentHidden === true;
  const canChooseHiddenSubtask = isRootCard && !parentEffectivelyHidden;
  const inheritedHiddenSubtask = parentEffectivelyHidden;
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
    agentHidden:
      "agentHidden" in subtask.task && Boolean(subtask.task.agentHidden),
    effectiveAgentHidden:
      "effectiveAgentHidden" in subtask.task &&
      Boolean(subtask.task.effectiveAgentHidden),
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

  // Keep exactly one row-focus target in the list's Tab sequence. The list
  // handler only acts while that dedicated target is active; checkbox,
  // drag handle, title button, popover and composer keys keep their own
  // behavior. This prevents Space on the privacy checkbox from selecting a
  // subtask as a side effect.
  useEffect(() => {
    if (focusedIndex < 0) return;
    const row = containerRef.current?.querySelector<HTMLElement>(
      `[data-subtask-row-index="${focusedIndex}"]`,
    );
    row?.focus();
  }, [focusedIndex]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || totalCount === 0) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      // During an active keyboard drag these keys drive the drag exclusively.
      if (
        isDndActive &&
        [" ", "Enter", "ArrowUp", "ArrowDown", "Escape"].includes(event.key)
      ) {
        return;
      }
      const target = document.activeElement;
      if (
        !(target instanceof HTMLElement) ||
        !target.hasAttribute("data-subtask-row-focus-target")
      ) {
        return;
      }
      const currentIndex = Number(target.getAttribute("data-subtask-row-index"));
      if (!Number.isInteger(currentIndex) || currentIndex < 0 || currentIndex >= totalCount) {
        return;
      }

      switch (event.key) {
        case "ArrowDown":
        case "j": {
          event.preventDefault();
          setFocusedIndex(Math.min(totalCount - 1, currentIndex + 1));
          break;
        }
        case "ArrowUp":
        case "k": {
          event.preventDefault();
          setFocusedIndex(Math.max(0, currentIndex - 1));
          break;
        }
        case " ": {
          event.preventDefault();
          toggleSelection(subtasks[currentIndex].task.id);
          break;
        }
        case "Enter": {
          event.preventDefault();
          navigateToTask(subtasks[currentIndex].task.id);
          break;
        }
        case "Escape": {
          if (hasSelection) {
            event.preventDefault();
            clearSelection();
          } else {
            event.preventDefault();
            setFocusedIndex(-1);
          }
          break;
        }
      }
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [
    totalCount,
    subtasks,
    hasSelection,
    clearSelection,
    toggleSelection,
    isDndActive,
    navigate,
    workspaceId,
    projectId,
  ]);

  const getOrCreateSubtaskActionKey = () => {
    if (createSubtaskActionKey.current) return createSubtaskActionKey.current;
    createSubtaskActionKey.current =
      typeof crypto !== "undefined" && "randomUUID" in crypto
        ? crypto.randomUUID()
        : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return createSubtaskActionKey.current;
  };

  const resetSubtaskDraft = () => {
    setNewTitle("");
    setNewAgentHidden(inheritedHiddenSubtask);
    setIsAdding(false);
    setHasUncertainCreate(false);
    createSubtaskActionKey.current = null;
    addSubtaskTriggerRef.current?.focus();
  };

  const handleAddSubtask = async () => {
    if (!newTitle.trim() || createSubtaskInFlight.current) return;
    createSubtaskInFlight.current = true;
    setIsCreatingSubtask(true);
    const capability = getShareCapability();
    let createdTaskId: string | null = null;

    try {
      if (!capability) {
        await createOwnerSubtaskMutation.mutateAsync({
          parentTaskId: taskId,
          title: newTitle.trim(),
          agentHidden: inheritedHiddenSubtask || newAgentHidden,
          expectedParentContentRevision: parentTask?.contentRevision ?? 1,
          clientActionKey: getOrCreateSubtaskActionKey(),
        });
      } else {
        // Bearer project editors retain the legacy scoped flow; hidden-item
        // controls are not offered in share-capability sessions.
        const newTask = await createTask.mutateAsync({
          title: newTitle.trim(),
          description: "",
          projectId,
          status: "to-do",
          priority: "no-priority",
        });
        createdTaskId = newTask.id;
        await createRelation.mutateAsync({
          sourceTaskId: taskId,
          targetTaskId: newTask.id,
          relationType: "subtask",
        });
      }

      resetSubtaskDraft();
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["task", taskId] }),
        queryClient.invalidateQueries({ queryKey: ["task-relations"] }),
        queryClient.invalidateQueries({ queryKey: ["tasks", projectId] }),
      ]);
    } catch (error) {
      // Preserve the existing share-link recovery path: task-share create and
      // relation are separate scoped calls, so verify before cleaning up an
      // unlinked card. Workspace-owner writes are one transaction and never
      // enter this compensation path.
      if (capability && createdTaskId) {
        try {
          const currentRelations = await getTaskRelations(taskId);
          const relationCommitted = currentRelations.some(
            (relation) =>
              relation.sourceTaskId === taskId &&
              relation.targetTaskId === createdTaskId &&
              relation.relationType === "subtask",
          );
          if (relationCommitted) {
            resetSubtaskDraft();
            return;
          }
          await deleteTask(createdTaskId);
        } catch {
          // Keep the child rather than risk deleting an already-linked card.
        }
      }
      const status =
        typeof error === "object" && error !== null && "status" in error
          ? Number((error as { status?: unknown }).status)
          : undefined;
      // Known 4xx means no create committed; keep the draft editable. A
      // network/5xx result is unknown, so lock draft+key and let Add retry
      // reconcile the same receipt before the user can cancel or edit.
      const uncertain = status === undefined || status >= 500;
      setHasUncertainCreate(uncertain);
      if (uncertain) return;
      const detail = normalizeErrorDetail(
        error instanceof Error ? error.message : undefined,
      );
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
              ref={addSubtaskTriggerRef}
              className="text-muted-foreground"
              aria-label={t("tasks:subtasks.inputPlaceholder")}
              onClick={() => {
                setNewAgentHidden(inheritedHiddenSubtask);
                setHasUncertainCreate(false);
                createSubtaskActionKey.current = null;
                setIsAdding(true);
              }}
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
                className="mt-1 flex flex-col"
                onMouseDown={(event) => {
                  if (
                    focusedIndex === -1 &&
                    !hasSelection &&
                    !(event.target instanceof HTMLElement &&
                      event.target.closest("button, input, [data-slot='checkbox']"))
                  ) {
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
                        isTabStop={
                          focusedIndex === index || (focusedIndex === -1 && index === 0)
                        }
                        rowIndex={index}
                        isCompleted={isCompleted(subtask.task.status)}
                        canEdit={canEdit}
                        selectionRadius={getSelectionRadius(index, isSelected)}
                        assignee={getAssignee(subtask.task.userId)}
                        delegation={
                          (() => {
                            const grant =
                              delegationByRootTaskId.get(subtask.task.id);
                            return grant &&
                              (grant.status === "active" ||
                                grant.status === "ready_for_review")
                              ? {
                                  title: grant.sessionTitle ?? "",
                                  host: grant.sessionHost ?? "",
                                  online: grant.online ?? false,
                                }
                              : undefined;
                          })()
                        }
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
            <div
              className={`mt-2 grid min-w-0 items-center gap-2 ${
                showAgentHiddenToggle
                  ? "grid-cols-[minmax(0,1fr)_auto_auto_auto]"
                  : "grid-cols-[minmax(0,1fr)_auto_auto]"
              }`}
            >
              <Input
                size="sm"
                className="w-full min-w-0"
                placeholder={t("tasks:subtasks.inputPlaceholder")}
                value={newTitle}
                disabled={isCreatingSubtask || hasUncertainCreate}
                onChange={(event: React.ChangeEvent<HTMLInputElement>) => {
                  setNewTitle(event.target.value);
                  createSubtaskActionKey.current = null;
                }}
                onKeyDown={(event: React.KeyboardEvent<HTMLInputElement>) => {
                  if (event.key === "Enter") void handleAddSubtask();
                  if (event.key === "Escape") {
                    if (isCreatingSubtask || hasUncertainCreate) return;
                    resetSubtaskDraft();
                  }
                }}
                autoFocus
              />
              {showAgentHiddenToggle ? (
                <TooltipProvider>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={
                          inheritedHiddenSubtask
                            ? t("tasks:subtasks.hiddenByParent")
                            : !canChooseHiddenSubtask
                              ? t("tasks:subtasks.hiddenOnlyUnderRoot")
                              : t("tasks:subtasks.hideFromAgent")
                        }
                        aria-pressed={inheritedHiddenSubtask || newAgentHidden}
                        disabled={
                          isCreatingSubtask ||
                          hasUncertainCreate ||
                          inheritedHiddenSubtask ||
                          !canChooseHiddenSubtask
                        }
                        onClick={() => {
                          setNewAgentHidden((value) => !value);
                          createSubtaskActionKey.current = null;
                        }}
                        className={`size-11 min-h-11 min-w-11 p-0 sm:size-8 sm:min-h-8 sm:min-w-8 ${
                          inheritedHiddenSubtask || newAgentHidden
                            ? "text-foreground"
                            : "text-muted-foreground"
                        }`}
                      >
                        {inheritedHiddenSubtask || newAgentHidden ? (
                          <EyeOff className="size-3.5" aria-hidden="true" />
                        ) : (
                          <Eye className="size-3.5" aria-hidden="true" />
                        )}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>
                      {inheritedHiddenSubtask
                        ? t("tasks:subtasks.hiddenByParent")
                        : !canChooseHiddenSubtask
                          ? t("tasks:subtasks.hiddenOnlyUnderRoot")
                          : t("tasks:subtasks.hideFromAgent")}
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              ) : null}
              <Button
                size="xs"
                className="min-h-11 sm:min-h-8"
                onClick={handleAddSubtask}
                disabled={!newTitle.trim() || isCreatingSubtask}
              >
                {isCreatingSubtask
                  ? t("tasks:subtasks.adding")
                  : hasUncertainCreate
                    ? t("tasks:subtasks.retryCreate")
                    : t("tasks:subtasks.addAction")}
              </Button>
              <Button
                variant="ghost"
                size="xs"
                className="min-h-11 sm:min-h-8"
                disabled={isCreatingSubtask || hasUncertainCreate}
                onClick={resetSubtaskDraft}
              >
                {t("common:actions.cancel")}
              </Button>
              {hasUncertainCreate ? (
                <p
                  role="status"
                  className="col-span-full text-xs text-muted-foreground"
                >
                  {t("tasks:subtasks.uncertainCreate")}
                </p>
              ) : null}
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
