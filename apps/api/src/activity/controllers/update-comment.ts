import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import {
  type AgentActorViewer,
  projectAgentActorsForViewer,
  stripReservedActorFromEventData,
} from "../../agent-session/agent-actor-projection";
import { markQueuedCommentDeliveriesStaleWith } from "../../agent-session/delivery-service";
import db from "../../database";
import { activityTable, taskTable } from "../../database/schema";
import { publishEvent } from "../../events";
import {
  assertContentAssetReferencesAvailable,
  deleteOrphanedAssets,
} from "../../storage/cleanup-assets";
import { lockBindingProjectScope } from "../../task/lock-binding-project-scope";

async function updateComment(
  userId: string,
  id: string,
  content: string,
  // SPEC-2026-11-30 §4.4: the updated-comment response carries the typed
  // actor projection for THIS viewer (never raw eventData.agentActor), so
  // the caller's API-key workspace restrictions gate the projection.
  viewer?: { apiKey?: AgentActorViewer["apiKey"] },
) {
  const [existing] = await db
    .select({ taskId: activityTable.taskId })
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

  // The queued Send-to-Pi receipt pins this exact content revision/hash, so
  // invalidation and the content write share the project/task lock with asset
  // cleanup before locking the activity and delivery rows.
  const result = await db.transaction(async (tx) => {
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
    const [previous] = await tx
      .select({
        content: activityTable.content,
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
      .for("update")
      .limit(1);
    if (!previous) return null;
    if (previous.taskId !== existing.taskId) {
      throw new HTTPException(409, {
        message: "Comment moved; refresh and retry",
      });
    }
    await assertContentAssetReferencesAvailable(
      content,
      { taskId: previous.taskId },
      tx,
    );
    const [row] = await tx
      .update(activityTable)
      .set({ content })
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
    return { row, previousContent: previous.content };
  });

  if (!result) {
    throw new HTTPException(404, {
      message: "Comment not found or you are not the author",
    });
  }

  const { row: updated, previousContent } = result;
  const [task] = await db
    .select({ projectId: taskTable.projectId })
    .from(taskTable)
    .where(eq(taskTable.id, updated.taskId))
    .limit(1);

  if (task) {
    if (updated.agentHidden) {
      await publishEvent("comment.hidden_updated", {
        id: updated.id,
        taskId: updated.taskId,
        type: updated.type,
        projectId: task.projectId,
        userId,
      });
    } else {
      await publishEvent("comment.updated", {
        ...updated,
        projectId: task.projectId,
        userId,
      });
    }
  }

  deleteOrphanedAssets(previousContent, content, {
    taskId: updated.taskId,
  }).catch(() => {});

  // Typed actor projection rebuilt from the row for the updater's viewer;
  // raw eventData.agentActor stays stripped from the response payload.
  const projections = await projectAgentActorsForViewer([updated], {
    userId,
    apiKey: viewer?.apiKey,
  });
  return {
    ...updated,
    eventData: stripReservedActorFromEventData(updated.eventData),
    agentActor: projections.get(updated.id) ?? null,
  };
}

export default updateComment;
