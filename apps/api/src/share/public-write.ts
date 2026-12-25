import { and, asc, eq, inArray, max } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";
import { assertFinalTaskStatusGate } from "../execution/finalization-gate";
import { isProjectAgentControlled } from "../project/controllers/public-project-dto";
import {
  assertContentAssetReferencesAvailable,
  assertNoAssetReferencesOnNewOwner,
  assertNoNewCrossSurfaceReferences,
  deleteOrphanedAssets,
} from "../storage/cleanup-assets";
import { isTaskEffectivelyAgentHidden } from "../task/agent-hidden-visibility";
import { assertTaskContentRevision } from "../task/content-revision";
import { claimTaskNumber } from "../task/controllers/claim-task-numbers";
import { lockBindingProjectScope } from "../task/lock-binding-project-scope";
import { lockProjectTaskLanes } from "../task/lock-project-task-lanes";
import {
  assertValidPriority,
  assertValidTaskStatus,
  VIRTUAL_STATUSES,
} from "../task/validate-task-fields";
import {
  appendShareActionAudit,
  lockCurrentShareLinkForWrite,
  type ResolvedShareLink,
} from "./resolve-share-link";

type PublicMoveBody = {
  status: string;
  position: number;
  expectedContentRevision: number;
};

// Legacy edit links support the same board drag behavior as the owner surface,
// but remain limited to ordinary project tasks and status/position changes.
export async function publicMoveTask(
  link: ResolvedShareLink,
  taskId: string,
  body: PublicMoveBody,
) {
  if (await isProjectAgentControlled(link.resourceId)) {
    throw agentControlledRefusal();
  }
  const [task] = await db
    .select({
      id: schema.taskTable.id,
      projectId: schema.taskTable.projectId,
      status: schema.taskTable.status,
    })
    .from(schema.taskTable)
    .where(
      and(
        eq(schema.taskTable.id, taskId),
        eq(schema.taskTable.projectId, link.resourceId),
      ),
    )
    .limit(1);
  if (!task) throw new HTTPException(404, { message: "Not found" });
  // SPEC-2026-12-02-kaneo-agent-hidden-context-items: hidden cards are not
  // movable through any bearer projection.
  if (await isTaskEffectivelyAgentHidden(task.id)) {
    throw new HTTPException(404, { message: "Not found" });
  }
  await assertValidTaskStatus(body.status, link.resourceId);
  if (
    VIRTUAL_STATUSES.includes(body.status as (typeof VIRTUAL_STATUSES)[number])
  ) {
    throw new HTTPException(400, {
      message: "Public links cannot set planned or archived status",
    });
  }

  const moved = await db.transaction(async (tx) => {
    await lockProjectTaskLanes(tx, [link.resourceId]);
    const [targetColumn] = await tx
      .select({
        id: schema.columnTable.id,
        slug: schema.columnTable.slug,
        isFinal: schema.columnTable.isFinal,
      })
      .from(schema.columnTable)
      .where(
        and(
          eq(schema.columnTable.projectId, link.resourceId),
          eq(schema.columnTable.slug, body.status),
        ),
      )
      .for("update")
      .limit(1);
    if (!targetColumn)
      throw new HTTPException(400, { message: "Invalid task status" });

    const statuses = [...new Set([task.status, body.status])];
    const laneTasks = await tx
      .select({
        id: schema.taskTable.id,
        status: schema.taskTable.status,
        columnId: schema.taskTable.columnId,
        position: schema.taskTable.position,
        contentRevision: schema.taskTable.contentRevision,
      })
      .from(schema.taskTable)
      .where(
        and(
          eq(schema.taskTable.projectId, link.resourceId),
          inArray(schema.taskTable.status, statuses),
        ),
      )
      .orderBy(asc(schema.taskTable.id))
      .for("update");
    const movingTask = laneTasks.find((row) => row.id === task.id);
    if (!movingTask) throw new HTTPException(404, { message: "Not found" });
    await assertTaskContentRevision(tx, task.id, body.expectedContentRevision);
    await assertFinalTaskStatusGate(tx, {
      taskId: task.id,
      status: body.status,
      isFinalColumn: targetColumn.isFinal,
    });

    const ordered = [...laneTasks].sort((left, right) => {
      if (left.position === null && right.position !== null) return 1;
      if (right.position === null && left.position !== null) return -1;
      return (
        (left.position ?? 0) - (right.position ?? 0) ||
        left.id.localeCompare(right.id)
      );
    });
    const sourceTasks = ordered.filter(
      (row) => row.status === task.status && row.id !== task.id,
    );
    const destinationTasks =
      task.status === body.status
        ? sourceTasks
        : ordered.filter(
            (row) => row.status === body.status && row.id !== task.id,
          );
    const destinationIndex = Math.max(
      0,
      Math.min(Math.trunc(body.position), destinationTasks.length),
    );
    destinationTasks.splice(destinationIndex, 0, movingTask);

    if (task.status !== body.status) {
      for (const [position, row] of sourceTasks.entries()) {
        if (row.position === position) continue;
        await tx
          .update(schema.taskTable)
          .set({
            position,
            contentRevision: row.contentRevision + 1,
          })
          .where(
            and(
              eq(schema.taskTable.id, row.id),
              eq(schema.taskTable.projectId, link.resourceId),
            ),
          );
      }
    }
    for (const [position, row] of destinationTasks.entries()) {
      if (
        row.status === body.status &&
        row.columnId === targetColumn.id &&
        row.position === position
      ) {
        continue;
      }
      await tx
        .update(schema.taskTable)
        .set({
          status: body.status,
          columnId: targetColumn.id,
          position,
          contentRevision: row.contentRevision + 1,
        })
        .where(
          and(
            eq(schema.taskTable.id, row.id),
            eq(schema.taskTable.projectId, link.resourceId),
          ),
        );
    }
    await appendShareActionAudit(link, "task.move", tx);
    const [updated] = await tx
      .select({ contentRevision: schema.taskTable.contentRevision })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, task.id))
      .limit(1);
    if (!updated) throw new HTTPException(404, { message: "Not found" });
    return updated;
  });
  return { success: true, contentRevision: moved.contentRevision };
}

