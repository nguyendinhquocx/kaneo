import { createHash } from "node:crypto";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type { AgentActor } from "../../agent-session/agent-actor";
import db, { schema } from "../../database";
import { publishEvent } from "../../events";
import {
  assertContentAssetReferencesAvailable,
  assertNoNewCrossSurfaceReferences,
  deleteOrphanedAssets,
  extractAssetIds,
} from "../../storage/cleanup-assets";
import { lockBindingProjectScope } from "../../task/lock-binding-project-scope";

// SPEC-2026-12-06 T4: document comments are member-authored records on
// their own table (the task `activity` table requires a taskId and cannot
// host document discussions). Session-aware Pi writes additionally carry
// a server-derived agent actor and a logical-submission idempotency key.

export function documentCommentFingerprint(
  documentId: string,
  content: string,
): string {
  const assetIds = [...extractAssetIds(content)].sort().join(",");
  return createHash("sha256")
    .update(`${documentId}\n${assetIds}\n${content}`)
    .digest("hex");
}

export async function createDocumentComment(
  documentId: string,
  userId: string,
  content: string,
  options: {
    agentActor?: AgentActor | null;
    clientActionKey?: string | null;
  } = {},
) {
  const [snapshot] = await db
    .select({ projectId: schema.documentTable.projectId })
    .from(schema.documentTable)
    .where(eq(schema.documentTable.id, documentId))
    .limit(1);
  if (!snapshot)
    throw new HTTPException(404, { message: "Document not found" });

  const clientActionKey = options.clientActionKey ?? null;
  const fingerprint = clientActionKey
    ? documentCommentFingerprint(documentId, content)
    : null;

  const created = await db.transaction(async (tx) => {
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

    if (clientActionKey) {
      const [existing] = await tx
        .select()
        .from(schema.documentCommentTable)
        .where(
          and(
            eq(schema.documentCommentTable.userId, userId),
            eq(schema.documentCommentTable.clientActionKey, clientActionKey),
          ),
        )
        .for("update")
        .limit(1);
      if (existing) {
        if (existing.clientActionFingerprint !== fingerprint) {
          throw new HTTPException(409, {
            message:
              "clientActionKey was already used with a different payload",
          });
        }
        return existing;
      }
    }

    await assertContentAssetReferencesAvailable(content, { documentId }, tx);
    await assertNoNewCrossSurfaceReferences(content, null, {
      documentId,
      allowedSurface: "document_comment",
      executor: tx,
    });
    const [comment] = await tx
      .insert(schema.documentCommentTable)
      .values({
        documentId,
        userId,
        content,
        agentActor: options.agentActor ?? null,
        clientActionKey,
        clientActionFingerprint: fingerprint,
      })
      .returning();
    if (!comment) {
      throw new HTTPException(500, { message: "Failed to create comment" });
    }

    const referencedAssetIds = [...extractAssetIds(content)];
    if (referencedAssetIds.length > 0) {
      const claimed = await tx
        .update(schema.assetTable)
        .set({ documentCommentId: comment.id, pendingUntil: null })
        .where(
          and(
            eq(schema.assetTable.documentId, documentId),
            eq(schema.assetTable.surface, "document_comment"),
            isNull(schema.assetTable.documentCommentId),
            inArray(schema.assetTable.id, referencedAssetIds),
          ),
        )
        .returning({ id: schema.assetTable.id });
      if (claimed.length !== referencedAssetIds.length) {
        throw new HTTPException(409, {
          message: "A referenced attachment was already claimed",
        });
      }
    }
    return comment;
  });
  await publishEvent("document.comment.created", {
    projectId: snapshot.projectId,
    documentId,
  });
  return created;
}

const commentSelect = {
  id: schema.documentCommentTable.id,
  documentId: schema.documentCommentTable.documentId,
  userId: schema.documentCommentTable.userId,
  userName: schema.userTable.name,
  userImage: schema.userTable.image,
  content: schema.documentCommentTable.content,
  agentActor: schema.documentCommentTable.agentActor,
  createdAt: schema.documentCommentTable.createdAt,
  updatedAt: schema.documentCommentTable.updatedAt,
};

