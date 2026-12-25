// SPEC-2026-12-06-kaneo-scoped-agent-delegation T4: explicit session-mention
// outbox. Comment + initial attempt rows commit atomically; the outbox
// stores only pointers (never body/author/assets). Claim re-authorizes the
// recipient's CURRENT credential scope inside the claim transaction — the
// claim commit is the disclosure boundary: invalidation before commit
// returns no payload (row -> stale); after commit the payload cannot be
// recalled (row -> unknown). `enqueued` means accepted into Pi's
// process-local next-turn queue only.
import { createHash, randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";
import { publishEvent } from "../events";
import {
  assertContentAssetReferencesAvailable,
  extractAssetIds,
} from "../storage/cleanup-assets";
import { isTaskEffectivelyAgentHidden } from "../task/agent-hidden-visibility";
import { lockBindingProjectScope } from "../task/lock-binding-project-scope";
import {
  apiKeySatisfiesPermissions,
  assertUserWorkspacePermission,
  type PermissionMap,
} from "../utils/require-workspace-permission";
import {
  AGENT_ACTOR_EVENT_KEY,
  AGENT_ACTOR_VERSION,
  AGENT_SESSION_SOURCE,
  type AgentActor,
  clampSessionTitle,
  parseTrustedAgentActor,
} from "./agent-actor";
import { findActiveBindingForTask } from "./binding-service";
import {
  type DelegationCapabilityContext,
  lockCapabilityGrant,
  lockDelegationSessionIdentity,
  STALE_DELEGATION_CODE,
  subtreeTaskIds,
} from "./delegation-service";

const MESSAGE_TTL_MS = 24 * 60 * 60_000;
const CLAIM_LEASE_MS = 60_000;
const MAX_PAYLOAD_BYTES = 16 * 1024;

type MessageTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type MessageRow = typeof schema.agentSessionMessageTable.$inferSelect;

export function hashSessionMessageContent(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

export function presentSessionMessageReceipt(row: MessageRow) {
  return {
    messageId: row.id,
    commentId: row.commentId,
    recipientSessionId: row.recipientSessionId,
    attemptId: row.attemptId,
    clientActionKey: row.clientActionKey,
    resendActionKey: row.resendActionKey,
    state: row.state,
    createdAt: row.createdAt.toISOString(),
    claimedAt: row.claimedAt?.toISOString() ?? null,
    enqueuedAt: row.enqueuedAt?.toISOString() ?? null,
    expiresAt: row.expiresAt.toISOString(),
  };
}

async function loadTaskContext(tx: MessageTransaction, taskId: string) {
  const [task] = await tx
    .select({
      id: schema.taskTable.id,
      projectId: schema.taskTable.projectId,
      number: schema.taskTable.number,
      title: schema.taskTable.title,
    })
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, taskId))
    .limit(1);
  if (!task) throw new HTTPException(404, { message: "Not found" });
  const [project] = await tx
    .select({ workspaceId: schema.projectTable.workspaceId })
    .from(schema.projectTable)
    .where(eq(schema.projectTable.id, task.projectId))
    .limit(1);
  if (!project) throw new HTTPException(404, { message: "Not found" });
  return { task, workspaceId: project.workspaceId };
}

/**
 * Validate one mention recipient at enqueue/resend time. The caller holds
 * the project-scope lock + task row lock. Returns the recipient principal.
 */
async function validateMentionRecipient(
  tx: MessageTransaction,
  input: {
    accountUserId: string;
    taskId: string;
    recipientSessionId: string;
    senderSessionId?: string | null;
  },
) {
  if (
    input.senderSessionId &&
    input.recipientSessionId === input.senderSessionId
  ) {
    throw new HTTPException(400, {
      message: "cannot mention the sending session",
    });
  }
  const [presence] = await tx
    .select({
      agentPrincipalId: schema.agentSessionPresenceTable.agentPrincipalId,
      commentDeliveryVersion:
        schema.agentSessionPresenceTable.commentDeliveryVersion,
    })
    .from(schema.agentSessionPresenceTable)
    .where(
      eq(schema.agentSessionPresenceTable.sessionId, input.recipientSessionId),
    )
    .limit(1);
  if (!presence || presence.commentDeliveryVersion < 2) {
    throw new HTTPException(403, {
      message:
        "session mention recipient is unavailable or does not support session delivery v2",
    });
  }
  const [principal] = await tx
    .select({ userId: schema.agentPrincipalTable.userId })
    .from(schema.agentPrincipalTable)
    .where(eq(schema.agentPrincipalTable.id, presence.agentPrincipalId))
    .limit(1);
  if (!principal || principal.userId !== input.accountUserId) {
    throw new HTTPException(403, {
      message: "session mention recipient belongs to another account",
    });
  }

  // Delegated recipients may only receive assigned-subtree / parent-root tasks.
  const now = new Date();
  const [claimedGrant] = await tx
    .select()
    .from(schema.agentDelegationGrantTable)
    .where(
      and(
        eq(
          schema.agentDelegationGrantTable.claimedSessionId,
          input.recipientSessionId,
        ),
        sql`status IN ('active', 'ready_for_review')`,
      ),
    )
    .orderBy(desc(schema.agentDelegationGrantTable.createdAt))
    .limit(1);
  if (claimedGrant && claimedGrant.expiresAt > now) {
    const assigned = await subtreeTaskIds(
      tx,
      claimedGrant.rootTaskId,
      claimedGrant.projectId,
    );
    if (
      !assigned.has(input.taskId) &&
      input.taskId !== claimedGrant.parentTaskId
    ) {
      throw new HTTPException(403, {
        message: "delegated recipient cannot receive this task",
      });
    }
  }
  return { principalId: presence.agentPrincipalId };
}

