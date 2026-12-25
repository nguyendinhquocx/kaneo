// SPEC-2026-12-06-kaneo-scoped-agent-delegation T1/T2/T3: delegation ledger.
// A grant is a separate record from agent_session_binding: the parent
// binding on the root card stays the coordinator, and each claimed grant
// owns one disjoint subtask subtree. Invitation + capability tokens are
// stored only as SHA-256 hashes; raw values are returned exactly once to
// the entitled caller (parent dispatch packet / Pi extension memory).
import { createHash, randomBytes } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, or, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";
import { publishEvent } from "../events";
import { resolveTaskSubtreeScope } from "../share/task-share-access";
import { deleteS3Keys, extractAssetIds } from "../storage/cleanup-assets";
import {
  getEffectivelyHiddenTaskIdsInProject,
  isTaskEffectivelyAgentHidden,
} from "../task/agent-hidden-visibility";
import { assertTaskContentRevision } from "../task/content-revision";
import { claimTaskNumber } from "../task/controllers/claim-task-numbers";
import { lockBindingProjectScope } from "../task/lock-binding-project-scope";
import { lockProjectTaskLanes } from "../task/lock-project-task-lanes";
import {
  assertValidPriority,
  assertValidTaskStatus,
  VIRTUAL_STATUSES,
} from "../task/validate-task-fields";
import { normalizeWorkMarkerCounts } from "../task/work-marker-counts";
import { getOwnedAgentPrincipal } from "./binding-service";

export const STALE_DELEGATION_CODE = "stale_delegation";
export const DELEGATED_WORK_ACTIVE_CODE = "delegated-work-active";

export const INVITE_TTL_MS = 10 * 60_000;
export const GRANT_TTL_MS = 24 * 60 * 60_000;
export const CAPABILITY_TTL_MS = 15 * 60_000;

export const DELEGATED_TOKEN_PREFIX = "kaneo_del_";

export type DelegationTransaction = Parameters<
  Parameters<typeof db.transaction>[0]
>[0];
type DelegationExecutor = typeof db | DelegationTransaction;
type GrantRow = typeof schema.agentDelegationGrantTable.$inferSelect;

export type DelegationCapabilityContext = {
  userId: string;
  agentPrincipalId: string;
  sessionId: string;
  grantId: string;
  generation: number;
  parentBindingId: string;
  parentBindingGeneration: number;
  parentTaskId: string;
  rootTaskId: string;
  projectId: string;
  vaultDocIds: string[];
  vaultWriteDocIds: string[];
  vaultCreateProjectId: string | null;
  credentialFingerprint: string;
  capabilityHash: string;
};

const staleDelegation = (message = STALE_DELEGATION_CODE) =>
  new HTTPException(409, { message });

export function hashDelegationSecret(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("hex");
}

export function mintDelegationSecret(): string {
  return `${DELEGATED_TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
}

export function parseGrantIdList(value: string | null | undefined): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((id): id is string => typeof id === "string" && !!id)
      : [];
  } catch {
    return [];
  }
}

export async function lockDelegationSessionIdentity(
  tx: DelegationTransaction,
  sessionId: string,
) {
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`session:${sessionId}`}))`,
  );
}

export function presentGrant(row: GrantRow) {
  return {
    grantId: row.id,
    parentBindingId: row.parentBindingId,
    parentBindingGeneration: row.parentBindingGeneration,
    projectId: row.projectId,
    parentTaskId: row.parentTaskId,
    rootTaskId: row.rootTaskId,
    targetSessionId: row.targetSessionId,
    claimedSessionId: row.claimedSessionId,
    agentPrincipalId: row.agentPrincipalId,
    status: row.status,
    generation: row.generation,
    vaultDocIds: parseGrantIdList(row.vaultDocIdsJson),
    vaultWriteDocIds: parseGrantIdList(row.vaultWriteDocIdsJson),
    vaultCreateProjectId: row.vaultCreateProjectId,
    checkpointSummary: row.checkpointSummary,
    checkpointAt: row.checkpointAt?.toISOString() ?? null,
    inviteExpiresAt: row.inviteExpiresAt?.toISOString() ?? null,
    capabilityExpiresAt: row.capabilityExpiresAt?.toISOString() ?? null,
    expiresAt: row.expiresAt.toISOString(),
    released: row.releasedAt !== null,
    claimedAt: row.claimedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    revision: row.revision,
  };
}

const GRANT_ACTIVE_STATUSES = [
  "prepared",
  "active",
  "ready_for_review",
] as const;

function isLiveGrant(row: GrantRow, now: Date): boolean {
  if (row.status === "prepared") {
    return Boolean(row.inviteExpiresAt && row.inviteExpiresAt > now);
  }
  if (row.status === "active" || row.status === "ready_for_review") {
    return row.expiresAt > now;
  }
  return false;
}

/**
 * Ancestor walk used at prepare time. The shared subtree resolver rejects
 * ANY multi-parent descendant inside the parent tree, but grant overlap
 * must still be decidable for sibling roots that share a descendant:
 * walking UP from the assigned root tolerates multiple parents.
 */
