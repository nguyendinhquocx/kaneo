import { and, asc, eq, inArray, isNotNull, isNull, max, or } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { assertNoActiveBindingTreeTouchesTasks } from "../agent-session/binding-scope-guard";
import db, { schema } from "../database";
import { publishEvent } from "../events";
import { assertFinalTaskStatusGate } from "../execution/finalization-gate";
import { assertBulkTaskIdsGuard } from "../execution/phase-progress";
import {
  assertContentAssetReferencesAvailable,
  assertNoAssetReferencesOnNewOwner,
  assertNoNewCrossSurfaceReferences,
  deleteOrphanedAssets,
  deleteS3Keys,
} from "../storage/cleanup-assets";
import {
  fenceObjectKeysForCleanup,
  getUploadCleanupIntent,
  markUploadCleanupIntentLive,
  recordUploadCleanupIntents,
  recordUploadTicketIntent,
  sweepPendingUploadCleanup,
} from "../storage/document-asset-lifecycle";
import {
  assertContentAssetKeyMatchesContext,
  buildFinalizedContentObjectKey,
  copyPrivateObjectConditional,
  createContentAssetUploadUrl,
  deleteS3Object,
  getPrivateObjectMeta,
  getPrivateObjectPrefix,
  hasValidImageSignature,
  isImageContentType,
  validateFullLinkUploadInput,
} from "../storage/s3";
import { assertTaskContentRevision } from "../task/content-revision";
import { claimTaskNumber } from "../task/controllers/claim-task-numbers";
import { lockBindingProjectScope } from "../task/lock-binding-project-scope";
import { lockProjectTaskLanes } from "../task/lock-project-task-lanes";
import {
  assertValidPriority,
  assertValidTaskStatus,
  VIRTUAL_STATUSES,
} from "../task/validate-task-fields";
import { verifyShareAssetTicket } from "./asset-ticket";
import {
  assertGuestAssigneeAllowed,
  countResourceAssets,
  getDeniedTaskIds,
  getFullLinkProject,
  getFullLinkUploadUsage,
  isProjectAgentControlledStrict,
  isTaskAgentControlled,
  listAssignableMembers,
  loadProjectDocument,
  loadProjectTask,
} from "./full-access";
import {
  appendShareActionAudit,
  hasShareUploadCleanupMarker,
  lockCurrentShareLinkForWrite,
  markShareUploadCleanupPending,
  type ResolvedShareLink,
} from "./resolve-share-link";

// SPEC-2026-10-22 full-project-share-link: guest mutations under a `full`
// capability. Every write is (1) project-scoped to link.resourceId, (2)
// denied for agent-controlled objects, (3) committed atomically with its
// share audit row, and (4) attributed to the share link — never to a fake
// user or the owner. Side effects are limited to ordinary, link-attributed
// event broadcasts; no steering, no member notifications.

export const GUEST_ACTOR_LABEL = "Share link holder";

// The browser needs a capability URL to preview a just-uploaded asset before
// a refetch, but bearer tokens must never be persisted in Markdown/API payloads.
// Normalize those transient URLs back to the canonical token-free /asset/:id
// reference before every guest content write; share readers wrap them again.
function stripCapabilityAssetTokens(content: string): string {
  const tokenFree = content.replace(
    /(?:https?:\/\/[^/\s]+)?\/api\/share\/project\/[A-Za-z0-9_-]{43}\/asset\/([A-Za-z0-9_-]+)/g,
    "/asset/$1",
  );
  return tokenFree.replace(
    /(?:https?:\/\/[^/\s]+)?\/api\/share\/asset-ticket\/([A-Za-z0-9_.-]+)/g,
    (match, ticket: string) => {
      const payload = verifyShareAssetTicket(ticket, { allowExpired: true });
      return payload ? `/asset/${payload.assetId}` : match;
    },
  );
}

const guestDenied = () =>
  new HTTPException(403, {
    message:
      "This object is managed by agent-control and cannot be changed through a share link.",
  });

const notFound = () => new HTTPException(404, { message: "Not found" });

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function audit(tx: Tx, link: ResolvedShareLink, action: string) {
  await appendShareActionAudit(link, action, tx);
}

// ---------------------------------------------------------------------------
// Members directory (owner-approved minimal disclosure)
// ---------------------------------------------------------------------------

export async function fullListMembers(link: ResolvedShareLink) {
  const project = await getFullLinkProject(link.resourceId);
  return listAssignableMembers(project.workspaceId);
}

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

export type FullTaskWriteBody = {
  title?: string;
  description?: string | null;
  status?: string;
  priority?: string;
  startDate?: string | null;
  dueDate?: string | null;
  assigneeId?: string | null;
  position?: number;
  labels?: Array<{ name: string; color: string }>;
  // Legacy full-link task writes participate in the content CAS.
  expectedContentRevision?: number;
};

function toFullTaskMutationDto(
  task: typeof schema.taskTable.$inferSelect,
  labels: Array<{ id: string; name: string; color: string | null }>,
) {
  return {
    id: task.id,
    projectId: task.projectId,
    number: task.number,
    title: task.title,
    description: task.description,
    status: task.status,
    priority: task.priority,
    startDate: task.startDate,
    dueDate: task.dueDate,
    position: task.position,
    createdAt: task.createdAt,
    assigneeId: task.userId,
    labels,
    // Legacy edit/full writes now carry the content CAS token.
    contentRevision: task.contentRevision,
  };
}

async function assertGuestDescriptionWritable(
  projectId: string,
  taskId?: string,
) {
  if (await isProjectAgentControlledStrict(projectId)) {
    throw guestDenied();
  }
  if (taskId && (await isTaskAgentControlled(taskId))) {
    throw guestDenied();
  }
}

async function lockProjectForDescription(tx: Tx, projectId: string) {
  const [project] = await tx
    .select({ id: schema.projectTable.id })
    .from(schema.projectTable)
    .where(eq(schema.projectTable.id, projectId))
    .for("update")
    .limit(1);
  if (!project) throw notFound();

  const [manifest] = await tx
    .select({ id: schema.executionManifestTable.id })
    .from(schema.executionManifestTable)
    .where(eq(schema.executionManifestTable.projectId, projectId))
    .limit(1);
  if (manifest) throw guestDenied();
}

export async function fullCreateTask(
  link: ResolvedShareLink,
  body: FullTaskWriteBody & { title: string },
) {
  const project = await getFullLinkProject(link.resourceId);
  if (body.description !== undefined) {
    assertNoAssetReferencesOnNewOwner(body.description);
  }
  // Structural task creation remains available when an unrelated manifest
  // exists; only a caller-supplied description is denied project-wide.
  if (body.description !== undefined) {
    await assertGuestDescriptionWritable(project.id);
  }

  const status = body.status || "to-do";
  const priority = body.priority || "no-priority";
  await assertValidTaskStatus(status, project.id);
  assertValidPriority(priority);
  if (body.assigneeId) {
    await assertGuestAssigneeAllowed(body.assigneeId, project.workspaceId);
  }

  const created = await db.transaction(async (tx) => {
    if (body.description !== undefined) {
      await lockProjectForDescription(tx, project.id);
    }
    if (body.assigneeId) {
      // Re-validate membership under the transaction: a member removed
      // between the precheck and this commit must not receive the task.
      await assertGuestAssigneeAllowed(
        body.assigneeId,
        project.workspaceId,
        tx,
      );
    }
    // claimTaskNumber holds the shared project lane lock; compute position
    // only after acquiring it so a concurrent move cannot make this snapshot
    // stale before the insert commits.
    const taskNumber = await claimTaskNumber(project.id, tx);
    const [column] = await tx
      .select({ id: schema.columnTable.id })
      .from(schema.columnTable)
      .where(
        and(
          eq(schema.columnTable.projectId, project.id),
          eq(schema.columnTable.slug, status),
        ),
      )
      .limit(1);
    if (!column && !(VIRTUAL_STATUSES as readonly string[]).includes(status)) {
      throw new HTTPException(409, {
        message: "Task status column changed while acquiring project lock",
      });
    }
    const [maxPositionResult] = await tx
      .select({ maxPosition: max(schema.taskTable.position) })
      .from(schema.taskTable)
      .where(
        and(
          eq(schema.taskTable.projectId, project.id),
          column?.id
            ? eq(schema.taskTable.columnId, column.id)
            : eq(schema.taskTable.status, status),
        ),
      );
    const nextPosition = (maxPositionResult?.maxPosition ?? 0) + 1;
    const [task] = await tx
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        userId: body.assigneeId || null,
        title: body.title,
        description: stripCapabilityAssetTokens(body.description ?? ""),
        status,
        columnId: column?.id ?? null,
        position: nextPosition,
        startDate: body.startDate ? new Date(body.startDate) : null,
        dueDate: body.dueDate ? new Date(body.dueDate) : null,
        priority,
        number: taskNumber,
      })
      .returning();
    if (!task) {
      throw new HTTPException(500, { message: "Failed to create task" });
    }
    const labels =
      body.labels && body.labels.length > 0
        ? await tx
            .insert(schema.labelTable)
            .values(
              body.labels.slice(0, 20).map((label) => ({
                taskId: task.id,
                workspaceId: project.workspaceId,
                name: label.name,
                color: label.color,
              })),
            )
            .returning({
              id: schema.labelTable.id,
              name: schema.labelTable.name,
              color: schema.labelTable.color,
            })
        : [];
    await audit(tx, link, "task.create");
    return { task, labels };
  });

  await publishEvent("task.created", {
    ...created.task,
    taskId: created.task.id,
    userId: created.task.userId ?? "",
    currentUserId: "",
    type: "created",
    content: null,
  });

  return toFullTaskMutationDto(created.task, created.labels);
}