/**
 * Insert initial session-mention attempt rows inside the caller's comment
 * transaction. Any validation failure aborts the whole comment (atomic).
 */
export async function enqueueSessionMentions(
  tx: MessageTransaction,
  input: {
    commentId: string;
    taskId: string;
    senderUserId: string;
    senderSessionId?: string | null;
    recipientSessionIds: string[];
    clientActionKey?: string | null;
    credentialFingerprint?: string | null;
    authMode?: string | null;
  },
) {
  const recipientIds = [...new Set(input.recipientSessionIds)].filter(Boolean);
  if (recipientIds.length === 0) return [] as MessageRow[];

  const [comment] = await tx
    .select({
      id: schema.activityTable.id,
      content: schema.activityTable.content,
      updatedAt: schema.activityTable.updatedAt,
      agentHidden: schema.activityTable.agentHidden,
    })
    .from(schema.activityTable)
    .where(eq(schema.activityTable.id, input.commentId))
    .limit(1);
  if (!comment || comment.agentHidden) {
    throw new HTTPException(400, {
      message: "hidden comments cannot mention agent sessions",
    });
  }
  const { workspaceId } = await loadTaskContext(tx, input.taskId);
  await assertUserWorkspacePermission(
    input.senderUserId,
    workspaceId,
    { task: ["read"] },
    tx,
  );

  const sourceBinding = await findActiveBindingForTask(input.taskId, tx).catch(
    () => null,
  );
  const now = new Date();
  const rows: MessageRow[] = [];
  for (const recipientSessionId of recipientIds) {
    const { principalId } = await validateMentionRecipient(tx, {
      accountUserId: input.senderUserId,
      taskId: input.taskId,
      recipientSessionId,
      senderSessionId: input.senderSessionId,
    });
    const [row] = await tx
      .insert(schema.agentSessionMessageTable)
      .values({
        commentId: input.commentId,
        taskId: input.taskId,
        recipientSessionId,
        recipientPrincipalId: principalId,
        senderUserId: input.senderUserId,
        senderSessionId: input.senderSessionId ?? null,
        attemptId: "initial",
        clientActionKey: input.clientActionKey ?? null,
        // Fingerprint is no longer an authorization input (Terra
        // pre-deploy review 2026-12-12): the sender credential differs
        // from the recipient credential by design, so equality here
        // blocked every cross-credential delivery. Recipient binding is
        // enforced at claim by sessionId + senderUserId + permission /
        // grant scope re-checks under lock. Column kept for audit.
        credentialFingerprint: null,
        authMode: input.authMode ?? null,
        sourceBindingId: sourceBinding?.id ?? null,
        sourceBindingGeneration: sourceBinding?.bindingGeneration ?? null,
        commentUpdatedAt: comment.updatedAt,
        commentContentHash: hashSessionMessageContent(comment.content ?? ""),
        state: "queued",
        expiresAt: new Date(now.getTime() + MESSAGE_TTL_MS),
      })
      .returning();
    if (!row) {
      throw new HTTPException(500, {
        message: "Failed to enqueue session message",
      });
    }
    rows.push(row);
  }
  return rows;
}

export async function listSessionMessageReceiptsForComment(
  tx: MessageTransaction,
  commentId: string,
  clientActionKey?: string | null,
) {
  const where = clientActionKey
    ? and(
        eq(schema.agentSessionMessageTable.commentId, commentId),
        eq(schema.agentSessionMessageTable.clientActionKey, clientActionKey),
      )
    : eq(schema.agentSessionMessageTable.commentId, commentId);
  return tx
    .select()
    .from(schema.agentSessionMessageTable)
    .where(where)
    .orderBy(asc(schema.agentSessionMessageTable.createdAt));
}