export async function isTaskDescendantOf(
  tx: DelegationTransaction,
  taskId: string,
  ancestorTaskId: string,
  projectId: string,
): Promise<boolean> {
  if (taskId === ancestorTaskId) return true;
  const visited = new Set<string>([taskId]);
  let frontier = [taskId];
  for (let depth = 0; frontier.length > 0 && depth <= 32; depth += 1) {
    const edges = await tx
      .select({ sourceTaskId: schema.taskRelationTable.sourceTaskId })
      .from(schema.taskRelationTable)
      .where(
        and(
          inArray(schema.taskRelationTable.targetTaskId, frontier),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      );
    const parentIds = [
      ...new Set(
        edges.map((edge) => edge.sourceTaskId).filter((id) => !visited.has(id)),
      ),
    ];
    if (parentIds.length === 0) return false;
    if (parentIds.includes(ancestorTaskId)) return true;
    const parents = await tx
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(
        and(
          inArray(schema.taskTable.id, parentIds),
          eq(schema.taskTable.projectId, projectId),
        ),
      );
    frontier = [];
    for (const parent of parents) {
      if (!visited.has(parent.id)) {
        visited.add(parent.id);
        frontier.push(parent.id);
      }
    }
  }
  return false;
}

/**
 * Tolerant descendant collection for OVERLAP detection only: follows
 * subtask edges downward (cycle-safe, multi-parent tolerant) without the
 * strict subtree resolver's agent-controlled/tree-contract failures. A
 * scheduled task is agent-controlled by design, and the strict resolver
 * would mask the delegated-work-active fence behind stale_delegation.
 */
export async function collectSubtreeTaskIds(
  executor: DelegationExecutor,
  rootTaskId: string,
  projectId: string,
): Promise<Set<string>> {
  const visited = new Set<string>([rootTaskId]);
  let frontier = [rootTaskId];
  for (let depth = 0; frontier.length > 0 && depth <= 32; depth += 1) {
    const edges = await executor
      .select({ targetTaskId: schema.taskRelationTable.targetTaskId })
      .from(schema.taskRelationTable)
      .where(
        and(
          inArray(schema.taskRelationTable.sourceTaskId, frontier),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      );
    const childIds = [
      ...new Set(
        edges.map((edge) => edge.targetTaskId).filter((id) => !visited.has(id)),
      ),
    ];
    if (childIds.length === 0) break;
    const children = await executor
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(
        and(
          inArray(schema.taskTable.id, childIds),
          eq(schema.taskTable.projectId, projectId),
        ),
      );
    frontier = [];
    for (const child of children) {
      visited.add(child.id);
      frontier.push(child.id);
    }
  }
  return visited;
}

export async function subtreeTaskIds(
  executor: DelegationExecutor,
  rootTaskId: string,
  projectId: string,
): Promise<Set<string>> {
  try {
    const scope = await resolveTaskSubtreeScope(
      rootTaskId,
      projectId,
      executor,
    );
    return new Set(scope.tasks.map((task) => task.id));
  } catch (error) {
    if (
      error instanceof HTTPException &&
      [403, 404, 409].includes(error.status)
    ) {
      throw staleDelegation();
    }
    throw error;
  }
}

/**
 * Binding <-> grant two-way exclusivity for one exact session, checked
 * under the session identity lock. The caller decides the prepared-invite
 * reservation rule: bind must fail when an unexpired invite targets the
 * session; claim of that very grant passes its own id as the exception.
 */
export async function assertSessionHasNoOtherAuthority(
  tx: DelegationTransaction,
  sessionId: string,
  options: { exceptGrantId?: string; ignoreBinding?: boolean } = {},
) {
  const now = new Date();
  if (!options.ignoreBinding) {
    const [binding] = await tx
      .select({ id: schema.agentSessionBindingTable.id })
      .from(schema.agentSessionBindingTable)
      .where(
        and(
          eq(schema.agentSessionBindingTable.sessionId, sessionId),
          eq(schema.agentSessionBindingTable.status, "active"),
        ),
      )
      .limit(1);
    if (binding) {
      throw new HTTPException(409, {
        message: "session already holds an active card binding",
      });
    }
  }
  const grants = await tx
    .select()
    .from(schema.agentDelegationGrantTable)
    .where(
      or(
        eq(schema.agentDelegationGrantTable.claimedSessionId, sessionId),
        eq(schema.agentDelegationGrantTable.targetSessionId, sessionId),
      ),
    );
  for (const grant of grants) {
    if (options.exceptGrantId && grant.id === options.exceptGrantId) continue;
    if (!isLiveGrant(grant, now)) continue;
    // A prepared invite reserved to this exact session blocks competing
    // authority just like a claimed grant (T1 acceptance).
    if (
      grant.claimedSessionId === sessionId ||
      grant.targetSessionId === sessionId
    ) {
      throw new HTTPException(409, {
        message: "session already holds a delegation grant",
      });
    }
  }
}

async function grantParentBindingLive(
  tx: DelegationTransaction,
  grant: GrantRow,
): Promise<boolean> {
  const [binding] = await tx
    .select({
      status: schema.agentSessionBindingTable.status,
      generation: schema.agentSessionBindingTable.bindingGeneration,
    })
    .from(schema.agentSessionBindingTable)
    .where(eq(schema.agentSessionBindingTable.id, grant.parentBindingId))
    .limit(1);
  return Boolean(
    binding &&
      binding.status === "active" &&
      binding.generation === grant.parentBindingGeneration,
  );
}

export async function assertNoOverlappingGrants(
  tx: DelegationTransaction,
  taskIds: Set<string>,
  excludeGrantId?: string,
) {
  const now = new Date();
  const grants = await tx
    .select()
    .from(schema.agentDelegationGrantTable)
    .where(
      inArray(schema.agentDelegationGrantTable.status, [
        ...GRANT_ACTIVE_STATUSES,
      ]),
    );
  for (const grant of grants) {
    if (excludeGrantId && grant.id === excludeGrantId) continue;
    if (!isLiveGrant(grant, now)) continue;
    if (!(await grantParentBindingLive(tx, grant))) continue;
    const otherSet = await collectSubtreeTaskIds(
      tx,
      grant.rootTaskId,
      grant.projectId,
    );
    if ([...taskIds].some((id) => otherSet.has(id))) {
      throw new HTTPException(409, {
        message: "delegation scope overlaps an active grant",
      });
    }
  }
}

/** Formal-run side fence: any live overlapping grant blocks claim/recovery. */
export async function assertNoDelegatedWorkOverlap(
  tx: DelegationTransaction,
  taskIds: Set<string>,
) {
  const now = new Date();
  const grants = await tx
    .select()
    .from(schema.agentDelegationGrantTable)
    .where(
      inArray(schema.agentDelegationGrantTable.status, [
        ...GRANT_ACTIVE_STATUSES,
      ]),
    );
  for (const grant of grants) {
    if (!isLiveGrant(grant, now)) continue;
    if (!(await grantParentBindingLive(tx, grant))) continue;
    const otherSet = await collectSubtreeTaskIds(
      tx,
      grant.rootTaskId,
      grant.projectId,
    );
    if ([...taskIds].some((id) => otherSet.has(id))) {
      throw new HTTPException(409, { message: DELEGATED_WORK_ACTIVE_CODE });
    }
  }
}

const FORMAL_BLOCKING_STATES = [
  "queued",
  "in_progress",
  "checkpointed",
  "orphaned",
] as const;

/** Grant side fence: an active/recoverable formal lease blocks grant authority. */
export async function assertNoFormalLeaseOverlap(
  tx: DelegationTransaction,
  taskIds: Set<string>,
) {
  if (taskIds.size === 0) return;
  const [run] = await tx
    .select({ id: schema.taskRunTable.id })
    .from(schema.taskRunTable)
    .where(
      and(
        inArray(schema.taskRunTable.taskId, [...taskIds]),
        or(
          inArray(schema.taskRunTable.state, [...FORMAL_BLOCKING_STATES]),
          eq(schema.taskRunTable.leaseActive, true),
        ),
      ),
    )
    .limit(1);
  if (run) {
    throw new HTTPException(409, {
      message: "formal run active in delegated scope",
    });
  }
}

/**
 * Session-message disclosure fence for a recipient session: queued rows go
 * stale, claimed rows (payload may have been returned) go terminal
 * `unknown`. Enqueued/terminal receipts are preserved untouched.
 */
export async function fenceSessionMessagesForRecipient(
  tx: DelegationTransaction,
  sessionId: string,
  now = new Date(),
) {
  await tx
    .update(schema.agentSessionMessageTable)
    .set({ state: "stale", updatedAt: now })
    .where(
      and(
        eq(schema.agentSessionMessageTable.recipientSessionId, sessionId),
        eq(schema.agentSessionMessageTable.state, "queued"),
      ),
    );
  await tx
    .update(schema.agentSessionMessageTable)
    .set({ state: "unknown", updatedAt: now })
    .where(
      and(
        eq(schema.agentSessionMessageTable.recipientSessionId, sessionId),
        eq(schema.agentSessionMessageTable.state, "claimed"),
      ),
    );
}

/**
 * Same fence keyed by the source binding (parent unbind/rebind bulk path),
 * recipient-scoped per owner UAT 2026-12-12: only mail addressed to the
 * binding's own session or to claimed child sessions of its live grants
 * is fenced. Mentions to independent sessions survive; claim-time
 * hidden/scope/permission re-checks remain the safety boundary.
 */
export async function fenceSessionMessagesForSourceBinding(
  tx: DelegationTransaction,
  bindingId: string,
  now = new Date(),
) {
  const [binding] = await tx
    .select({ sessionId: schema.agentSessionBindingTable.sessionId })
    .from(schema.agentSessionBindingTable)
    .where(eq(schema.agentSessionBindingTable.id, bindingId))
    .limit(1);
  if (!binding) return;
  const childGrantSessions = (
    await tx
      .select({
        claimedSessionId: schema.agentDelegationGrantTable.claimedSessionId,
        targetSessionId: schema.agentDelegationGrantTable.targetSessionId,
      })
      .from(schema.agentDelegationGrantTable)
      .where(
        and(
          eq(schema.agentDelegationGrantTable.parentBindingId, bindingId),
          inArray(schema.agentDelegationGrantTable.status, [
            "prepared",
            "active",
            "ready_for_review",
          ]),
        ),
      )
  )
    .map((row) => row.claimedSessionId ?? row.targetSessionId)
    .filter((sessionId): sessionId is string => Boolean(sessionId));
  const recipientIds = [...new Set([binding.sessionId, ...childGrantSessions])];
  await tx
    .update(schema.agentSessionMessageTable)
    .set({ state: "stale", updatedAt: now })
    .where(
      and(
        inArray(
          schema.agentSessionMessageTable.recipientSessionId,
          recipientIds,
        ),
        eq(schema.agentSessionMessageTable.state, "queued"),
      ),
    );
  await tx
    .update(schema.agentSessionMessageTable)
    .set({ state: "unknown", updatedAt: now })
    .where(
      and(
        inArray(
          schema.agentSessionMessageTable.recipientSessionId,
          recipientIds,
        ),
        eq(schema.agentSessionMessageTable.state, "claimed"),
      ),
    );
}

async function lockGrantTasks(tx: DelegationTransaction, grant: GrantRow) {
  const ids = [...new Set([grant.parentTaskId, grant.rootTaskId])].sort();
  for (const taskId of ids) {
    const [task] = await tx
      .select({
        id: schema.taskTable.id,
        projectId: schema.taskTable.projectId,
      })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, taskId))
      .for("update")
      .limit(1);
    if (!task || task.projectId !== grant.projectId) throw staleDelegation();
  }
}

async function assertParentBindingCurrent(
  tx: DelegationTransaction,
  grant: GrantRow,
) {
  const [binding] = await tx
    .select()
    .from(schema.agentSessionBindingTable)
    .where(eq(schema.agentSessionBindingTable.id, grant.parentBindingId))
    .limit(1);
  if (
    !binding ||
    binding.status !== "active" ||
    binding.bindingGeneration !== grant.parentBindingGeneration
  ) {
    throw staleDelegation();
  }
  return binding;
}