export async function fullMoveTask(
  link: ResolvedShareLink,
  taskId: string,
  body: { status: string; position: number; expectedContentRevision: number },
) {
  const project = await getFullLinkProject(link.resourceId);
  const task = await loadProjectTask(taskId, project.id);
  if (await isTaskAgentControlled(task.id)) {
    throw guestDenied();
  }
  await assertValidTaskStatus(body.status, project.id);

  const moved = await db.transaction(async (tx) => {
    // Serialize lane moves even when a lane is empty (no task rows to lock).
    // Guest moves then lock every row in the source/destination lanes in ID
    // order, the same order used by relation mutations, to avoid deadlocks.
    await lockProjectTaskLanes(tx, [project.id]);

    const [targetColumn] = await tx
      .select({
        id: schema.columnTable.id,
        slug: schema.columnTable.slug,
        isFinal: schema.columnTable.isFinal,
      })
      .from(schema.columnTable)
      .where(
        and(
          eq(schema.columnTable.projectId, project.id),
          eq(schema.columnTable.slug, body.status),
        ),
      )
      .for("update")
      .limit(1);
    if (!targetColumn) {
      throw new HTTPException(400, {
        message: "Invalid task move destination",
      });
    }

    const statuses = [...new Set([task.status, body.status])];
    const laneTasks = await tx
      .select({
        id: schema.taskTable.id,
        status: schema.taskTable.status,
        columnId: schema.taskTable.columnId,
        position: schema.taskTable.position,
        contentRevision: schema.taskTable.contentRevision,
      })
      .from(schema.taskTable)
      .where(
        and(
          eq(schema.taskTable.projectId, project.id),
          inArray(schema.taskTable.status, statuses),
        ),
      )
      .orderBy(asc(schema.taskTable.id))
      .for("update");

    const deniedTaskIds = await getDeniedTaskIds(
      laneTasks.map((row) => row.id),
      tx,
    );
    const ordinaryTasks = laneTasks
      .filter((row) => !deniedTaskIds.has(row.id))
      .sort((left, right) => {
        // Match the guest payload's PostgreSQL ASC semantics (NULLS LAST)
        // and its ID tie-breaker, so reindex uses the order the guest saw.
        if (left.position === null && right.position !== null) return 1;
        if (right.position === null && left.position !== null) return -1;
        return (
          (left.position ?? 0) - (right.position ?? 0) ||
          left.id.localeCompare(right.id)
        );
      });
    const movingTask = ordinaryTasks.find((row) => row.id === task.id);
    if (!movingTask) throw guestDenied();
    await assertTaskContentRevision(tx, task.id, body.expectedContentRevision);
    await assertFinalTaskStatusGate(tx, {
      taskId: task.id,
      status: body.status,
      isFinalColumn: targetColumn.isFinal,
    });

    const sourceTasks = ordinaryTasks.filter(
      (row) => row.status === task.status && row.id !== task.id,
    );
    const destinationTasks =
      task.status === body.status
        ? sourceTasks
        : ordinaryTasks.filter(
            (row) => row.status === body.status && row.id !== task.id,
          );
    const destinationIndex = Math.max(
      0,
      Math.min(Math.trunc(body.position), destinationTasks.length),
    );
    destinationTasks.splice(destinationIndex, 0, movingTask);

    if (task.status !== body.status) {
      for (const [position, row] of sourceTasks.entries()) {
        if (row.position === position) continue;
        await tx
          .update(schema.taskTable)
          .set({
            position,
            contentRevision: row.contentRevision + 1,
          })
          .where(
            and(
              eq(schema.taskTable.id, row.id),
              eq(schema.taskTable.projectId, project.id),
            ),
          );
      }
    }

    for (const [position, row] of destinationTasks.entries()) {
      if (
        row.status === body.status &&
        row.columnId === targetColumn.id &&
        row.position === position
      ) {
        continue;
      }
      await tx
        .update(schema.taskTable)
        .set({
          status: body.status,
          columnId: targetColumn.id,
          position,
          contentRevision: row.contentRevision + 1,
        })
        .where(
          and(
            eq(schema.taskTable.id, row.id),
            eq(schema.taskTable.projectId, project.id),
          ),
        );
    }

    await audit(tx, link, "task.move");
    const [updatedTask] = await tx
      .select({
        id: schema.taskTable.id,
        projectId: schema.taskTable.projectId,
        contentRevision: schema.taskTable.contentRevision,
      })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, task.id))
      .limit(1);
    if (!updatedTask) throw notFound();
    return updatedTask;
  });

  await publishEvent("task.updated", {
    taskId: moved.id,
    projectId: moved.projectId,
    status: body.status,
  });
  return { success: true, contentRevision: moved.contentRevision };
}

export async function fullUpdateTask(
  link: ResolvedShareLink,
  taskId: string,
  body: FullTaskWriteBody,
) {
  const project = await getFullLinkProject(link.resourceId);
  const task = await loadProjectTask(taskId, project.id);
  if (await isTaskAgentControlled(task.id)) {
    throw guestDenied();
  }
  if (body.description !== undefined) {
    await assertGuestDescriptionWritable(project.id, task.id);
  }
  if (body.assigneeId) {
    await assertGuestAssigneeAllowed(body.assigneeId, project.workspaceId);
  }

  const updates: Partial<typeof schema.taskTable.$inferInsert> = {};
  if (body.title !== undefined) {
    updates.title = body.title;
  }
  if (body.description !== undefined) {
    updates.description =
      body.description === null
        ? null
        : stripCapabilityAssetTokens(body.description);
  }
  if (body.priority !== undefined) {
    assertValidPriority(body.priority);
    updates.priority = body.priority;
  }
  if (body.status !== undefined && body.status !== task.status) {
    await assertValidTaskStatus(body.status, project.id);
    const column = await db.query.columnTable.findFirst({
      where: and(
        eq(schema.columnTable.projectId, project.id),
        eq(schema.columnTable.slug, body.status),
      ),
    });
    updates.status = body.status;
    updates.columnId = column?.id ?? null;
  }
  if (body.startDate !== undefined) {
    updates.startDate = body.startDate ? new Date(body.startDate) : null;
  }
  if (body.dueDate !== undefined) {
    updates.dueDate = body.dueDate ? new Date(body.dueDate) : null;
  }
  if (body.assigneeId !== undefined) {
    updates.userId = body.assigneeId || null;
  }
  if (Object.keys(updates).length === 0) {
    throw new HTTPException(400, { message: "No valid task fields to update" });
  }

  const updated = await db.transaction(async (tx) => {
    if (body.description !== undefined) {
      await lockProjectForDescription(tx, project.id);
    } else if (updates.status !== undefined) {
      await lockProjectTaskLanes(tx, [project.id]);
    }
    if (body.assigneeId) {
      // Re-validate membership under the transaction: a member removed
      // between the precheck and this commit must not receive the task.
      await assertGuestAssigneeAllowed(
        body.assigneeId,
        project.workspaceId,
        tx,
      );
    }
    await lockOrdinaryProjectTasks(tx, project.id, [task.id]);
    if (body.expectedContentRevision === undefined) {
      throw new HTTPException(400, {
        message: "expectedContentRevision is required for task updates",
      });
    }
    await assertTaskContentRevision(tx, task.id, body.expectedContentRevision);
    if (updates.description !== undefined) {
      await assertContentAssetReferencesAvailable(
        updates.description,
        { taskId: task.id },
        tx,
      );
    }
    if (updates.status !== undefined) {
      const [currentLaneState] = await tx
        .select({
          status: schema.taskTable.status,
          position: schema.taskTable.position,
        })
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, task.id))
        .limit(1);
      if (
        currentLaneState?.status !== task.status ||
        currentLaneState.position !== task.position
      ) {
        throw new HTTPException(409, {
          message: "Task lane changed; refresh and retry the update",
        });
      }
    }
    if (updates.status !== undefined) {
      const [targetColumn] = await tx
        .select({ id: schema.columnTable.id })
        .from(schema.columnTable)
        .where(
          and(
            eq(schema.columnTable.projectId, project.id),
            eq(schema.columnTable.slug, updates.status),
          ),
        )
        .for("update")
        .limit(1);
      if (
        !targetColumn &&
        !VIRTUAL_STATUSES.includes(updates.status as never)
      ) {
        throw new HTTPException(400, {
          message: "Invalid task move destination",
        });
      }
      updates.columnId = targetColumn?.id ?? null;
      if (updates.position === undefined) {
        const [maxPositionResult] = await tx
          .select({ maxPosition: max(schema.taskTable.position) })
          .from(schema.taskTable)
          .where(
            and(
              eq(schema.taskTable.projectId, project.id),
              targetColumn?.id
                ? eq(schema.taskTable.columnId, targetColumn.id)
                : eq(schema.taskTable.status, updates.status),
            ),
          );
        updates.position = (maxPositionResult?.maxPosition ?? 0) + 1;
      }
    }
    const lockedTask = (
      await tx
        .select()
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, task.id))
        .limit(1)
    )[0];
    const [row] = await tx
      .update(schema.taskTable)
      .set({
        ...updates,
        contentRevision: (lockedTask?.contentRevision ?? 1) + 1,
      })
      .where(
        and(
          eq(schema.taskTable.id, task.id),
          eq(schema.taskTable.projectId, project.id),
        ),
      )
      .returning();
    if (!row) {
      return null;
    }
    const labels = await tx
      .select({
        id: schema.labelTable.id,
        name: schema.labelTable.name,
        color: schema.labelTable.color,
      })
      .from(schema.labelTable)
      .where(eq(schema.labelTable.taskId, row.id));
    await audit(tx, link, "task.update");
    return { task: row, labels };
  });
  if (!updated) {
    throw notFound();
  }

  if (task.description !== updated.task.description) {
    deleteOrphanedAssets(task.description, updated.task.description, {
      taskId: task.id,
    }).catch(() => {});
  }

  await publishEvent("task.updated", {
    taskId: updated.task.id,
    projectId: updated.task.projectId,
    title: updated.task.title,
    status: updated.task.status,
    userId: updated.task.userId ?? "",
  });
  if (updates.status && updates.status !== task.status) {
    await publishEvent("task-relation.refresh", {
      projectId: project.id,
      userId: "",
    });
  }

  return toFullTaskMutationDto(updated.task, updated.labels);
}

