import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { assertNoActiveBindingTreeTouchesTasks } from "../../agent-session/binding-scope-guard";
import db from "../../database";
import {
  activityTable,
  assetTable,
  executionScheduleTable,
  projectTable,
  shareLinkTable,
  taskRelationTable,
  taskRunTable,
  taskTable,
} from "../../database/schema";
import { publishEvent } from "../../events";
import { assertBulkTaskIdsGuard } from "../../execution/phase-progress";
import { deleteS3Keys } from "../../storage/cleanup-assets";
import { assertUserWorkspacePermission } from "../../utils/require-workspace-permission";
import { validateWorkspaceAccess } from "../../utils/validate-workspace-access";
import {
  agentHiddenNotFound,
  getEffectivelyHiddenTaskIdsInProject,
  isTaskEffectivelyAgentHidden,
} from "../agent-hidden-visibility";
import { lockProjectTaskLanes } from "../lock-project-task-lanes";
import { markOwnerMutationReceiptsDeletedWith } from "../owner-mutation-receipt";
import getTask from "./get-task";

const unsafeSubtaskTreeMessage =
  "Cannot delete this task tree because a child is shared, belongs to another project, or has an invalid subtask relation";
const executionManagedTreeMessage =
  "Cannot delete child tasks that have execution runs or schedules";

async function discoverDeletionTaskRows(rootTaskId: string) {
  const visited = new Set<string>([rootTaskId]);
  let frontier = [rootTaskId];
  for (let depth = 0; frontier.length > 0 && depth < 256; depth += 1) {
    const relations = await db
      .select({ targetTaskId: taskRelationTable.targetTaskId })
      .from(taskRelationTable)
      .where(
        and(
          inArray(taskRelationTable.sourceTaskId, frontier),
          eq(taskRelationTable.relationType, "subtask"),
        ),
      );
    frontier = [];
    for (const relation of relations) {
      if (!visited.has(relation.targetTaskId)) {
        visited.add(relation.targetTaskId);
        frontier.push(relation.targetTaskId);
      }
    }
  }
  return db
    .select({ id: taskTable.id, projectId: taskTable.projectId })
    .from(taskTable)
    .where(inArray(taskTable.id, [...visited]));
}

