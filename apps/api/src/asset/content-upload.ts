import { eq } from "drizzle-orm";
import { type Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver, validator } from "hono-openapi";
import * as v from "valibot";
import db, { schema } from "../database";
import { publishEvent } from "../events";
import {
  getPhaseCardContext,
  phaseCardTaskGuard,
  requestActorIsAgent,
} from "../execution/phase-progress";
import {
  canWriteGoal,
  getGoal,
  getGoalCheckin,
} from "../goal/controllers/goal-controllers";
import { hasShareUploadCleanupMarker } from "../share/resolve-share-link";
import { sweepExpiredPendingDocumentAssets } from "../storage/cleanup-assets";
import {
  fenceObjectKeysForCleanup,
  getUploadCleanupIntent,
  markUploadCleanupIntentLive,
  recordUploadCleanupIntents,
  recordUploadTicketIntent,
  sweepPendingUploadCleanup,
} from "../storage/document-asset-lifecycle";
import {
  assertContentAssetKeyMatchesContext,
  buildFinalizedContentObjectKey,
  type ContentAssetOwnerType,
  copyPrivateObjectConditional,
  createContentAssetUploadUrl,
  getMaxUploadBytes,
  getPrivateObjectMeta,
  getPrivateObjectPrefix,
  hasValidImageSignature,
  isFullLinkAllowedContentType,
  isImageContentType,
  validateTaskAssetUploadInput,
} from "../storage/s3";
import { lockBindingProjectScope } from "../task/lock-binding-project-scope";
import { normalizeApiServerUrl } from "../utils/openapi-spec";
import {
  assertUserWorkspacePermission,
  requireWorkspacePermission,
} from "../utils/require-workspace-permission";
import { validateWorkspaceAccess } from "../utils/validate-workspace-access";

const ownerTypeSchema = v.picklist([
  "task_description",
  "task_comment",
  "document",
  "document_comment",
  "goal_checkin",
]);

const uploadRequestSchema = v.object({
  ownerType: ownerTypeSchema,
  ownerId: v.string(),
  filename: v.string(),
  contentType: v.string(),
  size: v.number(),
});

const finalizeRequestSchema = v.object({
  ownerType: ownerTypeSchema,
  ownerId: v.string(),
  key: v.string(),
  filename: v.string(),
  contentType: v.string(),
  size: v.number(),
});

type UploadOwner = {
  ownerType: ContentAssetOwnerType;
  ownerId: string;
  workspaceId: string;
  projectId: string | null;
  taskId: string | null;
  documentId: string | null;
  goalCheckinId: string | null;
  surface: string;
};

type ContentAssetEnv = {
  Variables: {
    userId: string;
    workspaceId: string;
    apiKey?: {
      id: string;
      permissions: Record<string, string[]> | null;
    };
  };
};

const contentAsset = new Hono<ContentAssetEnv>();
type ContentUploadTransaction = Parameters<
  Parameters<typeof db.transaction>[0]
>[0];