export async function fullDeleteTask(link: ResolvedShareLink, taskId: string) {
  const project = await getFullLinkProject(link.resourceId);
  const task = await loadProjectTask(taskId, project.id);
  if (await isTaskAgentControlled(task.id)) {
    throw guestDenied();
  }

  const deletion = await db.transaction(async (tx) => {
    // Use the same project-before-task lock order as guest lane moves so a
    // concurrent recursive delete cannot deadlock with a reorder.
    await lockProjectTaskLanes(tx, [project.id]);
    const currentLink = await lockCurrentShareLinkForWrite(tx, link, "full");
    const [lockedRoot] = await tx
      .select({
        id: schema.taskTable.id,
        projectId: schema.taskTable.projectId,
      })
      .from(schema.taskTable)
      .where(
        and(
          eq(schema.taskTable.id, task.id),
          eq(schema.taskTable.projectId, project.id),
        ),
      )
      .for("update")
      .limit(1);
    if (!lockedRoot) {
      throw notFound();
    }

    // Walk explicit subtask edges only, mirroring the owner delete flow:
    // cross-project or dangling children refuse the whole tree.
    const taskIds = new Set([lockedRoot.id]);
    let frontier = [lockedRoot.id];
    while (frontier.length > 0) {
      const childRelations = await tx
        .select({
          sourceTaskId: schema.taskRelationTable.sourceTaskId,
          targetTaskId: schema.taskRelationTable.targetTaskId,
        })
        .from(schema.taskRelationTable)
        .where(
          and(
            inArray(schema.taskRelationTable.sourceTaskId, frontier),
            eq(schema.taskRelationTable.relationType, "subtask"),
          ),
        )
        .for("update");

      if (
        childRelations.some((relation) => relation.targetTaskId === task.id)
      ) {
        throw new HTTPException(409, {
          message: "Cannot delete a cyclic subtask tree",
        });
      }

      const unseenChildIds = [
        ...new Set(
          childRelations
            .map((relation) => relation.targetTaskId)
            .filter((childId) => !taskIds.has(childId)),
        ),
      ];
      if (unseenChildIds.length === 0) {
        frontier = [];
        continue;
      }

      const childTasks = await tx
        .select({
          id: schema.taskTable.id,
          projectId: schema.taskTable.projectId,
        })
        .from(schema.taskTable)
        .where(inArray(schema.taskTable.id, unseenChildIds))
        .for("update");
      if (childTasks.length !== unseenChildIds.length) {
        throw new HTTPException(409, {
          message: "Cannot delete a subtask tree with missing tasks",
        });
      }
      for (const child of childTasks) {
        if (child.projectId !== lockedRoot.projectId) {
          // Cross-project children are not deleteable through the link.
          throw new HTTPException(409, {
            message:
              "Cannot delete this task tree because a child is shared or belongs to another project",
          });
        }
        taskIds.add(child.id);
      }
      frontier = childTasks.map((child) => child.id);
    }

    const descendantIds = [...taskIds].filter((id) => id !== lockedRoot.id);
    if (descendantIds.length > 0) {
      // Mirror the owner delete integrity check: every descendant must have
      // exactly one parent inside the tree, otherwise the tree is malformed
      // and the delete fails closed.
      const incomingSubtaskRelations = await tx
        .select({
          sourceTaskId: schema.taskRelationTable.sourceTaskId,
          targetTaskId: schema.taskRelationTable.targetTaskId,
        })
        .from(schema.taskRelationTable)
        .where(
          and(
            eq(schema.taskRelationTable.relationType, "subtask"),
            inArray(schema.taskRelationTable.targetTaskId, descendantIds),
          ),
        )
        .for("update");
      const incomingByChild = new Map<string, string[]>();
      for (const relation of incomingSubtaskRelations) {
        const parents = incomingByChild.get(relation.targetTaskId) ?? [];
        parents.push(relation.sourceTaskId);
        incomingByChild.set(relation.targetTaskId, parents);
      }
      for (const descendantId of descendantIds) {
        const parents = incomingByChild.get(descendantId) ?? [];
        if (
          parents.length !== 1 ||
          parents[0] === descendantId ||
          !taskIds.has(parents[0] ?? "")
        ) {
          throw new HTTPException(409, {
            message:
              "Cannot delete this task tree because a child is shared or belongs to another project",
          });
        }
      }
    }

    const deletionIds = [...taskIds].sort();
    await assertNoActiveBindingTreeTouchesTasks(tx, [project.id], deletionIds);
    await assertBulkTaskIdsGuard(tx, {
      taskIds: deletionIds,
      actorIsAgent: false,
    });

    // Refuse trees with execution history — guests can never delete runs or
    // schedules, and a guest-ordinary root with an execution-linked child is
    // uncertain, so it fails closed too.
    if (deletionIds.length > 0) {
      const [run] = await tx
        .select({ id: schema.taskRunTable.id })
        .from(schema.taskRunTable)
        .where(inArray(schema.taskRunTable.taskId, deletionIds))
        .limit(1);
      const [schedule] = await tx
        .select({ id: schema.executionScheduleTable.id })
        .from(schema.executionScheduleTable)
        .where(inArray(schema.executionScheduleTable.taskId, deletionIds))
        .limit(1);
      if (run || schedule) {
        throw guestDenied();
      }
      // Phase-card membership also marks the tree as execution-managed.
      const [phaseCard] = await tx
        .select({ id: schema.executionPhaseCardTable.id })
        .from(schema.executionPhaseCardTable)
        .where(
          or(
            inArray(schema.executionPhaseCardTable.fullTaskId, deletionIds),
            inArray(schema.executionPhaseCardTable.childTaskId, deletionIds),
          ),
        )
        .limit(1);
      if (phaseCard) {
        throw guestDenied();
      }
    }

    const relations = await tx
      .select()
      .from(schema.taskRelationTable)
      .where(
        or(
          inArray(schema.taskRelationTable.sourceTaskId, deletionIds),
          inArray(schema.taskRelationTable.targetTaskId, deletionIds),
        ),
      )
      .for("update");
    const relationEndpointIds = [
      ...new Set(
        relations.flatMap((relation) => [
          relation.sourceTaskId,
          relation.targetTaskId,
        ]),
      ),
    ];
    const relationEndpoints =
      relationEndpointIds.length > 0
        ? await tx
            .select({
              id: schema.taskTable.id,
              projectId: schema.taskTable.projectId,
            })
            .from(schema.taskTable)
            .where(inArray(schema.taskTable.id, relationEndpointIds))
            .orderBy(schema.taskTable.id)
            .for("update")
        : [];
    if (
      relationEndpoints.length !== relationEndpointIds.length ||
      relationEndpoints.some((endpoint) => endpoint.projectId !== project.id)
    ) {
      // Deleting a task cascades its relation rows. Never let that cascade
      // mutate a project the bearer link does not own.
      throw new HTTPException(409, {
        message: "This task cannot be deleted right now.",
      });
    }
    const assetRows = await tx
      .select({ objectKey: schema.assetTable.objectKey })
      .from(schema.assetTable)
      .where(inArray(schema.assetTable.taskId, deletionIds))
      .for("update");

    const deletedTasks = await tx
      .delete(schema.taskTable)
      .where(
        and(
          inArray(schema.taskTable.id, deletionIds),
          eq(schema.taskTable.projectId, project.id),
        ),
      )
      .returning({
        id: schema.taskTable.id,
        projectId: schema.taskTable.projectId,
        title: schema.taskTable.title,
      });
    if (
      deletedTasks.length !== deletionIds.length ||
      !deletedTasks.some((deleted) => deleted.id === lockedRoot.id)
    ) {
      throw notFound();
    }

    await audit(tx, currentLink, "task.delete");

    return {
      deletedTasks,
      relations,
      assetKeys: assetRows.map((asset) => asset.objectKey),
      descendantIds,
    };
  });

  for (const deletedTask of deletion.deletedTasks) {
    await publishEvent("task.deleted", {
      taskId: deletedTask.id,
      projectId: deletedTask.projectId,
      userId: "",
      title: deletedTask.title,
    });
  }
  for (const relation of deletion.relations) {
    await publishEvent("task-relation.deleted", {
      projectId: project.id,
      userId: "",
      taskId: relation.sourceTaskId,
      sourceTaskId: relation.sourceTaskId,
      targetTaskId: relation.targetTaskId,
    });
  }
  void deleteS3Keys(deletion.assetKeys).catch(() => {});

  return { success: true, deletedCount: deletion.deletedTasks.length };
}

// ---------------------------------------------------------------------------
// Comments (dedicated guest path — no steering, no notifications)
// ---------------------------------------------------------------------------

function getCommentShareLinkId(eventData: unknown): string | undefined {
  const shareLinkId =
    typeof eventData === "object" && eventData !== null
      ? (eventData as Record<string, unknown>).shareLinkId
      : undefined;
  return typeof shareLinkId === "string" ? shareLinkId : undefined;
}

async function loadGuestComment(commentId: string, projectId: string) {
  const [row] = await db
    .select({
      id: schema.activityTable.id,
      taskId: schema.activityTable.taskId,
      content: schema.activityTable.content,
      eventData: schema.activityTable.eventData,
    })
    .from(schema.activityTable)
    .innerJoin(
      schema.taskTable,
      eq(schema.activityTable.taskId, schema.taskTable.id),
    )
    .where(
      and(
        eq(schema.activityTable.id, commentId),
        eq(schema.activityTable.type, "comment"),
        eq(schema.taskTable.projectId, projectId),
      ),
    )
    .limit(1);
  if (!row) {
    throw notFound();
  }
  return { ...row, shareLinkId: getCommentShareLinkId(row.eventData) };
}

async function lockGuestCommentForMutation(
  tx: Tx,
  projectId: string,
  commentId: string,
  taskId: string,
  shareLinkId: string,
) {
  await lockOrdinaryProjectTasks(tx, projectId, [taskId]);
  const [comment] = await tx
    .select({
      id: schema.activityTable.id,
      taskId: schema.activityTable.taskId,
      type: schema.activityTable.type,
      content: schema.activityTable.content,
      eventData: schema.activityTable.eventData,
    })
    .from(schema.activityTable)
    .where(
      and(
        eq(schema.activityTable.id, commentId),
        eq(schema.activityTable.taskId, taskId),
        eq(schema.activityTable.type, "comment"),
      ),
    )
    .for("update")
    .limit(1);
  if (!comment || getCommentShareLinkId(comment.eventData) !== shareLinkId) {
    throw notFound();
  }
  return comment;
}