async function expireGrantIfNeeded(
  tx: DelegationTransaction,
  grant: GrantRow,
  now: Date,
): Promise<GrantRow> {
  const preparedExpired =
    grant.status === "prepared" &&
    (!grant.inviteExpiresAt || grant.inviteExpiresAt <= now);
  const activeExpired =
    (grant.status === "active" || grant.status === "ready_for_review") &&
    grant.expiresAt <= now;
  if (!preparedExpired && !activeExpired) return grant;
  const [updated] = await tx
    .update(schema.agentDelegationGrantTable)
    .set({
      status: "expired",
      capabilityHash: null,
      inviteHash: null,
      generation: grant.generation + 1,
      revision: grant.revision + 1,
      updatedAt: now,
    })
    .where(eq(schema.agentDelegationGrantTable.id, grant.id))
    .returning();
  const recipient = grant.claimedSessionId ?? grant.targetSessionId;
  if (recipient) await fenceSessionMessagesForRecipient(tx, recipient, now);
  return updated ?? grant;
}

async function mintCapability(
  tx: DelegationTransaction,
  grant: GrantRow,
  now: Date,
) {
  const raw = mintDelegationSecret();
  const expiresAt = new Date(now.getTime() + CAPABILITY_TTL_MS);
  const [updated] = await tx
    .update(schema.agentDelegationGrantTable)
    .set({
      capabilityHash: hashDelegationSecret(raw),
      capabilityExpiresAt: expiresAt,
      updatedAt: now,
    })
    .where(eq(schema.agentDelegationGrantTable.id, grant.id))
    .returning();
  if (!updated) throw staleDelegation();
  return { raw, expiresAt, grant: updated };
}

async function inferOwnedPrincipalForSession(
  tx: DelegationTransaction,
  userId: string,
  sessionId: string,
  providedPrincipalId?: string,
) {
  if (providedPrincipalId) {
    return getOwnedAgentPrincipal(userId, providedPrincipalId, tx);
  }
  const [presence] = await tx
    .select({
      agentPrincipalId: schema.agentSessionPresenceTable.agentPrincipalId,
    })
    .from(schema.agentSessionPresenceTable)
    .where(eq(schema.agentSessionPresenceTable.sessionId, sessionId))
    .limit(1);
  if (!presence) {
    throw new HTTPException(403, {
      message:
        "target session is not a known live agent session for this account",
    });
  }
  return getOwnedAgentPrincipal(userId, presence.agentPrincipalId, tx);
}

// --- prepare ---------------------------------------------------------------

export async function prepareDelegation(input: {
  userId: string;
  parentBindingId: string;
  parentSessionId: string;
  parentGeneration: number;
  rootTaskId: string;
  targetSessionId?: string;
  targetPrincipalId?: string;
  vaultDocIds?: string[];
  vaultWriteDocIds?: string[];
  vaultCreateProjectId?: string;
}) {
  const [bindingPreview] = await db
    .select()
    .from(schema.agentSessionBindingTable)
    .where(eq(schema.agentSessionBindingTable.id, input.parentBindingId))
    .limit(1);
  if (!bindingPreview) throw staleDelegation();

  const inviteRaw = mintDelegationSecret();
  const now = new Date();

  const row = await db.transaction(async (tx) => {
    // Session identity locks first (sorted across parent+target so opposite
    // prepares cannot deadlock), then sorted project scopes, then tasks.
    const sessionsToLock = [
      ...new Set(
        [input.parentSessionId, input.targetSessionId].filter(
          (id): id is string => Boolean(id),
        ),
      ),
    ].sort();
    for (const sessionId of sessionsToLock) {
      await lockDelegationSessionIdentity(tx, sessionId);
    }
    await lockBindingProjectScope(tx, [bindingPreview.projectId]);

    const taskIdsToLock = [
      ...new Set([bindingPreview.taskId, input.rootTaskId]),
    ].sort();
    const locked = new Map<string, typeof schema.taskTable.$inferSelect>();
    for (const taskId of taskIdsToLock) {
      const [task] = await tx
        .select()
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, taskId))
        .for("update")
        .limit(1);
      if (!task || task.projectId !== bindingPreview.projectId) {
        throw new HTTPException(404, { message: "Not found" });
      }
      locked.set(task.id, task);
    }
    const parentTask = locked.get(bindingPreview.taskId);
    const assignedRoot = locked.get(input.rootTaskId);
    if (!parentTask || !assignedRoot) {
      throw new HTTPException(404, { message: "Not found" });
    }
    if (input.rootTaskId === bindingPreview.taskId) {
      throw new HTTPException(400, {
        message: "assigned root must be a descendant of the bound card",
      });
    }

    const [binding] = await tx
      .select()
      .from(schema.agentSessionBindingTable)
      .where(eq(schema.agentSessionBindingTable.id, input.parentBindingId))
      .for("update")
      .limit(1);
    if (
      !binding ||
      binding.status !== "active" ||
      binding.sessionId !== input.parentSessionId ||
      binding.bindingGeneration !== input.parentGeneration
    ) {
      throw staleDelegation();
    }
    await getOwnedAgentPrincipal(input.userId, binding.agentPrincipalId, tx);
    if (await isTaskEffectivelyAgentHidden(input.rootTaskId, tx)) {
      throw new HTTPException(404, { message: "Not found" });
    }

    const isDescendant = await isTaskDescendantOf(
      tx,
      input.rootTaskId,
      binding.taskId,
      binding.projectId,
    );
    if (!isDescendant) {
      throw new HTTPException(400, {
        message: "assigned root is not inside the bound card subtree",
      });
    }
    const rootSet = await collectSubtreeTaskIds(
      tx,
      input.rootTaskId,
      binding.projectId,
    );
    await assertNoFormalLeaseOverlap(tx, rootSet);
    await assertNoOverlappingGrants(tx, rootSet);

    // The parent session itself must not hold a child grant (exclusivity).
    await assertSessionHasNoOtherAuthority(tx, input.parentSessionId, {
      ignoreBinding: true,
    });

    let targetPrincipalId: string | null = input.targetPrincipalId ?? null;
    if (input.targetSessionId) {
      if (input.targetSessionId === input.parentSessionId) {
        throw new HTTPException(409, {
          message: "parent session cannot be its own delegation target",
        });
      }
      await assertSessionHasNoOtherAuthority(tx, input.targetSessionId, {});
      const principal = await inferOwnedPrincipalForSession(
        tx,
        input.userId,
        input.targetSessionId,
        input.targetPrincipalId,
      );
      targetPrincipalId = principal.id;
    } else if (input.targetPrincipalId) {
      await getOwnedAgentPrincipal(input.userId, input.targetPrincipalId, tx);
    }

    const vaultDocIds = [...new Set(input.vaultDocIds ?? [])];
    const vaultWriteDocIds = [...new Set(input.vaultWriteDocIds ?? [])];
    const allDocIds = [...new Set([...vaultDocIds, ...vaultWriteDocIds])];
    if (allDocIds.length > 0) {
      const docs = await tx
        .select({
          id: schema.documentTable.id,
          projectId: schema.documentTable.projectId,
        })
        .from(schema.documentTable)
        .where(inArray(schema.documentTable.id, allDocIds));
      if (
        docs.length !== allDocIds.length ||
        docs.some((doc) => doc.projectId !== binding.projectId)
      ) {
        throw new HTTPException(400, {
          message: "vault document references must belong to the grant project",
        });
      }
    }
    if (
      input.vaultCreateProjectId &&
      input.vaultCreateProjectId !== binding.projectId
    ) {
      throw new HTTPException(400, {
        message: "vault create scope must be the grant project",
      });
    }

    const [inserted] = await tx
      .insert(schema.agentDelegationGrantTable)
      .values({
        parentBindingId: binding.id,
        parentBindingGeneration: binding.bindingGeneration,
        userId: input.userId,
        projectId: binding.projectId,
        parentTaskId: binding.taskId,
        rootTaskId: input.rootTaskId,
        targetSessionId: input.targetSessionId ?? null,
        targetPrincipalId,
        status: "prepared",
        inviteHash: hashDelegationSecret(inviteRaw),
        inviteExpiresAt: new Date(now.getTime() + INVITE_TTL_MS),
        vaultDocIdsJson: JSON.stringify(vaultDocIds),
        vaultWriteDocIdsJson: JSON.stringify(vaultWriteDocIds),
        vaultCreateProjectId: input.vaultCreateProjectId ?? null,
        expiresAt: new Date(now.getTime() + GRANT_TTL_MS),
      })
      .returning();
    if (!inserted)
      throw new HTTPException(500, { message: "Failed to prepare delegation" });
    return inserted;
  });

  return {
    ...presentGrant(row),
    inviteToken: inviteRaw,
    dispatchPacket: {
      grantId: row.id,
      parentTaskId: row.parentTaskId,
      rootTaskId: row.rootTaskId,
      projectId: row.projectId,
      inviteToken: inviteRaw,
      inviteExpiresAt: row.inviteExpiresAt?.toISOString() ?? null,
    },
  };
}