async function transitionExpiredForRecipient(
  tx: MessageTransaction,
  sessionId: string,
  now: Date,
) {
  await tx
    .update(schema.agentSessionMessageTable)
    .set({ state: "expired", updatedAt: now })
    .where(
      and(
        eq(schema.agentSessionMessageTable.recipientSessionId, sessionId),
        eq(schema.agentSessionMessageTable.state, "queued"),
        lte(schema.agentSessionMessageTable.expiresAt, now),
      ),
    );
  await tx
    .update(schema.agentSessionMessageTable)
    .set({ state: "unknown", updatedAt: now })
    .where(
      and(
        eq(schema.agentSessionMessageTable.recipientSessionId, sessionId),
        eq(schema.agentSessionMessageTable.state, "claimed"),
        lte(schema.agentSessionMessageTable.claimedLeaseExpiresAt, now),
      ),
    );
}

function boundContent(content: string): { text: string; truncated: boolean } {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length <= MAX_PAYLOAD_BYTES)
    return { text: content, truncated: false };
  let end = MAX_PAYLOAD_BYTES;
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: true };
}

async function claimOnce(input: {
  userId: string;
  sessionId: string;
  apiKey?: { id?: string; permissions?: PermissionMap | null };
  delegation?: DelegationCapabilityContext;
}) {
  // Peek (no lock) to learn the task project before taking scope locks.
  const now = new Date();
  const [preview] = await db
    .select({
      id: schema.agentSessionMessageTable.id,
      taskId: schema.agentSessionMessageTable.taskId,
    })
    .from(schema.agentSessionMessageTable)
    .where(
      and(
        eq(schema.agentSessionMessageTable.recipientSessionId, input.sessionId),
        eq(schema.agentSessionMessageTable.state, "queued"),
        sql`${schema.agentSessionMessageTable.expiresAt} > ${now}`,
      ),
    )
    .orderBy(asc(schema.agentSessionMessageTable.createdAt))
    .limit(1);
  if (!preview) return null;

  return db.transaction(async (tx) => {
    await lockDelegationSessionIdentity(tx, input.sessionId);
    const [taskRow] = await tx
      .select({ projectId: schema.taskTable.projectId })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, preview.taskId))
      .limit(1);
    if (!taskRow) return null;
    await lockBindingProjectScope(tx, [taskRow.projectId]);
    const [lockedTask] = await tx
      .select({
        id: schema.taskTable.id,
        number: schema.taskTable.number,
        title: schema.taskTable.title,
        projectId: schema.taskTable.projectId,
      })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, preview.taskId))
      .for("update")
      .limit(1);
    if (!lockedTask) return null;

    const [row] = await tx
      .select()
      .from(schema.agentSessionMessageTable)
      .where(
        and(
          eq(schema.agentSessionMessageTable.id, preview.id),
          eq(schema.agentSessionMessageTable.state, "queued"),
        ),
      )
      .for("update")
      .limit(1);
    if (!row) return null;

    const markStale = async () => {
      await tx
        .update(schema.agentSessionMessageTable)
        .set({ state: "stale", updatedAt: now })
        .where(eq(schema.agentSessionMessageTable.id, row.id));
      // Sentinel (not null) so claimNext drains to the next row in the
      // same request instead of sleeping on a poisoned head (Terra
      // behavior review). Callers `return markStale()` propagate it.
      return "staled" as const;
    };

    if (row.expiresAt <= now) {
      await tx
        .update(schema.agentSessionMessageTable)
        .set({ state: "expired", updatedAt: now })
        .where(eq(schema.agentSessionMessageTable.id, row.id));
      return null;
    }
    // Wrong-account claim (forged session header): never terminalize —
    // that would let another account stale the recipient's queue by
    // guessing session IDs (Terra final review). Just skip this row;
    // the rightful account claim still sees it queued.
    if (row.senderUserId !== input.userId) return null;

    const [comment] = await tx
      .select()
      .from(schema.activityTable)
      .where(eq(schema.activityTable.id, row.commentId))
      .for("update")
      .limit(1);
    if (
      !comment ||
      comment.type !== "comment" ||
      comment.taskId !== row.taskId ||
      comment.agentHidden ||
      comment.updatedAt.getTime() !== row.commentUpdatedAt?.getTime() ||
      hashSessionMessageContent(comment.content ?? "") !==
        row.commentContentHash
    ) {
      return markStale();
    }
    if (await isTaskEffectivelyAgentHidden(row.taskId, tx)) {
      return markStale();
    }

    // Recipient authorization with the CURRENT credential/grant scope.
    const { workspaceId } = await loadTaskContext(tx, row.taskId);
    if (input.delegation) {
      if (input.delegation.sessionId !== input.sessionId) {
        throw new HTTPException(409, { message: STALE_DELEGATION_CODE });
      }
      // Revalidate the grant UNDER the claim locks (disclosure boundary):
      // middleware resolution alone is stale if revoke/unbind won the race
      // after authentication but before this transaction locked the rows.
      const [currentGrant] = await tx
        .select()
        .from(schema.agentDelegationGrantTable)
        .where(
          eq(schema.agentDelegationGrantTable.id, input.delegation.grantId),
        )
        .for("update")
        .limit(1);
      const nowForGrant = new Date();
      if (
        !currentGrant ||
        !["active", "ready_for_review"].includes(currentGrant.status) ||
        currentGrant.claimedSessionId !== input.sessionId ||
        currentGrant.generation !== input.delegation.generation ||
        currentGrant.capabilityHash !== input.delegation.capabilityHash ||
        !currentGrant.capabilityExpiresAt ||
        currentGrant.capabilityExpiresAt <= nowForGrant ||
        currentGrant.expiresAt <= nowForGrant
      ) {
        return markStale();
      }
      const [currentBinding] = await tx
        .select()
        .from(schema.agentSessionBindingTable)
        .where(
          eq(schema.agentSessionBindingTable.id, currentGrant.parentBindingId),
        )
        .for("update")
        .limit(1);
      if (
        !currentBinding ||
        currentBinding.status !== "active" ||
        currentBinding.bindingGeneration !==
          currentGrant.parentBindingGeneration
      ) {
        return markStale();
      }
      const assigned = await subtreeTaskIds(
        tx,
        input.delegation.rootTaskId,
        input.delegation.projectId,
      );
      if (
        !assigned.has(row.taskId) &&
        row.taskId !== input.delegation.parentTaskId
      ) {
        // Row-specific denial: terminalize instead of throwing, or this
        // queued head blocks every later attempt (Terra wake audit).
        await markStale();
        return "staled" as const;
      }
    } else {
      // A live claimed grant means this session must use its capability.
      const [liveGrant] = await tx
        .select({ id: schema.agentDelegationGrantTable.id })
        .from(schema.agentDelegationGrantTable)
        .where(
          and(
            eq(
              schema.agentDelegationGrantTable.claimedSessionId,
              input.sessionId,
            ),
            sql`status IN ('active', 'ready_for_review')`,
          ),
        )
        .limit(1);
      if (liveGrant) {
        throw new HTTPException(403, {
          message:
            "stale_delegation: delegated session must claim with its capability",
        });
      }
      try {
        await assertUserWorkspacePermission(
          input.userId,
          workspaceId,
          { task: ["read"] },
          tx,
        );
      } catch (error) {
        // Deterministic permission denial = row-specific (recipient lost
        // task access): terminalize so it cannot head-of-line block.
        // Any other failure propagates (no silent stale on infra errors).
        if (!(error instanceof HTTPException)) throw error;
        await markStale();
        return "staled" as const;
      }
      if (
        input.apiKey &&
        !apiKeySatisfiesPermissions(input.apiKey, { task: ["read"] })
      ) {
        // Credential-global denial (Terra final review): the CALLING key
        // lacks scope — that is not a property of the message. Keep the
        // row queued and refuse this credential; a properly scoped key
        // for the same session must still be able to claim it.
        throw new HTTPException(403, {
          message: "credential scope does not allow task read",
        });
      }
    }

    // NOTE (Terra fp review 2026-12-12): the former sender-vs-claimant
    // credential fingerprint equality was removed — sender and recipient
    // credentials differ by design (capability vs apikey vs browser), so
    // equality blocked all cross-credential delivery and head-of-line
    // queued the recipient forever. Disclosure safety comes from the
    // re-authorization above (same account, comment integrity, grant /
    // permission scope under lock), not fingerprint equality.

    const content = boundContent(comment.content ?? "");
    const referencedIds = [...extractAssetIds(comment.content ?? "")];
    let attachmentAssetIds: string[] = [];
    if (referencedIds.length > 0) {
      const assets = await tx
        .select({ id: schema.assetTable.id })
        .from(schema.assetTable)
        .where(
          and(
            inArray(schema.assetTable.id, referencedIds),
            eq(schema.assetTable.taskId, row.taskId),
            eq(schema.assetTable.surface, "comment"),
          ),
        );
      attachmentAssetIds = assets.map((asset) => asset.id);
    }

    const actor: AgentActor | null = parseTrustedAgentActor({
      externalSource: comment.externalSource,
      eventData: comment.eventData,
    });
    const commentAuthor =
      actor?.actorType === "agent_session"
        ? {
            type: "agent_session" as const,
            sessionTitle: actor.sessionTitle ?? "",
            hostId: actor.hostId ?? "",
            sessionId: actor.sessionId ?? "",
          }
        : comment.externalSource === "share-link"
          ? {
              type: "external" as const,
              displayName: comment.externalUserName ?? undefined,
            }
          : { type: "human" as const };

    // Claim commit = disclosure boundary: from here the payload may be
    // returned, so later invalidation can only move claimed -> unknown.
    const [claimed] = await tx
      .update(schema.agentSessionMessageTable)
      .set({
        state: "claimed",
        claimedAt: now,
        claimedLeaseExpiresAt: new Date(now.getTime() + CLAIM_LEASE_MS),
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.agentSessionMessageTable.id, row.id),
          eq(schema.agentSessionMessageTable.state, "queued"),
        ),
      )
      .returning();
    if (!claimed) return null;

    return {
      message: {
        messageId: claimed.id,
        attemptId: claimed.attemptId,
        commentId: claimed.commentId,
        taskId: claimed.taskId,
        task: {
          id: lockedTask.id,
          number: lockedTask.number,
          title: lockedTask.title,
        },
        content: content.text,
        truncated: content.truncated,
        attachmentAssetIds,
        commentAuthor,
        senderSessionId: claimed.senderSessionId,
        createdAt: claimed.createdAt.toISOString(),
      },
    };
  });
}

