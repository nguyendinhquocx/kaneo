// SPEC-2026-12-02-kaneo-agent-hidden-context-items T2: owner subtask
// create. One transaction inserts the child task, the subtask relation and
// the idempotency receipt; appends at the end of the sibling order; never
// rewrites existing subtasks.
//
// Hidden placement rule (owner-confirmed): `agentHidden=true` is accepted
// only directly under the root card (active binding root when one exists on
// the parent's tree, otherwise the topmost same-project ancestor) or under a
// parent that is already effectively hidden (inherited). A deep shared
// parent answers 422 BEFORE any mutation — no task, relation or receipt row.
// Under an inherited-hidden parent the server persists agentHidden=true
// even when a stale client sends false. A shared addition bumps the parent
// contentRevision; a hidden-only addition does not.
import { and, eq, max } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../../database";
import { publishEvent } from "../../events";
import { classifyHiddenChildPlacement } from "../agent-hidden-visibility";
import { assertTaskContentRevision } from "../content-revision";
import { lockBindingProjectScope } from "../lock-binding-project-scope";
import { lockProjectTaskLanes } from "../lock-project-task-lanes";
import {
  fingerprintOwnerRequest,
  OWNER_OPERATION_SUBTASK_CREATE,
  receiptConflict,
  receiptGone,
  recordOwnerMutationReceipt,
  resolveOwnerMutationReceipt,
} from "../owner-mutation-receipt";
import {
  assertValidPriority,
  assertValidTaskStatus,
  VIRTUAL_STATUSES,
} from "../validate-task-fields";
import { claimTaskNumber } from "./claim-task-numbers";

export type CreateOwnerSubtaskResult = {
  task: {
    id: string;
    number: number | null;
    title: string;
    status: string;
    priority: string | null;
    agentHidden: boolean;
    effectiveAgentHidden: boolean;
    contentRevision: number;
  };
  relation: {
    id: string;
    sourceTaskId: string;
    targetTaskId: string;
    position: number;
  };
  parentContentRevision: number;
  replayed: boolean;
};

