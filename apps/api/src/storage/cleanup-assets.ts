import { and, eq, ilike, inArray, lt } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import {
  activityTable,
  assetTable,
  assetUploadCleanupIntentTable,
  commentTable,
  documentCommentTable,
  documentTable,
  goalCheckinTable,
  goalTable,
  taskTable,
} from "../database/schema";
import {
  ensureShareUploadCleanupFence,
  hasShareUploadCleanupMarker,
} from "../share/resolve-share-link";
import { lockBindingProjectScope } from "../task/lock-binding-project-scope";
import { deleteS3Object } from "./s3";

type CleanupTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type CleanupExecutor = typeof db | CleanupTransaction;

const ASSET_URL_PATTERN = /\/(?:api\/)?asset\/([a-z0-9]+)(?![a-z0-9-])/gi;

export function extractAssetIds(
  content: string | null | undefined,
): Set<string> {
  const ids = new Set<string>();
  if (!content) return ids;

  ASSET_URL_PATTERN.lastIndex = 0;
  for (
    let match = ASSET_URL_PATTERN.exec(content);
    match !== null;
    match = ASSET_URL_PATTERN.exec(content)
  ) {
    if (match[1]) ids.add(match[1]);
  }

  return ids;
}

export function contentReferencesAsset(
  content: string | null | undefined,
  assetId: string,
): boolean {
  return extractAssetIds(content).has(assetId);
}

export function assertNoAssetReferencesOnNewOwner(
  content: string | null | undefined,
): void {
  if (
    extractAssetIds(content).size > 0 ||
    /\/api\/share\/asset-ticket\/[A-Za-z0-9_.-]+/i.test(content ?? "")
  ) {
    throw new HTTPException(409, {
      message: "Create the content owner before attaching assets",
    });
  }
}

export async function assertContentAssetReferencesAvailable(
  content: string | null | undefined,
  scope: AssetCleanupScope,
  executor: CleanupExecutor = db,
): Promise<void> {
  const assetIds = [...extractAssetIds(content)];
  if (assetIds.length === 0) return;
  const ownerCondition =
    "taskId" in scope
      ? eq(assetTable.taskId, scope.taskId)
      : "documentId" in scope
        ? eq(assetTable.documentId, scope.documentId)
        : eq(assetTable.goalCheckinId, scope.goalCheckinId);
  const assets = await executor
    .select({ id: assetTable.id, objectKey: assetTable.objectKey })
    .from(assetTable)
    .where(and(inArray(assetTable.id, assetIds), ownerCondition));
  if (assets.length !== assetIds.length) {
    throw new HTTPException(409, {
      message: "Content references an unavailable asset",
    });
  }
  for (const asset of assets) {
    if (await hasShareUploadCleanupMarker(executor, asset.objectKey)) {
      throw new HTTPException(409, {
        message: "Content references an asset pending cleanup",
      });
    }
  }
}

export type AssetCleanupScope =
  | { taskId: string }
  | { documentId: string }
  | { goalCheckinId: string };

/**
 * SPEC-2026-12-06 T4: new cross-surface asset references are rejected
 * (document body may newly reference only surface=document assets;
 * comments only surface=document_comment assets). References already
 * present in `previousContent` are grandfathered at rollout: preserving
 * them stays legal, introducing new cross references does not.
 */
export async function assertNoNewCrossSurfaceReferences(
  content: string | null | undefined,
  previousContent: string | null | undefined,
  options: {
    documentId: string;
    allowedSurface: "document" | "document_comment";
    executor?: CleanupExecutor;
  },
): Promise<void> {
  const executor = options.executor ?? db;
  const previousIds = extractAssetIds(previousContent);
  const newIds = [...extractAssetIds(content)].filter(
    (id) => !previousIds.has(id),
  );
  if (newIds.length === 0) return;
  const assets = await executor
    .select({
      id: assetTable.id,
      surface: assetTable.surface,
      documentId: assetTable.documentId,
    })
    .from(assetTable)
    .where(
      and(
        inArray(assetTable.id, newIds),
        eq(assetTable.documentId, options.documentId),
      ),
    );
  if (assets.length !== newIds.length) {
    throw new HTTPException(409, {
      message: "Content references an unavailable asset",
    });
  }
  if (assets.some((asset) => asset.surface !== options.allowedSurface)) {
    throw new HTTPException(409, {
      message: "Content references an asset from another surface",
    });
  }
}