export async function fullCreateComment(
  link: ResolvedShareLink,
  taskId: string,
  content: string,
) {
  const project = await getFullLinkProject(link.resourceId);
  const task = await loadProjectTask(taskId, project.id);
  if (await isTaskAgentControlled(task.id)) {
    throw guestDenied();
  }

  const safeContent = stripCapabilityAssetTokens(content);
  const created = await db.transaction(async (tx) => {
    await lockOrdinaryProjectTasks(tx, project.id, [task.id]);
    await assertContentAssetReferencesAvailable(
      safeContent,
      { taskId: task.id },
      tx,
    );
    const [activity] = await tx
      .insert(schema.activityTable)
      .values({
        taskId: task.id,
        type: "comment",
        userId: null,
        content: safeContent,
        // Link attribution without a fake user; own-comment checks read this.
        externalUserName: GUEST_ACTOR_LABEL,
        externalSource: "share-link",
        eventData: { shareLinkId: link.id },
      })
      .returning();
    if (!activity) {
      throw new HTTPException(500, { message: "Failed to create comment" });
    }

    const referencedAssetIds = [
      ...new Set(
        (safeContent.match(/\/(?:api\/)?asset\/([a-z0-9]+)/gi) ?? []).map(
          (ref) => ref.split("/asset/")[1] ?? "",
        ),
      ),
    ].filter(Boolean);
    if (referencedAssetIds.length > 0) {
      await tx
        .update(schema.assetTable)
        .set({ activityId: activity.id })
        .where(
          and(
            eq(schema.assetTable.taskId, task.id),
            eq(schema.assetTable.surface, "comment"),
            inArray(schema.assetTable.id, referencedAssetIds),
          ),
        );
    }

    await audit(tx, link, "comment.create");
    return activity;
  });

  // Ordinary side effect: ID-only project broadcast after the durable write.
  // No agent steering, no mention/assignee notifications (T1 §D).
  await publishEvent("comment.created", {
    // Intentionally omit eventData (contains the private share-link id).
    id: created.id,
    taskId: created.taskId,
    type: created.type,
    content: created.content,
    createdAt: created.createdAt,
    updatedAt: created.updatedAt,
    userId: null,
    externalUserName: GUEST_ACTOR_LABEL,
    externalSource: "share-link",
    comment: `**${GUEST_ACTOR_LABEL}** commented:\n> ${created.content}`,
    projectId: project.id,
  });

  return {
    id: created.id,
    taskId: created.taskId,
    content: created.content,
    createdAt: created.createdAt,
    authorName: GUEST_ACTOR_LABEL,
  };
}

export async function fullUpdateComment(
  link: ResolvedShareLink,
  commentId: string,
  content: string,
) {
  const project = await getFullLinkProject(link.resourceId);
  const comment = await loadGuestComment(commentId, project.id);
  if (comment.shareLinkId !== link.id) {
    // A holder may only edit comments created by this same link.
    throw notFound();
  }
  if (await isTaskAgentControlled(comment.taskId)) {
    throw guestDenied();
  }

  const safeContent = stripCapabilityAssetTokens(content);
  const updated = await db.transaction(async (tx) => {
    const lockedComment = await lockGuestCommentForMutation(
      tx,
      project.id,
      comment.id,
      comment.taskId,
      link.id,
    );
    await assertContentAssetReferencesAvailable(
      safeContent,
      { taskId: lockedComment.taskId },
      tx,
    );
    const [row] = await tx
      .update(schema.activityTable)
      .set({ content: safeContent })
      .where(
        and(
          eq(schema.activityTable.id, lockedComment.id),
          eq(schema.activityTable.taskId, lockedComment.taskId),
          eq(schema.activityTable.type, "comment"),
        ),
      )
      .returning();
    if (!row) throw notFound();
    await audit(tx, link, "comment.update");
    return { row, oldContent: lockedComment.content };
  });

  if (updated.oldContent !== safeContent) {
    deleteOrphanedAssets(updated.oldContent, safeContent, {
      taskId: comment.taskId,
    }).catch(() => {});
  }

  await publishEvent("comment.updated", {
    ...updated.row,
    projectId: project.id,
    userId: "",
  });

  return {
    id: updated.row.id,
    content: updated.row.content,
    authorName: GUEST_ACTOR_LABEL,
  };
}

export async function fullDeleteComment(
  link: ResolvedShareLink,
  commentId: string,
) {
  const project = await getFullLinkProject(link.resourceId);
  const comment = await loadGuestComment(commentId, project.id);
  if (comment.shareLinkId !== link.id) {
    throw notFound();
  }
  if (await isTaskAgentControlled(comment.taskId)) {
    throw guestDenied();
  }

  const deleted = await db.transaction(async (tx) => {
    const lockedComment = await lockGuestCommentForMutation(
      tx,
      project.id,
      comment.id,
      comment.taskId,
      link.id,
    );
    const [row] = await tx
      .delete(schema.activityTable)
      .where(
        and(
          eq(schema.activityTable.id, lockedComment.id),
          eq(schema.activityTable.taskId, lockedComment.taskId),
          eq(schema.activityTable.type, "comment"),
        ),
      )
      .returning();
    if (!row) throw notFound();
    await audit(tx, link, "comment.delete");
    return { row, content: lockedComment.content };
  });

  deleteOrphanedAssets(deleted.content, null, {
    taskId: comment.taskId,
  }).catch(() => {});

  await publishEvent("comment.deleted", {
    ...deleted.row,
    projectId: project.id,
    userId: "",
  });

  return { success: true };
}

// ---------------------------------------------------------------------------
// Project documents
// ---------------------------------------------------------------------------

export async function fullCreateDocument(
  link: ResolvedShareLink,
  body: { title: string; content: string },
) {
  await getFullLinkProject(link.resourceId);
  assertNoAssetReferencesOnNewOwner(body.content);

  const created = await db.transaction(async (tx) => {
    await lockBindingProjectScope(tx, [link.resourceId]);
    const currentLink = await lockCurrentShareLinkForWrite(tx, link, "full");
    const [document] = await tx
      .insert(schema.documentTable)
      .values({
        projectId: currentLink.resourceId,
        title: body.title,
        content: stripCapabilityAssetTokens(body.content),
        revision: 1,
        createdByUserId: null,
      })
      .returning();
    if (!document) {
      throw new HTTPException(500, { message: "Failed to create document" });
    }
    await audit(tx, currentLink, "document.create");
    return document;
  });

  return {
    id: created.id,
    title: created.title,
    content: created.content,
    revision: created.revision,
  };
}

export async function fullUpdateDocument(
  link: ResolvedShareLink,
  documentId: string,
  body: { title: string; content: string; revision: number },
) {
  await getFullLinkProject(link.resourceId);
  const document = await loadProjectDocument(documentId, link.resourceId);
  const safeContent = stripCapabilityAssetTokens(body.content);

  const [updated] = await db.transaction(async (tx) => {
    await lockBindingProjectScope(tx, [link.resourceId]);
    const currentLink = await lockCurrentShareLinkForWrite(tx, link, "full");
    const [lockedDocument] = await tx
      .select()
      .from(schema.documentTable)
      .where(
        and(
          eq(schema.documentTable.id, document.id),
          eq(schema.documentTable.projectId, currentLink.resourceId),
        ),
      )
      .for("update")
      .limit(1);
    if (!lockedDocument) throw notFound();
    await assertContentAssetReferencesAvailable(
      safeContent,
      { documentId: lockedDocument.id },
      tx,
    );
    // SPEC-2026-12-06 T4: full-share writers are human-class (clear agent
    // attribution in the CAS transaction; no new cross-surface refs).
    await assertNoNewCrossSurfaceReferences(
      safeContent,
      lockedDocument.content,
      {
        documentId: lockedDocument.id,
        allowedSurface: "document",
        executor: tx,
      },
    );
    const [row] = await tx
      .update(schema.documentTable)
      .set({
        title: body.title,
        content: safeContent,
        revision: body.revision + 1,
        lastEditedByAgentActor: null,
      })
      .where(
        and(
          eq(schema.documentTable.id, lockedDocument.id),
          eq(schema.documentTable.revision, body.revision),
          // An archive committed between the precheck and this transaction
          // must win: never write content into an archived document.
          isNull(schema.documentTable.archivedAt),
        ),
      )
      .returning();
    if (!row) {
      return [] as (typeof row)[];
    }
    await audit(tx, currentLink, "document.update");
    return [row];
  });
  if (!updated) {
    throw new HTTPException(409, {
      message: "Document was modified by someone else",
    });
  }

  if (document.content !== updated.content) {
    deleteOrphanedAssets(document.content, updated.content, {
      documentId: document.id,
    }).catch(() => {});
  }

  return {
    id: updated.id,
    title: updated.title,
    content: updated.content,
    revision: updated.revision,
  };
}

export async function fullSetDocumentArchived(
  link: ResolvedShareLink,
  documentId: string,
  archived: boolean,
) {
  await getFullLinkProject(link.resourceId);
  const document = await loadProjectDocument(documentId, link.resourceId);

  const [updated] = await db.transaction(async (tx) => {
    await lockBindingProjectScope(tx, [link.resourceId]);
    const currentLink = await lockCurrentShareLinkForWrite(tx, link, "full");
    const [lockedDocument] = await tx
      .select()
      .from(schema.documentTable)
      .where(
        and(
          eq(schema.documentTable.id, document.id),
          eq(schema.documentTable.projectId, currentLink.resourceId),
        ),
      )
      .for("update")
      .limit(1);
    if (!lockedDocument) throw notFound();
    const [row] = await tx
      .update(schema.documentTable)
      .set({ archivedAt: archived ? new Date() : null })
      .where(eq(schema.documentTable.id, lockedDocument.id))
      .returning();
    if (!row) {
      return [] as (typeof row)[];
    }
    await audit(
      tx,
      currentLink,
      archived ? "document.archive" : "document.unarchive",
    );
    return [row];
  });
  if (!updated) {
    throw notFound();
  }
  return { id: updated.id, archivedAt: updated.archivedAt };
}

export async function fullDeleteDocument(
  link: ResolvedShareLink,
  documentId: string,
) {
  await getFullLinkProject(link.resourceId);
  // Owner parity: archived documents remain deleteable (the authenticated
  // controller does not check archivedAt either) — only existence and
  // project scope matter here.
  const [document] = await db
    .select()
    .from(schema.documentTable)
    .where(
      and(
        eq(schema.documentTable.id, documentId),
        eq(schema.documentTable.projectId, link.resourceId),
      ),
    )
    .limit(1);
  if (!document) {
    throw notFound();
  }

  const assetKeys = await db.transaction(async (tx) => {
    await lockBindingProjectScope(tx, [link.resourceId]);
    const currentLink = await lockCurrentShareLinkForWrite(tx, link, "full");
    const [lockedDocument] = await tx
      .select()
      .from(schema.documentTable)
      .where(
        and(
          eq(schema.documentTable.id, document.id),
          eq(schema.documentTable.projectId, link.resourceId),
        ),
      )
      .for("update")
      .limit(1);
    if (!lockedDocument) throw notFound();

    // Match content-asset finalization: document row before asset rows.
    const rows = await tx
      .select({ objectKey: schema.assetTable.objectKey })
      .from(schema.assetTable)
      .where(eq(schema.assetTable.documentId, lockedDocument.id))
      .for("update");
    await tx
      .delete(schema.documentTable)
      .where(eq(schema.documentTable.id, lockedDocument.id));
    await audit(tx, currentLink, "document.delete");
    return rows.map((row) => row.objectKey);
  });

  void deleteS3Keys(assetKeys).catch(() => {});
  return { success: true };
}

