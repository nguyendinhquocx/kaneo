import { and, asc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../../database";
import {
  assertContentAssetReferencesAvailable,
  deleteOrphanedAssets,
  deleteS3Keys,
} from "../../storage/cleanup-assets";
import { lockBindingProjectScope } from "../../task/lock-binding-project-scope";
import { hasUserWorkspacePermission } from "../../utils/require-workspace-permission";

// SPEC-2026-10-08-kaneo-workspace-collaboration T5: goals are workspace-level
// recurring trackers — not tasks, not video records. Check-ins use DATE
// strings (YYYY-MM-DD), never timestamps, so a stored day never shifts when
// read from another timezone.

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function assertDateString(value: string): string {
  if (!DATE_RE.test(value)) {
    throw new HTTPException(400, {
      message: "Date must be a calendar date formatted YYYY-MM-DD",
    });
  }
  return value;
}

export type GoalRow = typeof schema.goalTable.$inferSelect;
type GoalQueryExecutor =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0];

export async function createGoal(input: {
  workspaceId: string;
  ownerUserId: string;
  name: string;
  visibility: string;
  projectId?: string | null;
  targetPerWeek?: number | null;
  timezone: string;
  position?: number;
}) {
  const [goal] = await db
    .insert(schema.goalTable)
    .values({
      workspaceId: input.workspaceId,
      ownerUserId: input.ownerUserId,
      name: input.name,
      visibility: input.visibility,
      projectId: input.projectId ?? null,
      targetPerWeek: input.targetPerWeek ?? null,
      timezone: input.timezone,
      position: input.position ?? 0,
    })
    .returning();

  if (!goal) {
    throw new HTTPException(500, { message: "Failed to create goal" });
  }
  return goal;
}

// Private goals are visible to their owner only; workspace-shared goals are
// readable by every workspace member (membership already verified upstream).
export function canReadGoal(goal: GoalRow, userId: string): boolean {
  return goal.visibility !== "private" || goal.ownerUserId === userId;
}

// Write access: the owner always can; collaborators with task:update can write
// workspace-shared goals (role matrix stays untouched).
export async function canWriteGoal(
  goal: GoalRow,
  userId: string,
  executor: GoalQueryExecutor = db,
): Promise<boolean> {
  if (goal.ownerUserId === userId) {
    return true;
  }
  if (goal.visibility !== "workspace") {
    return false;
  }
  return hasUserWorkspacePermission(
    userId,
    goal.workspaceId,
    { task: ["update"] },
    executor,
  );
}

export function assertNotArchived(goal: GoalRow) {
  if (goal.archivedAt !== null) {
    throw new HTTPException(409, {
      message: "Goal is archived; restore it to record check-ins",
    });
  }
}

export async function getGoal(goalId: string): Promise<GoalRow> {
  const [goal] = await db
    .select()
    .from(schema.goalTable)
    .where(eq(schema.goalTable.id, goalId))
    .limit(1);
  if (!goal) {
    throw new HTTPException(404, { message: "Goal not found" });
  }
  return goal;
}

export async function listGoalsForWorkspace(
  workspaceId: string,
  userId: string,
  options?: { includeArchived?: boolean },
) {
  const goals = await db
    .select()
    .from(schema.goalTable)
    .where(eq(schema.goalTable.workspaceId, workspaceId))
    .orderBy(asc(schema.goalTable.position), asc(schema.goalTable.createdAt));

  return goals.filter((goal) => {
    if (!canReadGoal(goal, userId)) {
      return false;
    }
    if (!options?.includeArchived && goal.archivedAt !== null) {
      return false;
    }
    return true;
  });
}

export async function getCheckinsInRange(
  goalIds: string[],
  from: string,
  to: string,
) {
  if (goalIds.length === 0) {
    return new Map<
      string,
      Array<typeof schema.goalCheckinTable.$inferSelect>
    >();
  }
  const rows = await db
    .select()
    .from(schema.goalCheckinTable)
    .where(
      and(
        inArray(schema.goalCheckinTable.goalId, goalIds),
        gte(schema.goalCheckinTable.checkInDate, from),
        lte(schema.goalCheckinTable.checkInDate, to),
      ),
    )
    .orderBy(asc(schema.goalCheckinTable.checkInDate));

  const byGoal = new Map<
    string,
    Array<typeof schema.goalCheckinTable.$inferSelect>
  >();
  for (const row of rows) {
    const list = byGoal.get(row.goalId) ?? [];
    list.push(row);
    byGoal.set(row.goalId, list);
  }
  return byGoal;
}

