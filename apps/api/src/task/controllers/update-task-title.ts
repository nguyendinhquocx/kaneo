import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { taskTable } from "../../database/schema";
import { publishEvent } from "../../events";
import { assertTaskContentRevision } from "../content-revision";
import { lockProjectTaskLanes } from "../lock-project-task-lanes";

async function updateTaskTitle({
  id,
  title,
  currentUserId,
  expectedContentRevision,
}: {
  id: string;
  title: string;
  currentUserId: string;
  expectedContentRevision: number;
}) {
  const [snapshot] = await db
    .select({ projectId: taskTable.projectId })
    .from(taskTable)
    .where(eq(taskTable.id, id))
    .limit(1);
  if (!snapshot) throw new HTTPException(404, { message: "Task not found" });
  const updatedTask = await db.transaction(async (tx) => {
    await lockProjectTaskLanes(tx, [snapshot.projectId]);
    const [lockedTask] = await tx
      .select()
      .from(taskTable)
      .where(eq(taskTable.id, id))
      .limit(1)
      .for("update");

    if (!lockedTask || lockedTask.projectId !== snapshot.projectId) {
      throw new HTTPException(409, { message: "Task project changed; reload" });
    }

    await assertTaskContentRevision(tx, id, expectedContentRevision);

    const [row] = await tx
      .update(taskTable)
      .set({ title, contentRevision: lockedTask.contentRevision + 1 })
      .where(eq(taskTable.id, id))
      .returning();

    if (!row) {
      throw new HTTPException(500, {
        message: "Failed to update task title",
      });
    }
    return { row, oldTitle: lockedTask.title };
  });

  await publishEvent("task.title_changed", {
    taskId: updatedTask.row.id,
    projectId: updatedTask.row.projectId,
    userId: currentUserId,
    oldTitle: updatedTask.oldTitle,
    newTitle: title,
    type: "title_changed",
  });

  return updatedTask.row;
}

export default updateTaskTitle;
