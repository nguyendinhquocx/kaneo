import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { taskTable, userTable } from "../../database/schema";
import { publishEvent } from "../../events";
import { assertFullRunFieldsImmutable } from "../../execution/finalization-gate";
import createNotification from "../../notification/controllers/create-notification";
import {
  assertContentAssetReferencesAvailable,
  deleteOrphanedAssets,
} from "../../storage/cleanup-assets";
import { parseMentionIds } from "../../utils/parse-mentions";
import { assertTaskContentRevision } from "../content-revision";

async function updateTaskDescription({
  id,
  description,
  currentUserId,
  expectedContentRevision,
}: {
  id: string;
  description: string;
  currentUserId: string;
  expectedContentRevision: number;
}) {
  // Keep the FULL mapping check and description write under the same task
  // lock. A check-then-update against the global db executor would leave a
  // race where a concurrent mapping change could still overwrite the worker
  // contract after the guard passed.
  const { existingTask, updatedTask } = await db.transaction(async (tx) => {
    const [lockedTask] = await tx
      .select()
      .from(taskTable)
      .where(eq(taskTable.id, id))
      .limit(1)
      .for("update");

    if (!lockedTask) {
      throw new HTTPException(404, {
        message: "Task not found",
      });
    }

    await assertTaskContentRevision(tx, id, expectedContentRevision);
    await assertContentAssetReferencesAvailable(
      description,
      { taskId: id },
      tx,
    );

    // SPEC-kaneo-r10c-description-guard-v0-1 (Fix 1)
    await assertFullRunFieldsImmutable(tx, {
      taskId: id,
      nextDescription: description,
      existingDescription: lockedTask.description ?? "",
    });

    const [updated] = await tx
      .update(taskTable)
      .set({ description, contentRevision: lockedTask.contentRevision + 1 })
      .where(eq(taskTable.id, id))
      .returning();

    if (!updated) {
      throw new HTTPException(500, {
        message: "Failed to update task description",
      });
    }

    return { existingTask: lockedTask, updatedTask: updated };
  });

  await publishEvent("task.description_changed", {
    taskId: updatedTask.id,
    projectId: updatedTask.projectId,
    userId: currentUserId,
    oldDescription: existingTask.description,
    newDescription: description,
    type: "description_changed",
  });

  deleteOrphanedAssets(existingTask.description, description, {
    taskId: id,
  }).catch(() => {});

  // Notify members newly @mentioned by this edit (skip ones already mentioned
  // in the previous description, and the editor themselves).
  const alreadyMentioned = new Set(parseMentionIds(existingTask.description));
  const newlyMentioned = parseMentionIds(description).filter(
    (mentionedId) =>
      mentionedId !== currentUserId && !alreadyMentioned.has(mentionedId),
  );

  if (newlyMentioned.length > 0) {
    const [editor] = await db
      .select({ name: userTable.name })
      .from(userTable)
      .where(eq(userTable.id, currentUserId));

    for (const mentionedId of newlyMentioned) {
      await createNotification({
        userId: mentionedId,
        type: "task_mention",
        eventData: {
          taskTitle: updatedTask.title,
          mentionerName: editor?.name ?? null,
        },
        resourceId: updatedTask.id,
        resourceType: "task",
      });
    }
  }

  return updatedTask;
}

export default updateTaskDescription;