async function deleteTask(
  taskId: string,
  currentUserId: string,
  actorIsAgent = false,
  apiKeyId?: string,
) {
  // SPEC-2026-12-02-kaneo-agent-hidden-context-items: an effectively hidden
  // target is a plain generic 404 for agent audiences.
  if (actorIsAgent && (await isTaskEffectivelyAgentHidden(taskId))) {
    throw agentHiddenNotFound();
  }
  // Keep the API response shape stable; the transaction below rechecks and
  // locks the row before deleting anything.
  const task = await getTask(taskId);
  const discoveredTaskRows = await discoverDeletionTaskRows(taskId);
  const discoveredTaskIds = [
    ...new Set([taskId, ...discoveredTaskRows.map((row) => row.id)]),
  ].sort();
  const discoveredRootParentIds = [
    ...new Set(
      (
        await db
          .select({ sourceTaskId: taskRelationTable.sourceTaskId })
          .from(taskRelationTable)
          .where(
            and(
              eq(taskRelationTable.targetTaskId, taskId),
              eq(taskRelationTable.relationType, "subtask"),
            ),
          )
      ).map((relation) => relation.sourceTaskId),
    ),
  ].sort();
  const discoveredParentRows = discoveredRootParentIds.length
    ? await db
        .select({ id: taskTable.id, projectId: taskTable.projectId })
        .from(taskTable)
        .where(inArray(taskTable.id, discoveredRootParentIds))
    : [];
  const discoveredTaskLockIds = [
    ...new Set([...discoveredTaskIds, ...discoveredRootParentIds]),
  ].sort();
  const discoveredProjectIds = [
    ...new Set([
      task.projectId,
      ...discoveredTaskRows.map((row) => row.projectId),
      ...discoveredParentRows.map((row) => row.projectId),
    ]),
  ];

  const deletion = await db.transaction(async (tx) => {
    await lockProjectTaskLanes(tx, discoveredProjectIds);
    const lockedTaskById = new Map<
      string,
      Pick<
        typeof taskTable.$inferSelect,
        "id" | "projectId" | "contentRevision"
      >
    >();
    for (const discoveredId of discoveredTaskLockIds) {
      const [lockedTask] = await tx
        .select({
          id: taskTable.id,
          projectId: taskTable.projectId,
          contentRevision: taskTable.contentRevision,
        })
        .from(taskTable)
        .where(eq(taskTable.id, discoveredId))
        .limit(1)
        .for("update");
      if (lockedTask) lockedTaskById.set(lockedTask.id, lockedTask);
    }
    const lockedRoot = lockedTaskById.get(taskId);

    if (!lockedRoot || lockedRoot.projectId !== task.projectId) {
      throw new HTTPException(404, { message: "Task not found" });
    }
    const currentRootParentIds = [
      ...new Set(
        (
          await tx
            .select({ sourceTaskId: taskRelationTable.sourceTaskId })
            .from(taskRelationTable)
            .where(
              and(
                eq(taskRelationTable.targetTaskId, taskId),
                eq(taskRelationTable.relationType, "subtask"),
              ),
            )
            .orderBy(asc(taskRelationTable.id))
            .for("update")
        ).map((relation) => relation.sourceTaskId),
      ),
    ].sort();
    if (
      JSON.stringify(currentRootParentIds) !==
      JSON.stringify(discoveredRootParentIds)
    ) {
      throw new HTTPException(409, {
        message: "Subtask tree changed; refresh and retry deletion",
      });
    }
    for (const parentId of currentRootParentIds) {
      const parent = lockedTaskById.get(parentId);
      if (!parent || parent.projectId !== lockedRoot.projectId) {
        throw new HTTPException(409, { message: unsafeSubtaskTreeMessage });
      }
    }
    const [project] = await tx
      .select({ workspaceId: projectTable.workspaceId })
      .from(projectTable)
      .where(eq(projectTable.id, lockedRoot.projectId))
      .limit(1);
    if (!project) throw new HTTPException(404, { message: "Task not found" });
    await validateWorkspaceAccess(
      currentUserId,
      project.workspaceId,
      apiKeyId,
      tx,
      { task: ["delete"] },
    );
    await assertUserWorkspacePermission(
      currentUserId,
      project.workspaceId,
      { task: ["delete"] },
      tx,
    );

    const taskIds = new Set([lockedRoot.id]);
    // Only walk explicit subtask edges. Related/blocks links never imply
    // ownership and must not cause their target tasks to be deleted.
    let frontier = [lockedRoot.id];
    while (frontier.length > 0) {
      const childRelations = await tx
        .select({
          sourceTaskId: taskRelationTable.sourceTaskId,
          targetTaskId: taskRelationTable.targetTaskId,
          relationType: taskRelationTable.relationType,
        })
        .from(taskRelationTable)
        .where(
          and(
            inArray(taskRelationTable.sourceTaskId, frontier),
            eq(taskRelationTable.relationType, "subtask"),
          ),
        )
        .for("update");

      if (childRelations.some((relation) => relation.targetTaskId === taskId)) {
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

      if (unseenChildIds.some((id) => !discoveredTaskIds.includes(id))) {
        throw new HTTPException(409, {
          message: "Subtask tree changed; refresh and retry deletion",
        });
      }
      const childTasks = unseenChildIds
        .map((id) => lockedTaskById.get(id))
        .filter((child): child is NonNullable<typeof child> => Boolean(child))
        .map((child) => ({
          id: child.id,
          projectId: child.projectId,
          title: "",
        }));

      if (childTasks.length !== unseenChildIds.length) {
        throw new HTTPException(409, {
          message: "Cannot delete a subtask tree with missing tasks",
        });
      }

      for (const child of childTasks) {
        if (child.projectId !== lockedRoot.projectId) {
          throw new HTTPException(409, {
            message: unsafeSubtaskTreeMessage,
          });
        }
        taskIds.add(child.id);
      }
      frontier = childTasks.map((child) => child.id);
    }

    const descendantIds = [...taskIds].filter((id) => id !== lockedRoot.id);
    if (descendantIds.length > 0) {
      const incomingSubtaskRelations = await tx
        .select({
          sourceTaskId: taskRelationTable.sourceTaskId,
          targetTaskId: taskRelationTable.targetTaskId,
        })
        .from(taskRelationTable)
        .where(
          and(
            eq(taskRelationTable.relationType, "subtask"),
            inArray(taskRelationTable.targetTaskId, descendantIds),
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
            message: unsafeSubtaskTreeMessage,
          });
        }
      }
    }

    const deletionIds = [...taskIds].sort();

    // SPEC-2026-12-02-kaneo-agent-hidden-context-items: physical-subtree
    // visibility policy. A fully hidden branch may be deleted by its owner
    // (browser-session human) even inside an active binding; anything else
    // that touches a hidden row stays blocked for agents with a bare
    // generic conflict — no ids, counts, or reasons leak.
    const hiddenIds = await getEffectivelyHiddenTaskIdsInProject(
      lockedRoot.projectId,
      tx,
    );
    const containsHidden = deletionIds.some((id) => hiddenIds.has(id));
    const fullyHidden =
      containsHidden && deletionIds.every((id) => hiddenIds.has(id));
    if (actorIsAgent && containsHidden) {
      if (fullyHidden) throw agentHiddenNotFound();
      throw new HTTPException(409, { message: "subtree_delete_conflict" });
    }
    if (!fullyHidden) {
      await assertNoActiveBindingTreeTouchesTasks(
        tx,
        [lockedRoot.projectId],
        deletionIds,
      );
    }
    await assertBulkTaskIdsGuard(tx, {
      taskIds: deletionIds,
      actorIsAgent,
    });

    // Deleting a task cascades these rows in PostgreSQL. Refuse the whole tree
    // first so a normal card delete cannot erase execution history/schedules.
    const schedules = await tx
      .select({ id: executionScheduleTable.id })
      .from(executionScheduleTable)
      .where(inArray(executionScheduleTable.taskId, deletionIds))
      .orderBy(asc(executionScheduleTable.id))
      .for("update");
    const taskRuns = await tx
      .select({ id: taskRunTable.id })
      .from(taskRunTable)
      .where(inArray(taskRunTable.taskId, deletionIds))
      .orderBy(asc(taskRunTable.id))
      .for("update");
    if (taskRuns.length > 0 || schedules.length > 0) {
      throw new HTTPException(409, {
        message: executionManagedTreeMessage,
      });
    }

    const relations = await tx
      .select()
      .from(taskRelationTable)
      .where(
        or(
          inArray(taskRelationTable.sourceTaskId, deletionIds),
          inArray(taskRelationTable.targetTaskId, deletionIds),
        ),
      )
      .for("update");
    const assetRows = await tx
      .select({ objectKey: assetTable.objectKey })
      .from(assetTable)
      .where(inArray(assetTable.taskId, deletionIds))
      .for("update");
    const commentRows = await tx
      .select({ id: activityTable.id })
      .from(activityTable)
      .where(
        and(
          inArray(activityTable.taskId, deletionIds),
          eq(activityTable.type, "comment"),
        ),
      )
      .for("update");
    // Task-scoped capability links anchored to any deleted card die in the
    // same transaction, after the lock-only prelude has finished.
    await tx
      .update(shareLinkTable)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(shareLinkTable.resourceType, "task"),
          inArray(shareLinkTable.resourceId, deletionIds),
          isNull(shareLinkTable.revokedAt),
        ),
      );
    // SPEC-2026-12-02-kaneo-agent-hidden-context-items: tombstone the
    // idempotency receipts of any created resource in this branch in the
    // SAME transaction — a lost-response retry after a successful delete
    // must answer 410, never recreate the child.
    await markOwnerMutationReceiptsDeletedWith(
      tx,
      deletionIds,
      commentRows.map((comment) => comment.id),
    );

    const relatedTaskIds = [
      ...new Set([
        ...relations.map((relation) => relation.sourceTaskId),
        ...relations.map((relation) => relation.targetTaskId),
      ]),
    ];
    const relatedTasks =
      relatedTaskIds.length > 0
        ? await tx
            .select({ id: taskTable.id, projectId: taskTable.projectId })
            .from(taskTable)
            .where(inArray(taskTable.id, relatedTaskIds))
        : [];
    const projectIdByTaskId = new Map(
      relatedTasks.map((relatedTask) => [
        relatedTask.id,
        relatedTask.projectId,
      ]),
    );

    const survivingParentIds = discoveredRootParentIds.filter(
      (parentId) => !taskIds.has(parentId),
    );
    for (const parentId of survivingParentIds) {
      const parent = lockedTaskById.get(parentId);
      if (!parent)
        throw new HTTPException(409, { message: unsafeSubtaskTreeMessage });
      const [bumpedParent] = await tx
        .update(taskTable)
        .set({ contentRevision: parent.contentRevision + 1 })
        .where(
          and(
            eq(taskTable.id, parent.id),
            eq(taskTable.projectId, parent.projectId),
            eq(taskTable.contentRevision, parent.contentRevision),
          ),
        )
        .returning({ id: taskTable.id });
      if (!bumpedParent) {
        throw new HTTPException(409, {
          message: "Subtask parent changed; refresh and retry deletion",
        });
      }
    }

    const deletedTasks = await tx
      .delete(taskTable)
      .where(inArray(taskTable.id, deletionIds))
      .returning({
        id: taskTable.id,
        projectId: taskTable.projectId,
        title: taskTable.title,
      });

    if (!deletedTasks.some((deletedTask) => deletedTask.id === lockedRoot.id)) {
      throw new HTTPException(404, { message: "Task not found" });
    }

    return {
      deletedTasks,
      relations,
      assetKeys: assetRows.map((asset) => asset.objectKey),
      projectIdByTaskId,
    };
  });

  for (const deletedTask of deletion.deletedTasks) {
    await publishEvent("task.deleted", {
      taskId: deletedTask.id,
      projectId: deletedTask.projectId,
      userId: currentUserId,
      title: deletedTask.title,
    });
  }

  for (const relation of deletion.relations) {
    await publishEvent("task-relation.deleted", {
      projectId:
        deletion.projectIdByTaskId.get(relation.sourceTaskId) ?? task.projectId,
      userId: currentUserId,
      taskId: relation.sourceTaskId,
      sourceTaskId: relation.sourceTaskId,
      targetTaskId: relation.targetTaskId,
    });
  }

  // Fire-and-forget S3 cleanup only after the complete DB cascade commits.
  if (deletion.assetKeys.length > 0) {
    deleteS3Keys(deletion.assetKeys).catch(() => {});
  }

  return task;
}

export default deleteTask;