// SPEC-2026-10-08-kaneo-workspace-collaboration T7: anonymous writes through
// capability links. Bearer permission by design — every mutation is audited
// by share-link ID and the action surface is the minimum viable: basic task
// fields, document content CAS, goal check-in toggle/note. No deletes, no
// assignment, no settings, no agent control.
// SPEC-2026-10-22 full-project-share-link: every audit row now commits inside
// the same transaction as its mutation — an audit failure rolls back the
// mutation instead of leaving unattributed data behind.

function agentControlledRefusal() {
  return new HTTPException(403, {
    message:
      "This project is agent-controlled and does not accept public edits. Ask the owner for a workspace invite.",
  });
}

export async function publicCreateTask(
  link: ResolvedShareLink,
  body: {
    title: string;
    description?: string;
    status?: string;
    priority?: string;
    startDate?: string;
    dueDate?: string;
  },
) {
  if (await isProjectAgentControlled(link.resourceId)) {
    throw agentControlledRefusal();
  }
  if (body.description !== undefined) {
    assertNoAssetReferencesOnNewOwner(body.description);
  }

  const status = body.status || "to-do";
  const priority = body.priority || "no-priority";
  await assertValidTaskStatus(status, link.resourceId);
  assertValidPriority(priority);
  // P2-F1 fix: virtual statuses hide tasks from the board — not part of the
  // "basic task fields" an edit link grants.
  if (VIRTUAL_STATUSES.includes(status as (typeof VIRTUAL_STATUSES)[number])) {
    throw new HTTPException(400, {
      message: "Public links cannot set planned or archived status",
    });
  }

  const created = await db.transaction(async (tx) => {
    await lockProjectTaskLanes(tx, [link.resourceId]);
    const taskNumber = await claimTaskNumber(link.resourceId, tx);
    const [column] = await tx
      .select({ id: schema.columnTable.id })
      .from(schema.columnTable)
      .where(
        and(
          eq(schema.columnTable.projectId, link.resourceId),
          eq(schema.columnTable.slug, status),
        ),
      )
      .limit(1);
    if (!column) {
      throw new HTTPException(409, {
        message: "Task status column changed while acquiring project lock",
      });
    }
    const [maxPositionResult] = await tx
      .select({ maxPosition: max(schema.taskTable.position) })
      .from(schema.taskTable)
      .where(
        and(
          eq(schema.taskTable.projectId, link.resourceId),
          column?.id
            ? eq(schema.taskTable.columnId, column.id)
            : eq(schema.taskTable.status, status),
        ),
      );
    const nextPosition = (maxPositionResult?.maxPosition ?? 0) + 1;

    const [task] = await tx
      .insert(schema.taskTable)
      .values({
        projectId: link.resourceId,
        // Anonymous writes never assign a workspace user.
        userId: null,
        title: body.title,
        description: body.description ?? "",
        status,
        columnId: column?.id ?? null,
        position: nextPosition,
        startDate: body.startDate ? new Date(body.startDate) : null,
        dueDate: body.dueDate ? new Date(body.dueDate) : null,
        priority,
        number: taskNumber,
      })
      .returning();
    // Atomic mutation + audit: a failed audit insert rolls back the task.
    await appendShareActionAudit(link, "task.create", tx);
    return task;
  });

  if (!created) {
    throw new HTTPException(500, { message: "Failed to create task" });
  }

  return {
    id: created.id,
    title: created.title,
    number: created.number,
    status: created.status,
    priority: created.priority,
    // Content CAS token for subsequent edits through edit links.
    contentRevision: created.contentRevision,
  };
}

