// SPEC-2026-11-30-kaneo-agent-comment-collaboration T1: shared account-
// scoped comment creation service for every Pi/Li comment writer. Identity
// resolution happens server-side from the caller's own presence/binding
// rows: sessionId arrives from the runtime context (never a model argument
// to trust), principal/host come from the owned principal row, title comes
// from presence. Nothing in the request body can override identity,
// writer class, share class, or the binding snapshot.
//
// Trust ceiling (spec §1): presence announce uses the account credential
// and the client sends host/title, so another holder of the same account
// key can still assert a different session/principal. This is account-
// scoped attribution, not per-process attestation.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";
import { publishEvent } from "../events";
import { getPhaseCardContext } from "../execution/phase-progress";
import {
  assertContentAssetReferencesAvailable,
  extractAssetIds,
} from "../storage/cleanup-assets";
import { lockBindingProjectScope } from "../task/lock-binding-project-scope";
import { assertUserWorkspacePermission } from "../utils/require-workspace-permission";
import {
  AGENT_ACTOR_EVENT_KEY,
  AGENT_ACTOR_VERSION,
  AGENT_SESSION_SOURCE,
  type AgentActor,
  type AgentActorBindingSnapshot,
  clampSessionTitle,
} from "./agent-actor";
import {
  type AgentCommentNotificationInput,
  notifyAgentCommentRecipients,
} from "./agent-comment-notifications";
import {
  type AgentSessionBinding,
  getOwnedAgentPrincipal,
} from "./binding-service";
import { PRESENCE_TTL_MS } from "./presence-service";
import {
  enqueueSessionMentions,
  listSessionMessageReceiptsForComment,
  presentSessionMessageReceipt,
} from "./session-message-service";

type CommentTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type CommentExecutor = typeof db | CommentTransaction;

export type AgentCommentChannel =
  // Generic unbound runtime comment (POST /api/agent-session/comments).
  | "generic"
  // Comment-only cross-card tool route (POST /api/agent-session/collaboration-comments).
  | "collaboration"
  // Upload-asset auto-comment (POST /api/agent-session/comments/assets).
  | "asset_auto";

export type CreatedAgentComment =
  typeof schema.activityTable.$inferSelect & {
    sessionMessageReceipts?: ReturnType<typeof presentSessionMessageReceipt>[];
  };