// --- claim / resume / session-state ---------------------------------------

export async function claimDelegation(input: {
  userId: string;
  inviteToken: string;
  sessionId: string;
  agentPrincipalId?: string;
  credentialFingerprint?: string;
}) {
  if (!input.inviteToken.startsWith(DELEGATED_TOKEN_PREFIX)) {
    throw new HTTPException(401, { message: "invalid invitation" });
  }
  const inviteHash = hashDelegationSecret(input.inviteToken);
  const [preview] = await db
    .select()
    .from(schema.agentDelegationGrantTable)
    .where(eq(schema.agentDelegationGrantTable.inviteHash, inviteHash))
    .limit(1);
  if (!preview) throw new HTTPException(401, { message: "invalid invitation" });

  const now = new Date();
  return db.transaction(async (tx) => {
    await lockDelegationSessionIdentity(tx, input.sessionId);
    await lockBindingProjectScope(tx, [preview.projectId]);
    await lockGrantTasks(tx, preview);
    const [locked] = await tx
      .select()
      .from(schema.agentDelegationGrantTable)
      .where(eq(schema.agentDelegationGrantTable.id, preview.id))
      .for("update")
      .limit(1);
    if (
      !locked ||
      locked.inviteHash !== inviteHash ||
      locked.projectId !== preview.projectId ||
      locked.parentTaskId !== preview.parentTaskId ||
      locked.rootTaskId !== preview.rootTaskId
    ) {
      throw new HTTPException(401, { message: "invalid invitation" });
    }
    if (locked.status !== "prepared") {
      throw new HTTPException(409, { message: "invitation already used" });
    }
    if (!locked.inviteExpiresAt || locked.inviteExpiresAt <= now) {
      await expireGrantIfNeeded(tx, locked, now);
      throw new HTTPException(409, { message: "invitation expired" });
    }
    if (locked.userId !== input.userId) {
      throw new HTTPException(403, {
        message: "invitation belongs to another account",
      });
    }
    if (locked.targetSessionId && locked.targetSessionId !== input.sessionId) {
      throw new HTTPException(403, {
        message: "invitation is reserved to a different session",
      });
    }
    await assertSessionHasNoOtherAuthority(tx, input.sessionId, {
      exceptGrantId: locked.id,
    });
    await assertParentBindingCurrent(tx, locked);

    const principal = await inferOwnedPrincipalForSession(
      tx,
      input.userId,
      input.sessionId,
      locked.targetPrincipalId ?? input.agentPrincipalId,
    );
    if (locked.targetPrincipalId && locked.targetPrincipalId !== principal.id) {
      throw new HTTPException(403, {
        message: "session principal does not match the invitation",
      });
    }

    const rootSet = await collectSubtreeTaskIds(
      tx,
      locked.rootTaskId,
      locked.projectId,
    );
    await assertNoFormalLeaseOverlap(tx, rootSet);
    await assertNoOverlappingGrants(tx, rootSet, locked.id);
    if (await isTaskEffectivelyAgentHidden(locked.rootTaskId, tx)) {
      throw staleDelegation();
    }

    const [claimed] = await tx
      .update(schema.agentDelegationGrantTable)
      .set({
        status: "active",
        claimedSessionId: input.sessionId,
        agentPrincipalId: principal.id,
        inviteHash: null,
        inviteExpiresAt: null,
        claimedAt: now,
        revision: locked.revision + 1,
        updatedAt: now,
      })
      .where(
        and(
          eq(schema.agentDelegationGrantTable.id, locked.id),
          eq(schema.agentDelegationGrantTable.status, "prepared"),
        ),
      )
      .returning();
    if (!claimed)
      throw new HTTPException(409, { message: "invitation already used" });
    const minted = await mintCapability(tx, claimed, now);
    return {
      grantId: minted.grant.id,
      capabilityToken: minted.raw,
      capabilityExpiresAt: minted.expiresAt.toISOString(),
      generation: minted.grant.generation,
      status: minted.grant.status,
      parentTaskId: minted.grant.parentTaskId,
      rootTaskId: minted.grant.rootTaskId,
      projectId: minted.grant.projectId,
      expiresAt: minted.grant.expiresAt.toISOString(),
      vaultDocIds: parseGrantIdList(minted.grant.vaultDocIdsJson),
      vaultWriteDocIds: parseGrantIdList(minted.grant.vaultWriteDocIdsJson),
      vaultCreateProjectId: minted.grant.vaultCreateProjectId,
    };
  });
}

async function findGrantForSession(sessionId: string) {
  const rows = await db
    .select()
    .from(schema.agentDelegationGrantTable)
    .where(
      or(
        eq(schema.agentDelegationGrantTable.claimedSessionId, sessionId),
        eq(schema.agentDelegationGrantTable.targetSessionId, sessionId),
      ),
    )
    .orderBy(desc(schema.agentDelegationGrantTable.createdAt))
    .limit(1);
  return rows[0] ?? null;
}

export async function findUnreleasedDelegationForSession(sessionId: string) {
  const now = new Date();
  const rows = await db
    .select()
    .from(schema.agentDelegationGrantTable)
    .where(
      and(
        sql`released_at IS NULL`,
        or(
          eq(schema.agentDelegationGrantTable.claimedSessionId, sessionId),
          and(
            eq(schema.agentDelegationGrantTable.targetSessionId, sessionId),
            eq(schema.agentDelegationGrantTable.status, "prepared"),
            gt(schema.agentDelegationGrantTable.inviteExpiresAt, now),
          ),
        ),
      ),
    )
    .orderBy(desc(schema.agentDelegationGrantTable.createdAt))
    .limit(1);
  return rows[0] ?? null;
}

export async function sessionDelegationState(input: {
  userId: string;
  sessionId: string;
}) {
  const grant = await findUnreleasedDelegationForSession(input.sessionId);
  if (!grant || grant.userId !== input.userId) {
    return { state: "none" as const, grantId: null, status: null };
  }
  return {
    state: grant.status,
    grantId: grant.id,
    status: grant.status,
    parentBindingId: grant.parentBindingId,
    parentBindingGeneration: grant.parentBindingGeneration,
    parentTaskId: grant.parentTaskId,
    rootTaskId: grant.rootTaskId,
    projectId: grant.projectId,
    generation: grant.generation,
  };
}

