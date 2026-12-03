// SPEC-2026-12-02-kaneo-agent-hidden-context-items: narrow idempotency
// receipts for exactly two owner browser-session create actions — owner
// subtask create and owner comment create. Not a generic idempotency
// framework. The receipt stores no request/response body: actor, operation,
// hashed client key, a request fingerprint and result pointers only.
//
// Contract (working spec §API Contract):
// - same actor+operation+key+fingerprint → replay the ORIGINAL resource;
// - same key with a different fingerprint → 409, never a second resource;
// - resource deleted inside the retention window → receipt state `deleted`,
//   replays return 410 and never recreate;
// - past the 30-day retention window the result/fingerprint are wiped and
//   the row becomes a small tombstone (`expired`) whose replays return 410.
import { createHash } from "node:crypto";
import { and, asc, eq, inArray, lte } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";

type ReceiptTransaction =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0];

export const OWNER_MUTATION_RETENTION_DAYS = 30;
export const OWNER_MUTATION_RECEIPT_SWEEP_BATCH_SIZE = 500;

export const OWNER_OPERATION_SUBTASK_CREATE = "owner.subtask.create";
export const OWNER_OPERATION_COMMENT_CREATE = "owner.comment.create";

export function hashClientActionKey(clientActionKey: string): string {
  return createHash("sha256").update(clientActionKey, "utf8").digest("hex");
}

/** Stable request fingerprint over the semantically meaningful payload. */
export function fingerprintOwnerRequest(parts: Record<string, unknown>): string {
  const sortedKeys = Object.keys(parts).sort();
  const canonical: Record<string, unknown> = {};
  for (const key of sortedKeys) canonical[key] = parts[key];
  return createHash("sha256")
    .update(JSON.stringify(canonical), "utf8")
    .digest("hex");
}

type ReceiptRow = typeof schema.ownerMutationReceiptTable.$inferSelect;

export type ReceiptResolution =
  | { kind: "fresh" }
  | { kind: "replayed"; receipt: ReceiptRow }
  | { kind: "deleted" }
  | { kind: "expired" };

/**
 * Resolve an existing receipt for (actor, operation, key) inside the caller's
 * transaction. Lazy retention: a `committed` receipt past `expiresAt`
 * transitions to the small `expired` tombstone (result pointers and
 * fingerprint wiped) before answering.
 */
export async function resolveOwnerMutationReceipt(
  tx: ReceiptTransaction,
  input: {
    actorUserId: string;
    operation: string;
    clientActionKey: string;
    fingerprint: string;
  },
): Promise<ReceiptResolution> {
  const keyHash = hashClientActionKey(input.clientActionKey);
  const [row] = await tx
    .select()
    .from(schema.ownerMutationReceiptTable)
    .where(
      and(
        eq(schema.ownerMutationReceiptTable.actorUserId, input.actorUserId),
        eq(schema.ownerMutationReceiptTable.operation, input.operation),
        eq(
          schema.ownerMutationReceiptTable.clientActionKeyHash,
          keyHash,
        ),
      ),
    )
    .for("update")
    .limit(1);
  if (!row) return { kind: "fresh" };

  if (row.state === "deleted") return { kind: "deleted" };
  if (row.state === "expired") return { kind: "expired" };

  // committed
  if (row.expiresAt.getTime() <= Date.now()) {
    // Retention window passed: wipe pointers/fingerprint, keep the
    // tombstone so replays cannot recreate the resource.
    await tx
      .update(schema.ownerMutationReceiptTable)
      .set({
        state: "expired",
        requestFingerprint: null,
        resultTaskId: null,
        resultActivityId: null,
        updatedAt: new Date(),
      })
      .where(eq(schema.ownerMutationReceiptTable.id, row.id))
      .returning();
    return { kind: "expired" };
  }

  if (row.requestFingerprint !== input.fingerprint) {
    throw new HTTPException(409, {
      message:
        "clientActionKey was already used for a different request payload",
    });
  }
  return { kind: "replayed", receipt: row };
}

/**
 * Record a committed receipt after the resource insert, in the SAME
 * transaction. A concurrent duplicate key (two racing submits) loses the
 * insert; the loser re-reads the winner and applies the replay rules.
 */
