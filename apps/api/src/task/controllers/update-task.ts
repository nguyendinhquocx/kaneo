import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { columnTable, taskTable } from "../../database/schema";
import { publishEvent } from "../../events";
import {
  assertFinalTaskStatusGate,
  assertFullRunFieldsImmutable,
} from "../../execution/finalization-gate";
import {
  assertContentAssetReferencesAvailable,
  deleteOrphanedAssets,
} from "../../storage/cleanup-assets";
import { assertTaskContentRevision } from "../content-revision";
import { lockProjectTaskLanes } from "../lock-project-task-lanes";
import { assertTaskAssigneeInWorkspace } from "../validate-task-assignee";
import { assertValidTaskStatus } from "../validate-task-fields";

async function updateTask(
  id: string,
  title: string,
  status: string,
  startDate: Date | undefined,
  dueDate: Date | undefined,
  projectId: string,
  workspaceId: string,
  description: string,
  priority: string,
  position: number,
  expectedContentRevision: number,
  userId?: string,
  currentUserId?: string,
) {
  const [snapshot] = await db
    .select({
      projectId: taskTable.projectId,
      status: taskTable.status,
      position: taskTable.position,
    })
    .from(taskTable)
    .where(eq(taskTable.id, id))
    .limit(1);
  if (!snapshot) {
    throw new HTTPException(404, { message: "Task not found" });
  }
  if (projectId !== snapshot.projectId) {
    throw new HTTPException(400, {
      message: "Use the task move endpoint to move tasks between projects",
    });
  }
  const { existingTask, updatedTask } = await db.transaction(async (tx) => {
    // Every content mutation joins the project serialization point before
    // locking its task, even when status/position are unchanged.
    await lockProjectTaskLanes(tx, [projectId]);
    const [lockedTask] = await tx
      .select()
      .from(taskTable)
      .where(eq(taskTable.id, id))
      .limit(1)
      .for("update");

    if (!lockedTask) {
      throw new HTTPException(404, { message: "Task not found" });
    }

    if (expectedContentRevision !== undefined) {
      await assertTaskContentRevision(tx, id, expectedContentRevision);
    }
    if (projectId !== lockedTask.projectId) {
      throw new HTTPException(400, {
        message: "Use the task move endpoint to move tasks between projects",
      });
    }
    if (
      lockedTask.status !== snapshot.status ||
      lockedTask.position !== snapshot.position
    ) {
      throw new HTTPException(409, {
        message: "Task lane changed; refresh and retry the update",
      });
    }

    await assertContentAssetReferencesAvailable(
      description,
      { taskId: id },
      tx,
    );

    // SPEC-kaneo-r10c-description-guard-v0-1 (Fix 1)
    await assertFullRunFieldsImmutable(tx, {
      taskId: id,
      nextTitle: title,
      nextDescription: description,
      existingTitle: lockedTask.title,
      existingDescription: lockedTask.description ?? "",
    });

    await assertValidTaskStatus(status, projectId);
    await assertTaskAssigneeInWorkspace(tx, userId, workspaceId);

    const [column] = await tx
      .select({ id: columnTable.id, isFinal: columnTable.isFinal })
      .from(columnTable)
      .where(
        and(eq(columnTable.projectId, projectId), eq(columnTable.slug, status)),
      )
      .limit(1);

    await assertFinalTaskStatusGate(tx, {
      taskId: id,
      status,
      isFinalColumn: column?.isFinal === true,
    });

    const [updatedTask] = await tx
      .update(taskTable)
      .set({
        title,
        status,
        columnId: column?.id ?? null,
        startDate: startDate || null,
        dueDate: dueDate || null,
        projectId,
        description,
        priority,
        position,
        userId: userId || null,
        // Ordinary content edit: advance the CAS token, never taskRevision.
        contentRevision: lockedTask.contentRevision + 1,
      })
      .where(eq(taskTable.id, id))
      .returning();

    if (!updatedTask) {
      throw new HTTPException(500, {
        message: "Failed to update task",
      });
    }

    return { existingTask: lockedTask, updatedTask };
  });
  if (existingTask.status !== status) {
    await publishEvent("task.status_changed", {
      taskId: updatedTask.id,
      projectId: updatedTask.projectId,
      userId: currentUserId,
      oldStatus: existingTask.status,
      newStatus: status,
      title: updatedTask.title,
      assigneeId: updatedTask.userId,
      type: "status_changed",
    });

    await publishEvent("task-relation.refresh", {
      projectId: updatedTask.projectId,
      userId: currentUserId,
    });
  }

  await publishEvent("task.updated", {
    taskId: updatedTask.id,
    projectId: updatedTask.projectId,
    title: updatedTask.title,
    status: updatedTask.status,
    userId: currentUserId,
  });

  if (existingTask.description !== description) {
    deleteOrphanedAssets(existingTask.description, description, {
      taskId: id,
    }).catch(() => {});
  }

  return updatedTask;
}

export default updateTask;