export async function publicUpdateTask(
  link: ResolvedShareLink,
  taskId: string,
  body: {
    title?: string;
    description?: string;
    status?: string;
    priority?: string;
    startDate?: string | null;
    dueDate?: string | null;
    expectedContentRevision: number;
  },
) {
  if (await isProjectAgentControlled(link.resourceId)) {
    throw agentControlledRefusal();
  }

  const [task] = await db
    .select()
    .from(schema.taskTable)
    .where(
      and(
        eq(schema.taskTable.id, taskId),
        eq(schema.taskTable.projectId, link.resourceId),
      ),
    )
    .limit(1);
  if (!task) {
    throw new HTTPException(404, { message: "Not found" });
  }
  // SPEC-2026-12-02-kaneo-agent-hidden-context-items: bearer guests can
  // never read or write an effectively hidden card.
  if (task.agentHidden || (await isTaskEffectivelyAgentHidden(task.id))) {
    throw new HTTPException(404, { message: "Not found" });
  }

  const updates: Partial<typeof schema.taskTable.$inferInsert> = {};
  if (body.title !== undefined) {
    updates.title = body.title;
  }
  if (body.description !== undefined) {
    updates.description = body.description;
  }
  if (body.priority !== undefined) {
    assertValidPriority(body.priority);
    updates.priority = body.priority;
  }
  if (body.status !== undefined && body.status !== task.status) {
    await assertValidTaskStatus(body.status, link.resourceId);
    if (
      VIRTUAL_STATUSES.includes(
        body.status as (typeof VIRTUAL_STATUSES)[number],
      )
    ) {
      throw new HTTPException(400, {
        message: "Public links cannot set planned or archived status",
      });
    }
    const column = await db.query.columnTable.findFirst({
      where: and(
        eq(schema.columnTable.projectId, link.resourceId),
        eq(schema.columnTable.slug, body.status),
      ),
    });
    updates.status = body.status;
    updates.columnId = column?.id ?? null;
  }
  if (body.startDate !== undefined) {
    updates.startDate = body.startDate ? new Date(body.startDate) : null;
  }
  if (body.dueDate !== undefined) {
    updates.dueDate = body.dueDate ? new Date(body.dueDate) : null;
  }

  const [updated] = await db.transaction(async (tx) => {
    await lockProjectTaskLanes(tx, [link.resourceId]);
    const currentLink = await lockCurrentShareLinkForWrite(tx, link, "edit");
    const [lockedTask] = await tx
      .select()
      .from(schema.taskTable)
      .where(
        and(
          eq(schema.taskTable.id, taskId),
          eq(schema.taskTable.projectId, link.resourceId),
        ),
      )
      .limit(1)
      .for("update");
    if (!lockedTask) {
      throw new HTTPException(404, { message: "Not found" });
    }
    await assertTaskContentRevision(tx, taskId, body.expectedContentRevision);
    if (body.description !== undefined) {
      await assertContentAssetReferencesAvailable(
        updates.description ?? null,
        { taskId },
        tx,
      );
    }
    if (updates.status !== undefined) {
      const [targetColumn] = await tx
        .select({ id: schema.columnTable.id })
        .from(schema.columnTable)
        .where(
          and(
            eq(schema.columnTable.projectId, link.resourceId),
            eq(schema.columnTable.slug, updates.status),
          ),
        )
        .limit(1);
      if (!targetColumn) {
        throw new HTTPException(400, { message: "Invalid task status" });
      }
      const [maxPositionResult] = await tx
        .select({ maxPosition: max(schema.taskTable.position) })
        .from(schema.taskTable)
        .where(
          and(
            eq(schema.taskTable.projectId, link.resourceId),
            targetColumn?.id
              ? eq(schema.taskTable.columnId, targetColumn.id)
              : eq(schema.taskTable.status, updates.status),
          ),
        );
      updates.columnId = targetColumn?.id ?? null;
      updates.position = (maxPositionResult?.maxPosition ?? 0) + 1;
    }
    const [row] = await tx
      .update(schema.taskTable)
      .set({
        ...updates,
        contentRevision: lockedTask.contentRevision + 1,
      })
      .where(
        and(
          eq(schema.taskTable.id, taskId),
          eq(schema.taskTable.projectId, link.resourceId),
        ),
      )
      .returning();
    if (!row) {
      return [] as (typeof row)[];
    }
    await appendShareActionAudit(currentLink, "task.update", tx);
    return [row];
  });
  if (!updated) {
    throw new HTTPException(404, { message: "Not found" });
  }

  if (task.description !== updated.description) {
    deleteOrphanedAssets(task.description, updated.description, {
      taskId,
    }).catch(() => {});
  }
  return {
    id: updated.id,
    title: updated.title,
    number: updated.number,
    status: updated.status,
    priority: updated.priority,
    // Optimistic concurrency token for the next edit; stale writes now
    // return 409 instead of last-write-wins.
    contentRevision: updated.contentRevision,
  };
}