export async function fullListDocuments(link: ResolvedShareLink) {
  await getFullLinkProject(link.resourceId);
  return db
    .select({
      id: schema.documentTable.id,
      title: schema.documentTable.title,
      revision: schema.documentTable.revision,
      archivedAt: schema.documentTable.archivedAt,
      createdAt: schema.documentTable.createdAt,
      updatedAt: schema.documentTable.updatedAt,
    })
    .from(schema.documentTable)
    .where(eq(schema.documentTable.projectId, link.resourceId))
    .orderBy(asc(schema.documentTable.createdAt));
}

export async function fullGetDocument(
  link: ResolvedShareLink,
  documentId: string,
) {
  await getFullLinkProject(link.resourceId);
  const document = await loadProjectDocument(documentId, link.resourceId);
  return {
    id: document.id,
    title: document.title,
    content: document.content,
    revision: document.revision,
    updatedAt: document.updatedAt,
  };
}

// ---------------------------------------------------------------------------
// Task relations / subtasks
// ---------------------------------------------------------------------------

const RELATION_TYPES = new Set(["subtask", "blocks", "related"]);

async function lockOrdinaryProjectTasks(
  tx: Tx,
  projectId: string,
  taskIds: string[],
  options: { projectScopeLocked?: boolean } = {},
) {
  if (!options.projectScopeLocked) {
    await lockProjectTaskLanes(tx, [projectId]);
    await lockBindingProjectScope(tx, [projectId]);
  }
  const orderedIds = [...new Set(taskIds)].sort();
  const tasks = [];
  for (const taskId of orderedIds) {
    const [task] = await tx
      .select({
        id: schema.taskTable.id,
        projectId: schema.taskTable.projectId,
      })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, taskId))
      .for("update")
      .limit(1);
    if (task) tasks.push(task);
  }
  if (
    tasks.length !== orderedIds.length ||
    tasks.some((task) => task.projectId !== projectId)
  ) {
    throw notFound();
  }
  if (orderedIds.length === 0) return;

  const [run] = await tx
    .select({ id: schema.taskRunTable.id })
    .from(schema.taskRunTable)
    .where(inArray(schema.taskRunTable.taskId, orderedIds))
    .limit(1);
  const [schedule] = await tx
    .select({ id: schema.executionScheduleTable.id })
    .from(schema.executionScheduleTable)
    .where(inArray(schema.executionScheduleTable.taskId, orderedIds))
    .limit(1);
  const [phaseCard] = await tx
    .select({ id: schema.executionPhaseCardTable.id })
    .from(schema.executionPhaseCardTable)
    .where(
      or(
        inArray(schema.executionPhaseCardTable.fullTaskId, orderedIds),
        inArray(schema.executionPhaseCardTable.childTaskId, orderedIds),
      ),
    )
    .limit(1);
  if (run || schedule || phaseCard) {
    throw guestDenied();
  }
}

export async function fullCreateRelation(
  link: ResolvedShareLink,
  sourceTaskId: string,
  targetTaskId: string,
  relationType: string,
) {
  const project = await getFullLinkProject(link.resourceId);
  if (!RELATION_TYPES.has(relationType)) {
    throw new HTTPException(400, { message: "Invalid relation type" });
  }
  if (sourceTaskId === targetTaskId) {
    throw new HTTPException(400, {
      message: "Cannot create a relation between a task and itself",
    });
  }

  // Both endpoint tasks must be proven inside the linked project and free of
  // agent-control relations — reads and writes fail closed together.
  const sourceTask = await loadProjectTask(sourceTaskId, project.id);
  const targetTask = await loadProjectTask(targetTaskId, project.id);
  if (
    (await isTaskAgentControlled(sourceTask.id)) ||
    (await isTaskAgentControlled(targetTask.id))
  ) {
    throw guestDenied();
  }

  const existing = await db
    .select({ id: schema.taskRelationTable.id })
    .from(schema.taskRelationTable)
    .where(
      and(
        eq(schema.taskRelationTable.relationType, relationType),
        or(
          and(
            eq(schema.taskRelationTable.sourceTaskId, sourceTaskId),
            eq(schema.taskRelationTable.targetTaskId, targetTaskId),
          ),
          and(
            eq(schema.taskRelationTable.sourceTaskId, targetTaskId),
            eq(schema.taskRelationTable.targetTaskId, sourceTaskId),
          ),
        ),
      ),
    )
    .limit(1);
  if (existing.length > 0) {
    throw new HTTPException(409, { message: "This relation already exists" });
  }

  const created = await db.transaction(async (tx) => {
    await lockProjectTaskLanes(tx, [project.id]);
    await lockBindingProjectScope(tx, [project.id]);
    if (relationType === "subtask") {
      await assertNoActiveBindingTreeTouchesTasks(
        tx,
        [project.id],
        [sourceTaskId, targetTaskId],
      );
    }
    await lockOrdinaryProjectTasks(
      tx,
      project.id,
      [sourceTaskId, targetTaskId],
      { projectScopeLocked: true },
    );
    const [existingRelation] = await tx
      .select({ id: schema.taskRelationTable.id })
      .from(schema.taskRelationTable)
      .where(
        and(
          eq(schema.taskRelationTable.relationType, relationType),
          or(
            and(
              eq(schema.taskRelationTable.sourceTaskId, sourceTaskId),
              eq(schema.taskRelationTable.targetTaskId, targetTaskId),
            ),
            and(
              eq(schema.taskRelationTable.sourceTaskId, targetTaskId),
              eq(schema.taskRelationTable.targetTaskId, sourceTaskId),
            ),
          ),
        ),
      )
      .limit(1);
    if (existingRelation) {
      throw new HTTPException(409, { message: "This relation already exists" });
    }

    let position = 0;
    if (relationType === "subtask") {
      const [maxPosition] = await tx
        .select({ value: max(schema.taskRelationTable.position) })
        .from(schema.taskRelationTable)
        .where(
          and(
            eq(schema.taskRelationTable.sourceTaskId, sourceTaskId),
            eq(schema.taskRelationTable.relationType, "subtask"),
          ),
        );
      position = (maxPosition?.value ?? -1) + 1;
    }

    const [relation] = await tx
      .insert(schema.taskRelationTable)
      .values({
        sourceTaskId,
        targetTaskId,
        relationType,
        position,
      })
      .returning();
    if (!relation) {
      throw new HTTPException(500, { message: "Failed to create relation" });
    }
    await audit(tx, link, "task-relation.create");
    return relation;
  });

  await publishEvent("task-relation.created", {
    ...created,
    taskId: sourceTaskId,
    projectId: project.id,
    userId: "",
  });
  await publishEvent("task-relation.refresh", {
    projectId: project.id,
    userId: "",
  });

  return created;
}

export async function fullDeleteRelation(
  link: ResolvedShareLink,
  relationId: string,
) {
  const project = await getFullLinkProject(link.resourceId);
  const [prechecked] = await db
    .select({
      sourceTaskId: schema.taskRelationTable.sourceTaskId,
      targetTaskId: schema.taskRelationTable.targetTaskId,
    })
    .from(schema.taskRelationTable)
    .where(eq(schema.taskRelationTable.id, relationId))
    .limit(1);
  if (!prechecked) throw notFound();
  await loadProjectTask(prechecked.sourceTaskId, project.id);
  await loadProjectTask(prechecked.targetTaskId, project.id);
  if (
    (await isTaskAgentControlled(prechecked.sourceTaskId)) ||
    (await isTaskAgentControlled(prechecked.targetTaskId))
  ) {
    throw guestDenied();
  }

  const deleted = await db.transaction(async (tx) => {
    const [candidate] = await tx
      .select({
        sourceTaskId: schema.taskRelationTable.sourceTaskId,
        targetTaskId: schema.taskRelationTable.targetTaskId,
        relationType: schema.taskRelationTable.relationType,
      })
      .from(schema.taskRelationTable)
      .where(eq(schema.taskRelationTable.id, relationId))
      .limit(1);
    if (!candidate) throw notFound();

    // Lock and revalidate both endpoints in the same transaction as delete.
    await lockProjectTaskLanes(tx, [project.id]);
    await lockBindingProjectScope(tx, [project.id]);
    if (candidate.relationType === "subtask") {
      await assertNoActiveBindingTreeTouchesTasks(
        tx,
        [project.id],
        [candidate.sourceTaskId, candidate.targetTaskId],
      );
    }
    await lockOrdinaryProjectTasks(
      tx,
      project.id,
      [candidate.sourceTaskId, candidate.targetTaskId],
      { projectScopeLocked: true },
    );
    const [relation] = await tx
      .select({
        id: schema.taskRelationTable.id,
        sourceTaskId: schema.taskRelationTable.sourceTaskId,
        targetTaskId: schema.taskRelationTable.targetTaskId,
        relationType: schema.taskRelationTable.relationType,
      })
      .from(schema.taskRelationTable)
      .where(eq(schema.taskRelationTable.id, relationId))
      .for("update")
      .limit(1);
    if (
      !relation ||
      relation.sourceTaskId !== candidate.sourceTaskId ||
      relation.targetTaskId !== candidate.targetTaskId
    ) {
      throw notFound();
    }

    const [row] = await tx
      .delete(schema.taskRelationTable)
      .where(
        and(
          eq(schema.taskRelationTable.id, relation.id),
          eq(schema.taskRelationTable.sourceTaskId, relation.sourceTaskId),
          eq(schema.taskRelationTable.targetTaskId, relation.targetTaskId),
        ),
      )
      .returning();
    if (!row) throw notFound();
    await audit(tx, link, "task-relation.delete");
    return row;
  });

  await publishEvent("task-relation.deleted", {
    projectId: project.id,
    userId: "",
    taskId: deleted.sourceTaskId,
    sourceTaskId: deleted.sourceTaskId,
    targetTaskId: deleted.targetTaskId,
  });
  await publishEvent("task-relation.refresh", {
    projectId: project.id,
    userId: "",
  });

  return { success: true };
}

