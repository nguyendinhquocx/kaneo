import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { AgentActor } from "../../agent-session/agent-actor";
import db, { schema } from "../../database";
import { publishEvent } from "../../events";
import {
  assertContentAssetReferencesAvailable,
  assertNoAssetReferencesOnNewOwner,
  assertNoNewCrossSurfaceReferences,
  deleteOrphanedAssets,
  deleteS3Keys,
  extractAssetIds,
} from "../../storage/cleanup-assets";
import { lockBindingProjectScope } from "../../task/lock-binding-project-scope";
import { assertUserWorkspacePermission } from "../../utils/require-workspace-permission";
import { validateWorkspaceAccess } from "../../utils/validate-workspace-access";

// SPEC-2026-10-08-kaneo-workspace-collaboration T3: project documents are
// plain Markdown entities with a CAS revision counter. Save conflicts are
// surfaced to the caller (409) instead of silently overwriting.

// SPEC-2026-12-06 T2: UTF-8 byte chunking for bounded agent reads.
// Offsets are byte positions on code-point boundaries; a chunk never
// splits a multi-byte character, so concatenating pages in order
// reproduces the exact document bytes.
export function chunkTextByUtf8Bytes(
  content: string,
  offset: number,
  maxBytes: number,
) {
  const bytes = Buffer.from(content, "utf8");
  const isBoundary = (position: number) =>
    position <= 0 ||
    position >= bytes.length ||
    ((bytes[position] ?? 0) & 0xc0) !== 0x80;
  if (
    !Number.isInteger(offset) ||
    offset < 0 ||
    offset > bytes.length ||
    !isBoundary(offset)
  ) {
    throw new HTTPException(400, { message: "Invalid content offset" });
  }
  if (!Number.isInteger(maxBytes) || maxBytes < 1) {
    throw new HTTPException(400, { message: "Invalid chunk size" });
  }
  let end = Math.min(bytes.length, offset + maxBytes);
  while (end > offset && end < bytes.length && !isBoundary(end)) {
    end -= 1;
  }
  if (end === offset && offset < bytes.length) {
    // maxBytes smaller than one code point: emit that code point.
    end = offset + 1;
    while (end < bytes.length && !isBoundary(end)) end += 1;
  }
  return {
    chunk: bytes.subarray(offset, end).toString("utf8"),
    nextOffset: end,
    truncated: end < bytes.length,
    totalBytes: bytes.length,
  };
}

export async function createDocument(
  projectId: string,
  title: string,
  content: string,
  userId: string | null,
  agentActor: AgentActor | null = null,
) {
  assertNoAssetReferencesOnNewOwner(content);
  const [document] = await db
    .insert(schema.documentTable)
    .values({
      projectId,
      title,
      content,
      revision: 1,
      createdByUserId: userId,
      createdByAgentActor: agentActor,
      lastEditedByAgentActor: agentActor,
    })
    .returning();

  if (!document) {
    throw new HTTPException(500, { message: "Failed to create document" });
  }
  await publishEvent("document.created", {
    projectId: document.projectId,
    documentId: document.id,
  });
  return document;
}

export async function getDocuments(projectId: string, includeArchived = false) {
  const conditions = [eq(schema.documentTable.projectId, projectId)];
  if (!includeArchived) {
    conditions.push(isNull(schema.documentTable.archivedAt));
  }

  return db
    .select({
      id: schema.documentTable.id,
      projectId: schema.documentTable.projectId,
      title: schema.documentTable.title,
      revision: schema.documentTable.revision,
      archivedAt: schema.documentTable.archivedAt,
      createdByUserId: schema.documentTable.createdByUserId,
      createdByAgentActor: schema.documentTable.createdByAgentActor,
      lastEditedByAgentActor: schema.documentTable.lastEditedByAgentActor,
      createdAt: schema.documentTable.createdAt,
      updatedAt: schema.documentTable.updatedAt,
    })
    .from(schema.documentTable)
    .where(and(...conditions))
    .orderBy(asc(schema.documentTable.createdAt));
}

export async function getDocument(documentId: string) {
  const [document] = await db
    .select()
    .from(schema.documentTable)
    .where(eq(schema.documentTable.id, documentId))
    .limit(1);

  if (!document) {
    throw new HTTPException(404, { message: "Document not found" });
  }
  return document;
}