export async function publicUpdateDocument(
  link: ResolvedShareLink,
  body: { title: string; content: string; revision: number },
) {
  const [document] = await db
    .select()
    .from(schema.documentTable)
    .where(eq(schema.documentTable.id, link.resourceId))
    .limit(1);
  if (!document || document.archivedAt !== null) {
    throw new HTTPException(404, { message: "Not found" });
  }

  const [updated] = await db.transaction(async (tx) => {
    await lockBindingProjectScope(tx, [document.projectId]);
    const currentLink = await lockCurrentShareLinkForWrite(tx, link, "edit");
    const [lockedDocument] = await tx
      .select()
      .from(schema.documentTable)
      .where(
        and(
          eq(schema.documentTable.id, link.resourceId),
          eq(schema.documentTable.projectId, document.projectId),
        ),
      )
      .for("update")
      .limit(1);
    if (!lockedDocument || lockedDocument.archivedAt !== null) {
      throw new HTTPException(404, { message: "Not found" });
    }
    await assertContentAssetReferencesAvailable(
      body.content,
      { documentId: lockedDocument.id },
      tx,
    );
    // SPEC-2026-12-06 T4: share writers are human-class — clear stale agent
    // attribution in the same CAS transaction; no new cross-surface refs.
    await assertNoNewCrossSurfaceReferences(
      body.content,
      lockedDocument.content,
      {
        documentId: lockedDocument.id,
        allowedSurface: "document",
        executor: tx,
      },
    );
    const [row] = await tx
      .update(schema.documentTable)
      .set({
        title: body.title,
        content: body.content,
        revision: body.revision + 1,
        lastEditedByAgentActor: null,
      })
      .where(
        and(
          eq(schema.documentTable.id, lockedDocument.id),
          eq(schema.documentTable.revision, body.revision),
        ),
      )
      .returning();
    if (!row) {
      return [] as (typeof row)[];
    }
    await appendShareActionAudit(currentLink, "document.update", tx);
    return [row];
  });
  if (!updated) {
    throw new HTTPException(409, {
      message: "Document was modified by someone else",
    });
  }

  if (document.content !== updated.content) {
    deleteOrphanedAssets(document.content, updated.content, {
      documentId: document.id,
    }).catch(() => {});
  }
  return {
    id: updated.id,
    title: updated.title,
    content: updated.content,
    revision: updated.revision,
  };
}