export default async function createOwnerSubtask(input: {
  parentTaskId: string;
  workspaceId: string;
  userId: string;
  title: string;
  agentHidden?: boolean;
  expectedParentContentRevision: number;
  clientActionKey?: string;
}): Promise<CreateOwnerSubtaskResult> {
  const [parentSnapshot] = await db
    .select({
      id: schema.taskTable.id,
      projectId: schema.taskTable.projectId,
      status: schema.taskTable.status,
    })
    .from(schema.taskTable)
    .innerJoin(
      schema.projectTable,
      eq(schema.taskTable.projectId, schema.projectTable.id),
    )
    .where(
      and(
        eq(schema.taskTable.id, input.parentTaskId),
        eq(schema.projectTable.workspaceId, input.workspaceId),
      ),
    )
    .limit(1);
  if (!parentSnapshot) {
    throw new HTTPException(404, { message: "Task not found" });
  }

  const requestedHidden = input.agentHidden === true;
  const status = "to-do";
  const priority = "no-priority";
  // Existing defaults: new subtasks get the project's default status lane
  // and no priority, exactly like the binding-card create path.
  await assertValidTaskStatus(status, parentSnapshot.projectId);
  if (VIRTUAL_STATUSES.includes(status as (typeof VIRTUAL_STATUSES)[number])) {
    throw new HTTPException(400, {
      message: "Subtasks cannot be created with planned or archived status",
    });
  }
  assertValidPriority(priority);

  const fingerprint = fingerprintOwnerRequest({
    title: input.title,
    agentHidden: requestedHidden,
    parentTaskId: input.parentTaskId,
  });

  const hasReceiptKey = Boolean(input.clientActionKey);
  if (hasReceiptKey) {
    const resolution = await resolveOwnerMutationReceipt(db, {
      actorUserId: input.userId,
      operation: OWNER_OPERATION_SUBTASK_CREATE,
      clientActionKey: input.clientActionKey!,
      fingerprint,
    });
    if (resolution.kind === "deleted" || resolution.kind === "expired") {
      throw receiptGone();
    }
    if (resolution.kind === "replayed") {
      const [child] = await db
        .select()
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, resolution.receipt.resultTaskId ?? ""))
        .limit(1);
      const [relation] = resolution.receipt.resultTaskId
        ? await db
            .select()
            .from(schema.taskRelationTable)
            .where(
              and(
                eq(schema.taskRelationTable.sourceTaskId, input.parentTaskId),
                eq(
                  schema.taskRelationTable.targetTaskId,
                  resolution.receipt.resultTaskId,
                ),
                eq(schema.taskRelationTable.relationType, "subtask"),
              ),
            )
            .limit(1)
        : [];
      if (!child || !relation) {
        // The child or its relation disappeared outside the delete policy
        // (should not happen); treat as gone rather than recreating.
        throw receiptGone();
      }
      return {
        task: {
          id: child.id,
          number: child.number,
          title: child.title,
          status: child.status,
          priority: child.priority,
          agentHidden: child.agentHidden,
          effectiveAgentHidden: child.agentHidden,
          contentRevision: child.contentRevision,
        },
        relation: {
          id: relation.id,
          sourceTaskId: relation.sourceTaskId,
          targetTaskId: relation.targetTaskId,
          position: relation.position,
        },
        parentContentRevision: await currentParentRevision(input.parentTaskId),
        replayed: true,
      };
    }
  }

  const result = await db.transaction(
    async (tx): Promise<CreateOwnerSubtaskResult> => {
      await lockProjectTaskLanes(tx, [parentSnapshot.projectId]);
      await lockBindingProjectScope(tx, [parentSnapshot.projectId]);
      const [lockedParent] = await tx
        .select()
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, input.parentTaskId))
        .for("update")
        .limit(1);
      if (
        !lockedParent ||
        lockedParent.projectId !== parentSnapshot.projectId
      ) {
        throw new HTTPException(404, { message: "Task not found" });
      }
      await assertTaskContentRevision(
        tx,
        input.parentTaskId,
        input.expectedParentContentRevision,
      );

      // Placement rule BEFORE any mutation (422 leaves no rows behind).
      // Classification always runs: under an effectively hidden parent the
      // server persists agentHidden=true even when a stale client sends
      // false, so a later reparent can never leak the branch.
      let effectiveHidden = requestedHidden;
      const placement = await classifyHiddenChildPlacement(
        input.parentTaskId,
        tx,
      );
      if (placement === "inherited_hidden") {
        effectiveHidden = true;
      } else if (placement === "shared_only" && requestedHidden) {
        throw new HTTPException(422, {
          message:
            "agentHidden is only allowed directly under the root card or inside an already hidden branch",
        });
      }

      // Replay under the lock: a racing same-key transaction may have won
      // between the preflight and the lock; dedupe before inserting.
      if (hasReceiptKey) {
        const resolution = await resolveOwnerMutationReceipt(tx, {
          actorUserId: input.userId,
          operation: OWNER_OPERATION_SUBTASK_CREATE,
          clientActionKey: input.clientActionKey!,
          fingerprint,
        });
        if (resolution.kind === "deleted" || resolution.kind === "expired") {
          throw receiptGone();
        }
        if (resolution.kind === "replayed") {
          const [child] = await tx
            .select()
            .from(schema.taskTable)
            .where(
              eq(schema.taskTable.id, resolution.receipt.resultTaskId ?? ""),
            )
            .limit(1);
          const [relation] = resolution.receipt.resultTaskId
            ? await tx
                .select()
                .from(schema.taskRelationTable)
                .where(
                  and(
                    eq(
                      schema.taskRelationTable.sourceTaskId,
                      input.parentTaskId,
                    ),
                    eq(
                      schema.taskRelationTable.targetTaskId,
                      resolution.receipt.resultTaskId,
                    ),
                    eq(schema.taskRelationTable.relationType, "subtask"),
                  ),
                )
                .limit(1)
            : [];
          if (child && relation) {
            return {
              task: {
                id: child.id,
                number: child.number,
                title: child.title,
                status: child.status,
                priority: child.priority,
                agentHidden: child.agentHidden,
                effectiveAgentHidden: child.agentHidden,
                contentRevision: child.contentRevision,
              },
              relation: {
                id: relation.id,
                sourceTaskId: relation.sourceTaskId,
                targetTaskId: relation.targetTaskId,
                position: relation.position,
              },
              parentContentRevision: lockedParent.contentRevision,
              replayed: true,
            };
          }
          throw receiptGone();
        }
      }

      const [column] = await tx
        .select({ id: schema.columnTable.id })
        .from(schema.columnTable)
        .where(
          and(
            eq(schema.columnTable.projectId, parentSnapshot.projectId),
            eq(schema.columnTable.slug, status),
          ),
        )
        .limit(1);
      if (!column) {
        throw new HTTPException(409, {
          message: "Task status column changed while acquiring project lock",
        });
      }
      const taskNumber = await claimTaskNumber(parentSnapshot.projectId, tx);
      const [child] = await tx
        .insert(schema.taskTable)
        .values({
          projectId: parentSnapshot.projectId,
          title: input.title,
          description: null,
          status,
          columnId: column.id,
          priority,
          position: 0,
          number: taskNumber,
          agentHidden: effectiveHidden,
        })
        .returning();
      if (!child) {
        throw new HTTPException(500, { message: "Failed to create subtask" });
      }
      const [maxEdgePosition] = await tx
        .select({ value: max(schema.taskRelationTable.position) })
        .from(schema.taskRelationTable)
        .where(
          and(
            eq(schema.taskRelationTable.sourceTaskId, input.parentTaskId),
            eq(schema.taskRelationTable.relationType, "subtask"),
          ),
        );
      const [relation] = await tx
        .insert(schema.taskRelationTable)
        .values({
          sourceTaskId: input.parentTaskId,
          targetTaskId: child.id,
          relationType: "subtask",
          position: (maxEdgePosition?.value ?? -1) + 1,
        })
        .returning();
      if (!relation) {
        throw new HTTPException(500, { message: "Failed to link subtask" });
      }

      // Shared structure change bumps the parent CAS token; a hidden-only
      // addition is invisible to agents and must not invalidate their CAS.
      let parentContentRevision = lockedParent.contentRevision;
      if (!effectiveHidden) {
        const [bumped] = await tx
          .update(schema.taskTable)
          .set({ contentRevision: lockedParent.contentRevision + 1 })
          .where(eq(schema.taskTable.id, input.parentTaskId))
          .returning({ contentRevision: schema.taskTable.contentRevision });
        if (!bumped)
          throw new HTTPException(404, { message: "Task not found" });
        parentContentRevision = bumped.contentRevision;
      }

      if (hasReceiptKey) {
        await recordOwnerMutationReceipt(tx, {
          actorUserId: input.userId,
          operation: OWNER_OPERATION_SUBTASK_CREATE,
          clientActionKey: input.clientActionKey!,
          fingerprint,
          resultTaskId: child.id,
        });
      }

      return {
        task: {
          id: child.id,
          number: child.number,
          title: child.title,
          status: child.status,
          priority: child.priority,
          agentHidden: child.agentHidden,
          effectiveAgentHidden: child.agentHidden,
          contentRevision: child.contentRevision,
        },
        relation: {
          id: relation.id,
          sourceTaskId: relation.sourceTaskId,
          targetTaskId: relation.targetTaskId,
          position: relation.position,
        },
        parentContentRevision,
        replayed: false,
      };
    },
  );

  if (!result.replayed) {
    await publishEvent("task.created", {
      taskId: result.task.id,
      projectId: parentSnapshot.projectId,
      userId: input.userId,
    });
    await publishEvent("task-relation.created", {
      id: result.relation.id,
      taskId: input.parentTaskId,
      sourceTaskId: input.parentTaskId,
      targetTaskId: result.task.id,
      projectId: parentSnapshot.projectId,
      userId: input.userId,
    });
  }
  return result;
}

async function currentParentRevision(parentTaskId: string): Promise<number> {
  const [parent] = await db
    .select({ contentRevision: schema.taskTable.contentRevision })
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, parentTaskId))
    .limit(1);
  if (!parent) throw receiptConflict();
  return parent.contentRevision;
}