async function resolveUploadOwner(
  c: Context<ContentAssetEnv>,
  input: { ownerType: ContentAssetOwnerType; ownerId: string },
): Promise<UploadOwner> {
  let owner: UploadOwner | null = null;

  if (
    input.ownerType === "task_description" ||
    input.ownerType === "task_comment"
  ) {
    const [task] = await db
      .select({
        taskId: schema.taskTable.id,
        projectId: schema.taskTable.projectId,
        workspaceId: schema.projectTable.workspaceId,
      })
      .from(schema.taskTable)
      .innerJoin(
        schema.projectTable,
        eq(schema.taskTable.projectId, schema.projectTable.id),
      )
      .where(eq(schema.taskTable.id, input.ownerId))
      .limit(1);

    if (task) {
      owner = {
        ...input,
        workspaceId: task.workspaceId,
        projectId: task.projectId,
        taskId: task.taskId,
        documentId: null,
        goalCheckinId: null,
        surface: input.ownerType === "task_comment" ? "comment" : "description",
      };
    }
  } else if (
    input.ownerType === "document" ||
    input.ownerType === "document_comment"
  ) {
    const [document] = await db
      .select({
        documentId: schema.documentTable.id,
        projectId: schema.documentTable.projectId,
        archivedAt: schema.documentTable.archivedAt,
        workspaceId: schema.projectTable.workspaceId,
      })
      .from(schema.documentTable)
      .innerJoin(
        schema.projectTable,
        eq(schema.documentTable.projectId, schema.projectTable.id),
      )
      .where(eq(schema.documentTable.id, input.ownerId))
      .limit(1);

    if (document && document.archivedAt === null) {
      owner = {
        ...input,
        workspaceId: document.workspaceId,
        projectId: document.projectId,
        taskId: null,
        documentId: document.documentId,
        goalCheckinId: null,
        surface:
          input.ownerType === "document_comment"
            ? "document_comment"
            : "document",
      };
    }
  } else {
    const checkin = await getGoalCheckin(input.ownerId).catch(() => null);
    if (checkin) {
      const goal = await getGoal(checkin.goalId).catch(() => null);
      if (goal) {
        owner = {
          ...input,
          workspaceId: goal.workspaceId,
          projectId: goal.projectId,
          taskId: null,
          documentId: null,
          goalCheckinId: checkin.id,
          surface: "goal_note",
        };
      }
    }
  }

  if (!owner) {
    throw new HTTPException(404, { message: "Content resource not found" });
  }

  const userId = c.get("userId");
  const apiKey = c.get("apiKey");
  await validateWorkspaceAccess(userId, owner.workspaceId, apiKey?.id);
  c.set("workspaceId", owner.workspaceId);

  if (owner.ownerType === "goal_checkin") {
    const checkin = await getGoalCheckin(owner.ownerId);
    const goal = await getGoal(checkin.goalId);
    if (goal.archivedAt !== null || !(await canWriteGoal(goal, userId))) {
      throw new HTTPException(403, { message: "Forbidden" });
    }
    if (apiKey && !apiKey.permissions?.task?.includes("update")) {
      throw new HTTPException(403, {
        message: "Insufficient API key scope",
      });
    }
  } else {
    const permissionMiddleware = requireWorkspacePermission({
      task: ["update"],
    });
    await permissionMiddleware(c, async () => {});
  }

  if (owner.taskId) {
    const guard = phaseCardTaskGuard("body", "ownerId");
    await guard(c, async () => {});
  }

  return owner;
}

async function lockUploadOwnerForFinalize(
  c: Context<ContentAssetEnv>,
  tx: ContentUploadTransaction,
  owner: UploadOwner,
): Promise<UploadOwner> {
  const apiKey = c.get("apiKey");
  if (apiKey && !apiKey.permissions?.task?.includes("update")) {
    throw new HTTPException(403, { message: "Insufficient API key scope" });
  }

  if (owner.taskId) {
    const [task] = await tx
      .select({
        id: schema.taskTable.id,
        projectId: schema.taskTable.projectId,
      })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, owner.taskId))
      .for("update")
      .limit(1);
    if (!task || task.projectId !== owner.projectId) {
      throw new HTTPException(404, { message: "Content resource not found" });
    }
    const phaseContext = await getPhaseCardContext(tx, task.id);
    if (phaseContext.isPhaseChild) {
      throw new HTTPException(409, {
        message: "phase_card_guard: target task is a phase child card",
      });
    }
    if (phaseContext.isFullRun && requestActorIsAgent(c)) {
      throw new HTTPException(409, {
        message:
          "use_phase_progress: agent principals must not generically mutate a FULL run task",
      });
    }
    const [project] = await tx
      .select({ workspaceId: schema.projectTable.workspaceId })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, task.projectId))
      .limit(1);
    if (!project) {
      throw new HTTPException(404, { message: "Content resource not found" });
    }
    await assertUserWorkspacePermission(
      c.get("userId"),
      project.workspaceId,
      { task: ["update"] },
      tx,
    );
    return {
      ...owner,
      projectId: task.projectId,
      workspaceId: project.workspaceId,
    };
  }

  if (owner.documentId) {
    const [document] = await tx
      .select({
        id: schema.documentTable.id,
        projectId: schema.documentTable.projectId,
        archivedAt: schema.documentTable.archivedAt,
      })
      .from(schema.documentTable)
      .where(eq(schema.documentTable.id, owner.documentId))
      .for("update")
      .limit(1);
    if (
      !document ||
      document.projectId !== owner.projectId ||
      document.archivedAt !== null
    ) {
      throw new HTTPException(404, { message: "Content resource not found" });
    }
    const [project] = await tx
      .select({ workspaceId: schema.projectTable.workspaceId })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, document.projectId))
      .limit(1);
    if (!project) {
      throw new HTTPException(404, { message: "Content resource not found" });
    }
    await assertUserWorkspacePermission(
      c.get("userId"),
      project.workspaceId,
      { task: ["update"] },
      tx,
    );
    return {
      ...owner,
      projectId: document.projectId,
      workspaceId: project.workspaceId,
    };
  }

  if (owner.goalCheckinId) {
    // Read the parent id first without locking; acquire the parent goal before
    // the check-in, matching goal deletion and its FK cascade order.
    const [checkinReference] = await tx
      .select({ goalId: schema.goalCheckinTable.goalId })
      .from(schema.goalCheckinTable)
      .where(eq(schema.goalCheckinTable.id, owner.goalCheckinId))
      .limit(1);
    if (!checkinReference) {
      throw new HTTPException(404, { message: "Content resource not found" });
    }
    const [goal] = await tx
      .select()
      .from(schema.goalTable)
      .where(eq(schema.goalTable.id, checkinReference.goalId))
      .for("update")
      .limit(1);
    if (
      !goal ||
      goal.archivedAt !== null ||
      goal.projectId !== owner.projectId
    ) {
      throw new HTTPException(404, { message: "Content resource not found" });
    }
    if (!(await canWriteGoal(goal, c.get("userId"), tx))) {
      throw new HTTPException(403, { message: "Forbidden" });
    }
    const [checkin] = await tx
      .select({
        id: schema.goalCheckinTable.id,
        goalId: schema.goalCheckinTable.goalId,
      })
      .from(schema.goalCheckinTable)
      .where(eq(schema.goalCheckinTable.id, owner.goalCheckinId))
      .for("update")
      .limit(1);
    if (!checkin || checkin.goalId !== goal.id) {
      throw new HTTPException(404, { message: "Content resource not found" });
    }
    return {
      ...owner,
      workspaceId: goal.workspaceId,
      projectId: goal.projectId,
    };
  }

  throw new HTTPException(404, { message: "Content resource not found" });
}

