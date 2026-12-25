import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { columnTable, taskTable } from "../../database/schema";
import { publishEvent } from "../../events";
import { assertFinalTaskStatusGate } from "../../execution/finalization-gate";
import { lockProjectTaskLanes } from "../lock-project-task-lanes";
import { VIRTUAL_STATUSES } from "../validate-task-fields";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const MAX_POSTGRES_INTEGER = 2_147_483_647;

type ReorderLaneCard = {
  id: string;
  position: number | null;
  expectedContentRevision: number;
};

export type ReorderLaneSnapshot = {
  slug: string;
  isFinal: boolean;
  cards: ReorderLaneCard[];
};

export type ReorderTaskDelta = {
  id: string;
  status: string;
  position: number;
  expectedContentRevision: number;
  expectedSourceStatus: string;
};

type ReorderTaskState = Pick<
  typeof taskTable.$inferSelect,
  "id" | "projectId" | "status" | "position" | "contentRevision"
>;

type ReorderState = {
  columns: Array<
    Pick<typeof columnTable.$inferSelect, "id" | "slug" | "isFinal">
  >;
  laneTasks: ReorderTaskState[];
  deltaTasks: ReorderTaskState[];
};

function conflict(message: string): never {
  throw new HTTPException(409, { message });
}

function assertRequestCoverage(
  snapshots: ReorderLaneSnapshot[],
  deltas: ReorderTaskDelta[],
): void {
  const snapshotSlugs = new Set(snapshots.map((snapshot) => snapshot.slug));
  const deltaIds = new Set<string>();
  for (const delta of deltas) {
    if (deltaIds.has(delta.id)) {
      throw new HTTPException(400, {
        message: `Duplicate task delta: ${delta.id}`,
      });
    }
    deltaIds.add(delta.id);

    if (
      !snapshotSlugs.has(delta.expectedSourceStatus) ||
      !snapshotSlugs.has(delta.status)
    ) {
      throw new HTTPException(400, {
        message:
          "Lane snapshots must include every task source and destination status",
      });
    }
  }
}

async function readReorderState(
  tx: Transaction,
  projectId: string,
  snapshots: ReorderLaneSnapshot[],
  deltaIds: string[],
): Promise<ReorderState> {
  const columns = await tx
    .select({
      id: columnTable.id,
      slug: columnTable.slug,
      isFinal: columnTable.isFinal,
    })
    .from(columnTable)
    .where(eq(columnTable.projectId, projectId))
    .orderBy(asc(columnTable.position));

  const snapshotSlugs = [
    ...new Set(snapshots.map((snapshot) => snapshot.slug)),
  ];
  const laneTasks = snapshotSlugs.length
    ? await tx
        .select({
          id: taskTable.id,
          projectId: taskTable.projectId,
          status: taskTable.status,
          position: taskTable.position,
          contentRevision: taskTable.contentRevision,
        })
        .from(taskTable)
        .where(
          and(
            eq(taskTable.projectId, projectId),
            inArray(taskTable.status, snapshotSlugs),
          ),
        )
    : [];

  const deltaTasks = deltaIds.length
    ? await tx
        .select({
          id: taskTable.id,
          projectId: taskTable.projectId,
          status: taskTable.status,
          position: taskTable.position,
          contentRevision: taskTable.contentRevision,
        })
        .from(taskTable)
        .where(inArray(taskTable.id, deltaIds))
    : [];

  return { columns, laneTasks, deltaTasks };
}

function assertStateMatchesSnapshot(
  state: ReorderState,
  projectId: string,
  snapshots: ReorderLaneSnapshot[],
  deltas: ReorderTaskDelta[],
): Map<
  string,
  Pick<typeof columnTable.$inferSelect, "id" | "slug" | "isFinal">
> {
  const columnBySlug = new Map(
    state.columns.map((column) => [column.slug, column]),
  );
  const deltaTaskById = new Map(
    state.deltaTasks.map((task) => [task.id, task]),
  );
  const expectedCardsBySlug = new Map(
    snapshots.map((snapshot) => [
      snapshot.slug,
      new Map(snapshot.cards.map((card) => [card.id, card])),
    ]),
  );

  // Slug existence is classified first; malformed coverage was already
  // rejected before opening the transaction.
  for (const snapshot of snapshots) {
    if (!columnBySlug.has(snapshot.slug)) {
      conflict(`Lane no longer exists in this project: ${snapshot.slug}`);
    }
  }
  for (const delta of deltas) {
    if (!columnBySlug.has(delta.status)) {
      conflict(
        `Destination lane no longer exists in this project: ${delta.status}`,
      );
    }
  }

  // Classify missing/moved/virtual tasks before source and lane-state drift.
  for (const delta of deltas) {
    const task = deltaTaskById.get(delta.id);
    if (!task) {
      conflict(`Task no longer exists: ${delta.id}`);
    }
    if (task.projectId !== projectId) {
      conflict(`Task moved to another project: ${delta.id}`);
    }
    if (
      (VIRTUAL_STATUSES as readonly string[]).includes(
        delta.expectedSourceStatus,
      )
    ) {
      conflict(`Task has a virtual source status: ${delta.id}`);
    }
  }

  for (const delta of deltas) {
    const task = deltaTaskById.get(delta.id);
    if (task?.status !== delta.expectedSourceStatus) {
      conflict(`Task lane changed since the board was loaded: ${delta.id}`);
    }
    const expectedCard = expectedCardsBySlug
      .get(delta.expectedSourceStatus)
      ?.get(delta.id);
    if (
      !expectedCard ||
      expectedCard.expectedContentRevision !== delta.expectedContentRevision
    ) {
      conflict(`Lane changed since the board was loaded: ${delta.id}`);
    }
  }

  for (const snapshot of snapshots) {
    const column = columnBySlug.get(snapshot.slug);
    if (!column || column.isFinal !== snapshot.isFinal) {
      conflict(`Lane changed since the board was loaded: ${snapshot.slug}`);
    }

    const expectedById = new Map(snapshot.cards.map((card) => [card.id, card]));
    const actualLaneTasks = state.laneTasks.filter(
      (task) => task.status === snapshot.slug,
    );
    if (expectedById.size !== snapshot.cards.length) {
      conflict(`Lane snapshot contains duplicate cards: ${snapshot.slug}`);
    }
    if (actualLaneTasks.length !== snapshot.cards.length) {
      conflict(
        `Lane membership changed since the board was loaded: ${snapshot.slug}`,
      );
    }

    for (const task of actualLaneTasks) {
      const expected = expectedById.get(task.id);
      if (
        !expected ||
        task.position !== expected.position ||
        task.contentRevision !== expected.expectedContentRevision
      ) {
        conflict(`Lane changed since the board was loaded: ${snapshot.slug}`);
      }
    }
  }

  return columnBySlug;
}

