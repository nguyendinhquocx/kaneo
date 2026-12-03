import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { activityTable, taskTable } from "../../database/schema";
import { publishEvent } from "../../events";
import { deleteOrphanedAssets } from "../../storage/cleanup-assets";
import { stripReservedActorFromEventData } from "../../agent-session/agent-actor-projection";
import { markQueuedCommentDeliveriesStaleWith } from "../../agent-session/delivery-service";
import { lockBindingProjectScope } from "../../task/lock-binding-project-scope";
import { markOwnerMutationReceiptsDeletedWith } from "../../task/owner-mutation-receipt";

async function deleteComment(userId: string, id: string) {
  const [existing] = await db
    .select({
      id: activityTable.id,
      taskId: activityTable.taskId,
    })
    .from(activityTable)
    .where(
      and(
        eq(activityTable.id, id),
        eq(activityTable.userId, userId),
        eq(activityTable.type, "comment"),
      ),
    )
    .limit(1);

  if (!existing) {
    throw new HTTPException(404, {
      message: "Comment not found or you are not the author",
    });
  }

  const [taskSnapshot] = await db
    .select({ projectId: taskTable.projectId })
    .from(taskTable)
    .where(eq(taskTable.id, existing.taskId))
    .limit(1);
  if (!taskSnapshot)
    throw new HTTPException(404, { message: "Task not found" });

  // A deleted comment must invalidate queued Send-to-Pi receipts in the
  // same transaction, or a claim could still pin the just-deleted content.
  const deletedComment = await db.transaction(async (tx) => {
    // Match claim/update ordering: project scope -> task -> activity -> delivery.
    await lockBindingProjectScope(tx, [taskSnapshot.projectId]);
    const [lockedTask] = await tx
      .select({ projectId: taskTable.projectId })
      .from(taskTable)
      .where(eq(taskTable.id, existing.taskId))
      .for("update")
      .limit(1);
    if (!lockedTask || lockedTask.projectId !== taskSnapshot.projectId) {
      throw new HTTPException(409, {
        message: "Task changed; refresh and retry",
      });
    }
    const [row] = await tx
      .delete(activityTable)
      .where(
        and(
          eq(activityTable.id, id),
          eq(activityTable.userId, userId),
          eq(activityTable.type, "comment"),
        ),
      )
      .returning();
    if (!row) return null;
    await markQueuedCommentDeliveriesStaleWith(tx, row.id);
    await markOwnerMutationReceiptsDeletedWith(tx, [], [row.id]);
    return row;
  });

  if (!deletedComment) {
    throw new HTTPException(404, {
      message: "Comment not found or you are not the author",
    });
  }

  // Deletion invalidates queued deliveries; a claimed attempt remains
  // truthful and is reconciled by its lease/ack state machine.

  const [task] = await db
    .select({ projectId: taskTable.projectId })
    .from(taskTable)
    .where(eq(taskTable.id, deletedComment.taskId))
    .limit(1);

  if (task) {
    if (deletedComment.agentHidden) {
      await publishEvent("comment.hidden_deleted", {
        id: deletedComment.id,
        taskId: deletedComment.taskId,
        type: deletedComment.type,
        projectId: task.projectId,
        userId,
      });
    } else {
      await publishEvent("comment.deleted", {
        ...deletedComment,
        projectId: task.projectId,
        userId,
      });
    }
  }

  deleteOrphanedAssets(deletedComment.content, null, {
    taskId: deletedComment.taskId,
  }).catch(() => {});

  return { ...deletedComment, eventData: stripReservedActorFromEventData(deletedComment.eventData) };
}

export default deleteComment;