async function isAssetReferencedElsewhere(
  assetId: string,
  scope: AssetCleanupScope,
  executor: CleanupExecutor = db,
): Promise<boolean> {
  const pattern = `%/asset/${assetId}%`;

  if ("taskId" in scope) {
    const [taskRef] = await executor
      .select({ description: taskTable.description })
      .from(taskTable)
      .where(
        and(
          eq(taskTable.id, scope.taskId),
          ilike(taskTable.description, pattern),
        ),
      )
      .limit(1);
    if (contentReferencesAsset(taskRef?.description, assetId)) return true;

    const commentRefs = await executor
      .select({ content: commentTable.content })
      .from(commentTable)
      .where(
        and(
          eq(commentTable.taskId, scope.taskId),
          ilike(commentTable.content, pattern),
        ),
      );
    if (
      commentRefs.some((ref) => contentReferencesAsset(ref.content, assetId))
    ) {
      return true;
    }

    const activityRefs = await executor
      .select({ content: activityTable.content })
      .from(activityTable)
      .where(
        and(
          eq(activityTable.taskId, scope.taskId),
          ilike(activityTable.content, pattern),
        ),
      );
    return activityRefs.some((ref) =>
      contentReferencesAsset(ref.content, assetId),
    );
  }

  if ("documentId" in scope) {
    const [documentRef] = await executor
      .select({ content: documentTable.content })
      .from(documentTable)
      .where(
        and(
          eq(documentTable.id, scope.documentId),
          ilike(documentTable.content, pattern),
        ),
      )
      .limit(1);
    if (contentReferencesAsset(documentRef?.content, assetId)) return true;

    const commentRefs = await executor
      .select({ content: documentCommentTable.content })
      .from(documentCommentTable)
      .where(
        and(
          eq(documentCommentTable.documentId, scope.documentId),
          ilike(documentCommentTable.content, pattern),
        ),
      );
    return commentRefs.some((ref) =>
      contentReferencesAsset(ref.content, assetId),
    );
  }

  const [checkinRef] = await executor
    .select({ note: goalCheckinTable.note })
    .from(goalCheckinTable)
    .where(
      and(
        eq(goalCheckinTable.id, scope.goalCheckinId),
        ilike(goalCheckinTable.note, pattern),
      ),
    )
    .limit(1);
  return contentReferencesAsset(checkinRef?.note, assetId);
}

async function lockAssetCleanupOwner(
  tx: CleanupTransaction,
  scope: AssetCleanupScope,
): Promise<boolean> {
  if ("taskId" in scope) {
    const [snapshot] = await tx
      .select({ projectId: taskTable.projectId })
      .from(taskTable)
      .where(eq(taskTable.id, scope.taskId))
      .limit(1);
    if (!snapshot) return false;
    await lockBindingProjectScope(tx, [snapshot.projectId]);
    const [task] = await tx
      .select({ projectId: taskTable.projectId })
      .from(taskTable)
      .where(eq(taskTable.id, scope.taskId))
      .for("update")
      .limit(1);
    return task?.projectId === snapshot.projectId;
  }

  if ("documentId" in scope) {
    const [snapshot] = await tx
      .select({ projectId: documentTable.projectId })
      .from(documentTable)
      .where(eq(documentTable.id, scope.documentId))
      .limit(1);
    if (!snapshot) return false;
    await lockBindingProjectScope(tx, [snapshot.projectId]);
    const [document] = await tx
      .select({ projectId: documentTable.projectId })
      .from(documentTable)
      .where(eq(documentTable.id, scope.documentId))
      .for("update")
      .limit(1);
    return document?.projectId === snapshot.projectId;
  }

  const [checkinReference] = await tx
    .select({ goalId: goalCheckinTable.goalId })
    .from(goalCheckinTable)
    .where(eq(goalCheckinTable.id, scope.goalCheckinId))
    .limit(1);
  if (!checkinReference) return false;
  const [goalReference] = await tx
    .select({ projectId: goalTable.projectId })
    .from(goalTable)
    .where(eq(goalTable.id, checkinReference.goalId))
    .limit(1);
  if (!goalReference) return false;
  if (goalReference.projectId) {
    await lockBindingProjectScope(tx, [goalReference.projectId]);
  }
  const [goal] = await tx
    .select({ id: goalTable.id, projectId: goalTable.projectId })
    .from(goalTable)
    .where(eq(goalTable.id, checkinReference.goalId))
    .for("update")
    .limit(1);
  if (!goal || goal.projectId !== goalReference.projectId) return false;
  const [checkin] = await tx
    .select({ goalId: goalCheckinTable.goalId })
    .from(goalCheckinTable)
    .where(eq(goalCheckinTable.id, scope.goalCheckinId))
    .for("update")
    .limit(1);
  return checkin?.goalId === goal.id;
}

