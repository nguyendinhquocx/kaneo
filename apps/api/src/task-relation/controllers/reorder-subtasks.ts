import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../../database";
import { getEffectivelyHiddenTaskIdsInProject } from "../../task/agent-hidden-visibility";
import { assertTaskContentRevision } from "../../task/content-revision";
import { lockProjectTaskLanes } from "../../task/lock-project-task-lanes";
import getTaskRelations from "./get-task-relations";

type ReorderSubtasksInput = {
  parentTaskId: string;
  orderedTargetTaskIds: string[];
  workspaceId: string;
  expectedParentContentRevision: number;
};

export async function reorderSubtasks({
  parentTaskId,
  orderedTargetTaskIds,
  workspaceId,
  expectedParentContentRevision,
}: ReorderSubtasksInput) {
  if (new Set(orderedTargetTaskIds).size !== orderedTargetTaskIds.length) {
    throw new HTTPException(400, { message: "Duplicate subtask IDs" });
  }

  const [parentSnapshot] = await db
    .select({ projectId: schema.taskTable.projectId })
    .from(schema.taskTable)
    .innerJoin(
      schema.projectTable,
      eq(schema.taskTable.projectId, schema.projectTable.id),
    )
    .where(
      and(
        eq(schema.taskTable.id, parentTaskId),
        eq(schema.projectTable.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  if (!parentSnapshot) {
    throw new HTTPException(404, { message: "Task not found" });
  }
  const childSnapshots =
    orderedTargetTaskIds.length > 0
      ? await db
          .select({
            id: schema.taskTable.id,
            projectId: schema.taskTable.projectId,
            columnId: schema.taskTable.columnId,
            status: schema.taskTable.status,
          })
          .from(schema.taskTable)
          .innerJoin(
            schema.projectTable,
            eq(schema.taskTable.projectId, schema.projectTable.id),
          )
          .where(
            and(
              inArray(schema.taskTable.id, orderedTargetTaskIds),
              eq(schema.projectTable.workspaceId, workspaceId),
            ),
          )
      : [];
  if (childSnapshots.length !== orderedTargetTaskIds.length) {
    throw new HTTPException(409, {
      message: "Subtask list changed; reload before reordering",
    });
  }
  const projectIds = [
    parentSnapshot.projectId,
    ...childSnapshots.map((child) => child.projectId),
  ];

  await db.transaction(async (tx) => {
    await lockProjectTaskLanes(tx, projectIds);
    const laneSnapshots = new Map<string, Set<string>>();
    for (const child of childSnapshots) {
      const laneKey = `${child.projectId}:${child.columnId ?? child.status}`;
      if (laneSnapshots.has(laneKey)) continue;
      const laneCondition = child.columnId
        ? eq(schema.taskTable.columnId, child.columnId)
        : and(
            isNull(schema.taskTable.columnId),
            eq(schema.taskTable.status, child.status),
          );
      const laneTasks = await tx
        .select({ id: schema.taskTable.id })
        .from(schema.taskTable)
        .where(
          and(eq(schema.taskTable.projectId, child.projectId), laneCondition),
        );
      laneSnapshots.set(laneKey, new Set(laneTasks.map((task) => task.id)));
    }
    const laneTaskIds = [...laneSnapshots.values()].flatMap((ids) => [...ids]);
    const taskIdsToLock = [
      ...new Set([parentTaskId, ...orderedTargetTaskIds, ...laneTaskIds]),
    ].sort();
    const lockedTaskById = new Map<
      string,
      typeof schema.taskTable.$inferSelect
    >();
    for (const taskId of taskIdsToLock) {
      const [lockedTask] = await tx
        .select()
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, taskId))
        .limit(1)
        .for("update");
      if (lockedTask) lockedTaskById.set(lockedTask.id, lockedTask);
    }
    const parent = lockedTaskById.get(parentTaskId);
    if (!parent || parent.projectId !== parentSnapshot.projectId) {
      throw new HTTPException(404, { message: "Task not found" });
    }

    // Reordering changes the parent card's subtask order: CAS + bump in the
    // same transaction, so a stale client reloads instead of overwriting.
    await assertTaskContentRevision(
      tx,
      parentTaskId,
      expectedParentContentRevision,
    );

    const relations = await tx
      .select({
        id: schema.taskRelationTable.id,
        targetTaskId: schema.taskRelationTable.targetTaskId,
        position: schema.taskRelationTable.position,
        createdAt: schema.taskRelationTable.createdAt,
      })
      .from(schema.taskRelationTable)
      .where(
        and(
          eq(schema.taskRelationTable.sourceTaskId, parentTaskId),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      )
      .orderBy(
        asc(schema.taskRelationTable.position),
        asc(schema.taskRelationTable.createdAt),
      )
      .for("update");

    const currentIds = new Set(
      relations.map((relation) => relation.targetTaskId),
    );
    if (
      currentIds.size !== orderedTargetTaskIds.length ||
      orderedTargetTaskIds.some((id) => !currentIds.has(id))
    ) {
      throw new HTTPException(409, {
        message: "Subtask list changed; reload before reordering",
      });
    }

    const children = orderedTargetTaskIds
      .map((taskId) => lockedTaskById.get(taskId))
      .filter((child): child is NonNullable<typeof child> => Boolean(child))
      .map((child) => ({
        id: child.id,
        projectId: child.projectId,
        columnId: child.columnId,
        status: child.status,
        position: child.position,
        createdAt: child.createdAt,
      }));

    if (
      children.length !== orderedTargetTaskIds.length ||
      children.some((child) => {
        const snapshot = childSnapshots.find((item) => item.id === child.id);
        return (
          !snapshot ||
          child.projectId !== snapshot.projectId ||
          child.columnId !== snapshot.columnId ||
          child.status !== snapshot.status
        );
      })
    ) {
      throw new HTTPException(409, {
        message: "Subtask list changed; reload before reordering",
      });
    }

    const childById = new Map(children.map((child) => [child.id, child]));
    const laneGroups = new Map<string, typeof children>();
    for (const targetTaskId of orderedTargetTaskIds) {
      const child = childById.get(targetTaskId);
      if (!child) continue;
      const laneKey = `${child.projectId}:${child.columnId ?? child.status}`;
      const lane = laneGroups.get(laneKey) ?? [];
      lane.push(child);
      laneGroups.set(laneKey, lane);
    }

    const positionByTaskId = new Map(
      orderedTargetTaskIds.map((taskId, position) => [taskId, position]),
    );
    for (const relation of relations) {
      const position = positionByTaskId.get(relation.targetTaskId);
      if (position === undefined) {
        throw new HTTPException(409, {
          message: "Subtask list changed; reload before reordering",
        });
      }
      await tx
        .update(schema.taskRelationTable)
        .set({ position })
        .where(eq(schema.taskRelationTable.id, relation.id));
    }

    for (const laneChildren of laneGroups.values()) {
      const sample = laneChildren[0];
      if (!sample) continue;
      const laneFilter = sample.columnId
        ? eq(schema.taskTable.columnId, sample.columnId)
        : and(
            isNull(schema.taskTable.columnId),
            eq(schema.taskTable.status, sample.status),
          );
      const laneTasks = await tx
        .select({
          id: schema.taskTable.id,
          position: schema.taskTable.position,
          contentRevision: schema.taskTable.contentRevision,
        })
        .from(schema.taskTable)
        .where(
          and(eq(schema.taskTable.projectId, sample.projectId), laneFilter),
        )
        .orderBy(
          asc(schema.taskTable.position),
          asc(schema.taskTable.createdAt),
        );
      const expectedLaneIds = laneSnapshots.get(
        `${sample.projectId}:${sample.columnId ?? sample.status}`,
      );
      if (
        !expectedLaneIds ||
        laneTasks.length !== expectedLaneIds.size ||
        laneTasks.some((task) => !expectedLaneIds.has(task.id))
      ) {
        throw new HTTPException(409, {
          message: "Lane membership changed; reload before reordering subtasks",
        });
      }

      const siblingIds = new Set(laneChildren.map((child) => child.id));
      const firstSiblingIndex = laneTasks.findIndex((task) =>
        siblingIds.has(task.id),
      );
      const remaining = laneTasks
        .filter((task) => !siblingIds.has(task.id))
        .map((task) => task.id);
      const desiredSiblingOrder = orderedTargetTaskIds.filter((id) =>
        siblingIds.has(id),
      );
      remaining.splice(
        Math.max(0, firstSiblingIndex),
        0,
        ...desiredSiblingOrder,
      );

      const laneTaskById = new Map(laneTasks.map((task) => [task.id, task]));
      for (const [position, taskId] of remaining.entries()) {
        const laneTask = laneTaskById.get(taskId);
        if (!laneTask || laneTask.position === position) continue;
        await tx
          .update(schema.taskTable)
          .set({
            position,
            contentRevision: laneTask.contentRevision + 1,
          })
          .where(eq(schema.taskTable.id, taskId));
      }
    }

    // Bump the parent CAS token only when the SHARED sibling order actually
    // changed (SPEC-2026-12-02-kaneo-agent-hidden-context-items): hidden-
    // only reorder is invisible to agents and must not invalidate their
    // optimistic concurrency token. Hidden positions are still persisted
    // for the owner view.
    const hiddenIds = await getEffectivelyHiddenTaskIdsInProject(
      parent.projectId,
      tx,
    );
    const sharedCurrentOrder = relations
      .map((relation) => relation.targetTaskId)
      .filter((id) => !hiddenIds.has(id));
    const sharedNewOrder = orderedTargetTaskIds.filter(
      (id) => !hiddenIds.has(id),
    );
    const sharedOrderChanged =
      sharedCurrentOrder.length !== sharedNewOrder.length ||
      sharedCurrentOrder.some((id, index) => id !== sharedNewOrder[index]);
    if (sharedOrderChanged) {
      await tx
        .update(schema.taskTable)
        .set({
          contentRevision: sql`${schema.taskTable.contentRevision} + 1`,
        })
        .where(eq(schema.taskTable.id, parentTaskId));
    }
  });

  return getTaskRelations(parentTaskId, workspaceId);
}