export async function resumeDelegation(input: {
  userId: string;
  sessionId: string;
  agentPrincipalId?: string;
  credentialFingerprint?: string;
}) {
  const preview = await findGrantForSession(input.sessionId);
  if (!preview || preview.userId !== input.userId) {
    return { state: "none" as const };
  }
  const now = new Date();
  return db.transaction(async (tx) => {
    await lockDelegationSessionIdentity(tx, input.sessionId);
    await lockBindingProjectScope(tx, [preview.projectId]);
    await lockGrantTasks(tx, preview);
    const [locked] = await tx
      .select()
      .from(schema.agentDelegationGrantTable)
      .where(eq(schema.agentDelegationGrantTable.id, preview.id))
      .for("update")
      .limit(1);
    if (!locked) return { state: "none" as const };
    if (
      locked.projectId !== preview.projectId ||
      locked.parentTaskId !== preview.parentTaskId ||
      locked.rootTaskId !== preview.rootTaskId
    ) {
      throw staleDelegation();
    }
    const grant = await expireGrantIfNeeded(tx, locked, now);
    if (grant.releasedAt) {
      return {
        state: "released" as const,
        grantId: grant.id,
        status: grant.status,
      };
    }
    if (grant.status === "prepared") {
      // Invite may be lost after a crash before claim; the extension stays
      // restricted and the parent must issue a fresh invite.
      return {
        state: "prepared" as const,
        grantId: grant.id,
        status: grant.status,
        parentBindingId: grant.parentBindingId,
        parentBindingGeneration: grant.parentBindingGeneration,
      };
    }
    if (grant.status !== "active" && grant.status !== "ready_for_review") {
      return {
        state: "terminal" as const,
        grantId: grant.id,
        status: grant.status,
      };
    }
    if (grant.claimedSessionId !== input.sessionId) {
      return { state: "none" as const };
    }
    if (
      input.agentPrincipalId &&
      grant.agentPrincipalId &&
      input.agentPrincipalId !== grant.agentPrincipalId
    ) {
      throw new HTTPException(403, {
        message: "session principal does not match the grant",
      });
    }
    try {
      await assertParentBindingCurrent(tx, grant);
    } catch {
      const [staled] = await tx
        .update(schema.agentDelegationGrantTable)
        .set({
          status: "stale",
          capabilityHash: null,
          generation: grant.generation + 1,
          revision: grant.revision + 1,
          updatedAt: now,
        })
        .where(eq(schema.agentDelegationGrantTable.id, grant.id))
        .returning();
      await fenceSessionMessagesForRecipient(tx, input.sessionId, now);
      return {
        state: "terminal" as const,
        grantId: grant.id,
        status: staled?.status ?? "stale",
      };
    }
    const minted = await mintCapability(tx, grant, now);
    return {
      state: minted.grant.status,
      grantId: minted.grant.id,
      capabilityToken: minted.raw,
      capabilityExpiresAt: minted.expiresAt.toISOString(),
      generation: minted.grant.generation,
      parentBindingId: minted.grant.parentBindingId,
      parentBindingGeneration: minted.grant.parentBindingGeneration,
      parentTaskId: minted.grant.parentTaskId,
      rootTaskId: minted.grant.rootTaskId,
      projectId: minted.grant.projectId,
      expiresAt: minted.grant.expiresAt.toISOString(),
      vaultDocIds: parseGrantIdList(minted.grant.vaultDocIdsJson),
      vaultWriteDocIds: parseGrantIdList(minted.grant.vaultWriteDocIdsJson),
      vaultCreateProjectId: minted.grant.vaultCreateProjectId,
    };
  });
}

// --- parent lifecycle -------------------------------------------------------

async function loadGrantPreview(grantId: string) {
  const [grant] = await db
    .select()
    .from(schema.agentDelegationGrantTable)
    .where(eq(schema.agentDelegationGrantTable.id, grantId))
    .limit(1);
  if (!grant) throw new HTTPException(404, { message: "delegation not found" });
  return grant;
}

async function withParentLock<T>(
  input: {
    userId: string;
    grantId: string;
    parentBindingId: string;
    parentSessionId: string;
    parentGeneration: number;
  },
  fn: (tx: DelegationTransaction, grant: GrantRow) => Promise<T>,
  sessionLockMode: "child" | "sorted" = "child",
) {
  const preview = await loadGrantPreview(input.grantId);
  const childSession = preview.claimedSessionId ?? preview.targetSessionId;
  void sessionLockMode;
  return db.transaction(async (tx) => {
    for (const sessionId of [
      ...new Set(
        [childSession, input.parentSessionId].filter((id): id is string =>
          Boolean(id),
        ),
      ),
    ].sort()) {
      await lockDelegationSessionIdentity(tx, sessionId);
    }
    await lockBindingProjectScope(tx, [preview.projectId]);
    await lockGrantTasks(tx, preview);
    const [grant] = await tx
      .select()
      .from(schema.agentDelegationGrantTable)
      .where(eq(schema.agentDelegationGrantTable.id, input.grantId))
      .for("update")
      .limit(1);
    if (!grant)
      throw new HTTPException(404, { message: "delegation not found" });
    if (
      grant.userId !== input.userId ||
      grant.parentBindingId !== input.parentBindingId
    ) {
      throw new HTTPException(403, {
        message: "delegation belongs to another parent binding",
      });
    }
    const binding = await assertParentBindingCurrent(tx, grant);
    if (
      binding.sessionId !== input.parentSessionId ||
      binding.bindingGeneration !== input.parentGeneration
    ) {
      throw staleDelegation();
    }
    const now = new Date();
    const current = await expireGrantIfNeeded(tx, grant, now);
    return fn(tx, current);
  });
}

export async function revokeDelegation(input: {
  userId: string;
  grantId: string;
  parentBindingId: string;
  parentSessionId: string;
  parentGeneration: number;
}) {
  return withParentLock(input, async (tx, grant) => {
    const now = new Date();
    if (grant.status === "revoked" || grant.status === "accepted") {
      return presentGrant(grant);
    }
    const [updated] = await tx
      .update(schema.agentDelegationGrantTable)
      .set({
        status: "revoked",
        capabilityHash: null,
        inviteHash: null,
        generation: grant.generation + 1,
        revision: grant.revision + 1,
        revokedAt: now,
        revokedReason: "parent_revoked",
        updatedAt: now,
      })
      .where(eq(schema.agentDelegationGrantTable.id, grant.id))
      .returning();
    if (!updated) throw staleDelegation();
    const childSession = updated.claimedSessionId ?? updated.targetSessionId;
    if (childSession) {
      await fenceSessionMessagesForRecipient(tx, childSession, now);
    }
    return presentGrant(updated);
  });
}

export async function renewDelegation(input: {
  userId: string;
  grantId: string;
  parentBindingId: string;
  parentSessionId: string;
  parentGeneration: number;
}) {
  return withParentLock(input, async (tx, grant) => {
    const now = new Date();
    if (grant.status === "expired" || grant.status === "prepared") {
      throw new HTTPException(409, {
        message: "expired delegation cannot be renewed; prepare a fresh grant",
      });
    }
    if (!["active", "ready_for_review"].includes(grant.status)) {
      throw new HTTPException(409, { message: "delegation is not renewable" });
    }
    const [updated] = await tx
      .update(schema.agentDelegationGrantTable)
      .set({
        expiresAt: new Date(now.getTime() + GRANT_TTL_MS),
        revision: grant.revision + 1,
        updatedAt: now,
      })
      .where(eq(schema.agentDelegationGrantTable.id, grant.id))
      .returning();
    if (!updated) throw staleDelegation();
    return presentGrant(updated);
  });
}

export async function acceptDelegation(input: {
  userId: string;
  grantId: string;
  parentBindingId: string;
  parentSessionId: string;
  parentGeneration: number;
}) {
  return withParentLock(input, async (tx, grant) => {
    const now = new Date();
    if (grant.status === "accepted") return presentGrant(grant);
    if (grant.status !== "active" && grant.status !== "ready_for_review") {
      throw new HTTPException(409, { message: "delegation is not acceptable" });
    }
    const [updated] = await tx
      .update(schema.agentDelegationGrantTable)
      .set({
        status: "accepted",
        capabilityHash: null,
        generation: grant.generation + 1,
        revision: grant.revision + 1,
        updatedAt: now,
      })
      .where(eq(schema.agentDelegationGrantTable.id, grant.id))
      .returning();
    if (!updated) throw staleDelegation();
    const childSession = updated.claimedSessionId ?? updated.targetSessionId;
    if (childSession) {
      await fenceSessionMessagesForRecipient(tx, childSession, now);
    }
    return presentGrant(updated);
  });
}

export async function requestDelegationChanges(input: {
  userId: string;
  grantId: string;
  parentBindingId: string;
  parentSessionId: string;
  parentGeneration: number;
}) {
  return withParentLock(input, async (tx, grant) => {
    const now = new Date();
    if (grant.status !== "ready_for_review" && grant.status !== "active") {
      throw new HTTPException(409, { message: "delegation is not in review" });
    }
    if (grant.status === "active") return presentGrant(grant);
    const [updated] = await tx
      .update(schema.agentDelegationGrantTable)
      .set({
        status: "active",
        revision: grant.revision + 1,
        updatedAt: now,
      })
      .where(eq(schema.agentDelegationGrantTable.id, grant.id))
      .returning();
    if (!updated) throw staleDelegation();
    return presentGrant(updated);
  });
}

