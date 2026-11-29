import { eq, inArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { assertNoActiveBindingTreeTouchesTasks } from "../../agent-session/binding-scope-guard";
import db from "../../database";
import { taskRelationTable, taskTable } from "../../database/schema";
import { publishEvent } from "../../events";
import { assertTaskContentRevision } from "../../task/content-revision";
import { lockBindingProjectScope } from "../../task/lock-binding-project-scope";

async function deleteTaskRelation(
  id: string,
  userId: string,
  expectedParentContentRevision?: number,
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
