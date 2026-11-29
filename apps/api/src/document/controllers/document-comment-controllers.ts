import { and, asc, eq, inArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../../database";
import {
  assertContentAssetReferencesAvailable,
  deleteOrphanedAssets,
  extractAssetIds,
} from "../../storage/cleanup-assets";
import { lockBindingProjectScope } from "../../task/lock-binding-project-scope";

// SPEC-2026-10-08-kaneo-workspace-collaboration T3: document comments are
// member-authored records on their own table (the task `activity` table
// requires a taskId and cannot host document discussions).

export async function createDocumentComment(
  documentId: string,
  userId: string,
  content: string,
) {
  const [snapshot] = await db
    .select({ projectId: schema.documentTable.projectId })
    .from(schema.documentTable)
    .where(eq(schema.documentTable.id, documentId))
    .limit(1);
  if (!snapshot)
    throw new HTTPException(404, { message: "Document not found" });

  return db.transaction(async (tx) => {
    await lockBindingProjectScope(tx, [snapshot.projectId]);
    const [document] = await tx
      .select({ projectId: schema.documentTable.projectId })
      .from(schema.documentTable)
      .where(eq(schema.documentTable.id, documentId))
      .for("update")
      .limit(1);
    if (!document || document.projectId !== snapshot.projectId) {
      throw new HTTPException(404, { message: "Document not found" });
    }
    await assertContentAssetReferencesAvailable(content, { documentId }, tx);
    const [comment] = await tx
      .insert(schema.documentCommentTable)
      .values({ documentId, userId, content })
      .returning();
    if (!comment) {
      throw new HTTPException(500, { message: "Failed to create comment" });
    }

    const referencedAssetIds = [...extractAssetIds(content)];
    if (referencedAssetIds.length > 0) {
      await tx
        .update(schema.assetTable)
        .set({ documentCommentId: comment.id })
        .where(
          and(
            eq(schema.assetTable.documentId, documentId),
            eq(schema.assetTable.surface, "document_comment"),
            inArray(schema.assetTable.id, referencedAssetIds),
          ),
        );
    }
    return comment;
  });
}

export async function getDocumentComments(documentId: string) {
  return db
    .select({
      id: schema.documentCommentTable.id,
      documentId: schema.documentCommentTable.documentId,
      userId: schema.documentCommentTable.userId,
      userName: schema.userTable.name,
      userImage: schema.userTable.image,
      content: schema.documentCommentTable.content,
      createdAt: schema.documentCommentTable.createdAt,
      updatedAt: schema.documentCommentTable.updatedAt,
    })
    .from(schema.documentCommentTable)
    .innerJoin(
      schema.userTable,
      eq(schema.documentCommentTable.userId, schema.userTable.id),
    )
    .where(eq(schema.documentCommentTable.documentId, documentId))
    .orderBy(asc(schema.documentCommentTable.createdAt));
}

// Authors may delete their own comment; admins/owners may moderate. The route
// layer enforces workspace access, this controller enforces authorship.
export async function deleteDocumentComment(
  commentId: string,
  userId: string,
  isModerator: boolean,
) {
  const [comment] = await db
    .select()
    .from(schema.documentCommentTable)
    .where(eq(schema.documentCommentTable.id, commentId))
    .limit(1);

  if (!comment) {
    throw new HTTPException(404, { message: "Comment not found" });
  }
  if (comment.userId !== userId && !isModerator) {
    throw new HTTPException(403, {
      message: "Only the author can delete this comment",
    });
  }

  const [snapshot] = await db
    .select({ projectId: schema.documentTable.projectId })
    .from(schema.documentTable)
    .where(eq(schema.documentTable.id, comment.documentId))
    .limit(1);
  if (!snapshot)
    throw new HTTPException(404, { message: "Document not found" });

  const deletedContent = await db.transaction(async (tx) => {
    await lockBindingProjectScope(tx, [snapshot.projectId]);
    const [document] = await tx
      .select({ projectId: schema.documentTable.projectId })
      .from(schema.documentTable)
      .where(eq(schema.documentTable.id, comment.documentId))
      .for("update")
      .limit(1);
    if (!document || document.projectId !== snapshot.projectId) {
      throw new HTTPException(404, { message: "Document not found" });
    }
    const [lockedComment] = await tx
      .select()
      .from(schema.documentCommentTable)
      .where(
        and(
          eq(schema.documentCommentTable.id, commentId),
          eq(schema.documentCommentTable.documentId, comment.documentId),
        ),
      )
      .for("update")
      .limit(1);
    if (!lockedComment)
      throw new HTTPException(404, { message: "Comment not found" });
    if (lockedComment.userId !== userId && !isModerator) {
      throw new HTTPException(403, {
        message: "Only the author can delete this comment",
      });
    }
    await tx
      .delete(schema.documentCommentTable)
      .where(eq(schema.documentCommentTable.id, commentId));
    return lockedComment.content;
  });

  void deleteOrphanedAssets(deletedContent, null, {
    documentId: comment.documentId,
  }).catch(() => {});

  return { success: true };
}