export async function releaseDelegationSession(input: {
  userId: string;
  grantId: string;
  parentBindingId: string;
}) {
  const preview = await loadGrantPreview(input.grantId);
  const childSession = preview.claimedSessionId ?? preview.targetSessionId;
  if (!childSession) {
    throw new HTTPException(409, {
      message: "delegation has no claimed session to release",
    });
  }
  const now = new Date();
  return db.transaction(async (tx) => {
    await lockDelegationSessionIdentity(tx, childSession);
    await lockBindingProjectScope(tx, [preview.projectId]);
    await lockGrantTasks(tx, preview);
    const [grant] = await tx
      .select()
      .from(schema.agentDelegationGrantTable)
      .where(eq(schema.agentDelegationGrantTable.id, input.grantId))
      .for("update")
      .limit(1);
    if (!grant)
      throw new HTTPException(404, { message: "delegation not found" });
    if (
      grant.projectId !== preview.projectId ||
      grant.parentTaskId !== preview.parentTaskId ||
      grant.rootTaskId !== preview.rootTaskId ||
      grant.userId !== input.userId ||
      grant.parentBindingId !== input.parentBindingId
    ) {
      throw new HTTPException(403, {
        message: "delegation belongs to another parent binding",
      });
    }
    // Parent authorization: the caller must own the parent lane principal.
    const [binding] = await tx
      .select()
      .from(schema.agentSessionBindingTable)
      .where(eq(schema.agentSessionBindingTable.id, grant.parentBindingId))
      .limit(1);
    if (!binding) throw staleDelegation();
    await getOwnedAgentPrincipal(input.userId, binding.agentPrincipalId, tx);
    const current = await expireGrantIfNeeded(tx, grant, now);
    if (current.releasedAt) return presentGrant(current);
    if (!["accepted", "revoked", "expired", "stale"].includes(current.status)) {
      throw new HTTPException(409, {
        message:
          "delegation session can only be released after the grant is terminal",
      });
    }
    const [updated] = await tx
      .update(schema.agentDelegationGrantTable)
      .set({ releasedAt: now, revision: current.revision + 1, updatedAt: now })
      .where(eq(schema.agentDelegationGrantTable.id, grant.id))
      .returning();
    if (!updated) throw staleDelegation();
    return presentGrant(updated);
  });
}

export async function listDelegationsForParent(input: {
  userId: string;
  parentBindingId: string;
}) {
  const [binding] = await db
    .select()
    .from(schema.agentSessionBindingTable)
    .where(eq(schema.agentSessionBindingTable.id, input.parentBindingId))
    .limit(1);
  if (!binding) throw staleDelegation();
  await getOwnedAgentPrincipal(input.userId, binding.agentPrincipalId);
  const rows = await db
    .select()
    .from(schema.agentDelegationGrantTable)
    .where(
      eq(
        schema.agentDelegationGrantTable.parentBindingId,
        input.parentBindingId,
      ),
    )
    .orderBy(desc(schema.agentDelegationGrantTable.createdAt))
    .limit(50);
  return rows.map(presentGrant);
}

export async function delegationStatus(input: {
  userId: string;
  grantId: string;
}) {
  const grant = await loadGrantPreview(input.grantId);
  if (grant.userId !== input.userId) {
    throw new HTTPException(403, {
      message: "delegation belongs to another account",
    });
  }
  return presentGrant(grant);
}

export async function listDelegationsForChildRoots(parentTaskId: string) {
  const [parent] = await db
    .select({ projectId: schema.taskTable.projectId })
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, parentTaskId))
    .limit(1);
  if (!parent) return [];
  const edges = await db
    .select({ targetTaskId: schema.taskRelationTable.targetTaskId })
    .from(schema.taskRelationTable)
    .where(
      and(
        eq(schema.taskRelationTable.sourceTaskId, parentTaskId),
        eq(schema.taskRelationTable.relationType, "subtask"),
      ),
    );
  const childIds = edges.map((edge) => edge.targetTaskId);
  if (childIds.length === 0) return [];
  const rows = await db
    .select()
    .from(schema.agentDelegationGrantTable)
    .where(
      and(
        inArray(schema.agentDelegationGrantTable.rootTaskId, childIds),
        inArray(schema.agentDelegationGrantTable.status, [
          "prepared",
          "active",
          "ready_for_review",
        ]),
      ),
    )
    .orderBy(desc(schema.agentDelegationGrantTable.createdAt))
    .limit(50);
  const now = Date.now();
  const enriched = [];
  for (const row of rows) {
    const sessionId = row.claimedSessionId ?? row.targetSessionId;
    let sessionTitle = "";
    let sessionHost = "";
    let online = false;
    if (sessionId) {
      const [presence] = await db
        .select({
          title: schema.agentSessionPresenceTable.title,
          host: schema.agentSessionPresenceTable.host,
          lastSeenAt: schema.agentSessionPresenceTable.lastSeenAt,
        })
        .from(schema.agentSessionPresenceTable)
        .where(eq(schema.agentSessionPresenceTable.sessionId, sessionId))
        .limit(1);
      if (presence) {
        sessionTitle = presence.title;
        sessionHost = presence.host;
        online = now - presence.lastSeenAt.getTime() <= 90_000;
      }
    }
    enriched.push({
      ...presentGrant(row),
      sessionTitle,
      sessionHost,
      online,
    });
  }
  return enriched;
}

export async function listGrantsForExactTask(taskId: string) {
  const rows = await db
    .select()
    .from(schema.agentDelegationGrantTable)
    .where(eq(schema.agentDelegationGrantTable.rootTaskId, taskId))
    .orderBy(desc(schema.agentDelegationGrantTable.createdAt))
    .limit(20);
  const now = Date.now();
  const enriched = [];
  for (const row of rows) {
    const sessionId = row.claimedSessionId ?? row.targetSessionId;
    let sessionTitle = "";
    let sessionHost = "";
    let online = false;
    if (sessionId) {
      const [presence] = await db
        .select({
          title: schema.agentSessionPresenceTable.title,
          host: schema.agentSessionPresenceTable.host,
          lastSeenAt: schema.agentSessionPresenceTable.lastSeenAt,
        })
        .from(schema.agentSessionPresenceTable)
        .where(eq(schema.agentSessionPresenceTable.sessionId, sessionId))
        .limit(1);
      if (presence) {
        sessionTitle = presence.title;
        sessionHost = presence.host;
        online = now - presence.lastSeenAt.getTime() <= 90_000;
      }
    }
    enriched.push({ ...presentGrant(row), sessionTitle, sessionHost, online });
  }
  return enriched;
}

// --- capability-scoped child operations ------------------------------------

export async function lockCapabilityGrant(
  tx: DelegationTransaction,
  ctx: DelegationCapabilityContext,
  additionalTaskIds: string[] = [],
  options: { projectAlreadyLocked?: boolean } = {},
) {
  await lockDelegationSessionIdentity(tx, ctx.sessionId);
  if (!options.projectAlreadyLocked) {
    await lockBindingProjectScope(tx, [ctx.projectId]);
  }
  // All task rows, including the operation target, precede the grant row.
  for (const taskId of [
    ...new Set([ctx.parentTaskId, ctx.rootTaskId, ...additionalTaskIds]),
  ].sort()) {
    const [task] = await tx
      .select({
        id: schema.taskTable.id,
        projectId: schema.taskTable.projectId,
        status: schema.taskTable.status,
      })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, taskId))
      .for("update")
      .limit(1);
    if (!task || task.projectId !== ctx.projectId) throw staleDelegation();
    if ((VIRTUAL_STATUSES as readonly string[]).includes(task.status)) {
      throw staleDelegation();
    }
  }
  const [grant] = await tx
    .select()
    .from(schema.agentDelegationGrantTable)
    .where(eq(schema.agentDelegationGrantTable.id, ctx.grantId))
    .for("update")
    .limit(1);
  if (
    !grant ||
    !(["active", "ready_for_review"] as const).includes(
      grant.status as "active" | "ready_for_review",
    ) ||
    grant.claimedSessionId !== ctx.sessionId ||
    grant.generation !== ctx.generation ||
    grant.userId !== ctx.userId ||
    grant.projectId !== ctx.projectId ||
    grant.parentTaskId !== ctx.parentTaskId ||
    grant.rootTaskId !== ctx.rootTaskId
  ) {
    throw staleDelegation();
  }
  await assertParentBindingCurrent(tx, grant);
  const now = new Date();
  if (grant.expiresAt <= now) throw staleDelegation();
  return grant;
}

export async function checkpointDelegation(
  ctx: DelegationCapabilityContext,
  summary: string,
) {
  const now = new Date();
  return db.transaction(async (tx) => {
    const grant = await lockCapabilityGrant(tx, ctx);
    const [updated] = await tx
      .update(schema.agentDelegationGrantTable)
      .set({
        status: "ready_for_review",
        checkpointSummary: summary.slice(0, 2000),
        checkpointAt: now,
        revision: grant.revision + 1,
        updatedAt: now,
      })
      .where(eq(schema.agentDelegationGrantTable.id, grant.id))
      .returning();
    if (!updated) throw staleDelegation();
    return presentGrant(updated);
  });
}