// UAT fix: the matrix "Tổng" column must reflect every week, not just the
// viewed week, so completion counts are aggregated without a date filter.
export async function getCompletedCountsByGoal(goalIds: string[]) {
  const counts = new Map<string, number>();
  if (goalIds.length === 0) {
    return counts;
  }
  const rows = await db
    .select({
      goalId: schema.goalCheckinTable.goalId,
      count: sql<number>`count(*)::int`,
    })
    .from(schema.goalCheckinTable)
    .where(
      and(
        inArray(schema.goalCheckinTable.goalId, goalIds),
        eq(schema.goalCheckinTable.completed, true),
      ),
    )
    .groupBy(schema.goalCheckinTable.goalId);
  for (const row of rows) {
    counts.set(row.goalId, row.count);
  }
  return counts;
}

// UAT fix: the note sheet needs the full check-in history (any day), not just
// the currently viewed week, so notes stay reachable after the week passes.
export async function listCheckinsForGoal(goalId: string) {
  return db
    .select()
    .from(schema.goalCheckinTable)
    .where(eq(schema.goalCheckinTable.goalId, goalId))
    .orderBy(asc(schema.goalCheckinTable.checkInDate));
}

export async function updateGoal(
  goalId: string,
  updates: Partial<{
    name: string;
    visibility: string;
    projectId: string | null;
    targetPerWeek: number | null;
    timezone: string;
    position: number;
  }>,
) {
  const [updated] = await db
    .update(schema.goalTable)
    .set(updates)
    .where(eq(schema.goalTable.id, goalId))
    .returning();
  if (!updated) {
    throw new HTTPException(404, { message: "Goal not found" });
  }
  return updated;
}

export async function setGoalArchived(goalId: string, archived: boolean) {
  const [updated] = await db
    .update(schema.goalTable)
    .set({ archivedAt: archived ? new Date() : null })
    .where(eq(schema.goalTable.id, goalId))
    .returning();
  if (!updated) {
    throw new HTTPException(404, { message: "Goal not found" });
  }
  return updated;
}

// R2-T6: hard delete. Check-ins cascade via the goal_checkin FK. Allowed for
// the goal owner or task:delete (workspace admin/owner) — collaborators who
// can only write cannot destroy someone's history.
export async function deleteGoal(goalId: string, userId: string) {
  const result = await db.transaction(async (tx) => {
    // Goal parent first, then check-ins/assets: goal upload finalization uses
    // the same order and can commit its object key before this snapshot.
    const [goal] = await tx
      .select()
      .from(schema.goalTable)
      .where(eq(schema.goalTable.id, goalId))
      .for("update")
      .limit(1);
    if (!goal) throw new HTTPException(404, { message: "Goal not found" });

    const allowed =
      goal.ownerUserId === userId ||
      (await hasUserWorkspacePermission(
        userId,
        goal.workspaceId,
        { task: ["delete"] },
        tx,
      ));
    if (!allowed) throw new HTTPException(403, { message: "Forbidden" });

    const assets = await tx
      .select({ objectKey: schema.assetTable.objectKey })
      .from(schema.assetTable)
      .innerJoin(
        schema.goalCheckinTable,
        eq(schema.assetTable.goalCheckinId, schema.goalCheckinTable.id),
      )
      .where(eq(schema.goalCheckinTable.goalId, goalId))
      .for("update");
    const [deleted] = await tx
      .delete(schema.goalTable)
      .where(eq(schema.goalTable.id, goalId))
      .returning();
    if (!deleted) throw new HTTPException(404, { message: "Goal not found" });
    return { goal: deleted, assetKeys: assets.map((asset) => asset.objectKey) };
  });

  void deleteS3Keys(result.assetKeys).catch(() => {});
  return result.goal;
}

