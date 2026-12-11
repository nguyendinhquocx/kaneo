// SPEC-2026-12-06 T4: durable cleanup lifecycle for document asset
// finalization. Intents are persisted BEFORE any external S3 copy, so a
// crash between staged PUT, conditional copy and DB commit leaves a
// retryable trace instead of an orphaned object. The sweeper only acts
// after ticket expiry plus a one-hour grace, so a still-valid presigned
// PUT cannot resurrect an already-cleaned object.
//
// Self-review hardening (F2/F3): the sweeper serializes with finalize
// under the same owner lock (binding-project scope -> document row),
// fences BEFORE any S3 DELETE, and only marks an intent done after the
// delete succeeds — a failed delete keeps the pending intent fenced so
// periodic/opportunistic sweeps retry it deterministically.
import { and, asc, eq, lt, or } from "drizzle-orm";
import db, { schema } from "../database";
import { ensureShareUploadCleanupFence } from "../share/resolve-share-link";
import { lockBindingProjectScope } from "../task/lock-binding-project-scope";
import { deleteS3Object, getPresignTtlSeconds } from "./s3";

type CleanupExecutor =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0];

export type UploadCleanupIntentKind = "temporary" | "candidate" | "orphan";

export function uploadCleanupGraceMs(): number {
  return (getPresignTtlSeconds() + 60 * 60) * 1000;
}

export async function recordUploadCleanupIntents(
  intents: Array<{
    objectKey: string;
    ownerType: string;
    ownerId: string;
    workspaceId: string;
    kind: UploadCleanupIntentKind;
    expectedSize?: number | null;
    expiresAt?: Date | null;
  }>,
): Promise<void> {
  for (const intent of intents) {
    await db
      .insert(schema.assetUploadCleanupIntentTable)
      .values({ ...intent, state: "pending" })
      .onConflictDoNothing();
  }
}

/** Ticket-time intent: binds expected size + expiry for finalize (F1). */
export async function recordUploadTicketIntent(input: {
  objectKey: string;
  ownerType: string;
  ownerId: string;
  workspaceId: string;
  expectedSize: number;
}): Promise<void> {
  await recordUploadCleanupIntents([
    {
      ...input,
      kind: "temporary",
      expiresAt: new Date(Date.now() + getPresignTtlSeconds() * 1000),
    },
  ]);
}

export async function getUploadCleanupIntent(objectKey: string) {
  const [intent] = await db
    .select()
    .from(schema.assetUploadCleanupIntentTable)
    .where(eq(schema.assetUploadCleanupIntentTable.objectKey, objectKey))
    .limit(1);
  return intent ?? null;
}

export async function markUploadCleanupIntentLive(
  objectKey: string,
  executor: CleanupExecutor = db,
): Promise<void> {
  await executor
    .update(schema.assetUploadCleanupIntentTable)
    .set({ state: "live", updatedAt: new Date() })
    .where(eq(schema.assetUploadCleanupIntentTable.objectKey, objectKey));
}

export async function markUploadCleanupIntentDone(
  objectKey: string,
  executor: CleanupExecutor = db,
): Promise<void> {
  await executor
    .update(schema.assetUploadCleanupIntentTable)
    .set({ state: "done", updatedAt: new Date() })
    .where(eq(schema.assetUploadCleanupIntentTable.objectKey, objectKey));
}

/** Durably fence keys so no late finalize can publish them. */
export async function fenceObjectKeysForCleanup(keys: string[]): Promise<void> {
  const uniqueKeys = [...new Set(keys)];
  if (uniqueKeys.length === 0) return;
  await db.transaction(async (tx) => {
    for (const key of uniqueKeys) {
      await ensureShareUploadCleanupFence(tx, key);
    }
  });
}

type IntentRow = typeof schema.assetUploadCleanupIntentTable.$inferSelect;

/**
 * Fence one intent under the owner serialization lock and decide whether
 * its object may be deleted. Returns true only when no live asset owns
 * the key (candidate/orphan) or the key is a finalized-from temporary
 * whose published bytes live at a different immutable key. The fence and
 * the intent state commit BEFORE any S3 DELETE; the caller deletes after
 * this transaction and marks done only on success (F2/F3).
 */
async function fenceIntentForSweep(intent: IntentRow): Promise<boolean> {
  const isDocumentOwner =
    intent.ownerType === "document" || intent.ownerType === "document_comment";
  return db.transaction(async (tx) => {
    if (isDocumentOwner) {
      const [document] = await tx
        .select({ projectId: schema.documentTable.projectId })
        .from(schema.documentTable)
        .where(eq(schema.documentTable.id, intent.ownerId))
        .limit(1);
      if (document) {
        await lockBindingProjectScope(tx, [document.projectId]);
        const [locked] = await tx
          .select({ id: schema.documentTable.id })
          .from(schema.documentTable)
          .where(eq(schema.documentTable.id, intent.ownerId))
          .for("update")
          .limit(1);
        if (!locked) return false;
      }
    }

    const [liveByObjectKey] = await tx
      .select({ id: schema.assetTable.id })
      .from(schema.assetTable)
      .where(eq(schema.assetTable.objectKey, intent.objectKey))
      .limit(1);
    if (liveByObjectKey) {
      // Published bytes live at this key: never delete, settle the intent.
      await markUploadCleanupIntentDone(intent.objectKey, tx);
      return false;
    }
    if (intent.kind === "temporary") {
      const [finalizedFrom] = await tx
        .select({ id: schema.assetTable.id })
        .from(schema.assetTable)
        .where(eq(schema.assetTable.sourceObjectKey, intent.objectKey))
        .limit(1);
      if (!finalizedFrom) {
        // Never finalized from this temporary key (abandoned/mismatched
        // upload). Fence it (finalize rechecks the fence under the same
        // owner lock) and let the caller delete after the grace window.
        await ensureShareUploadCleanupFence(tx, intent.objectKey);
        return true;
      }
      // Finalized: published bytes are at the immutable destination;
      // the temporary staged object is safe to remove.
      await ensureShareUploadCleanupFence(tx, intent.objectKey);
      return true;
    }
    await ensureShareUploadCleanupFence(tx, intent.objectKey);
    return true;
  });
}

export async function sweepPendingUploadCleanup(
  limit = 20,
  now: Date = new Date(),
): Promise<{ processed: number; deleted: number }> {
  const cutoff = new Date(now.getTime() - uploadCleanupGraceMs());
  const intents = await db
    .select()
    .from(schema.assetUploadCleanupIntentTable)
    .where(
      and(
        eq(schema.assetUploadCleanupIntentTable.state, "pending"),
        or(
          eq(schema.assetUploadCleanupIntentTable.kind, "orphan"),
          lt(schema.assetUploadCleanupIntentTable.createdAt, cutoff),
        ),
      ),
    )
    .orderBy(asc(schema.assetUploadCleanupIntentTable.createdAt))
    .limit(limit);

  let deleted = 0;
  for (const intent of intents) {
    const deletable = await fenceIntentForSweep(intent);
    if (!deletable) continue;
    // Fence is committed; a delete failure leaves the intent pending and
    // fenced, so the next sweep retries deterministically (F3).
    await deleteS3Object(intent.objectKey);
    deleted += 1;
    await markUploadCleanupIntentDone(intent.objectKey);
  }
  return { processed: intents.length, deleted };
}