export async function getDocumentComments(documentId: string) {
  return db
    .select(commentSelect)
    .from(schema.documentCommentTable)
    .innerJoin(
      schema.userTable,
      eq(schema.documentCommentTable.userId, schema.userTable.id),
    )
    .where(eq(schema.documentCommentTable.documentId, documentId))
    .orderBy(
      asc(schema.documentCommentTable.createdAt),
      asc(schema.documentCommentTable.id),
    );
}

export type DocumentCommentCursor = { createdAt: string; id: string };

export function encodeDocumentCommentCursor(
  cursor: DocumentCommentCursor,
): string {
  return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");
}

export function decodeDocumentCommentCursor(
  raw: string,
): DocumentCommentCursor {
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    ) as Partial<DocumentCommentCursor>;
    if (
      typeof parsed.createdAt !== "string" ||
      typeof parsed.id !== "string" ||
      Number.isNaN(Date.parse(parsed.createdAt))
    ) {
      throw new Error("invalid cursor");
    }
    return { createdAt: parsed.createdAt, id: parsed.id };
  } catch {
    throw new HTTPException(400, { message: "Invalid comment cursor" });
  }
}

export async function getDocumentCommentsPaged(
  documentId: string,
  options: { cursor?: DocumentCommentCursor | null; limit: number },
) {
  const conditions = [eq(schema.documentCommentTable.documentId, documentId)];
  // C2: PostgreSQL timestamps carry microseconds but JS Date cursors only
  // milliseconds. Compare and order by date_trunc('milliseconds', ...) so
  // pages neither repeat the boundary row nor skip same-millisecond rows.
  const truncatedCreatedAt = () =>
    sql`date_trunc('milliseconds', ${schema.documentCommentTable.createdAt})`;
  if (options.cursor) {
    // Pass the cursor as an ISO string cast to timestamptz: a JS Date param
    // through node-pg mis-compares against timestamp-without-tz columns
    // (verified empirically), an ISO string compares correctly.
    const cursorIso = new Date(options.cursor.createdAt).toISOString();
    conditions.push(
      sql`(${truncatedCreatedAt()} > ${cursorIso}::timestamptz OR (${truncatedCreatedAt()} = ${cursorIso}::timestamptz AND ${schema.documentCommentTable.id} > ${options.cursor.id}))`,
    );
  }
  const rows = await db
    .select(commentSelect)
    .from(schema.documentCommentTable)
    .innerJoin(
      schema.userTable,
      eq(schema.documentCommentTable.userId, schema.userTable.id),
    )
    .where(and(...conditions))
    .orderBy(asc(truncatedCreatedAt()), asc(schema.documentCommentTable.id))
    .limit(options.limit + 1);
  const comments = rows.slice(0, options.limit);
  const last = comments[comments.length - 1];
  const nextCursor =
    rows.length > options.limit && last
      ? encodeDocumentCommentCursor({
          createdAt: last.createdAt.toISOString(),
          id: last.id,
        })
      : null;
  return { comments, nextCursor };
}

export async function getDocumentComment(
  documentId: string,
  commentId: string,
) {
  const [comment] = await db
    .select(commentSelect)
    .from(schema.documentCommentTable)
    .innerJoin(
      schema.userTable,
      eq(schema.documentCommentTable.userId, schema.userTable.id),
    )
    .where(
      and(
        eq(schema.documentCommentTable.id, commentId),
        eq(schema.documentCommentTable.documentId, documentId),
      ),
    )
    .limit(1);
  if (!comment) {
    throw new HTTPException(404, { message: "Comment not found" });
  }
  return comment;
}

/** Change-detection token for chunked single-comment reads (T3). */
export function documentCommentSnapshotToken(comment: {
  content: string;
  updatedAt: Date;
}): string {
  const hash = createHash("sha256")
    .update(comment.content)
    .digest("hex")
    .slice(0, 32);
  return `${comment.updatedAt.toISOString()}.${hash}`;
}

export function assertDocumentCommentSnapshot(
  comment: { content: string; updatedAt: Date },
  snapshotToken: string,
): void {
  if (documentCommentSnapshotToken(comment) !== snapshotToken) {
    throw new HTTPException(409, {
      message: "Comment changed; reread from offset 0",
    });
  }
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
  await publishEvent("document.comment.deleted", {
    projectId: snapshot.projectId,
    documentId: comment.documentId,
  });

  return { success: true };
}
