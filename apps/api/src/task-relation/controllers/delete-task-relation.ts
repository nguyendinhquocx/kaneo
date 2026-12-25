import { eq, inArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { assertNoActiveBindingTreeTouchesTasks } from "../../agent-session/binding-scope-guard";
import db from "../../database";
import { taskRelationTable, taskTable } from "../../database/schema";
import { publishEvent } from "../../events";
import {
  agentHiddenNotFound,
  isTaskEffectivelyAgentHidden,
} from "../../task/agent-hidden-visibility";
import { assertTaskContentRevision } from "../../task/content-revision";
import { lockBindingProjectScope } from "../../task/lock-binding-project-scope";
import { lockProjectTaskLanes } from "../../task/lock-project-task-lanes";

async function deleteTaskRelation(
  id: string,
  userId: string,
  expectedParentContentRevision?: number,
  actorIsAgent = false,
) {
  const [rel] = await db
    .select({
      sourceTaskId: taskRelationTable.sourceTaskId,
      targetTaskId: taskRelationTable.targetTaskId,
      relationType: taskRelationTable.relationType,
    })
    .from(taskRelationTable)
    .where(eq(taskRelationTable.id, id))
    .limit(1);

  if (!rel) {
    throw new HTTPException(404, {
      message: "Task relation not found",
    });
  }

  // SPEC-2026-12-02-kaneo-agent-hidden-context-items: no route may detach
  // an effectively hidden task from its branch — detaching would silently
  // unhide inherited-hidden descendants. A dedicated unhide feature can
  // revisit this; v1 fails closed: agents get a plain 404 (they must not
  // learn the relation exists), humans get a generic conflict.
  if (rel.relationType === "subtask") {
    const relationTouchesHidden =
      (await isTaskEffectivelyAgentHidden(rel.sourceTaskId)) ||
      (await isTaskEffectivelyAgentHidden(rel.targetTaskId));
    if (relationTouchesHidden) {
      if (actorIsAgent) throw agentHiddenNotFound();
      throw new HTTPException(409, { message: "subtree_delete_conflict" });
    }
  }

  const endpointSnapshots = await db
    .select({ id: taskTable.id, projectId: taskTable.projectId })
    .from(taskTable)
    .where(inArray(taskTable.id, [rel.sourceTaskId, rel.targetTaskId]));
  const task = endpointSnapshots.find((item) => item.id === rel.sourceTaskId);
  const targetTask = endpointSnapshots.find(
    (item) => item.id === rel.targetTaskId,
  );

  const [relation] = await db.transaction(async (tx) => {
    if (rel.relationType === "subtask") {
      if (!task || !targetTask) {
        throw new HTTPException(404, { message: "Task not found" });
      }
      const projectIds = [task.projectId, targetTask.projectId];
      await lockProjectTaskLanes(tx, projectIds);
      await lockBindingProjectScope(tx, projectIds);
      const lockedTasks = new Map<string, typeof taskTable.$inferSelect>();
      for (const taskId of [rel.sourceTaskId, rel.targetTaskId].sort()) {
        const [locked] = await tx
          .select()
          .from(taskTable)
          .where(eq(taskTable.id, taskId))
          .for("update")
          .limit(1);
        const snapshot = taskId === rel.sourceTaskId ? task : targetTask;
        if (!locked || locked.projectId !== snapshot.projectId) {
          throw new HTTPException(409, {
            message: "Task project changed; reload before deleting relation",
          });
        }
        lockedTasks.set(taskId, locked);
      }
      await assertNoActiveBindingTreeTouchesTasks(tx, projectIds, [
        rel.sourceTaskId,
        rel.targetTaskId,
      ]);
      // Removing a subtask edge changes the parent's subtask structure:
      // CAS + bump in the same transaction as the delete.
      if (expectedParentContentRevision === undefined) {
        throw new HTTPException(400, {
          message:
            "expectedParentContentRevision is required for subtask relations",
        });
      }
      const lockedParent = lockedTasks.get(rel.sourceTaskId);
      if (!lockedParent) {
        throw new HTTPException(404, { message: "Task not found" });
      }
      await assertTaskContentRevision(
        tx,
        rel.sourceTaskId,
        expectedParentContentRevision,
      );
      const [deleted] = await tx
        .delete(taskRelationTable)
        .where(eq(taskRelationTable.id, id))
        .returning();
      if (!deleted) {
        throw new HTTPException(404, {
          message: "Task relation not found",
        });
      }
      await tx
        .update(taskTable)
        .set({ contentRevision: lockedParent.contentRevision + 1 })
        .where(eq(taskTable.id, rel.sourceTaskId));
      return [deleted];
    }

    return tx
      .delete(taskRelationTable)
      .where(eq(taskRelationTable.id, id))
      .returning();
  });

  if (!relation) {
    throw new HTTPException(404, {
      message: "Task relation not found",
    });
  }

  if (task) {
    await publishEvent("task-relation.deleted", {
      ...relation,
      taskId: rel.sourceTaskId,
      sourceTaskId: rel.sourceTaskId,
      targetTaskId: rel.targetTaskId,
      projectId: task.projectId,
      userId,
    });
  }

  return relation;
}

export default deleteTaskRelation;