function taskDto(
  task: typeof schema.taskTable.$inferSelect,
  statusLabel?: string | null,
) {
  return {
    id: task.id,
    number: task.number,
    title: task.title,
    description: task.description,
    status: task.status,
    statusLabel: statusLabel ?? null,
    priority: task.priority,
    startDate: task.startDate?.toISOString() ?? null,
    dueDate: task.dueDate?.toISOString() ?? null,
    contentRevision: task.contentRevision,
    workMarkerCounts: normalizeWorkMarkerCounts(task.workMarkerCounts),
  };
}

export async function delegatedContext(ctx: DelegationCapabilityContext) {
  // Read under the capability lock: grant/generation revalidated and
  // hidden tasks rechecked inside the same transaction that materializes
  // the payload (security review finding: no unlocked disclosure).
  return db.transaction(async (tx) => {
    const grant = await lockCapabilityGrant(tx, ctx);
    if (
      (await isTaskEffectivelyAgentHidden(grant.parentTaskId, tx)) ||
      (await isTaskEffectivelyAgentHidden(grant.rootTaskId, tx))
    ) {
      throw staleDelegation();
    }
    const [parentTask, rootTask] = await Promise.all([
      tx
        .select()
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, grant.parentTaskId))
        .limit(1),
      tx
        .select()
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, grant.rootTaskId))
        .limit(1),
    ]);
    if (!parentTask?.[0] || !rootTask?.[0]) throw staleDelegation();
    const edges = await tx
      .select({ targetTaskId: schema.taskRelationTable.targetTaskId })
      .from(schema.taskRelationTable)
      .where(
        and(
          eq(schema.taskRelationTable.sourceTaskId, grant.rootTaskId),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      )
      .orderBy(asc(schema.taskRelationTable.position))
      .limit(100);
    const childIds = edges.map((edge) => edge.targetTaskId);
    const children = childIds.length
      ? await tx
          .select()
          .from(schema.taskTable)
          .where(inArray(schema.taskTable.id, childIds))
      : [];
    const hiddenIds = await getEffectivelyHiddenTaskIdsInProject(
      grant.projectId,
      tx,
    );
    const childById = new Map(children.map((task) => [task.id, task]));
    const columns = await tx
      .select({
        slug: schema.columnTable.slug,
        name: schema.columnTable.name,
        isFinal: schema.columnTable.isFinal,
      })
      .from(schema.columnTable)
      .where(eq(schema.columnTable.projectId, grant.projectId))
      .orderBy(asc(schema.columnTable.position));
    const labelBySlug = new Map(columns.map((c) => [c.slug, c.name]));
    const docIds = parseGrantIdList(grant.vaultDocIdsJson);
    const docs = docIds.length
      ? await tx
          .select({
            id: schema.documentTable.id,
            projectId: schema.documentTable.projectId,
            title: schema.documentTable.title,
            revision: schema.documentTable.revision,
            archivedAt: schema.documentTable.archivedAt,
            updatedAt: schema.documentTable.updatedAt,
          })
          .from(schema.documentTable)
          .where(inArray(schema.documentTable.id, docIds))
      : [];
    return {
      grant: presentGrant(grant),
      parentCard: taskDto(parentTask[0], labelBySlug.get(parentTask[0].status)),
      assignedRoot: taskDto(rootTask[0], labelBySlug.get(rootTask[0].status)),
      subtasks: childIds
        .map((id) => childById.get(id))
        .filter(
          (task): task is NonNullable<typeof task> =>
            Boolean(task) && !hiddenIds.has(task!.id),
        )
        .map((task) => taskDto(task, labelBySlug.get(task.status))),
      statusOptions: columns.map((c) => ({
        slug: c.slug,
        name: c.name,
        isFinal: c.isFinal,
      })),
      vaultDocuments: docs
        .filter((doc) => doc.projectId === grant.projectId)
        .map((doc) => ({
          id: doc.id,
          projectId: doc.projectId,
          title: doc.title,
          revision: doc.revision,
          archivedAt: doc.archivedAt?.toISOString() ?? null,
          updatedAt: doc.updatedAt.toISOString(),
          writeGranted: parseGrantIdList(grant.vaultWriteDocIdsJson).includes(
            doc.id,
          ),
        })),
      vaultCreateProjectId: grant.vaultCreateProjectId,
    };
  });
}

async function assertDelegatedStatusAllowed(
  tx: DelegationTransaction,
  projectId: string,
  status: string,
) {
  const [column] = await tx
    .select({ isFinal: schema.columnTable.isFinal })
    .from(schema.columnTable)
    .where(
      and(
        eq(schema.columnTable.projectId, projectId),
        eq(schema.columnTable.slug, status),
      ),
    )
    .limit(1);
  if (
    (VIRTUAL_STATUSES as readonly string[]).includes(status) ||
    column?.isFinal === true
  ) {
    throw new HTTPException(403, {
      message:
        "delegated session cannot set planned, archived, or final status",
    });
  }
}

export async function delegatedUpdateTask(
  ctx: DelegationCapabilityContext,
  body: {
    taskId: string;
    expectedContentRevision: number;
    title?: string;
    description?: string | null;
    status?: string;
    priority?: string;
    startDate?: string | null;
    dueDate?: string | null;
    workMarkerCounts?: unknown;
  },
) {
  if (body.expectedContentRevision === undefined) {
    throw new HTTPException(400, {
      message: "expectedContentRevision is required for delegated updates",
    });
  }
  const result = await db.transaction(async (tx) => {
    await lockDelegationSessionIdentity(tx, ctx.sessionId);
    await lockProjectTaskLanes(tx, [ctx.projectId]);
    const grant = await lockCapabilityGrant(tx, ctx, [body.taskId], {
      projectAlreadyLocked: true,
    });
    const assignedSet = await subtreeTaskIds(
      tx,
      grant.rootTaskId,
      grant.projectId,
    );
    if (!assignedSet.has(body.taskId)) throw staleDelegation();
    if (await isTaskEffectivelyAgentHidden(body.taskId, tx)) {
      throw new HTTPException(404, { message: "Not found" });
    }
    const [task] = await tx
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, body.taskId))
      .limit(1);
    if (!task) throw new HTTPException(404, { message: "Not found" });
    await assertTaskContentRevision(
      tx,
      body.taskId,
      body.expectedContentRevision,
    );

    if (body.description !== undefined) {
      const [manifest] = await tx
        .select({ id: schema.executionManifestTable.id })
        .from(schema.executionManifestTable)
        .where(eq(schema.executionManifestTable.projectId, grant.projectId))
        .limit(1);
      if (manifest) {
        throw new HTTPException(403, {
          message:
            "Descriptions are read-only in manifest projects; this binding cannot write them.",
        });
      }
    }
    if (body.status) {
      await assertValidTaskStatus(body.status, grant.projectId);
      await assertDelegatedStatusAllowed(tx, grant.projectId, body.status);
    }
    if (body.priority) assertValidPriority(body.priority);

    const patch: Partial<typeof schema.taskTable.$inferInsert> = {
      contentRevision: task.contentRevision + 1,
    };
    if (body.title !== undefined) patch.title = body.title;
    if (body.description !== undefined) patch.description = body.description;
    if (body.status !== undefined) {
      patch.status = body.status;
      const [column] = await tx
        .select({ id: schema.columnTable.id })
        .from(schema.columnTable)
        .where(
          and(
            eq(schema.columnTable.projectId, grant.projectId),
            eq(schema.columnTable.slug, body.status),
          ),
        )
        .limit(1);
      patch.columnId = column?.id ?? null;
    }
    if (body.priority !== undefined) patch.priority = body.priority;
    if (body.startDate !== undefined) {
      patch.startDate = body.startDate ? new Date(body.startDate) : null;
    }
    if (body.dueDate !== undefined) {
      patch.dueDate = body.dueDate ? new Date(body.dueDate) : null;
    }
    if (body.workMarkerCounts !== undefined) {
      patch.workMarkerCounts = normalizeWorkMarkerCounts(
        body.workMarkerCounts as Parameters<
          typeof normalizeWorkMarkerCounts
        >[0],
      );
    }
    const [updated] = await tx
      .update(schema.taskTable)
      .set(patch)
      .where(eq(schema.taskTable.id, body.taskId))
      .returning();
    if (!updated) throw new HTTPException(404, { message: "Not found" });
    return updated;
  });
  if (body.status) {
    await publishEvent("task.status_changed", {
      taskId: result.id,
      projectId: result.projectId,
      userId: ctx.userId,
      type: "status_changed",
      newStatus: result.status,
      title: result.title,
    });
  }
  await publishEvent("task.updated", {
    taskId: result.id,
    projectId: result.projectId,
    title: result.title,
    status: result.status,
    userId: ctx.userId,
  });
  return taskDto(result);
}

