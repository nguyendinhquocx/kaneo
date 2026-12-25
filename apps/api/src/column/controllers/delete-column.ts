import { and, eq, or } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { columnTable, taskTable } from "../../database/schema";
import { lockProjectTaskLanes } from "../../task/lock-project-task-lanes";

async function deleteColumn(id: string) {
  const [snapshot] = await db
    .select({ projectId: columnTable.projectId, slug: columnTable.slug })
    .from(columnTable)
    .where(eq(columnTable.id, id))
    .limit(1);

  if (!snapshot) {
    throw new HTTPException(404, { message: "Column not found" });
  }

  const taskSnapshots = await db
    .select({ id: taskTable.id, projectId: taskTable.projectId })
    .from(taskTable)
    .where(
      or(
        eq(taskTable.columnId, id),
        and(
          eq(taskTable.projectId, snapshot.projectId),
          eq(taskTable.status, snapshot.slug),
        ),
      ),
    );
  const projectIds = [
    ...new Set([
      snapshot.projectId,
      ...taskSnapshots.map((task) => task.projectId),
    ]),
  ];

  return db.transaction(async (tx) => {
    await lockProjectTaskLanes(tx, projectIds);
    const [existing] = await tx
      .select()
      .from(columnTable)
      .where(eq(columnTable.id, id))
      .limit(1)
      .for("update");
    if (
      !existing ||
      existing.projectId !== snapshot.projectId ||
      existing.slug !== snapshot.slug
    ) {
      throw new HTTPException(409, {
        message: "Column changed while acquiring project locks",
      });
    }

    const currentTaskIds = await tx
      .select({ id: taskTable.id })
      .from(taskTable)
      .where(
        or(
          eq(taskTable.columnId, id),
          and(
            eq(taskTable.projectId, snapshot.projectId),
            eq(taskTable.status, snapshot.slug),
          ),
        ),
      );
    const expectedIds = new Set(taskSnapshots.map((task) => task.id));
    if (
      currentTaskIds.length !== expectedIds.size ||
      currentTaskIds.some((task) => !expectedIds.has(task.id))
    ) {
      throw new HTTPException(409, {
        message: "Column task membership changed; refresh and retry",
      });
    }

    for (const taskId of [...expectedIds].sort()) {
      await tx
        .select({ id: taskTable.id })
        .from(taskTable)
        .where(eq(taskTable.id, taskId))
        .limit(1)
        .for("update");
    }
    if (expectedIds.size > 0) {
      throw new HTTPException(409, {
        message:
          "Cannot delete column that contains tasks. Move or delete tasks first.",
      });
    }

    const [deleted] = await tx
      .delete(columnTable)
      .where(eq(columnTable.id, id))
      .returning();
    if (!deleted) throw new HTTPException(404, { message: "Column not found" });
    return deleted;
  });
}

export default deleteColumn;