const DOCUMENT_ASSET_PENDING_DAYS = 7;

function normalizeMimeType(contentType: string): string {
  return contentType.toLowerCase().split(";")[0]?.trim() ?? "";
}

/**
 * SPEC-2026-12-06 T4 document finalizer: HEAD the staged object, capture
 * its ETag, conditionally copy exactly that version to a random immutable
 * finalized key, re-HEAD the destination and (for images) verify the
 * signature from destination bytes before any asset row exists. The
 * presigned PUT addresses only the temporary key, so replaying it after
 * finalize can never change published bytes. Task/goal owners keep the
 * legacy direct-publish path below.
 */
async function finalizeDocumentAsset(
  c: Context<ContentAssetEnv>,
  input: {
    ownerType: ContentAssetOwnerType;
    ownerId: string;
    key: string;
    filename: string;
    contentType: string;
    size: number;
  },
  owner: UploadOwner,
  normalizedKey: string,
) {
  const declaredType = normalizeMimeType(input.contentType);
  if (!isFullLinkAllowedContentType(declaredType)) {
    throw new HTTPException(400, {
      message:
        "This file type is not allowed for document uploads. Allowed: images, PDF, Word, Excel, PowerPoint, plain text, Markdown, CSV, JSON, XML.",
    });
  }

  const existingBySource = async (
    executor: typeof db | ContentUploadTransaction,
  ) =>
    (
      await executor
        .select({
          id: schema.assetTable.id,
          mimeType: schema.assetTable.mimeType,
          size: schema.assetTable.size,
          kind: schema.assetTable.kind,
        })
        .from(schema.assetTable)
        .where(eq(schema.assetTable.sourceObjectKey, normalizedKey))
        .limit(1)
    )[0];

  const alreadyFinalized = await existingBySource(db);
  if (alreadyFinalized) {
    const apiBaseUrl = await getAssetApiBase(c);
    return {
      id: alreadyFinalized.id,
      url: `${apiBaseUrl}/asset/${alreadyFinalized.id}`,
      filename: input.filename,
      mimeType: alreadyFinalized.mimeType,
      size: alreadyFinalized.size,
      kind: alreadyFinalized.kind,
    };
  }

  let stagedMeta: Awaited<ReturnType<typeof getPrivateObjectMeta>>;
  try {
    stagedMeta = await getPrivateObjectMeta(normalizedKey);
  } catch {
    throw new HTTPException(404, {
      message: "Staged upload not found. Upload the file first.",
    });
  }
  const actualType = normalizeMimeType(stagedMeta.contentType ?? "");
  const actualLength = stagedMeta.contentLength ?? 0;
  if (actualLength <= 0 || actualLength !== input.size) {
    throw new HTTPException(400, {
      message: "Uploaded file size does not match the finalized metadata.",
    });
  }
  if (actualType !== declaredType) {
    throw new HTTPException(400, {
      message: "Uploaded file type does not match the finalized metadata.",
    });
  }
  if (actualLength > getMaxUploadBytes()) {
    throw new HTTPException(400, {
      message: "Upload exceeds the maximum upload size.",
    });
  }
  if (!stagedMeta.etag) {
    throw new HTTPException(502, {
      message: "Could not verify the uploaded file. Try uploading it again.",
    });
  }

  const destKey = buildFinalizedContentObjectKey({
    workspaceId: owner.workspaceId,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    filename: input.filename,
    contentType: actualType,
  });
  await recordUploadCleanupIntents([
    {
      objectKey: normalizedKey,
      ownerType: owner.ownerType,
      ownerId: owner.ownerId,
      workspaceId: owner.workspaceId,
      kind: "temporary",
    },
    {
      objectKey: destKey,
      ownerType: owner.ownerType,
      ownerId: owner.ownerId,
      workspaceId: owner.workspaceId,
      kind: "candidate",
    },
  ]);

  const failClosed = async (error: HTTPException): Promise<never> => {
    await fenceObjectKeysForCleanup([normalizedKey, destKey]).catch(() => {});
    throw error;
  };

  const ticketIntent = await getUploadCleanupIntent(normalizedKey);
  if (
    ticketIntent?.expiresAt &&
    ticketIntent.expiresAt.getTime() < Date.now()
  ) {
    return failClosed(
      new HTTPException(409, {
        message: "Upload ticket has expired. Request a new upload.",
      }),
    );
  }
  if (
    ticketIntent?.expectedSize != null &&
    ticketIntent.expectedSize !== actualLength
  ) {
    return failClosed(
      new HTTPException(400, {
        message: "Uploaded file size does not match the upload ticket.",
      }),
    );
  }

  try {
    await copyPrivateObjectConditional(normalizedKey, destKey, stagedMeta.etag);
  } catch {
    return failClosed(
      new HTTPException(502, {
        message:
          "Could not finalize the uploaded file. Try uploading it again.",
      }),
    );
  }

  let destMeta: Awaited<ReturnType<typeof getPrivateObjectMeta>>;
  try {
    destMeta = await getPrivateObjectMeta(destKey);
  } catch {
    return failClosed(
      new HTTPException(502, {
        message: "Could not verify the finalized file. Try uploading it again.",
      }),
    );
  }
  const destType = normalizeMimeType(destMeta.contentType ?? "");
  if (
    (destMeta.contentLength ?? 0) !== actualLength ||
    (destType !== "" && destType !== actualType)
  ) {
    return failClosed(
      new HTTPException(400, {
        message: "Finalized file metadata does not match the upload.",
      }),
    );
  }

  if (isImageContentType(actualType)) {
    let prefix: Uint8Array;
    try {
      prefix = await getPrivateObjectPrefix(destKey);
    } catch {
      return failClosed(
        new HTTPException(502, {
          message:
            "Could not verify the uploaded image. Try uploading it again.",
        }),
      );
    }
    if (!hasValidImageSignature(actualType, prefix)) {
      return failClosed(
        new HTTPException(400, {
          message: "Uploaded image bytes do not match the declared image type.",
        }),
      );
    }
  }

  const pendingUntil = new Date(
    Date.now() + DOCUMENT_ASSET_PENDING_DAYS * 24 * 60 * 60 * 1000,
  );
  let duplicateDestKey: string | null = null;
  const asset = await db.transaction(async (tx) => {
    if (owner.projectId) {
      await lockBindingProjectScope(tx, [owner.projectId]);
    }
    const freshOwner = await lockUploadOwnerForFinalize(c, tx, owner);
    if (
      freshOwner.projectId !== owner.projectId ||
      freshOwner.workspaceId !== owner.workspaceId
    ) {
      throw new HTTPException(404, {
        message: "Content resource not found",
      });
    }
    await validateWorkspaceAccess(
      c.get("userId"),
      freshOwner.workspaceId,
      c.get("apiKey")?.id,
      tx,
      { task: ["update"] },
    );
    if (
      (await hasShareUploadCleanupMarker(tx, normalizedKey)) ||
      (await hasShareUploadCleanupMarker(tx, destKey))
    ) {
      throw new HTTPException(409, {
        message: "Upload key is no longer available.",
      });
    }
    const raced = await existingBySource(tx);
    if (raced) {
      duplicateDestKey = destKey;
      return raced;
    }
    const [row] = await tx
      .insert(schema.assetTable)
      .values({
        workspaceId: freshOwner.workspaceId,
        projectId: freshOwner.projectId,
        taskId: null,
        documentId: freshOwner.documentId,
        goalCheckinId: null,
        objectKey: destKey,
        sourceObjectKey: normalizedKey,
        pendingUntil,
        filename: input.filename,
        mimeType: actualType,
        size: actualLength,
        kind: isImageContentType(actualType) ? "image" : "attachment",
        surface: freshOwner.surface,
        createdBy: c.get("userId") || null,
      })
      .returning({
        id: schema.assetTable.id,
        mimeType: schema.assetTable.mimeType,
        size: schema.assetTable.size,
        kind: schema.assetTable.kind,
      });
    return row;
  });

  if (!asset) {
    await fenceObjectKeysForCleanup([destKey]).catch(() => {});
    throw new HTTPException(500, {
      message: "Failed to persist content asset",
    });
  }

  if (duplicateDestKey) {
    // F3: leave the losing candidate intent pending (fenced) — the sweeper
    // deletes its object after grace instead of abandoning it here.
    await fenceObjectKeysForCleanup([duplicateDestKey]).catch(() => {});
  } else {
    await markUploadCleanupIntentLive(destKey).catch(() => {});
  }
  void sweepPendingUploadCleanup().catch(() => {});
  void sweepExpiredPendingDocumentAssets().catch(() => {});

  const apiBaseUrl = await getAssetApiBase(c);
  return {
    id: asset.id,
    url: `${apiBaseUrl}/asset/${asset.id}`,
    filename: input.filename,
    mimeType: asset.mimeType,
    size: asset.size,
    kind: asset.kind,
  };
}

