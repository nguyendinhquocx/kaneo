import { and, asc, eq, isNull, max } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { assertNoActiveBindingTreeTouchesTasks } from "../../agent-session/binding-scope-guard";
import db from "../../database";
import {
  assetTable,
  columnTable,
  projectTable,
  shareLinkTable,
  taskTable,
} from "../../database/schema";
import { publishEvent } from "../../events";
import {
  assertFinalTaskStatusGate,
  assertTaskMoveExecutionGate,
} from "../../execution/finalization-gate";
import { assertTaskContentRevision } from "../content-revision";
import { lockProjectTaskLanes } from "../lock-project-task-lanes";
import { claimTaskNumber } from "./claim-task-numbers";

type DbOrTx = typeof db | Parameters<Parameters<typeof db.transaction>[0]>[0];

function isSameProjectMove(
  sourceProjectId: string,
  destinationProjectId: string,
) {
  return sourceProjectId === destinationProjectId;
}

async function resolveDestinationStatus(
  dbOrTx: DbOrTx,
  destinationProjectId: string,
  currentStatus: string,
  requestedStatus?: string,
) {
  const destinationColumns = await dbOrTx
    .select({
      id: columnTable.id,
      slug: columnTable.slug,
      position: columnTable.position,
      isFinal: columnTable.isFinal,
    })
    .from(columnTable)
    .where(eq(columnTable.projectId, destinationProjectId))
    .orderBy(asc(columnTable.position));

  if (destinationColumns.length === 0) {
    throw new HTTPException(400, {
      message: "Destination project does not have a workflow",
    });
  }

  const requestedColumn = requestedStatus
    ? destinationColumns.find((column) => column.slug === requestedStatus)
    : null;

  if (requestedStatus && !requestedColumn) {
    throw new HTTPException(400, {
      message: "Selected status is not valid for the destination project",
    });
  }

  const matchingCurrentColumn = destinationColumns.find(
    (column) => column.slug === currentStatus,
  );

  const resolvedColumn =
    requestedColumn ?? matchingCurrentColumn ?? destinationColumns[0];
  if (!resolvedColumn) {
    throw new HTTPException(400, {
      message: "Destination project does not have a usable workflow column",
    });
  }
  return resolvedColumn;
}

async function getNextTaskPosition(
  dbOrTx: DbOrTx,
  projectId: string,
  status: string,
  columnId: string,
) {
  const [maxPositionResult] = await dbOrTx
    .select({ maxPosition: max(taskTable.position) })
    .from(taskTable)
    .where(
      and(
        eq(taskTable.projectId, projectId),
        eq(taskTable.status, status),
        eq(taskTable.columnId, columnId),
      ),
    );

  return (maxPositionResult?.maxPosition ?? 0) + 1;
}

async function moveTask({
  taskId,
  destinationProjectId,
  destinationStatus,
  currentUserId,
  expectedContentRevision,
}: {
  taskId: string;
  destinationProjectId: string;
  destinationStatus?: string;
  currentUserId: string;
  expectedContentRevision: number;
}) {
  const [sourceSnapshot] = await db
    .select({ projectId: taskTable.projectId })
    .from(taskTable)
    .where(eq(taskTable.id, taskId))
    .limit(1);
  if (!sourceSnapshot) {
    throw new HTTPException(404, { message: "Task not found" });
  }

  const { movedTask, existingTask, sourceProject, destinationProject } =
    await db.transaction(async (tx) => {
      await lockProjectTaskLanes(tx, [
        sourceSnapshot.projectId,
        destinationProjectId,
      ]);
      const [lockedTask] = await tx
        .select()
        .from(taskTable)
        .where(eq(taskTable.id, taskId))
        .limit(1)
        .for("update");

      if (!lockedTask || lockedTask.projectId !== sourceSnapshot.projectId) {
        throw new HTTPException(409, {
          message: "Task project changed; refresh and retry the move",
        });
      }
      await assertNoActiveBindingTreeTouchesTasks(
        tx,
        [sourceSnapshot.projectId, destinationProjectId],
        [taskId],
      );

      // Cross-project move is an ordinary content edit: CAS + bump. Any
      // task-scoped share link anchored to this card dies with the move —
      // the same transaction that relocates the card revokes its capability.
      await assertTaskContentRevision(tx, taskId, expectedContentRevision);
      await tx
        .update(shareLinkTable)
        .set({ revokedAt: new Date() })
        .where(
          and(
            eq(shareLinkTable.resourceType, "task"),
            eq(shareLinkTable.resourceId, taskId),
            isNull(shareLinkTable.revokedAt),
          ),
        );

      if (isSameProjectMove(lockedTask.projectId, destinationProjectId)) {
        throw new HTTPException(400, {
          message: "Task is already in that project",
        });
      }

      const [sourceProject, destinationProject] = await Promise.all([
        tx.query.projectTable.findFirst({
          where: eq(projectTable.id, lockedTask.projectId),
        }),
        tx.query.projectTable.findFirst({
          where: eq(projectTable.id, destinationProjectId),
        }),
      ]);

      if (!sourceProject || !destinationProject) {
        throw new HTTPException(404, {
          message: "Project not found",
        });
      }

      if (sourceProject.workspaceId !== destinationProject.workspaceId) {
        throw new HTTPException(400, {
          message: "Tasks can only be moved within the same workspace",
        });
      }

      await assertTaskMoveExecutionGate(tx, taskId);

      const resolvedColumn = await resolveDestinationStatus(
        tx,
        destinationProjectId,
        lockedTask.status,
        destinationStatus,
      );

      await assertFinalTaskStatusGate(tx, {
        taskId,
        status: resolvedColumn.slug,
        isFinalColumn: resolvedColumn.isFinal === true,
      });

      const [nextTaskNumber, nextPosition] = await Promise.all([
        claimTaskNumber(destinationProjectId, tx),
        getNextTaskPosition(
          tx,
          destinationProjectId,
          resolvedColumn.slug,
          resolvedColumn.id,
        ),
      ]);

      const [updatedTask] = await tx
        .update(taskTable)
        .set({
          projectId: destinationProjectId,
          status: resolvedColumn.slug,
          columnId: resolvedColumn.id,
          number: nextTaskNumber,
          position: nextPosition,
          contentRevision: lockedTask.contentRevision + 1,
        })
        .where(eq(taskTable.id, taskId))
        .returning();

      if (!updatedTask) {
        throw new HTTPException(500, {
          message: "Failed to move task",
        });
      }

      await tx
        .update(assetTable)
        .set({ projectId: destinationProjectId })
        .where(eq(assetTable.taskId, taskId));

      return {
        movedTask: updatedTask,
        existingTask: lockedTask,
        sourceProject,
        destinationProject,
      };
    });

  await publishEvent("task.moved", {
    taskId,
    type: "moved",
    userId: currentUserId,
    fromProjectId: sourceProject.id,
    fromProjectName: sourceProject.name,
    toProjectId: destinationProject.id,
    toProjectName: destinationProject.name,
    oldStatus: existingTask.status,
    newStatus: movedTask.status,
  });

  return {
    task: movedTask,
    sourceProjectId: sourceProject.id,
    destinationProjectId: destinationProject.id,
  };
}

export default moveTask;