// Toggle semantics: existing row flips completed, missing row is created as
// completed. The row is never deleted, so history (and the note) survives.
// Concurrent submits are serialized with SELECT ... FOR UPDATE; both requests
// succeed and exactly one row exists afterwards.
// ensureOnly (UAT): the note sheet needs a row for a day without ticking it —
// existing rows are returned untouched, new rows are created not-completed.
export async function toggleCheckin(
  goalId: string,
  checkInDate: string,
  userId: string,
  options?: { ensureOnly?: boolean },
) {
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(schema.goalCheckinTable)
      .where(
        and(
          eq(schema.goalCheckinTable.goalId, goalId),
          eq(schema.goalCheckinTable.checkInDate, checkInDate),
        ),
      )
      .for("update")
      .limit(1);

    if (existing) {
      if (options?.ensureOnly) {
        return { row: existing, toggledOff: false };
      }
      const [updated] = await tx
        .update(schema.goalCheckinTable)
        .set({
          completed: !existing.completed,
          checkedByUserId: userId,
        })
        .where(eq(schema.goalCheckinTable.id, existing.id))
        .returning();
      return { row: updated, toggledOff: existing.completed === true };
    }

    const [inserted] = await tx
      .insert(schema.goalCheckinTable)
      .values({
        goalId,
        checkInDate,
        completed: !options?.ensureOnly,
        checkedByUserId: userId,
        note: "",
        noteRevision: 1,
      })
      .onConflictDoNothing({
        target: [
          schema.goalCheckinTable.goalId,
          schema.goalCheckinTable.checkInDate,
        ],
      })
      .returning();

    if (inserted) {
      return { row: inserted, toggledOff: false };
    }

    // Lost a race with a concurrent insert: fall back to a locked re-read.
    const [raced] = await tx
      .select()
      .from(schema.goalCheckinTable)
      .where(
        and(
          eq(schema.goalCheckinTable.goalId, goalId),
          eq(schema.goalCheckinTable.checkInDate, checkInDate),
        ),
      )
      .for("update")
      .limit(1);
    if (!raced) {
      throw new HTTPException(500, { message: "Check-in race lost" });
    }
    const [updated] = await tx
      .update(schema.goalCheckinTable)
      .set({
        completed: !raced.completed,
        checkedByUserId: userId,
      })
      .where(eq(schema.goalCheckinTable.id, raced.id))
      .returning();
    return { row: updated, toggledOff: raced.completed === true };
  });
}

export async function getGoalCheckin(checkinId: string) {
  const [checkin] = await db
    .select()
    .from(schema.goalCheckinTable)
    .where(eq(schema.goalCheckinTable.id, checkinId))
    .limit(1);
  if (!checkin) {
    throw new HTTPException(404, { message: "Check-in not found" });
  }
  return checkin;
}

export async function updateCheckinNote(
  checkinId: string,
  note: string,
  expectedRevision: number,
) {
  const existing = await getGoalCheckin(checkinId);
  const result = await db.transaction(async (tx) => {
    const [goalSnapshot] = await tx
      .select({ projectId: schema.goalTable.projectId })
      .from(schema.goalTable)
      .where(eq(schema.goalTable.id, existing.goalId))
      .limit(1);
    if (!goalSnapshot)
      throw new HTTPException(404, { message: "Goal not found" });
    if (goalSnapshot.projectId) {
      await lockBindingProjectScope(tx, [goalSnapshot.projectId]);
    }
    const [goal] = await tx
      .select({
        id: schema.goalTable.id,
        projectId: schema.goalTable.projectId,
      })
      .from(schema.goalTable)
      .where(eq(schema.goalTable.id, existing.goalId))
      .for("update")
      .limit(1);
    if (!goal || goal.projectId !== goalSnapshot.projectId) {
      throw new HTTPException(404, { message: "Goal not found" });
    }
    const [lockedCheckin] = await tx
      .select()
      .from(schema.goalCheckinTable)
      .where(
        and(
          eq(schema.goalCheckinTable.id, checkinId),
          eq(schema.goalCheckinTable.goalId, goal.id),
        ),
      )
      .for("update")
      .limit(1);
    if (!lockedCheckin) {
      throw new HTTPException(404, { message: "Check-in not found" });
    }
    await assertContentAssetReferencesAvailable(
      note,
      { goalCheckinId: checkinId },
      tx,
    );
    const [updated] = await tx
      .update(schema.goalCheckinTable)
      .set({
        note,
        noteRevision: expectedRevision + 1,
      })
      .where(
        and(
          eq(schema.goalCheckinTable.id, checkinId),
          eq(schema.goalCheckinTable.noteRevision, expectedRevision),
        ),
      )
      .returning();
    if (!updated) {
      throw new HTTPException(409, {
        message: "Note was modified by someone else",
      });
    }
    return { updated, oldNote: lockedCheckin.note };
  });

  void deleteOrphanedAssets(result.oldNote, note, {
    goalCheckinId: checkinId,
  }).catch(() => {});
  return result.updated;
}