async function getAssetApiBase(c: Context<ContentAssetEnv>) {
  return normalizeApiServerUrl(
    process.env.KANEO_PUBLIC_API_URL ||
      process.env.KANEO_API_URL ||
      new URL(c.req.url).origin,
  );
}

contentAsset.put(
  "/upload",
  describeRoute({
    operationId: "createContentAssetUpload",
    tags: ["Assets"],
    description:
      "Create a private presigned upload for task, document, or goal content",
    responses: {
      200: {
        description: "Upload URL created",
        content: { "application/json": { schema: resolver(v.any()) } },
      },
    },
  }),
  validator("json", uploadRequestSchema),
  async (c) => {
    const input = c.req.valid("json");
    const owner = await resolveUploadOwner(c, input);
    try {
      validateTaskAssetUploadInput(input.contentType, input.size);
    } catch (error) {
      throw new HTTPException(400, {
        message:
          error instanceof Error ? error.message : "Invalid asset upload",
      });
    }
    // SPEC-2026-12-06 T4: document surfaces enforce the allowlist at ticket
    // time for every caller (no client bypass); finalize re-validates the
    // actual stored object.
    if (
      (owner.ownerType === "document" ||
        owner.ownerType === "document_comment") &&
      !isFullLinkAllowedContentType(input.contentType)
    ) {
      throw new HTTPException(400, {
        message:
          "This file type is not allowed for document uploads. Allowed: images, PDF, Word, Excel, PowerPoint, plain text, Markdown, CSV, JSON, XML.",
      });
    }

    try {
      const upload = await createContentAssetUploadUrl({
        workspaceId: owner.workspaceId,
        ownerType: owner.ownerType,
        ownerId: owner.ownerId,
        filename: input.filename,
        contentType: input.contentType,
      });
      // F1: bind expected size + ticket expiry server-side at issuance;
      // document finalize verifies against this record, not caller claims.
      await recordUploadTicketIntent({
        objectKey: upload.key,
        ownerType: owner.ownerType,
        ownerId: owner.ownerId,
        workspaceId: owner.workspaceId,
        expectedSize: input.size,
      });
      return c.json(upload);
    } catch (error) {
      throw new HTTPException(503, {
        message:
          error instanceof Error ? error.message : "Content upload unavailable",
      });
    }
  },
);