export async function deleteOrphanedAssets(
  oldContent: string | null | undefined,
  newContent: string | null | undefined,
  scope: AssetCleanupScope,
): Promise<void> {
  const oldIds = extractAssetIds(oldContent);
  const newIds = extractAssetIds(newContent);
  const removedIds = [...oldIds].filter((id) => !newIds.has(id));
  if (removedIds.length === 0) return;

  const objectKeysToDelete = await db.transaction(async (tx) => {
    if (!(await lockAssetCleanupOwner(tx, scope))) return [];

    const ownerCondition =
      "taskId" in scope
        ? eq(assetTable.taskId, scope.taskId)
        : "documentId" in scope
          ? eq(assetTable.documentId, scope.documentId)
          : eq(assetTable.goalCheckinId, scope.goalCheckinId);
    const assets = await tx
      .select({ id: assetTable.id, objectKey: assetTable.objectKey })
      .from(assetTable)
      .where(and(inArray(assetTable.id, removedIds), ownerCondition))
      .for("update");

    const orphanedAssets = [];
    for (const asset of assets) {
      if (!(await isAssetReferencedElsewhere(asset.id, scope, tx))) {
        orphanedAssets.push(asset);
      }
    }
    if (orphanedAssets.length === 0) return [];

    const orphanedIds = new Set(orphanedAssets.map((asset) => asset.id));
    const candidateKeys = [
      ...new Set(orphanedAssets.map((asset) => asset.objectKey)),
    ];
    const keysToDelete: string[] = [];
    for (const objectKey of candidateKeys) {
      const rows = await tx
        .select({ id: assetTable.id })
        .from(assetTable)
        .where(eq(assetTable.objectKey, objectKey));
      if (rows.every((row) => orphanedIds.has(row.id))) {
        await ensureShareUploadCleanupFence(tx, objectKey);
        keysToDelete.push(objectKey);
      }
    }

    await tx.delete(assetTable).where(inArray(assetTable.id, [...orphanedIds]));
    return keysToDelete;
  });

  // The durable key fence is committed and owner/project locks are released
  // before any external S3 request starts.
  if (objectKeysToDelete.length > 0) {
    await deleteS3Keys(objectKeysToDelete);
  }
}

/**
 * SPEC-2026-12-06 T4: delete finalized-but-never-referenced document
 * assets past their pendingUntil deadline. Runs under the same owner
 * lock as finalize/claim/save, rechecks every live document/comment
 * reference, and never touches legacy assets (pendingUntil null) or
 * task/goal assets. S3 failures keep the durable cleanup fence so a
 * later sweep retries the object delete.
 */