// CAS update: matches the expected revision; zero affected rows means someone
// else saved first, so we report 409 with the current server state.
// `editorActor` is the server-derived agent actor for session-aware writes;
// every human/generic/share writer passes null, clearing stale attribution
// in the same transaction as the content write.
export async function updateDocument(
  documentId: string,
  title: string,
  content: string,
  expectedRevision: number,
  editorActor: AgentActor | null = null,
) {
  const existing = await getDocument(documentId);
  const result = await db.transaction(async (tx) => {
    await lockBindingProjectScope(tx, [existing.projectId]);
    const [lockedDocument] = await tx
      .select()
      .from(schema.documentTable)
      .where(eq(schema.documentTable.id, documentId))
      .for("update")
      .limit(1);
    if (!lockedDocument) {
      throw new HTTPException(404, { message: "Document not found" });
    }
    await assertContentAssetReferencesAvailable(content, { documentId }, tx);
    await assertNoNewCrossSurfaceReferences(content, lockedDocument.content, {
      documentId,
      allowedSurface: "document",
      executor: tx,
    });
    const [updated] = await tx
      .update(schema.documentTable)
      .set({
        title,
        content,
        revision: expectedRevision + 1,
        lastEditedByAgentActor: editorActor,
      })
      .where(
        and(
          eq(schema.documentTable.id, documentId),
          eq(schema.documentTable.revision, expectedRevision),
        ),
      )
      .returning();
    if (!updated) {
      throw new HTTPException(409, {
        message: "Document was modified by someone else",
      });
    }
    const referencedAssetIds = [...extractAssetIds(content)];
    if (referencedAssetIds.length > 0) {
      await tx
        .update(schema.assetTable)
        .set({ pendingUntil: null })
        .where(
          and(
            eq(schema.assetTable.documentId, documentId),
            inArray(schema.assetTable.id, referencedAssetIds),
          ),
        );
    }
    return { updated, oldContent: lockedDocument.content };
  });

  void deleteOrphanedAssets(result.oldContent, content, {
    documentId,
  }).catch(() => {});
  await publishEvent("document.updated", {
    projectId: result.updated.projectId,
    documentId: result.updated.id,
  });
  return result.updated;
}

export async function archiveDocument(documentId: string) {
  const [archived] = await db
    .update(schema.documentTable)
    .set({ archivedAt: new Date() })
    .where(eq(schema.documentTable.id, documentId))
    .returning();

  if (!archived) {
    throw new HTTPException(404, { message: "Document not found" });
  }
  await publishEvent("document.updated", {
    projectId: archived.projectId,
    documentId: archived.id,
  });
  return archived;
}

export async function unarchiveDocument(documentId: string) {
  const [unarchived] = await db
    .update(schema.documentTable)
    .set({ archivedAt: null })
    .where(eq(schema.documentTable.id, documentId))
    .returning();

  if (!unarchived) {
    throw new HTTPException(404, { message: "Document not found" });
  }
  await publishEvent("document.updated", {
    projectId: unarchived.projectId,
    documentId: unarchived.id,
  });
  return unarchived;
}

// R2-T4: hard delete. Comments cascade via the document_comment FK; callers
// gate this behind task:delete (workspace admin/owner).
export async function deleteDocument(
  documentId: string,
  userId: string,
  apiKeyId?: string,
) {
  const result = await db.transaction(async (tx) => {
    const [snapshot] = await tx
      .select({ projectId: schema.documentTable.projectId })
      .from(schema.documentTable)
      .where(eq(schema.documentTable.id, documentId))
      .limit(1);
    if (!snapshot) {
      throw new HTTPException(404, { message: "Document not found" });
    }
    await lockBindingProjectScope(tx, [snapshot.projectId]);
    const [document] = await tx
      .select({
        id: schema.documentTable.id,
        projectId: schema.documentTable.projectId,
      })
      .from(schema.documentTable)
      .where(eq(schema.documentTable.id, documentId))
      .for("update")
      .limit(1);
    if (!document || document.projectId !== snapshot.projectId) {
      throw new HTTPException(404, { message: "Document not found" });
    }
    const [project] = await tx
      .select({ workspaceId: schema.projectTable.workspaceId })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, document.projectId))
      .limit(1);
    if (!project)
      throw new HTTPException(404, { message: "Document not found" });
    await validateWorkspaceAccess(userId, project.workspaceId, apiKeyId, tx, {
      task: ["delete"],
    });
    await assertUserWorkspacePermission(
      userId,
      project.workspaceId,
      { task: ["delete"] },
      tx,
    );
    const assets = await tx
      .select({ objectKey: schema.assetTable.objectKey })
      .from(schema.assetTable)
      .where(eq(schema.assetTable.documentId, documentId))
      .for("update");
    const [deleted] = await tx
      .delete(schema.documentTable)
      .where(eq(schema.documentTable.id, documentId))
      .returning();
    if (!deleted) {
      throw new HTTPException(404, { message: "Document not found" });
    }
    return { deleted, assetKeys: assets.map((asset) => asset.objectKey) };
  });

  void deleteS3Keys(result.assetKeys).catch(() => {});
  await publishEvent("document.deleted", {
    projectId: result.deleted.projectId,
    documentId: result.deleted.id,
  });
  return result.deleted;
}