export async function claimNextSessionMessage(input: {
  userId: string;
  sessionId: string;
  waitMs?: number;
  apiKey?: { id?: string; permissions?: PermissionMap | null };
  delegation?: DelegationCapabilityContext;
}) {
  const deadline =
    Date.now() + Math.min(Math.max(input.waitMs ?? 0, 0), 25_000);
  let drained = 0;
  for (;;) {
    const result = await db
      .transaction(async (tx) => {
        await lockDelegationSessionIdentity(tx, input.sessionId);
        await transitionExpiredForRecipient(tx, input.sessionId, new Date());
      })
      .then(() => claimOnce(input));
    if (result === "staled") {
      // A row was terminalized; keep draining EXISTING rows in this same
      // request regardless of the wait deadline (the deadline bounds
      // waiting for NEW mail, not examining the current queue).
      drained += 1;
      if (drained >= 100) return { message: null };
      continue;
    }
    if (result) return result;
    if (Date.now() >= deadline) return { message: null };
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

export async function acknowledgeSessionMessage(input: {
  userId: string;
  sessionId: string;
  messageId: string;
  outcome: "enqueued" | "failed_before_send";
}) {
  const now = new Date();
  return db.transaction(async (tx) => {
    await lockDelegationSessionIdentity(tx, input.sessionId);
    const [row] = await tx
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.id, input.messageId))
      .for("update")
      .limit(1);
    if (!row || row.recipientSessionId !== input.sessionId) {
      throw new HTTPException(404, { message: "Not found" });
    }
    // Late ack never upgrades a terminal receipt (e.g. unknown after an
    // invalidation raced the claim, or enqueued preserved by a rebind).
    if (row.state !== "claimed") {
      return presentSessionMessageReceipt(row);
    }
    const [updated] = await tx
      .update(schema.agentSessionMessageTable)
      .set({
        state: input.outcome,
        enqueuedAt: input.outcome === "enqueued" ? now : row.enqueuedAt,
        updatedAt: now,
      })
      .where(eq(schema.agentSessionMessageTable.id, row.id))
      .returning();
    if (!updated) throw new HTTPException(409, { message: "message changed" });
    return presentSessionMessageReceipt(updated);
  });
}