export async function fullReorderSubtasks(
  link: ResolvedShareLink,
  parentTaskId: string,
  orderedTargetTaskIds: string[],
) {
  const project = await getFullLinkProject(link.resourceId);
  if (new Set(orderedTargetTaskIds).size !== orderedTargetTaskIds.length) {
    throw new HTTPException(400, { message: "Duplicate subtask IDs" });
  }
  const parent = await loadProjectTask(parentTaskId, project.id);
  if (await isTaskAgentControlled(parent.id)) {
    throw guestDenied();
  }
  for (const childId of orderedTargetTaskIds) {
    await loadProjectTask(childId, project.id);
    if (await isTaskAgentControlled(childId)) {
      throw guestDenied();
    }
  }

  await db.transaction(async (tx) => {
    await lockOrdinaryProjectTasks(tx, project.id, [
      parentTaskId,
      ...orderedTargetTaskIds,
    ]);
    const relations = await tx
      .select({
        id: schema.taskRelationTable.id,
        targetTaskId: schema.taskRelationTable.targetTaskId,
      })
      .from(schema.taskRelationTable)
      .where(
        and(
          eq(schema.taskRelationTable.sourceTaskId, parentTaskId),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      )
      .for("update");
    const relationByTaskId = new Map(
      relations.map((relation) => [relation.targetTaskId, relation.id]),
    );
    for (const [index, childId] of orderedTargetTaskIds.entries()) {
      const relationId = relationByTaskId.get(childId);
      if (!relationId) throw notFound();
      const [updated] = await tx
        .update(schema.taskRelationTable)
        .set({ position: index })
        .where(
          and(
            eq(schema.taskRelationTable.id, relationId),
            eq(schema.taskRelationTable.sourceTaskId, parentTaskId),
            eq(schema.taskRelationTable.targetTaskId, childId),
            eq(schema.taskRelationTable.relationType, "subtask"),
          ),
        )
        .returning({ id: schema.taskRelationTable.id });
      if (!updated) throw notFound();
    }
    await audit(tx, link, "task-relation.reorder");
  });

  await publishEvent("task-relation.refresh", {
    projectId: project.id,
    userId: "",
  });
  return { success: true };
}

// ---------------------------------------------------------------------------
// Labels (per-task rows scoped by taskId — verified project-local)
// ---------------------------------------------------------------------------

export async function fullCreateLabel(
  link: ResolvedShareLink,
  taskId: string,
  body: { name: string; color: string },
) {
  const project = await getFullLinkProject(link.resourceId);
  const task = await loadProjectTask(taskId, project.id);
  if (await isTaskAgentControlled(task.id)) {
    throw guestDenied();
  }

  const created = await db.transaction(async (tx) => {
    await lockOrdinaryProjectTasks(tx, project.id, [task.id]);
    const [label] = await tx
      .insert(schema.labelTable)
      .values({
        taskId: task.id,
        workspaceId: project.workspaceId,
        name: body.name,
        color: body.color,
      })
      .onConflictDoNothing({
        target: [schema.labelTable.taskId, schema.labelTable.name],
      })
      .returning();
    if (!label) {
      throw new HTTPException(409, {
        message: "A label with this name already exists on the task",
      });
    }
    await audit(tx, link, "label.create");
    return label;
  });

  await publishEvent("task.label_created", {
    taskId: task.id,
    projectId: project.id,
    labelId: created.id,
    userId: "",
  });
  return created;
}

export async function fullDeleteLabel(
  link: ResolvedShareLink,
  labelId: string,
) {
  const project = await getFullLinkProject(link.resourceId);
  const [label] = await db
    .select({ id: schema.labelTable.id, taskId: schema.labelTable.taskId })
    .from(schema.labelTable)
    .where(eq(schema.labelTable.id, labelId))
    .limit(1);
  if (!label?.taskId) {
    throw notFound();
  }
  const task = await loadProjectTask(label.taskId, project.id);
  if (await isTaskAgentControlled(task.id)) {
    throw guestDenied();
  }

  const deleted = await db.transaction(async (tx) => {
    await lockOrdinaryProjectTasks(tx, project.id, [task.id]);
    const [lockedLabel] = await tx
      .select({ id: schema.labelTable.id, taskId: schema.labelTable.taskId })
      .from(schema.labelTable)
      .where(eq(schema.labelTable.id, label.id))
      .for("update")
      .limit(1);
    if (!lockedLabel || lockedLabel.taskId !== task.id) throw notFound();
    const [row] = await tx
      .delete(schema.labelTable)
      .where(
        and(
          eq(schema.labelTable.id, lockedLabel.id),
          eq(schema.labelTable.taskId, task.id),
        ),
      )
      .returning({ id: schema.labelTable.id });
    if (!row) throw notFound();
    await audit(tx, link, "label.delete");
    return row;
  });

  await publishEvent("task.label_deleted", {
    taskId: task.id,
    projectId: project.id,
    labelId: deleted.id,
    userId: "",
  });
  return { success: true };
}

// ---------------------------------------------------------------------------
// Guest task detail + relations read (project-scoped expansion)
// ---------------------------------------------------------------------------

export async function fullGetTaskDetail(
  link: ResolvedShareLink,
  taskId: string,
) {
  const project = await getFullLinkProject(link.resourceId);
  const task = await loadProjectTask(taskId, project.id);
  if (await isTaskAgentControlled(task.id)) {
    // Execution-managed tasks are denied as whole objects, not merely
    // redacted, per the owner-approved T1 predicate.
    throw new HTTPException(404, { message: "Not found" });
  }

  const descriptionAllowed = !(await isProjectAgentControlledStrict(
    project.id,
  ));

  const labels = await db
    .select({
      id: schema.labelTable.id,
      name: schema.labelTable.name,
      color: schema.labelTable.color,
    })
    .from(schema.labelTable)
    .where(eq(schema.labelTable.taskId, task.id));

  // Relations only expand when BOTH endpoints live in the linked project.
  const relationRows = await db
    .select({
      id: schema.taskRelationTable.id,
      sourceTaskId: schema.taskRelationTable.sourceTaskId,
      targetTaskId: schema.taskRelationTable.targetTaskId,
      relationType: schema.taskRelationTable.relationType,
      position: schema.taskRelationTable.position,
    })
    .from(schema.taskRelationTable)
    .where(
      or(
        eq(schema.taskRelationTable.sourceTaskId, task.id),
        eq(schema.taskRelationTable.targetTaskId, task.id),
      ),
    );
  const endpointIds = [
    ...new Set(
      relationRows.flatMap((relation) => [
        relation.sourceTaskId,
        relation.targetTaskId,
      ]),
    ),
  ];
  const endpointTasks = endpointIds.length
    ? await db
        .select({
          id: schema.taskTable.id,
          title: schema.taskTable.title,
          status: schema.taskTable.status,
          priority: schema.taskTable.priority,
          number: schema.taskTable.number,
          projectId: schema.taskTable.projectId,
          position: schema.taskTable.position,
          userId: schema.taskTable.userId,
          assigneeName: schema.userTable.name,
        })
        .from(schema.taskTable)
        .leftJoin(
          schema.userTable,
          eq(schema.taskTable.userId, schema.userTable.id),
        )
        .where(
          and(
            inArray(schema.taskTable.id, endpointIds),
            eq(schema.taskTable.projectId, project.id),
          ),
        )
    : [];
  const endpointsByProject = new Map(
    endpointTasks.map((endpoint) => [endpoint.id, endpoint]),
  );
  const relations = relationRows
    .map((relation) => ({
      id: relation.id,
      sourceTaskId: relation.sourceTaskId,
      targetTaskId: relation.targetTaskId,
      relationType: relation.relationType,
      position: relation.position,
      sourceTask: endpointsByProject.get(relation.sourceTaskId) ?? null,
      targetTask: endpointsByProject.get(relation.targetTaskId) ?? null,
    }))
    // Cross-project endpoints are never expanded for the guest.
    .filter((relation) => relation.sourceTask && relation.targetTask);

  // Only comments belong in this DTO. In a project with a manifest, also
  // exclude bot/system comments: they can contain execution narrative. Human
  // member comments and link-attributed comments remain visible on ordinary
  // tasks so a successful guest post survives refetch.
  const activityScope = descriptionAllowed
    ? and(
        eq(schema.activityTable.taskId, task.id),
        eq(schema.activityTable.type, "comment"),
        // SPEC-2026-12-02-kaneo-agent-hidden-context-items: hidden comments
        // never enter a bearer projection (parent task is already checked
        // visible by loadProjectTask).
        eq(schema.activityTable.agentHidden, false),
      )
    : and(
        eq(schema.activityTable.taskId, task.id),
        eq(schema.activityTable.type, "comment"),
        or(
          isNotNull(schema.activityTable.userId),
          eq(schema.activityTable.externalSource, "share-link"),
        ),
        eq(schema.activityTable.agentHidden, false),
      );
  const activities = await db
    .select({
      id: schema.activityTable.id,
      type: schema.activityTable.type,
      content: schema.activityTable.content,
      createdAt: schema.activityTable.createdAt,
      userId: schema.activityTable.userId,
      userName: schema.userTable.name,
      userImage: schema.userTable.image,
      externalUserName: schema.activityTable.externalUserName,
      externalSource: schema.activityTable.externalSource,
    })
    .from(schema.activityTable)
    .leftJoin(
      schema.userTable,
      eq(schema.activityTable.userId, schema.userTable.id),
    )
    .where(activityScope)
    .orderBy(asc(schema.activityTable.createdAt));

  const actorName = (row: {
    userId: string | null;
    userName: string | null;
    externalUserName: string | null;
    externalSource: string | null;
  }) =>
    row.externalSource === "share-link"
      ? (row.externalUserName ?? GUEST_ACTOR_LABEL)
      : (row.userName ?? "Member");

  return {
    // Explicit field list: never leak executionState/taskRevision or other
    // internal columns through the capability detail payload.
    id: task.id,
    projectId: task.projectId,
    number: task.number,
    title: task.title,
    description: descriptionAllowed ? task.description : null,
    status: task.status,
    priority: task.priority,
    startDate: task.startDate,
    dueDate: task.dueDate,
    position: task.position,
    createdAt: task.createdAt,
    assigneeId: task.userId,
    labels,
    relations,
    comments: activities
      .filter((activity) => activity.type === "comment")
      .map((activity) => ({
        id: activity.id,
        content: activity.content,
        createdAt: activity.createdAt,
        authorName: actorName(activity),
        authorImage:
          activity.externalSource === "share-link" ? null : activity.userImage,
        isGuest: activity.externalSource === "share-link",
      })),
  };
}

// ---------------------------------------------------------------------------
// Capability uploads (ticket + finalize with caps, MIME, actual-object checks)
// ---------------------------------------------------------------------------

const FULL_LINK_MAX_BYTES_PER_FILE = 10 * 1024 * 1024;
const FULL_LINK_MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const FULL_LINK_MAX_FILES_PER_RESOURCE = 20;

type UploadOwnerType = "task_description" | "task_comment" | "document";

type UploadOwnerSurface = {
  workspaceId: string;
  projectId: string;
  taskId: string | null;
  documentId: string | null;
  ownerType: UploadOwnerType;
  ownerId: string;
  surface: string;
};

async function lockUploadResource(tx: Tx, owner: UploadOwnerSurface) {
  if (owner.taskId) {
    const [task] = await tx
      .select({
        id: schema.taskTable.id,
        projectId: schema.taskTable.projectId,
      })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, owner.taskId))
      .for("update");
    if (!task || task.projectId !== owner.projectId) throw notFound();
    return;
  }
  if (owner.documentId) {
    const [document] = await tx
      .select({
        id: schema.documentTable.id,
        projectId: schema.documentTable.projectId,
        archivedAt: schema.documentTable.archivedAt,
      })
      .from(schema.documentTable)
      .where(eq(schema.documentTable.id, owner.documentId))
      .for("update");
    if (
      !document ||
      document.projectId !== owner.projectId ||
      document.archivedAt !== null
    ) {
      throw notFound();
    }
    return;
  }
  throw notFound();
}