export async function recordOwnerMutationReceipt(
  tx: ReceiptTransaction,
  input: {
    actorUserId: string;
    operation: string;
    clientActionKey: string;
    fingerprint: string;
    resultTaskId?: string | null;
    resultActivityId?: string | null;
  },
): Promise<void> {
  const keyHash = hashClientActionKey(input.clientActionKey);
  const [inserted] = await tx
    .insert(schema.ownerMutationReceiptTable)
    .values({
      actorUserId: input.actorUserId,
      operation: input.operation,
      clientActionKeyHash: keyHash,
      requestFingerprint: input.fingerprint,
      resultTaskId: input.resultTaskId ?? null,
      resultActivityId: input.resultActivityId ?? null,
      state: "committed",
      expiresAt: new Date(
        Date.now() + OWNER_MUTATION_RETENTION_DAYS * 24 * 60 * 60 * 1000,
      ),
    })
    .onConflictDoNothing({
      target: [
        schema.ownerMutationReceiptTable.actorUserId,
        schema.ownerMutationReceiptTable.operation,
        schema.ownerMutationReceiptTable.clientActionKeyHash,
      ],
    })
    .returning();
  if (inserted) return;

  // Lost a race with a concurrent same-key submit: the winner holds the
  // row, so re-apply the resolution rules against its state.
  const resolution = await resolveOwnerMutationReceipt(tx, {
    actorUserId: input.actorUserId,
    operation: input.operation,
    clientActionKey: input.clientActionKey,
    fingerprint: input.fingerprint,
  });
  if (resolution.kind === "replayed") return;
  if (resolution.kind === "deleted" || resolution.kind === "expired") {
    throw new HTTPException(410, {
      message: "This clientActionKey result is gone and will not be recreated",
    });
  }
  // fresh here would be a lost-insert anomaly; fail closed rather than
  // double-committing a resource.
  throw new HTTPException(409, {
    message: "clientActionKey conflict; retry to obtain the original result",
  });
}

export function receiptGone() {
  return new HTTPException(410, {
    message: "This clientActionKey result is gone and will not be recreated",
  });
}

export function receiptConflict() {
  return new HTTPException(409, {
    message:
      "clientActionKey was already used for a different request payload",
  });
}

/**
 * Mark receipts pointing at deleted resources, inside the deleting
 * transaction. Result pointers are wiped; the tombstone stays so replays
 * return 410 instead of recreating the resource.
 */
export async function markOwnerMutationReceiptsDeletedWith(
  executor: ReceiptTransaction,
  taskIds: string[],
  activityIds: string[] = [],
): Promise<void> {
  if (taskIds.length > 0) {
    await executor
      .update(schema.ownerMutationReceiptTable)
      .set({
        state: "deleted",
        resultTaskId: null,
        requestFingerprint: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.ownerMutationReceiptTable.state, "committed"),
          inArray(schema.ownerMutationReceiptTable.resultTaskId, taskIds),
        ),
      );
  }
  if (activityIds.length > 0) {
    await executor
      .update(schema.ownerMutationReceiptTable)
      .set({
        state: "deleted",
        resultActivityId: null,
        requestFingerprint: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.ownerMutationReceiptTable.state, "committed"),
          inArray(
            schema.ownerMutationReceiptTable.resultActivityId,
            activityIds,
          ),
        ),
      );
  }
}

export async function markOwnerMutationReceiptsDeleted(
  taskIds: string[],
  activityIds: string[] = [],
): Promise<void> {
  await markOwnerMutationReceiptsDeletedWith(db, taskIds, activityIds);
}

/**
 * Compact expired committed receipts into tombstones in bounded batches.
 * `FOR UPDATE SKIP LOCKED` makes overlapping scheduler instances safe: each
 * instance claims distinct rows and the state predicate prevents reprocessing.
 */
export async function sweepExpiredOwnerMutationReceipts(options: {
  now?: Date;
  batchSize?: number;
} = {}): Promise<number> {
  const now = options.now ?? new Date();
  const batchSize = Math.max(
    1,
    Math.min(
      OWNER_MUTATION_RECEIPT_SWEEP_BATCH_SIZE,
      Math.floor(options.batchSize ?? OWNER_MUTATION_RECEIPT_SWEEP_BATCH_SIZE),
    ),
  );

  return db.transaction(async (tx) => {
    const expiredRows = await tx
      .select({ id: schema.ownerMutationReceiptTable.id })
      .from(schema.ownerMutationReceiptTable)
      .where(
        and(
          eq(schema.ownerMutationReceiptTable.state, "committed"),
          lte(schema.ownerMutationReceiptTable.expiresAt, now),
        ),
      )
      .orderBy(
        asc(schema.ownerMutationReceiptTable.expiresAt),
        asc(schema.ownerMutationReceiptTable.id),
      )
      .limit(batchSize)
      .for("update", { skipLocked: true });
    if (expiredRows.length === 0) return 0;

    const expiredIds = expiredRows.map((row) => row.id);
    const compacted = await tx
      .update(schema.ownerMutationReceiptTable)
      .set({
        state: "expired",
        requestFingerprint: null,
        resultTaskId: null,
        resultActivityId: null,
        updatedAt: now,
      })
      .where(
        and(
          inArray(schema.ownerMutationReceiptTable.id, expiredIds),
          eq(schema.ownerMutationReceiptTable.state, "committed"),
          lte(schema.ownerMutationReceiptTable.expiresAt, now),
        ),
      )
      .returning({ id: schema.ownerMutationReceiptTable.id });
    return compacted.length;
  });
}