export async function resendSessionMessage(input: {
  userId: string;
  commentId: string;
  recipientSessionId: string;
  resendActionKey: string;
  senderSessionId?: string | null;
  // Optimistic concurrency (Terra gate-12): the attempt the caller
  // based its retry decision on. If a newer attempt has landed since
  // (e.g. another tab already resent), refuse instead of silently
  // duplicating — the client must refresh and re-decide.
  expectedLatestAttemptId?: string | null;
}) {
  const key = input.resendActionKey.trim();
  if (!key || key.length > 128) {
    throw new HTTPException(400, {
      message: "resendActionKey must be 1-128 characters",
    });
  }
  const now = new Date();
  return db.transaction(async (tx) => {
    await lockDelegationSessionIdentity(tx, input.recipientSessionId);
    const [existingByKey] = await tx
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.resendActionKey, key))
      .limit(1);
    if (existingByKey) {
      const samePayload =
        existingByKey.commentId === input.commentId &&
        existingByKey.recipientSessionId === input.recipientSessionId;
      if (!samePayload) {
        throw new HTTPException(409, {
          message: "resendActionKey was already used with a different payload",
        });
      }
      // Replay by an authorized non-sender (task:update parent whose
      // first resend response was lost) must return the duplicate
      // receipt, not a sender-mismatch 409 (Terra gate-13).
      if (existingByKey.senderUserId !== input.userId) {
        const { workspaceId } = await loadTaskContext(tx, existingByKey.taskId);
        await assertUserWorkspacePermission(
          input.userId,
          workspaceId,
          { task: ["update"] },
          tx,
        );
      }
      return {
        duplicate: true,
        receipt: presentSessionMessageReceipt(existingByKey),
      };
    }

    const [comment] = await tx
      .select()
      .from(schema.activityTable)
      .where(eq(schema.activityTable.id, input.commentId))
      .limit(1);
    if (!comment || comment.type !== "comment") {
      throw new HTTPException(404, { message: "comment not found" });
    }
    const { workspaceId } = await loadTaskContext(tx, comment.taskId);
    await lockBindingProjectScope(tx, [
      (await loadTaskContext(tx, comment.taskId)).task.projectId,
    ]);
    const [lockedTask] = await tx
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, comment.taskId))
      .for("update")
      .limit(1);
    if (!lockedTask) throw new HTTPException(404, { message: "Not found" });
    const [lockedComment] = await tx
      .select()
      .from(schema.activityTable)
      .where(eq(schema.activityTable.id, input.commentId))
      .for("update")
      .limit(1);
    if (!lockedComment || lockedComment.agentHidden) {
      throw new HTTPException(409, {
        message: "stale comment cannot be resent; correct and repost",
      });
    }
    if (await isTaskEffectivelyAgentHidden(lockedComment.taskId, tx)) {
      throw new HTTPException(409, {
        message: "stale task cannot be resent; correct and repost",
      });
    }

    const priors = await tx
      .select()
      .from(schema.agentSessionMessageTable)
      .where(
        and(
          eq(schema.agentSessionMessageTable.commentId, input.commentId),
          eq(
            schema.agentSessionMessageTable.recipientSessionId,
            input.recipientSessionId,
          ),
        ),
      )
      .orderBy(desc(schema.agentSessionMessageTable.createdAt));
    if (priors.length === 0) {
      throw new HTTPException(404, {
        message: "no prior session message attempt",
      });
    }
    const latest = priors[0]!;
    await transitionExpiredForRecipient(tx, input.recipientSessionId, now);
    const [latestFresh] = await tx
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.id, latest.id))
      .limit(1);
    if (
      input.expectedLatestAttemptId &&
      input.expectedLatestAttemptId !== latest.id
    ) {
      throw new HTTPException(409, {
        message: "session message attempt superseded; refresh receipts",
      });
    }
    const latestState = latestFresh?.state ?? latest.state;
    if (latestState === "stale") {
      throw new HTTPException(409, {
        message: "stale session message cannot be resent; correct and repost",
      });
    }
    if (latestState === "queued" || latestState === "claimed") {
      throw new HTTPException(409, {
        message: "session message is still in flight",
      });
    }
    if (
      !["enqueued", "unknown", "failed_before_send", "expired"].includes(
        latestState,
      )
    ) {
      throw new HTTPException(409, {
        message: "session message attempt is not resendable",
      });
    }

    // Authorize: original sender, or a caller with task update (parent).
    if (latest.senderUserId !== input.userId) {
      await assertUserWorkspacePermission(
        input.userId,
        workspaceId,
        { task: ["update"] },
        tx,
      );
    } else {
      await assertUserWorkspacePermission(
        input.userId,
        workspaceId,
        { task: ["read"] },
        tx,
      );
    }

    const { principalId } = await validateMentionRecipient(tx, {
      accountUserId: latest.senderUserId,
      taskId: lockedComment.taskId,
      recipientSessionId: input.recipientSessionId,
      senderSessionId: input.senderSessionId,
    });
    const sourceBinding = await findActiveBindingForTask(
      lockedComment.taskId,
      tx,
    ).catch(() => null);
    const [row] = await tx
      .insert(schema.agentSessionMessageTable)
      .values({
        commentId: lockedComment.id,
        taskId: lockedComment.taskId,
        recipientSessionId: input.recipientSessionId,
        recipientPrincipalId: principalId,
        senderUserId: latest.senderUserId,
        senderSessionId: input.senderSessionId ?? latest.senderSessionId,
        attemptId: randomUUID(),
        resendActionKey: key,
        sourceBindingId: sourceBinding?.id ?? null,
        sourceBindingGeneration: sourceBinding?.bindingGeneration ?? null,
        commentUpdatedAt: lockedComment.updatedAt,
        commentContentHash: hashSessionMessageContent(
          lockedComment.content ?? "",
        ),
        state: "queued",
        expiresAt: new Date(now.getTime() + MESSAGE_TTL_MS),
      })
      .returning();
    if (!row)
      throw new HTTPException(500, {
        message: "Failed to resend session message",
      });
    return { duplicate: false, receipt: presentSessionMessageReceipt(row) };
  });
}