contentAsset.post(
  "/finalize",
  describeRoute({
    operationId: "finalizeContentAssetUpload",
    tags: ["Assets"],
    description: "Bind a private uploaded object to its content owner",
    responses: {
      200: {
        description: "Content asset finalized",
        content: { "application/json": { schema: resolver(v.any()) } },
      },
    },
  }),
  validator("json", finalizeRequestSchema),
  async (c) => {
    const input = c.req.valid("json");
    const owner = await resolveUploadOwner(c, input);
    try {
      validateTaskAssetUploadInput(input.contentType, input.size);
    } catch (error) {
      throw new HTTPException(400, {
        message:
          error instanceof Error ? error.message : "Invalid asset upload",
      });
    }

    const normalizedKey = input.key.trim();
    if (
      !assertContentAssetKeyMatchesContext(normalizedKey, {
        workspaceId: owner.workspaceId,
        ownerType: owner.ownerType,
        ownerId: owner.ownerId,
      })
    ) {
      throw new HTTPException(400, {
        message: "Upload key does not match the content resource.",
      });
    }

    // SPEC-2026-12-06 T4: document surfaces finalize through the immutable
    // copy path; task/goal owners keep the legacy direct publish below.
    if (
      owner.ownerType === "document" ||
      owner.ownerType === "document_comment"
    ) {
      return c.json(
        await finalizeDocumentAsset(c, input, owner, normalizedKey),
      );
    }

    const asset = await db.transaction(async (tx) => {
      // Match share cleanup/finalize order so neither can pass a durable
      // cleanup fence or race project/task/document deletion.
      if (owner.projectId) {
        await lockBindingProjectScope(tx, [owner.projectId]);
      }
      const freshOwner = await lockUploadOwnerForFinalize(c, tx, owner);
      if (
        freshOwner.projectId !== owner.projectId ||
        freshOwner.workspaceId !== owner.workspaceId
      ) {
        throw new HTTPException(404, {
          message: "Content resource not found",
        });
      }
      await validateWorkspaceAccess(
        c.get("userId"),
        freshOwner.workspaceId,
        c.get("apiKey")?.id,
        tx,
        { task: ["update"] },
      );
      if (await hasShareUploadCleanupMarker(tx, normalizedKey)) {
        throw new HTTPException(409, {
          message: "Upload key is no longer available.",
        });
      }

      const [existing] = await tx
        .select({ id: schema.assetTable.id })
        .from(schema.assetTable)
        .where(eq(schema.assetTable.objectKey, normalizedKey))
        .for("update")
        .limit(1);
      const values = {
        workspaceId: freshOwner.workspaceId,
        projectId: freshOwner.projectId,
        taskId: freshOwner.taskId,
        documentId: freshOwner.documentId,
        goalCheckinId: freshOwner.goalCheckinId,
        filename: input.filename,
        mimeType: input.contentType,
        size: input.size,
        kind: isImageContentType(input.contentType) ? "image" : "attachment",
        surface: freshOwner.surface,
        createdBy: c.get("userId") || null,
      };

      const [row] = existing
        ? await tx
            .update(schema.assetTable)
            .set(values)
            .where(eq(schema.assetTable.id, existing.id))
            .returning({ id: schema.assetTable.id })
        : await tx
            .insert(schema.assetTable)
            .values({ ...values, objectKey: normalizedKey })
            .returning({ id: schema.assetTable.id });
      return row;
    });

    if (!asset) {
      throw new HTTPException(500, {
        message: "Failed to persist content asset",
      });
    }

    if (owner.taskId && owner.projectId) {
      await publishEvent("asset.created", {
        taskId: owner.taskId,
        projectId: owner.projectId,
      });
    }
    void sweepPendingUploadCleanup().catch(() => {});
    void sweepExpiredPendingDocumentAssets().catch(() => {});

    const apiBaseUrl = await getAssetApiBase(c);
    return c.json({
      id: asset.id,
      url: `${apiBaseUrl}/asset/${asset.id}`,
      filename: input.filename,
      mimeType: input.contentType,
      size: input.size,
      kind: isImageContentType(input.contentType) ? "image" : "attachment",
    });
  },
);

export default contentAsset;