export async function delegatedCreateSubtask(
  ctx: DelegationCapabilityContext,
  body: {
    parentTaskId: string;
    title: string;
    description?: string;
    status?: string;
    priority?: string;
    expectedParentContentRevision: number;
  },
) {
  const status = body.status || "to-do";
  const priority = body.priority || "no-priority";
  await assertValidTaskStatus(status, ctx.projectId);
  if ((VIRTUAL_STATUSES as readonly string[]).includes(status)) {
    throw new HTTPException(400, {
      message: "delegated session cannot set planned or archived status",
    });
  }
  assertValidPriority(priority);
  const result = await db.transaction(async (tx) => {
    await lockDelegationSessionIdentity(tx, ctx.sessionId);
    await lockProjectTaskLanes(tx, [ctx.projectId]);
    const grant = await lockCapabilityGrant(tx, ctx, [body.parentTaskId], {
      projectAlreadyLocked: true,
    });
    const assignedSet = await subtreeTaskIds(
      tx,
      grant.rootTaskId,
      grant.projectId,
    );
    if (!assignedSet.has(body.parentTaskId)) throw staleDelegation();
    if (body.description !== undefined) {
      const [manifest] = await tx
        .select({ id: schema.executionManifestTable.id })
        .from(schema.executionManifestTable)
        .where(eq(schema.executionManifestTable.projectId, grant.projectId))
        .limit(1);
      if (manifest) {
        throw new HTTPException(403, {
          message:
            "Descriptions are read-only in manifest projects; this binding cannot write them.",
        });
      }
    }
    const [parent] = await tx
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, body.parentTaskId))
      .limit(1);
    if (!parent) throw new HTTPException(404, { message: "Not found" });
    await assertTaskContentRevision(
      tx,
      body.parentTaskId,
      body.expectedParentContentRevision,
    );
    await assertDelegatedStatusAllowed(tx, grant.projectId, status);
    const taskNumber = await claimTaskNumber(grant.projectId, tx);
    const [column] = await tx
      .select({ id: schema.columnTable.id })
      .from(schema.columnTable)
      .where(
        and(
          eq(schema.columnTable.projectId, grant.projectId),
          eq(schema.columnTable.slug, status),
        ),
      )
      .limit(1);
    if (!column && !(VIRTUAL_STATUSES as readonly string[]).includes(status)) {
      throw new HTTPException(409, {
        message: "Task status column changed while acquiring project lock",
      });
    }
    const [child] = await tx
      .insert(schema.taskTable)
      .values({
        projectId: grant.projectId,
        title: body.title,
        description: body.description ?? null,
        status,
        columnId: column?.id ?? null,
        priority,
        position: 0,
        number: taskNumber,
      })
      .returning();
    if (!child)
      throw new HTTPException(500, { message: "Failed to create subtask" });
    const [relation] = await tx
      .insert(schema.taskRelationTable)
      .values({
        sourceTaskId: body.parentTaskId,
        targetTaskId: child.id,
        relationType: "subtask",
        position: 0,
      })
      .returning();
    if (!relation)
      throw new HTTPException(500, { message: "Failed to link subtask" });
    const [updatedParent] = await tx
      .update(schema.taskTable)
      .set({ contentRevision: parent.contentRevision + 1 })
      .where(eq(schema.taskTable.id, body.parentTaskId))
      .returning();
    if (!updatedParent) throw new HTTPException(404, { message: "Not found" });
    return {
      subtask: taskDto(child),
      relationId: relation.id,
      parentContentRevision: updatedParent.contentRevision,
    };
  });
  await publishEvent("task.created", {
    taskId: result.subtask.id,
    projectId: ctx.projectId,
    userId: ctx.userId,
  });
  await publishEvent("task-relation.created", {
    id: result.relationId,
    taskId: body.parentTaskId,
    sourceTaskId: body.parentTaskId,
    targetTaskId: result.subtask.id,
    projectId: ctx.projectId,
    userId: ctx.userId,
  });
  return result;
}

export async function delegatedDeleteDescendant(
  ctx: DelegationCapabilityContext,
  body: { taskId: string; expectedContentRevision: number },
) {
  const deletedKeys = await db.transaction(async (tx) => {
    await lockDelegationSessionIdentity(tx, ctx.sessionId);
    await lockProjectTaskLanes(tx, [ctx.projectId]);
    const previewDeleteSet = await subtreeTaskIds(
      tx,
      body.taskId,
      ctx.projectId,
    );
    const incomingParents = await tx
      .select({ sourceTaskId: schema.taskRelationTable.sourceTaskId })
      .from(schema.taskRelationTable)
      .where(
        and(
          eq(schema.taskRelationTable.targetTaskId, body.taskId),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      )
      .orderBy(asc(schema.taskRelationTable.id));
    const incomingParentIds = [
      ...new Set(incomingParents.map((relation) => relation.sourceTaskId)),
    ];
    const grant = await lockCapabilityGrant(
      tx,
      ctx,
      [...new Set([...previewDeleteSet, ...incomingParentIds])],
      { projectAlreadyLocked: true },
    );
    if (body.taskId === grant.rootTaskId) {
      throw new HTTPException(403, {
        message: "delegated session cannot delete its assigned root",
      });
    }
    const assignedSet = await subtreeTaskIds(
      tx,
      grant.rootTaskId,
      grant.projectId,
    );
    if (
      !assignedSet.has(body.taskId) ||
      incomingParentIds.some((parentId) => !assignedSet.has(parentId))
    ) {
      throw staleDelegation();
    }
    const deleteSet = await subtreeTaskIds(tx, body.taskId, grant.projectId);
    if ([...deleteSet].some((id) => !assignedSet.has(id))) {
      throw staleDelegation();
    }
    const [task] = await tx
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, body.taskId))
      .limit(1);
    if (!task) throw new HTTPException(404, { message: "Not found" });
    await assertTaskContentRevision(
      tx,
      body.taskId,
      body.expectedContentRevision,
    );
    if (await isTaskEffectivelyAgentHidden(body.taskId, tx)) {
      throw new HTTPException(404, { message: "Not found" });
    }
    const survivingParentIds = incomingParentIds.filter(
      (parentId) => !deleteSet.has(parentId),
    );
    const survivingParents = survivingParentIds.length
      ? await tx
          .select({
            id: schema.taskTable.id,
            projectId: schema.taskTable.projectId,
            contentRevision: schema.taskTable.contentRevision,
          })
          .from(schema.taskTable)
          .where(inArray(schema.taskTable.id, survivingParentIds))
      : [];
    if (
      survivingParents.length !== survivingParentIds.length ||
      survivingParents.some((parent) => parent.projectId !== grant.projectId)
    ) {
      throw staleDelegation();
    }
    for (const parent of survivingParents.sort((left, right) =>
      left.id.localeCompare(right.id),
    )) {
      const [bumpedParent] = await tx
        .update(schema.taskTable)
        .set({ contentRevision: parent.contentRevision + 1 })
        .where(
          and(
            eq(schema.taskTable.id, parent.id),
            eq(schema.taskTable.projectId, parent.projectId),
            eq(schema.taskTable.contentRevision, parent.contentRevision),
          ),
        )
        .returning({ id: schema.taskTable.id });
      if (!bumpedParent) throw staleDelegation();
    }
    const assets = await tx
      .select({ key: schema.assetTable.objectKey })
      .from(schema.assetTable)
      .where(inArray(schema.assetTable.taskId, [...deleteSet]));
    await tx
      .delete(schema.assetTable)
      .where(inArray(schema.assetTable.taskId, [...deleteSet]));
    // Relations touching deleted tasks cascade; outside tasks themselves are
    // never deleted (delete set is fully inside the disjoint grant set).
    await tx
      .delete(schema.taskTable)
      .where(inArray(schema.taskTable.id, [...deleteSet]));
    return assets.map((asset) => asset.key).filter(Boolean) as string[];
  });
  if (deletedKeys.length > 0) {
    await deleteS3Keys(deletedKeys).catch(() => {});
  }
  await publishEvent("task.deleted", {
    taskId: body.taskId,
    projectId: ctx.projectId,
    userId: ctx.userId,
  });
  return { deleted: true, taskId: body.taskId };
}

export { extractAssetIds };