export async function publicToggleGoalCheckin(
  link: ResolvedShareLink,
  date: string,
) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new HTTPException(400, {
      message: "Date must be a calendar date formatted YYYY-MM-DD",
    });
  }

  const [goal] = await db
    .select()
    .from(schema.goalTable)
    .where(eq(schema.goalTable.id, link.resourceId))
    .limit(1);
  if (!goal) {
    throw new HTTPException(404, { message: "Not found" });
  }
  if (goal.archivedAt !== null) {
    throw new HTTPException(409, {
      message: "Goal is archived",
    });
  }

  const [existing] = await db
    .select()
    .from(schema.goalCheckinTable)
    .where(
      and(
        eq(schema.goalCheckinTable.goalId, link.resourceId),
        eq(schema.goalCheckinTable.checkInDate, date),
      ),
    )
    .limit(1);

  // P2-F2 fix: serialize the flip like the authenticated path so concurrent
  // anonymous submits cannot read the same state and cancel each other out.
  const row = await db.transaction(async (tx) => {
    const locked = existing
      ? (
          await tx
            .select()
            .from(schema.goalCheckinTable)
            .where(eq(schema.goalCheckinTable.id, existing.id))
            .for("update")
            .limit(1)
        )[0]
      : undefined;

    if (locked) {
      const [updated] = await tx
        .update(schema.goalCheckinTable)
        .set({
          // Anonymous writes are attributed to the link, not a user.
          completed: !locked.completed,
          checkedByUserId: null,
        })
        .where(eq(schema.goalCheckinTable.id, locked.id))
        .returning();
      await appendShareActionAudit(link, "goal.checkin.toggle", tx);
      return updated;
    }

    const [inserted] = await tx
      .insert(schema.goalCheckinTable)
      .values({
        goalId: link.resourceId,
        checkInDate: date,
        completed: true,
        checkedByUserId: null,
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
      await appendShareActionAudit(link, "goal.checkin.toggle", tx);
      return inserted;
    }

    // Lost a race with a concurrent insert: lock and flip.
    const [raced] = await tx
      .select()
      .from(schema.goalCheckinTable)
      .where(
        and(
          eq(schema.goalCheckinTable.goalId, link.resourceId),
          eq(schema.goalCheckinTable.checkInDate, date),
        ),
      )
      .for("update")
      .limit(1);
    if (!raced) {
      throw new HTTPException(500, { message: "Check-in race lost" });
    }
    const [updated] = await tx
      .update(schema.goalCheckinTable)
      .set({ completed: !raced.completed, checkedByUserId: null })
      .where(eq(schema.goalCheckinTable.id, raced.id))
      .returning();
    await appendShareActionAudit(link, "goal.checkin.toggle", tx);
    return updated;
  });

  if (!row) {
    throw new HTTPException(500, { message: "Failed to toggle check-in" });
  }

  return {
    id: row.id,
    checkInDate: row.checkInDate,
    completed: row.completed,
    note: row.note,
    noteRevision: row.noteRevision,
  };
}

export async function publicUpdateGoalNote(
  link: ResolvedShareLink,
  checkinId: string,
  body: { note: string; noteRevision: number },
) {
  const [checkin] = await db
    .select()
    .from(schema.goalCheckinTable)
    .where(
      and(
        eq(schema.goalCheckinTable.id, checkinId),
        eq(schema.goalCheckinTable.goalId, link.resourceId),
      ),
    )
    .limit(1);
  if (!checkin) {
    throw new HTTPException(404, { message: "Not found" });
  }

  const [goalSnapshot] = await db
    .select({ projectId: schema.goalTable.projectId })
    .from(schema.goalTable)
    .where(eq(schema.goalTable.id, link.resourceId))
    .limit(1);
  if (!goalSnapshot) throw new HTTPException(404, { message: "Not found" });

  const [updated] = await db.transaction(async (tx) => {
    if (goalSnapshot.projectId) {
      await lockBindingProjectScope(tx, [goalSnapshot.projectId]);
    }
    const currentLink = await lockCurrentShareLinkForWrite(tx, link, "edit");
    const [lockedGoal] = await tx
      .select()
      .from(schema.goalTable)
      .where(eq(schema.goalTable.id, link.resourceId))
      .for("update")
      .limit(1);
    if (
      !lockedGoal ||
      lockedGoal.archivedAt !== null ||
      lockedGoal.projectId !== goalSnapshot.projectId
    ) {
      throw new HTTPException(404, { message: "Not found" });
    }
    const [lockedCheckin] = await tx
      .select()
      .from(schema.goalCheckinTable)
      .where(
        and(
          eq(schema.goalCheckinTable.id, checkinId),
          eq(schema.goalCheckinTable.goalId, lockedGoal.id),
        ),
      )
      .for("update")
      .limit(1);
    if (!lockedCheckin) throw new HTTPException(404, { message: "Not found" });
    await assertContentAssetReferencesAvailable(
      body.note,
      { goalCheckinId: lockedCheckin.id },
      tx,
    );
    const [row] = await tx
      .update(schema.goalCheckinTable)
      .set({
        note: body.note,
        noteRevision: body.noteRevision + 1,
      })
      .where(
        and(
          eq(schema.goalCheckinTable.id, lockedCheckin.id),
          eq(schema.goalCheckinTable.noteRevision, body.noteRevision),
        ),
      )
      .returning();
    if (!row) {
      return [] as (typeof row)[];
    }
    await appendShareActionAudit(currentLink, "goal.checkin.note", tx);
    return [row];
  });
  if (!updated) {
    throw new HTTPException(409, {
      message: "Note was modified by someone else",
    });
  }

  if (checkin.note !== updated.note) {
    deleteOrphanedAssets(checkin.note, updated.note, {
      goalCheckinId: checkin.id,
    }).catch(() => {});
  }
  return {
    checkInDate: updated.checkInDate,
    completed: updated.completed,
    note: updated.note,
    noteRevision: updated.noteRevision,
  };
}