async function resolveGuestUploadOwner(
  ownerType: UploadOwnerType,
  ownerId: string,
  executor: typeof db | Tx = db,
): Promise<UploadOwnerSurface> {
  if (ownerType === "task_description" || ownerType === "task_comment") {
    const [task] = await executor
      .select({
        id: schema.taskTable.id,
        projectId: schema.taskTable.projectId,
        workspaceId: schema.projectTable.workspaceId,
      })
      .from(schema.taskTable)
      .innerJoin(
        schema.projectTable,
        eq(schema.taskTable.projectId, schema.projectTable.id),
      )
      .where(eq(schema.taskTable.id, ownerId))
      .limit(1);
    if (!task) {
      throw notFound();
    }
    return {
      workspaceId: task.workspaceId,
      projectId: task.projectId,
      taskId: task.id,
      documentId: null,
      ownerType,
      ownerId,
      surface: ownerType === "task_comment" ? "comment" : "description",
    };
  }

  const [document] = await executor
    .select({
      id: schema.documentTable.id,
      projectId: schema.documentTable.projectId,
      archivedAt: schema.documentTable.archivedAt,
      workspaceId: schema.projectTable.workspaceId,
    })
    .from(schema.documentTable)
    .innerJoin(
      schema.projectTable,
      eq(schema.documentTable.projectId, schema.projectTable.id),
    )
    .where(eq(schema.documentTable.id, ownerId))
    .limit(1);
  if (!document || document.archivedAt !== null) {
    throw notFound();
  }
  return {
    workspaceId: document.workspaceId,
    projectId: document.projectId,
    taskId: null,
    documentId: document.id,
    ownerType,
    ownerId,
    surface: "document",
  };
}

function assertUploadOwnerInLink(
  owner: UploadOwnerSurface,
  link: ResolvedShareLink,
) {
  if (owner.projectId !== link.resourceId) {
    throw notFound();
  }
}

async function assertGuestUploadTargetAllowed(owner: UploadOwnerSurface) {
  if (owner.taskId) {
    if (await isTaskAgentControlled(owner.taskId)) {
      throw guestDenied();
    }
    // Project-wide manifest hides/makes descriptions immutable. Comments on
    // ordinary tasks remain their own surface; task description uploads do not.
    if (
      owner.ownerType === "task_description" &&
      (await isProjectAgentControlledStrict(owner.projectId))
    ) {
      throw guestDenied();
    }
  }
}

async function assertGuestUploadTargetAllowedInTransaction(
  tx: Tx,
  owner: UploadOwnerSurface,
) {
  if (owner.ownerType === "task_description") {
    await lockProjectForDescription(tx, owner.projectId);
  }
  if (owner.taskId) {
    await lockOrdinaryProjectTasks(tx, owner.projectId, [owner.taskId]);
    return;
  }
  // Document uploads must take the project lock before the document row so
  // project deletion cannot hold a link lock while waiting on that document.
  await lockBindingProjectScope(tx, [owner.projectId]);
  await lockUploadResource(tx, owner);
}

async function cleanupUnfinalizedFullShareUpload(
  link: ResolvedShareLink,
  owner: UploadOwnerSurface,
  objectKey: string,
  destKey?: string,
) {
  let shouldDelete = false;
  try {
    shouldDelete = await db.transaction(async (tx) => {
      // Match the success path: owner/project serialization before link row.
      await assertGuestUploadTargetAllowedInTransaction(tx, owner);
      const currentLink = await lockCurrentShareLinkForWrite(tx, link, "full");
      const freshOwner = await resolveGuestUploadOwner(
        owner.ownerType,
        owner.ownerId,
        tx,
      );
      assertUploadOwnerInLink(freshOwner, currentLink);
      if (
        !assertContentAssetKeyMatchesContext(objectKey, {
          workspaceId: freshOwner.workspaceId,
          ownerType: freshOwner.ownerType,
          ownerId: freshOwner.ownerId,
        })
      ) {
        return false;
      }
      return markShareUploadCleanupPending(tx, objectKey);
    });
  } catch {
    // Revoked links, moved/controlled owners and database failures fail closed.
  }
  if (shouldDelete) {
    if (owner.ownerType === "document") {
      // F4: the fence is committed, but the physical delete is deferred to
      // the lifecycle sweeper (ticket expiry + grace) so a replayed PUT in
      // the window cannot resurrect an orphaned staged object.
      await recordUploadCleanupIntents([
        {
          objectKey,
          ownerType: owner.ownerType,
          ownerId: owner.ownerId,
          workspaceId: owner.workspaceId,
          kind: "temporary",
        },
      ]).catch(() => {});
    } else {
      void deleteS3Object(objectKey).catch(() => {
        console.error("Failed to delete staged full-share upload object");
      });
    }
  }
  // SPEC-2026-12-06 T4: the immutable candidate key never matches a ticket
  // context, so fence + delete it directly (durable intent remains for the
  // sweeper if this process dies first).
  if (destKey) {
    await fenceObjectKeysForCleanup([destKey]).catch(() => {});
    void deleteS3Object(destKey).catch(() => {
      console.error("Failed to delete staged full-share finalized object");
    });
  }
}

function resourceAssetWhere(owner: UploadOwnerSurface) {
  if (owner.taskId) {
    return and(
      eq(schema.assetTable.taskId, owner.taskId),
      inArray(schema.assetTable.surface, ["description", "comment"]),
    );
  }
  return eq(schema.assetTable.documentId, owner.documentId ?? "");
}

export async function fullCreateUploadTicket(
  link: ResolvedShareLink,
  input: {
    ownerType: UploadOwnerType;
    ownerId: string;
    filename: string;
    contentType: string;
    size: number;
  },
) {
  await getFullLinkProject(link.resourceId);
  const owner = await resolveGuestUploadOwner(input.ownerType, input.ownerId);
  assertUploadOwnerInLink(owner, link);
  await assertGuestUploadTargetAllowed(owner);

  try {
    validateFullLinkUploadInput(input.contentType, input.size);
  } catch (error) {
    throw new HTTPException(400, {
      message: error instanceof Error ? error.message : "Invalid upload",
    });
  }
  if (input.size > FULL_LINK_MAX_BYTES_PER_FILE) {
    throw new HTTPException(400, {
      message: "Upload exceeds the 10MB per-file share-link limit.",
    });
  }

  const [usage, resourceCount] = await Promise.all([
    getFullLinkUploadUsage({ shareLinkId: link.id }),
    countResourceAssets(resourceAssetWhere(owner)),
  ]);
  if (usage.totalSize + input.size > FULL_LINK_MAX_TOTAL_BYTES) {
    throw new HTTPException(400, {
      message: "Share-link upload quota exceeded (100MB total).",
    });
  }
  if (resourceCount >= FULL_LINK_MAX_FILES_PER_RESOURCE) {
    throw new HTTPException(400, {
      message: "This resource already has the maximum number of files.",
    });
  }

  const upload = await createContentAssetUploadUrl({
    workspaceId: owner.workspaceId,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    filename: input.filename,
    contentType: input.contentType,
  });
  await recordUploadTicketIntent({
    objectKey: upload.key,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    workspaceId: owner.workspaceId,
    expectedSize: input.size,
  });
  await appendShareActionAudit(link, "asset.upload-ticket");
  return upload;
}