export async function getSessionMessageReceiptHistory(input: {
  userId: string;
  commentId: string;
  apiKey?: { id?: string; permissions?: PermissionMap | null };
}) {
  const [comment] = await db
    .select({ taskId: schema.activityTable.taskId })
    .from(schema.activityTable)
    .where(eq(schema.activityTable.id, input.commentId))
    .limit(1);
  if (!comment) throw new HTTPException(404, { message: "comment not found" });
  const [task] = await db
    .select({ projectId: schema.taskTable.projectId })
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, comment.taskId))
    .limit(1);
  if (!task) throw new HTTPException(404, { message: "Not found" });
  const [project] = await db
    .select({ workspaceId: schema.projectTable.workspaceId })
    .from(schema.projectTable)
    .where(eq(schema.projectTable.id, task.projectId))
    .limit(1);
  if (!project) throw new HTTPException(404, { message: "Not found" });
  if (input.apiKey && (await isTaskEffectivelyAgentHidden(comment.taskId))) {
    throw new HTTPException(404, { message: "Not found" });
  }
  await assertUserWorkspacePermission(input.userId, project.workspaceId, {
    task: ["read"],
  });
  if (
    input.apiKey &&
    !apiKeySatisfiesPermissions(input.apiKey, { task: ["read"] })
  ) {
    throw new HTTPException(403, {
      message: "credential scope does not allow task read",
    });
  }
  const rows = await db
    .select({
      message: schema.agentSessionMessageTable,
      title: schema.agentSessionPresenceTable.title,
      host: schema.agentSessionPresenceTable.host,
      cwd: schema.agentSessionPresenceTable.cwd,
    })
    .from(schema.agentSessionMessageTable)
    .leftJoin(
      schema.agentSessionPresenceTable,
      eq(
        schema.agentSessionPresenceTable.sessionId,
        schema.agentSessionMessageTable.recipientSessionId,
      ),
    )
    .where(eq(schema.agentSessionMessageTable.commentId, input.commentId))
    // Newest 50 attempts (resend decisions and UI act on the latest per
    // recipient; returning the OLDEST 50 hid current state entirely).
    .orderBy(desc(schema.agentSessionMessageTable.createdAt))
    .limit(50);
  return {
    commentId: input.commentId,
    attempts: [...rows].reverse().map((row) => {
      // Receipt expiry is transitioned lazily at claim/resend time; a
      // recipient that never polls would otherwise show queued/claimed
      // forever. Present the effective state by the clock (Terra audit).
      const presented = presentSessionMessageReceipt(row.message);
      const now = new Date();
      const effectiveState =
        presented.state === "queued" && row.message.expiresAt <= now
          ? "expired"
          : presented.state === "claimed" &&
              row.message.claimedLeaseExpiresAt &&
              row.message.claimedLeaseExpiresAt <= now
            ? "unknown"
            : presented.state;
      return {
        ...presented,
        state: effectiveState,
        recipientTitle: row.title ?? "",
        recipientHost: row.host ?? "",
        recipientCwd: row.cwd ?? "",
      };
    }),
  };
}