// Same key space as binding-service/presence-service so bind/unbind,
// announce and comment creation serialize on one exact session id.
async function lockSessionIdentity(tx: CommentTransaction, sessionId: string) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`session:${sessionId}`}))`,
  );
}

export async function resolveAgentSessionIdentity(input: {
  userId: string;
  sessionId: string;
  executor?: CommentExecutor;
}): Promise<{
  principal: typeof schema.agentPrincipalTable.$inferSelect;
  presence: typeof schema.agentSessionPresenceTable.$inferSelect;
  binding: AgentSessionBinding | null;
}> {
  const executor = input.executor ?? db;
  const [presence] = await executor
    .select()
    .from(schema.agentSessionPresenceTable)
    .where(eq(schema.agentSessionPresenceTable.sessionId, input.sessionId))
    .limit(1);
  if (!presence) {
    throw new HTTPException(403, {
      message: "unknown agent session for this account",
    });
  }
  const principal = await getOwnedAgentPrincipal(
    input.userId,
    presence.agentPrincipalId,
    executor,
  );
  const [binding] = await executor
    .select()
    .from(schema.agentSessionBindingTable)
    .where(
      and(
        eq(schema.agentSessionBindingTable.sessionId, input.sessionId),
        eq(schema.agentSessionBindingTable.status, "active"),
      ),
    )
    .limit(1);
  if (binding) {
    if (binding.agentPrincipalId !== principal.id) {
      // Presence and binding disagree about the owning principal: fail
      // closed instead of attributing the comment to a stale identity.
      throw new HTTPException(409, { message: "stale_agent_session" });
    }
  } else {
    // Unbound runtime comment: presence must still be fresh (spec §4.2).
    const freshCutoff = new Date(Date.now() - PRESENCE_TTL_MS);
    if (presence.lastSeenAt < freshCutoff) {
      throw new HTTPException(403, { message: "stale_agent_session" });
    }
  }
  return { principal, presence, binding: binding ?? null };
}

function sessionBoundFailClosed() {
  return new HTTPException(409, {
    message:
      "session is bound; use the collaboration-comments route for cross-card comments",
  });
}

async function loadSnapshotRoot(
  executor: CommentExecutor,
  binding: AgentSessionBinding,
): Promise<AgentActorBindingSnapshot | null> {
  const [rootTask] = await executor
    .select({
      taskId: schema.taskTable.id,
      taskNumber: schema.taskTable.number,
      taskTitle: schema.taskTable.title,
    })
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, binding.taskId))
    .limit(1);
  if (!rootTask) return null;
  return {
    taskId: rootTask.taskId,
    taskNumber: rootTask.taskNumber,
    taskTitle: rootTask.taskTitle,
  };
}

async function findIdempotentComment(
  executor: CommentExecutor,
  input: {
    taskId: string;
    idempotencyKey: string;
    sessionId: string;
    channel: AgentCommentChannel;
  },
) {
  // The key is scoped to the requesting session AND channel: two different
  // sessions (or operations) reusing the same key must never receive each
  // other's comment as a "duplicate".
  const [row] = await executor
    .select()
    .from(schema.activityTable)
    .where(
      and(
        eq(schema.activityTable.taskId, input.taskId),
        eq(schema.activityTable.type, "comment"),
        eq(schema.activityTable.externalSource, AGENT_SESSION_SOURCE),
        sql`${schema.activityTable.eventData} ->> 'agentCommentIdempotencyKey' = ${input.idempotencyKey}`,
        sql`${schema.activityTable.eventData} -> 'agentActor' ->> 'sessionId' = ${input.sessionId}`,
        sql`${schema.activityTable.eventData} ->> 'agentCommentChannel' = ${input.channel}`,
      ),
    )
    .orderBy(desc(schema.activityTable.createdAt))
    .limit(1);
  return row ?? null;
}

/**
 * Create one agent-session comment. Runs the whole resolve → snapshot →
 * insert sequence in ONE transaction with the established lock order
 * (spec §4.3): session advisory lock first, then source/target project
 * scope, then task rows sorted by id, then the binding/presence recheck,
 * then the insert. A comment transaction that wins the race against a
 * bind/rebind/unbind stores the old snapshot (or null) consistently; a
 * binding mutation that wins either resolves the new generation or fails
 * stale. Mixed snapshots across generations are impossible because every
 * party serializes on the same session advisory lock first.
 */
type CommentInsertOutcome = {
  row: CreatedAgentComment;
  sessionReceipts?: ReturnType<typeof presentSessionMessageReceipt>[];
  // SPEC-2026-12-02 T1: notifications only fire for the ONE insert that
  // won the idempotency race; a retry that found the existing comment is
  // silent (at-most-once best-effort).
  inserted: boolean;
  notificationContext: Omit<
    AgentCommentNotificationInput,
    "accountUserId" | "commentContent"
  > | null;
};

export async function createAgentSessionComment(input: {
  userId: string;
  taskId: string;
  content: string;
  sessionId: string;
  channel: AgentCommentChannel;
  idempotencyKey?: string;
  mentionSessionIds?: string[];
}): Promise<CreatedAgentComment> {
  const mentionSessionIds = [...new Set(input.mentionSessionIds ?? [])];
  const trimmedContent = input.content.trim();
  if (!trimmedContent) {
    throw new HTTPException(400, { message: "Comment content is required" });
  }
  const idempotencyKey = input.idempotencyKey?.trim()
    ? input.idempotencyKey.trim().slice(0, 128)
    : undefined;

  // Fast pre-check for route-level diagnostics (the transaction re-proves
  // everything under lock). The target must exist and the caller must hold
  // task:update on its workspace — the same permission surface as the
  // existing comment routes, never a weaker agent path.
  const [preTarget] = await db
    .select({ projectId: schema.taskTable.projectId })
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, input.taskId))
    .limit(1);
  if (!preTarget) throw new HTTPException(404, { message: "Not found" });
  const [preProject] = await db
    .select({ workspaceId: schema.projectTable.workspaceId })
    .from(schema.projectTable)
    .where(eq(schema.projectTable.id, preTarget.projectId))
    .limit(1);
  if (!preProject) throw new HTTPException(404, { message: "Not found" });
  await assertUserWorkspacePermission(
    input.userId,
    preProject.workspaceId,
    { task: ["update"] },
  );

  const created: CommentInsertOutcome = await db.transaction(async (tx) => {
    // 1. Session advisory lock — same key space as bind/unbind/announce.
    await lockSessionIdentity(tx, input.sessionId);

    // Idempotent retry: same channel + task + key returns the original
    // comment instead of duplicating it.
    if (idempotencyKey) {
      const existing = await findIdempotentComment(tx, {
        taskId: input.taskId,
        idempotencyKey,
        sessionId: input.sessionId,
        channel: input.channel,
      });
      if (existing) {
        const sessionReceipts =
          mentionSessionIds.length > 0
            ? (
                await listSessionMessageReceiptsForComment(
                  tx,
                  existing.id,
                  idempotencyKey ?? null,
                )
              ).map(presentSessionMessageReceipt)
            : undefined;
        return { row: existing, inserted: false, notificationContext: null, sessionReceipts };
      }
    }

    // 2. Identity resolution (presence + owned principal + active binding).
    const { principal, presence, binding } = await resolveAgentSessionIdentity({
      userId: input.userId,
      sessionId: input.sessionId,
      executor: tx,
    });
    if (input.channel === "generic" && binding) {
      throw sessionBoundFailClosed();
    }

    // 3. Snapshot root BEFORE locking the target (binding.taskId is stable
    // under the session lock; its row content is read after project locks).
    const snapshotRootTaskId = binding?.taskId ?? null;
    const sourceProjectId = binding?.projectId ?? null;

    // 4. Target project row + advisory scope lock, sorted. Source project
    // joins the same mutex so cross-project races keep one global order.
    await lockBindingProjectScope(
      tx,
      [preTarget.projectId, sourceProjectId].filter(
        (projectId): projectId is string => Boolean(projectId),
      ),
    );

    // 5. Lock task rows (source root + target) in id order.
    const taskIdsToLock = [...new Set([input.taskId, snapshotRootTaskId])]
      .filter((taskId): taskId is string => Boolean(taskId))
      .sort();
    const lockedTasks = new Map<string, typeof schema.taskTable.$inferSelect>();
    for (const taskId of taskIdsToLock) {
      const [locked] = await tx
        .select()
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, taskId))
        .for("update")
        .limit(1);
      if (!locked) throw new HTTPException(404, { message: "Not found" });
      lockedTasks.set(locked.id, locked);
    }
    const lockedTarget = lockedTasks.get(input.taskId);
    if (!lockedTarget || lockedTarget.projectId !== preTarget.projectId) {
      throw new HTTPException(404, { message: "Not found" });
    }
    // Re-prove task:update under the row locks — a revocation that landed
    // between the route pre-check and this transaction must not commit a
    // comment on the locked task's CURRENT project/workspace.
    const [lockedProject] = await tx
      .select({ workspaceId: schema.projectTable.workspaceId })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, lockedTarget.projectId))
      .limit(1);
    if (!lockedProject) {
      throw new HTTPException(404, { message: "Not found" });
    }
    await assertUserWorkspacePermission(
      input.userId,
      lockedProject.workspaceId,
      { task: ["update"] },
      tx,
    );

    // 6. Re-resolve identity under the row locks — a bind/unbind that won
    // the race resolves the new generation here or the freshness check
    // fails; a mixed snapshot across generations cannot commit because the
    // session advisory lock serializes every mutation of this identity.
    const refreshed = await resolveAgentSessionIdentity({
      userId: input.userId,
      sessionId: input.sessionId,
      executor: tx,
    });
    const finalBinding = refreshed.binding;
    if (input.channel === "generic" && finalBinding) {
      throw sessionBoundFailClosed();
    }
    if (input.channel === "asset_auto" && finalBinding) {
      // Spec §4.2: bound asset comments go through the binding-specific
      // handler — classifying a bound-origin write as legacy `member` here
      // would leak it into reduced shares.
      throw new HTTPException(409, {
        message:
          "session is bound; use the binding asset flow for asset comments",
      });
    }

    // 7. Phase-card / FULL-run fence on the TARGET (spec §4.3).
    const phaseContext = await getPhaseCardContext(tx, lockedTarget.id);
    if (phaseContext.isPhaseChild) {
      throw new HTTPException(409, {
        message: "phase_card_guard: target task is a phase child card",
      });
    }
    if (phaseContext.isFullRun) {
      throw new HTTPException(409, {
        message:
          "use_phase_progress: agent session comments must not target a FULL run task",
      });
    }

    // 8. Asset references must exist on the target task.
    await assertContentAssetReferencesAvailable(
      trimmedContent,
      { taskId: lockedTarget.id },
      tx,
    );
    if (input.channel === "asset_auto") {
      // Server confirms the asset/task relation for upload auto-comments:
      // the content must reference at least one asset, and every referenced
      // asset id must already belong to this task.
      const referencedIds = [...extractAssetIds(trimmedContent)];
      if (referencedIds.length === 0) {
        throw new HTTPException(400, {
          message: "Asset auto-comment must reference an uploaded asset",
        });
      }
      {
        const known = await tx
          .select({ id: schema.assetTable.id })
          .from(schema.assetTable)
          .where(
            and(
              eq(schema.assetTable.taskId, lockedTarget.id),
              eq(schema.assetTable.surface, "comment"),
              referencedIds.length > 0
                ? inArray(schema.assetTable.id, referencedIds)
                : undefined,
            ),
          );
        const knownIds = new Set(known.map((asset) => asset.id));
        for (const assetId of referencedIds) {
          if (!knownIds.has(assetId)) {
            throw new HTTPException(404, {
              message: "Referenced asset does not belong to this task",
            });
          }
        }
      }
    }

    // 9. Server-derived binding snapshot + share classification.
    const bindingAtCreation = finalBinding
      ? await loadSnapshotRoot(tx, finalBinding)
      : null;
    const shareVisibilityAtCreation: AgentActor["shareVisibilityAtCreation"] =
      // Asset auto-comments keep the legacy member visibility even when the
      // session is bound (spec §4.2 share table).
      input.channel === "asset_auto"
        ? "member"
        : finalBinding
          ? "bound_agent"
          : "member";

    const agentActor: AgentActor = {
      version: AGENT_ACTOR_VERSION,
      actorType: "agent_session",
      agentPrincipalId: principal.id,
      hostId: principal.hostId,
      sessionId: input.sessionId,
      sessionTitle: clampSessionTitle(presence.title),
      executionContext: null,
      bindingAtCreation,
      shareVisibilityAtCreation,
    };

    // Legacy-client fallback display; the authoritative identity travels
    // through the projected actor, never through this string.
    const externalUserName = `${clampSessionTitle(presence.title) || `Pi session ${input.sessionId.slice(0, 8)}`} · ${principal.hostId}`;

    // 10. Insert. userId stays the authenticated account for audit and
    // edit/delete policy; display identity travels through the projected
    // actor, not the user row.
    const [row] = await tx
      .insert(schema.activityTable)
      .values({
        taskId: lockedTarget.id,
        type: "comment",
        userId: input.userId,
        content: trimmedContent,
        externalSource: AGENT_SESSION_SOURCE,
        externalUserName,
        eventData: {
          [AGENT_ACTOR_EVENT_KEY]: agentActor,
          ...(idempotencyKey
            ? {
                agentCommentIdempotencyKey: idempotencyKey,
                agentCommentChannel: input.channel,
              }
            : {}),
        },
      })
      .returning();
    if (!row) {
      throw new HTTPException(500, { message: "Failed to create comment" });
    }

    // Bounded target-task facts for post-commit notifications. Everything
    // comes from the locked target row/project; cross-card source/binding
    // metadata is never used here.
    const notificationContext: NonNullable<CommentInsertOutcome["notificationContext"]> =
      {
        taskId: lockedTarget.id,
        taskTitle: lockedTarget.title,
        assigneeId: lockedTarget.userId,
        projectId: lockedTarget.projectId,
        workspaceId: lockedProject.workspaceId,
        agentHostId: principal.hostId,
        agentSessionTitle: presence.title,
      };

    // Link referenced comment-surface assets to the new activity row.
    const referencedAssetIds = [...extractAssetIds(trimmedContent)];
    if (referencedAssetIds.length > 0) {
      await tx
        .update(schema.assetTable)
        .set({ activityId: row.id })
        .where(
          and(
            eq(schema.assetTable.taskId, lockedTarget.id),
            eq(schema.assetTable.surface, "comment"),
            inArray(schema.assetTable.id, referencedAssetIds),
          ),
        );
    }
    // SPEC-2026-12-06 T4: explicit session mentions commit atomically with
    // the agent comment; any recipient failure aborts the insert.
    let sessionReceipts:
      | ReturnType<typeof presentSessionMessageReceipt>[]
      | undefined;
    if (mentionSessionIds.length > 0) {
      const rows = await enqueueSessionMentions(tx, {
        commentId: row.id,
        taskId: lockedTarget.id,
        senderUserId: input.userId,
        senderSessionId: input.sessionId,
        recipientSessionIds: mentionSessionIds,
        clientActionKey: idempotencyKey ?? null,
      });
      sessionReceipts = rows.map(presentSessionMessageReceipt);
    }
    return { row, inserted: true, notificationContext, sessionReceipts };
  });

  await publishEvent("comment.created", {
    ...created.row,
    projectId: preTarget.projectId,
  });

  // SPEC-2026-12-02 T1: best-effort, at-most-once notifications AFTER the
  // commit. Only the insert that won the idempotency race notifies; a
  // notification failure (or a crash before it) never fails or repeats the
  // committed comment.
  if (created.inserted && created.notificationContext) {
    try {
      await notifyAgentCommentRecipients({
        accountUserId: input.userId,
        commentContent: trimmedContent,
        ...created.notificationContext,
      });
    } catch (error) {
      console.error("agent comment notification fan-out failed", {
        taskId: created.row.taskId,
        error,
      });
    }
  }

  return {
    ...created.row,
    ...(created.sessionReceipts !== undefined
      ? { sessionMessageReceipts: created.sessionReceipts }
      : {}),
  };
}