export async function fullFinalizeUpload(
  link: ResolvedShareLink,
  input: {
    ownerType: UploadOwnerType;
    ownerId: string;
    key: string;
    filename: string;
    contentType: string;
    size: number;
  },
) {
  await getFullLinkProject(link.resourceId);
  const owner = await resolveGuestUploadOwner(input.ownerType, input.ownerId);
  assertUploadOwnerInLink(owner, link);

  const normalizedKey = input.key.trim();
  let finalizedKey: string | undefined;
  // Key must belong to exactly this owner surface — including configured S3
  // key prefixes — no cross-resource writes.
  if (
    !assertContentAssetKeyMatchesContext(normalizedKey, {
      workspaceId: owner.workspaceId,
      ownerType: owner.ownerType,
      ownerId: owner.ownerId,
    })
  ) {
    throw new HTTPException(400, {
      message: "Upload key does not match the content resource.",
    });
  }

  // Refuse existing objects before HEAD/cleanup: a forged finalize must not
  // rebind a live asset or delete its storage object as "staged cleanup".
  const [existing] = await db
    .select({ id: schema.assetTable.id })
    .from(schema.assetTable)
    .where(
      or(
        eq(schema.assetTable.objectKey, normalizedKey),
        eq(schema.assetTable.sourceObjectKey, normalizedKey),
      ),
    )
    .limit(1);
  if (existing) {
    throw new HTTPException(409, {
      message: "This upload key has already been finalized.",
    });
  }

  try {
    validateFullLinkUploadInput(input.contentType, input.size);
  } catch (error) {
    await cleanupUnfinalizedFullShareUpload(
      link,
      owner,
      normalizedKey,
      finalizedKey,
    );
    throw new HTTPException(400, {
      message: error instanceof Error ? error.message : "Invalid upload",
    });
  }
  if (input.size > FULL_LINK_MAX_BYTES_PER_FILE) {
    await cleanupUnfinalizedFullShareUpload(
      link,
      owner,
      normalizedKey,
      finalizedKey,
    );
    throw new HTTPException(400, {
      message: "Upload exceeds the 10MB per-file share-link limit.",
    });
  }
  try {
    await assertGuestUploadTargetAllowed(owner);
  } catch (error) {
    await cleanupUnfinalizedFullShareUpload(
      link,
      owner,
      normalizedKey,
      finalizedKey,
    );
    throw error;
  }

  // Verify the ACTUAL staged object before trusting declared metadata.
  let actual: Awaited<ReturnType<typeof getPrivateObjectMeta>>;
  try {
    actual = await getPrivateObjectMeta(normalizedKey);
  } catch {
    throw new HTTPException(404, {
      message: "Staged upload not found. Upload the file first.",
    });
  }
  const actualLength = actual.contentLength ?? 0;
  const actualType =
    (actual.contentType ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (actualLength <= 0 || actualLength !== input.size) {
    await cleanupUnfinalizedFullShareUpload(
      link,
      owner,
      normalizedKey,
      finalizedKey,
    );
    throw new HTTPException(400, {
      message: "Uploaded file size does not match the finalized metadata.",
    });
  }
  if (actualType !== input.contentType.toLowerCase().split(";")[0]?.trim()) {
    await cleanupUnfinalizedFullShareUpload(
      link,
      owner,
      normalizedKey,
      finalizedKey,
    );
    throw new HTTPException(400, {
      message: "Uploaded file type does not match the finalized metadata.",
    });
  }
  if (actualLength > FULL_LINK_MAX_BYTES_PER_FILE) {
    await cleanupUnfinalizedFullShareUpload(
      link,
      owner,
      normalizedKey,
      finalizedKey,
    );
    throw new HTTPException(400, {
      message: "Upload exceeds the 10MB per-file share-link limit.",
    });
  }

  // SPEC-2026-12-06 T4: document assets finalize to an immutable key via
  // conditional copy of the HEAD-observed ETag; task owners keep the
  // legacy direct publish. Destination metadata (and image signature
  // below) is validated from the destination bytes, never the temp key.
  if (owner.ownerType === "document") {
    if (!actual.etag) {
      await cleanupUnfinalizedFullShareUpload(
        link,
        owner,
        normalizedKey,
        finalizedKey,
      );
      throw new HTTPException(503, {
        message: "Could not verify the uploaded file. Try uploading it again.",
      });
    }
    const ticketIntent = await getUploadCleanupIntent(normalizedKey);
    if (
      ticketIntent?.expiresAt &&
      ticketIntent.expiresAt.getTime() < Date.now()
    ) {
      await cleanupUnfinalizedFullShareUpload(
        link,
        owner,
        normalizedKey,
        finalizedKey,
      );
      throw new HTTPException(409, {
        message: "Upload ticket has expired. Request a new upload.",
      });
    }
    if (
      ticketIntent?.expectedSize != null &&
      ticketIntent.expectedSize !== actualLength
    ) {
      await cleanupUnfinalizedFullShareUpload(
        link,
        owner,
        normalizedKey,
        finalizedKey,
      );
      throw new HTTPException(400, {
        message: "Uploaded file size does not match the upload ticket.",
      });
    }
    finalizedKey = buildFinalizedContentObjectKey({
      workspaceId: owner.workspaceId,
      ownerType: owner.ownerType,
      ownerId: owner.ownerId,
      filename: input.filename,
      contentType: actualType,
    });
    await recordUploadCleanupIntents([
      {
        objectKey: normalizedKey,
        ownerType: owner.ownerType,
        ownerId: owner.ownerId,
        workspaceId: owner.workspaceId,
        kind: "temporary",
      },
      {
        objectKey: finalizedKey,
        ownerType: owner.ownerType,
        ownerId: owner.ownerId,
        workspaceId: owner.workspaceId,
        kind: "candidate",
      },
    ]);
    try {
      await copyPrivateObjectConditional(
        normalizedKey,
        finalizedKey,
        actual.etag,
      );
    } catch {
      await cleanupUnfinalizedFullShareUpload(
        link,
        owner,
        normalizedKey,
        finalizedKey,
      );
      throw new HTTPException(502, {
        message:
          "Could not finalize the uploaded file. Try uploading it again.",
      });
    }
    let destMeta: Awaited<ReturnType<typeof getPrivateObjectMeta>>;
    try {
      destMeta = await getPrivateObjectMeta(finalizedKey);
    } catch {
      await cleanupUnfinalizedFullShareUpload(
        link,
        owner,
        normalizedKey,
        finalizedKey,
      );
      throw new HTTPException(503, {
        message: "Could not verify the finalized file. Try uploading it again.",
      });
    }
    const destType =
      (destMeta.contentType ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
    if (
      (destMeta.contentLength ?? 0) !== actualLength ||
      (destType !== "" && destType !== actualType)
    ) {
      await cleanupUnfinalizedFullShareUpload(
        link,
        owner,
        normalizedKey,
        finalizedKey,
      );
      throw new HTTPException(400, {
        message: "Finalized file metadata does not match the upload.",
      });
    }
  }

  if (isImageContentType(actualType)) {
    let prefix: Uint8Array;
    try {
      prefix = await getPrivateObjectPrefix(finalizedKey ?? normalizedKey);
    } catch {
      await cleanupUnfinalizedFullShareUpload(
        link,
        owner,
        normalizedKey,
        finalizedKey,
      );
      throw new HTTPException(503, {
        message: "Could not verify the uploaded image. Try uploading it again.",
      });
    }
    if (!hasValidImageSignature(actualType, prefix)) {
      await cleanupUnfinalizedFullShareUpload(
        link,
        owner,
        normalizedKey,
        finalizedKey,
      );
      throw new HTTPException(400, {
        message: "Uploaded image bytes do not match the declared image type.",
      });
    }
  }

  const [usage, resourceCount] = await Promise.all([
    getFullLinkUploadUsage({ shareLinkId: link.id }),
    countResourceAssets(resourceAssetWhere(owner)),
  ]);
  if (usage.totalSize + actualLength > FULL_LINK_MAX_TOTAL_BYTES) {
    await cleanupUnfinalizedFullShareUpload(
      link,
      owner,
      normalizedKey,
      finalizedKey,
    );
    throw new HTTPException(400, {
      message: "Share-link upload quota exceeded (100MB total).",
    });
  }
  if (resourceCount >= FULL_LINK_MAX_FILES_PER_RESOURCE) {
    await cleanupUnfinalizedFullShareUpload(
      link,
      owner,
      normalizedKey,
      finalizedKey,
    );
    throw new HTTPException(400, {
      message: "This resource already has the maximum number of files.",
    });
  }

  let assetId: string;
  try {
    assetId = await db.transaction(async (tx) => {
      // Lock the target/project scope before the link row. Full-share comment
      // writes take the same scope lock, then their audit FK needs KEY SHARE
      // on this link row; reversing this order creates a deadlock cycle.
      await assertGuestUploadTargetAllowedInTransaction(tx, owner);
      const currentLink = await lockCurrentShareLinkForWrite(tx, link, "full");
      const freshOwner = await resolveGuestUploadOwner(
        input.ownerType,
        input.ownerId,
        tx,
      );
      assertUploadOwnerInLink(freshOwner, currentLink);
      if (
        !assertContentAssetKeyMatchesContext(normalizedKey, {
          workspaceId: freshOwner.workspaceId,
          ownerType: freshOwner.ownerType,
          ownerId: freshOwner.ownerId,
        })
      ) {
        throw new HTTPException(400, {
          message: "Upload key does not match the content resource.",
        });
      }

      const [duplicateKey] = await tx
        .select({ id: schema.assetTable.id })
        .from(schema.assetTable)
        .where(
          or(
            eq(schema.assetTable.objectKey, normalizedKey),
            eq(schema.assetTable.sourceObjectKey, normalizedKey),
          ),
        )
        .limit(1);
      if (duplicateKey) {
        throw new HTTPException(409, {
          message: "This upload key has already been finalized.",
        });
      }
      if (
        (await hasShareUploadCleanupMarker(tx, normalizedKey)) ||
        (finalizedKey && (await hasShareUploadCleanupMarker(tx, finalizedKey)))
      ) {
        throw new HTTPException(409, {
          message: "This upload key is no longer available.",
        });
      }

      const [lockedUsage, lockedResourceCount] = await Promise.all([
        getFullLinkUploadUsage({
          shareLinkId: currentLink.id,
          executor: tx,
        }),
        countResourceAssets(resourceAssetWhere(freshOwner), tx),
      ]);
      if (lockedUsage.totalSize + actualLength > FULL_LINK_MAX_TOTAL_BYTES) {
        throw new HTTPException(400, {
          message: "Share-link upload quota exceeded (100MB total).",
        });
      }
      if (lockedResourceCount >= FULL_LINK_MAX_FILES_PER_RESOURCE) {
        throw new HTTPException(400, {
          message: "This resource already has the maximum number of files.",
        });
      }

      const [row] = await tx
        .insert(schema.assetTable)
        .values({
          workspaceId: freshOwner.workspaceId,
          projectId: freshOwner.projectId,
          taskId: freshOwner.taskId,
          documentId: freshOwner.documentId,
          goalCheckinId: null,
          filename: input.filename,
          mimeType: actualType,
          size: actualLength,
          kind: actualType.startsWith("image/") ? "image" : "attachment",
          surface: freshOwner.surface,
          // Created by the capability, not a user.
          createdBy: null,
          objectKey: finalizedKey ?? normalizedKey,
          sourceObjectKey: finalizedKey ? normalizedKey : null,
          pendingUntil: finalizedKey
            ? new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
            : null,
        })
        .returning({ id: schema.assetTable.id });
      if (!row) {
        throw new HTTPException(500, { message: "Failed to persist asset" });
      }
      await appendShareActionAudit(currentLink, "asset.finalize", tx, row.id);
      return row.id;
    });
  } catch (error) {
    await cleanupUnfinalizedFullShareUpload(
      link,
      owner,
      normalizedKey,
      finalizedKey,
    );
    throw error;
  }

  if (finalizedKey) {
    await markUploadCleanupIntentLive(finalizedKey).catch(() => {});
  }
  void sweepPendingUploadCleanup().catch(() => {});

  await publishEvent("asset.created", {
    taskId: owner.taskId ?? undefined,
    projectId: owner.projectId,
  });

  return {
    id: assetId,
    filename: input.filename,
    mimeType: actualType,
    size: actualLength,
  };
}