export async function createDelegatedSessionComment(
  ctx: DelegationCapabilityContext,
  input: {
    taskId: string;
    content: string;
    mentionSessionIds?: string[];
    clientActionKey?: string | null;
  },
) {
  const content = input.content.trim();
  if (!content) {
    throw new HTTPException(400, { message: "Comment content is required" });
  }
  const mentionIds = input.mentionSessionIds ?? [];
  const created = await db.transaction(async (tx) => {
    const grant = await lockCapabilityGrant(tx, ctx, [input.taskId]);
    const assigned = await subtreeTaskIds(
      tx,
      grant.rootTaskId,
      grant.projectId,
    );
    if (input.taskId !== grant.parentTaskId && !assigned.has(input.taskId)) {
      throw new HTTPException(409, { message: STALE_DELEGATION_CODE });
    }
    const [task] = await tx
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, input.taskId))
      .limit(1);
    if (!task) throw new HTTPException(404, { message: "Not found" });
    if (await isTaskEffectivelyAgentHidden(input.taskId, tx)) {
      throw new HTTPException(404, { message: "Not found" });
    }
    // Idempotent replay (M5): same session + clientActionKey returns the
    // original comment/receipts; a changed body under the same key conflicts.
    if (input.clientActionKey) {
      const [existing] = await tx
        .select()
        .from(schema.activityTable)
        .where(
          and(
            eq(schema.activityTable.taskId, input.taskId),
            eq(schema.activityTable.type, "comment"),
            eq(schema.activityTable.externalSource, AGENT_SESSION_SOURCE),
            sql`${schema.activityTable.eventData} ->> 'agentCommentIdempotencyKey' = ${input.clientActionKey}`,
            sql`${schema.activityTable.eventData} -> 'agentActor' ->> 'sessionId' = ${ctx.sessionId}`,
          ),
        )
        .orderBy(desc(schema.activityTable.createdAt))
        .limit(1);
      if (existing) {
        if ((existing.content ?? "") !== content) {
          throw new HTTPException(409, {
            message:
              "clientActionKey was already used with a different payload",
          });
        }
        const existingReceipts = await listSessionMessageReceiptsForComment(
          tx,
          existing.id,
          input.clientActionKey,
        );
        return { row: existing, receipts: existingReceipts, inserted: false };
      }
    }
    await assertContentAssetReferencesAvailable(
      content,
      { taskId: input.taskId },
      tx,
    );
    const [principal] = await tx
      .select({ hostId: schema.agentPrincipalTable.hostId })
      .from(schema.agentPrincipalTable)
      .where(eq(schema.agentPrincipalTable.id, ctx.agentPrincipalId))
      .limit(1);
    const [presence] = await tx
      .select({ title: schema.agentSessionPresenceTable.title })
      .from(schema.agentSessionPresenceTable)
      .where(eq(schema.agentSessionPresenceTable.sessionId, ctx.sessionId))
      .limit(1);
    const [rootTask] = await tx
      .select({
        number: schema.taskTable.number,
        title: schema.taskTable.title,
      })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, ctx.rootTaskId))
      .limit(1);
    const agentActor: AgentActor = {
      version: AGENT_ACTOR_VERSION,
      actorType: "agent_session",
      agentPrincipalId: ctx.agentPrincipalId,
      hostId: principal?.hostId ?? "",
      sessionId: ctx.sessionId,
      sessionTitle: clampSessionTitle(presence?.title ?? ""),
      executionContext: null,
      bindingAtCreation: rootTask
        ? {
            taskId: ctx.rootTaskId,
            taskNumber: rootTask.number,
            taskTitle: rootTask.title,
          }
        : null,
      shareVisibilityAtCreation: "bound_agent",
    };
    const [row] = await tx
      .insert(schema.activityTable)
      .values({
        taskId: input.taskId,
        type: "comment",
        userId: ctx.userId,
        content,
        externalSource: AGENT_SESSION_SOURCE,
        externalUserName: `${clampSessionTitle(presence?.title ?? "") || `Pi session ${ctx.sessionId.slice(0, 8)}`} · ${principal?.hostId ?? ""}`,
        eventData: {
          [AGENT_ACTOR_EVENT_KEY]: agentActor,
          ...(input.clientActionKey
            ? {
                agentCommentIdempotencyKey: input.clientActionKey,
                agentCommentChannel: "delegated",
              }
            : {}),
        },
      })
      .returning();
    if (!row)
      throw new HTTPException(500, { message: "Failed to create comment" });
    const referencedIds = [...extractAssetIds(content)];
    if (referencedIds.length > 0) {
      await tx
        .update(schema.assetTable)
        .set({ activityId: row.id })
        .where(
          and(
            eq(schema.assetTable.taskId, input.taskId),
            eq(schema.assetTable.surface, "comment"),
            inArray(schema.assetTable.id, referencedIds),
          ),
        );
    }
    const receipts =
      mentionIds.length > 0
        ? await enqueueSessionMentions(tx, {
            commentId: row.id,
            taskId: input.taskId,
            senderUserId: ctx.userId,
            senderSessionId: ctx.sessionId,
            recipientSessionIds: mentionIds,
            clientActionKey: input.clientActionKey ?? null,
            credentialFingerprint: ctx.credentialFingerprint,
            authMode: "delegated",
          })
        : [];
    return { row, receipts, inserted: true };
  });
  if (created.inserted) {
    await publishEvent("comment.created", {
      ...created.row,
      projectId: ctx.projectId,
    });
  }
  return {
    id: created.row.id,
    taskId: created.row.taskId,
    content: created.row.content ?? "",
    createdAt: created.row.createdAt,
    sessionMessageReceipts: created.receipts.map(presentSessionMessageReceipt),
  };
}