export async function sweepExpiredPendingDocumentAssets(
  limit = 20,
  now: Date = new Date(),
): Promise<{ processed: number; deleted: number }> {
  const candidates = await db
    .select({
      id: assetTable.id,
      documentId: assetTable.documentId,
      objectKey: assetTable.objectKey,
    })
    .from(assetTable)
    .where(
      and(
        lt(assetTable.pendingUntil, now),
        inArray(assetTable.surface, ["document", "document_comment"]),
      ),
    )
    .limit(limit);

  let deleted = 0;
  for (const candidate of candidates) {
    if (!candidate.documentId) continue;
    const documentId = candidate.documentId;
    const scope = { documentId };
    const objectKeys = await db.transaction(async (tx) => {
      if (!(await lockAssetCleanupOwner(tx, scope))) return [];
      const [asset] = await tx
        .select()
        .from(assetTable)
        .where(eq(assetTable.id, candidate.id))
        .for("update")
        .limit(1);
      if (
        !asset?.pendingUntil ||
        asset.pendingUntil >= now ||
        asset.documentId !== candidate.documentId
      ) {
        return [];
      }
      if (await isAssetReferencedElsewhere(asset.id, scope, tx)) return [];
      await ensureShareUploadCleanupFence(tx, asset.objectKey);
      await tx.delete(assetTable).where(eq(assetTable.id, asset.id));
      // F3: durable orphan intent in the same transaction — if the S3
      // delete below fails, the lifecycle sweeper retries this exact key
      // instead of losing the object to a log line.
      await tx
        .insert(assetUploadCleanupIntentTable)
        .values({
          objectKey: asset.objectKey,
          ownerType: "document",
          ownerId: documentId,
          workspaceId: asset.workspaceId,
          kind: "orphan",
          state: "pending",
        })
        .onConflictDoNothing();
      return [asset.objectKey];
    });
    if (objectKeys.length > 0) {
      deleted += objectKeys.length;
      await deleteS3Keys(objectKeys);
    }
  }
  return { processed: candidates.length, deleted };
}

export async function getTaskAssetKeys(taskId: string): Promise<string[]> {
  const assets = await db
    .select({ objectKey: assetTable.objectKey })
    .from(assetTable)
    .where(eq(assetTable.taskId, taskId));

  return assets.map((a) => a.objectKey);
}

export async function getDocumentAssetKeys(
  documentId: string,
): Promise<string[]> {
  const assets = await db
    .select({ objectKey: assetTable.objectKey })
    .from(assetTable)
    .where(eq(assetTable.documentId, documentId));
  return assets.map((asset) => asset.objectKey);
}

export async function getGoalAssetKeys(goalId: string): Promise<string[]> {
  const assets = await db
    .select({ objectKey: assetTable.objectKey })
    .from(assetTable)
    .innerJoin(
      goalCheckinTable,
      eq(assetTable.goalCheckinId, goalCheckinTable.id),
    )
    .where(eq(goalCheckinTable.goalId, goalId));
  return assets.map((asset) => asset.objectKey);
}

export async function deleteS3Keys(
  keys: string[],
): Promise<PromiseSettledResult<void>[]> {
  const uniqueKeys = [...new Set(keys)];
  const deletableKeys = await db.transaction(async (tx) => {
    const result: string[] = [];
    for (const key of uniqueKeys) {
      const [liveAsset] = await tx
        .select({ id: assetTable.id })
        .from(assetTable)
        .where(eq(assetTable.objectKey, key))
        .limit(1);
      if (liveAsset) continue;
      await ensureShareUploadCleanupFence(tx, key);
      result.push(key);
    }
    return result;
  });
  const deleteResults = await Promise.allSettled(
    deletableKeys.map((key) => deleteS3Object(key)),
  );

  const failedDeletions = deletableKeys
    .map((key, index) => ({ key, result: deleteResults[index] }))
    .filter(
      (
        deletion,
      ): deletion is {
        key: string;
        result: PromiseRejectedResult;
      } => deletion.result?.status === "rejected",
    );

  if (failedDeletions.length > 0) {
    console.error(
      "Failed to delete S3 objects",
      failedDeletions.map(({ key, result }) => ({
        key,
        reason: result.reason,
      })),
    );
  }

  return deleteResults;
}