async function reorderProjectTasks(
  projectId: string,
  snapshots: ReorderLaneSnapshot[],
  deltas: ReorderTaskDelta[],
  currentUserId: string | undefined,
) {
  assertRequestCoverage(snapshots, deltas);

  const deltaIds = deltas.map((delta) => delta.id);
  const updated = await db.transaction(async (tx) => {
    // The project row is the first lock in the lane-writer graph. It also
    // serializes inserts into an otherwise empty destination lane.
    await lockProjectTaskLanes(tx, [projectId]);

    // Read under the project lock before taking task locks, as required by the
    // lane-writer lock order. A second read after task locks closes races with
    // row-only writers such as delete/move.
    const initialState = await readReorderState(
      tx,
      projectId,
      snapshots,
      deltaIds,
    );
    assertStateMatchesSnapshot(initialState, projectId, snapshots, deltas);

    const taskIdsToLock = [
      ...new Set([
        ...initialState.laneTasks.map((task) => task.id),
        ...deltaIds,
      ]),
    ].sort();
    if (taskIdsToLock.length > 0) {
      await tx
        .select({ id: taskTable.id })
        .from(taskTable)
        .where(inArray(taskTable.id, taskIdsToLock))
        .orderBy(asc(taskTable.id))
        .for("update");
    }

    const lockedState = await readReorderState(
      tx,
      projectId,
      snapshots,
      deltaIds,
    );
    const columnBySlug = assertStateMatchesSnapshot(
      lockedState,
      projectId,
      snapshots,
      deltas,
    );
    const snapshotCardById = new Map(
      snapshots.flatMap((snapshot) =>
        snapshot.cards.map((card) => [card.id, card] as const),
      ),
    );

    const results: Array<{
      existingStatus: string;
      task: typeof taskTable.$inferSelect;
    }> = [];
    for (const delta of deltas) {
      const expectedCard = snapshotCardById.get(delta.id);
      const destinationColumn = columnBySlug.get(delta.status);
      if (!expectedCard || !destinationColumn) {
        // Coverage and state validation above make this unreachable, but keep
        // the CAS path fail-closed if the request contract changes later.
        conflict(`Task or destination lane changed: ${delta.id}`);
      }
      if (delta.expectedContentRevision === MAX_POSTGRES_INTEGER) {
        conflict(`Task content revision cannot be advanced: ${delta.id}`);
      }

      await assertFinalTaskStatusGate(tx, {
        taskId: delta.id,
        status: delta.status,
        isFinalColumn: destinationColumn.isFinal,
        lockLatestRun: false,
      });

      const expectedPosition =
        expectedCard.position === null
          ? isNull(taskTable.position)
          : eq(taskTable.position, expectedCard.position);
      const [updatedTask] = await tx
        .update(taskTable)
        .set({
          status: delta.status,
          columnId: destinationColumn.id,
          position: delta.position,
          contentRevision: delta.expectedContentRevision + 1,
        })
        .where(
          and(
            eq(taskTable.id, delta.id),
            eq(taskTable.projectId, projectId),
            eq(taskTable.status, delta.expectedSourceStatus),
            eq(taskTable.contentRevision, delta.expectedContentRevision),
            expectedPosition,
          ),
        )
        .returning();
      if (!updatedTask) {
        conflict(
          `Task lane changed; refresh and retry the reorder: ${delta.id}`,
        );
      }
      results.push({
        existingStatus: delta.expectedSourceStatus,
        task: updatedTask,
      });
    }

    return results;
  });

  let relationRefreshed = false;
  for (const { existingStatus, task } of updated) {
    if (existingStatus !== task.status) {
      await publishEvent("task.status_changed", {
        taskId: task.id,
        projectId: task.projectId,
        userId: currentUserId,
        oldStatus: existingStatus,
        newStatus: task.status,
        title: task.title,
        assigneeId: task.userId,
        type: "status_changed",
      });
      if (!relationRefreshed) {
        await publishEvent("task-relation.refresh", {
          projectId: task.projectId,
          userId: currentUserId,
        });
        relationRefreshed = true;
      }
    }
    await publishEvent("task.updated", {
      taskId: task.id,
      projectId: task.projectId,
      title: task.title,
      status: task.status,
      userId: currentUserId,
    });
  }

  return {
    updated: updated.map(({ task }) => ({
      id: task.id,
      status: task.status,
      // Server column allows null; the wire contract is a number.
      position: task.position ?? 0,
      contentRevision: task.contentRevision,
    })),
  };
}

export default reorderProjectTasks;
