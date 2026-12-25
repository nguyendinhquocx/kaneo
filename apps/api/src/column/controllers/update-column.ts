import { and, eq, or } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { columnTable, taskTable } from "../../database/schema";
import { assertFinalTaskStatusGate } from "../../execution/finalization-gate";
import { lockProjectTaskLanes } from "../../task/lock-project-task-lanes";

async function updateColumn(
  id: string,
  data: {
    name?: string;
    icon?: string | null;
    color?: string | null;
    isFinal?: boolean;
  },
) {
  const [snapshot] = await db
    .select({ projectId: columnTable.projectId, slug: columnTable.slug })
    .from(columnTable)
    .where(eq(columnTable.id, id))
    .limit(1);

  if (!snapshot) {
    throw new HTTPException(404, { message: "Column not found" });
  }

  const affectedTaskCondition = or(
    eq(taskTable.columnId, id),
    and(
      eq(taskTable.projectId, snapshot.projectId),
      eq(taskTable.status, snapshot.slug),
    ),
  );
  const taskSnapshots = await db
    .select({ id: taskTable.id, projectId: taskTable.projectId })
    .from(taskTable)
    .where(affectedTaskCondition);

  return db.transaction(async (tx) => {
    const projectIds = [
      ...new Set([
        snapshot.projectId,
        ...taskSnapshots.map((task) => task.projectId),
      ]),
    ];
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
            eq(taskTable.projectId, existing.projectId),
            eq(taskTable.status, existing.slug),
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

    const affectedTasks: Array<{
      id: string;
      projectId: string;
      status: string;
    }> = [];
    for (const taskId of [...expectedIds].sort()) {
      const [task] = await tx
        .select({
          id: taskTable.id,
          projectId: taskTable.projectId,
          status: taskTable.status,
        })
        .from(taskTable)
        .where(eq(taskTable.id, taskId))
        .limit(1)
        .for("update");
      if (task) affectedTasks.push(task);
    }

    if (existing.isFinal === false && data.isFinal === true) {
      for (const task of affectedTasks) {
        await assertFinalTaskStatusGate(tx, {
          taskId: task.id,
          status: task.status,
          isFinalColumn: true,
          lockLatestRun: false,
        });
      }
    }

    const [updated] = await tx
      .update(columnTable)
      .set({
        ...(data.name !== undefined && { name: data.name }),
        ...(data.icon !== undefined && { icon: data.icon }),
        ...(data.color !== undefined && { color: data.color }),
        ...(data.isFinal !== undefined && { isFinal: data.isFinal }),
      })
      .where(eq(columnTable.id, id))
      .returning();

    if (!updated) {
      throw new HTTPException(500, { message: "Failed to update column" });
    }

    return updated;
  });
}

export default updateColumn;
