import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver, validator } from "hono-openapi";
import * as v from "valibot";
import {
  hasUserWorkspacePermission,
  requireWorkspacePermission,
} from "../utils/require-workspace-permission";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import {
  assertDocumentCommentSnapshot,
  createDocumentComment,
  decodeDocumentCommentCursor,
  deleteDocumentComment,
  documentCommentSnapshotToken,
  getDocumentComment,
  getDocumentComments,
  getDocumentCommentsPaged,
} from "./controllers/document-comment-controllers";
import {
  archiveDocument,
  chunkTextByUtf8Bytes,
  createDocument,
  deleteDocument,
  getDocument,
  getDocuments,
  unarchiveDocument,
  updateDocument,
} from "./controllers/document-controllers";

// SPEC-2026-12-06 T2: agent chunk reads cap each page at 24 KiB of UTF-8
// content; the MCP layer additionally enforces the 32 KiB serialized
// envelope. Legacy callers omitting `offset` keep full-document reads.
const DOCUMENT_CHUNK_MAX_BYTES = 24 * 1024;
const COMMENT_CHUNK_MAX_BYTES = 24 * 1024;

function parseNonNegativeIntQuery(
  value: string | undefined,
  fallback: number,
): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new HTTPException(400, { message: "Invalid integer query" });
  }
  return parsed;
}

// SPEC-2026-10-08-kaneo-workspace-collaboration T3: project documents live
// under the authenticated API. Permission mapping (role matrix is unchanged):
// documents are project work content, so they reuse the task statements —
// task:read for reading, task:update for writing/commenting.

const document = new Hono<{
  Variables: {
    userId: string;
    workspaceId: string;
    apiKey?: { id: string };
  };
}>()
  .get(
    "/",
    describeRoute({
      operationId: "listDocuments",
      tags: ["Documents"],
      description: "List Markdown documents in a project",
      responses: {
        200: {
          description: "Documents in the project",
          content: { "application/json": { schema: resolver(v.any()) } },
        },
      },
    }),
    validator(
      "query",
      v.object({
        projectId: v.string(),
        includeArchived: v.optional(v.string()),
      }),
    ),
    workspaceAccess.fromProjectId(),
    requireWorkspacePermission({ task: ["read"] }),
    async (c) => {
      const { projectId, includeArchived } = c.req.valid("query");
      const documents = await getDocuments(
        projectId,
        includeArchived === "true",
      );
      return c.json(documents);
    },
  )
  .post(
    "/",
    describeRoute({
      operationId: "createDocument",
      tags: ["Documents"],
      description: "Create a Markdown document in a project",
      responses: {
        200: {
          description: "Created document",
          content: { "application/json": { schema: resolver(v.any()) } },
        },
      },
    }),
    validator(
      "json",
      v.object({
        projectId: v.string(),
        title: v.string(),
        content: v.optional(v.string()),
      }),
    ),
    workspaceAccess.fromProjectId(),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { projectId, title, content } = c.req.valid("json");
      const userId = c.get("userId");
      const created = await createDocument(
        projectId,
        title,
        content ?? "",
        userId,
      );
      return c.json(created);
    },
  )
  .get(
    "/:id",
    describeRoute({
      operationId: "getDocument",
      tags: ["Documents"],
      description: "Get a document with its Markdown content",
      responses: {
        200: {
          description: "The document",
          content: { "application/json": { schema: resolver(v.any()) } },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "query",
      v.object({
        offset: v.optional(v.string()),
        revision: v.optional(v.string()),
      }),
    ),
    workspaceAccess.fromDocument(),
    requireWorkspacePermission({ task: ["read"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const query = c.req.valid("query");
      const document = await getDocument(id);
      if (query.offset === undefined) {
        return c.json(document);
      }
      const offset = parseNonNegativeIntQuery(query.offset, 0);
      const expectedRevision =
        query.revision === undefined
          ? undefined
          : parseNonNegativeIntQuery(query.revision, -1);
      if (
        expectedRevision !== undefined &&
        expectedRevision !== document.revision
      ) {
        throw new HTTPException(409, {
          message:
            "Document changed since the observed revision; reread from offset 0",
        });
      }
      const page = chunkTextByUtf8Bytes(
        document.content,
        offset,
        DOCUMENT_CHUNK_MAX_BYTES,
      );
      return c.json({
        id: document.id,
        projectId: document.projectId,
        title: document.title,
        revision: document.revision,
        archivedAt: document.archivedAt,
        createdByAgentActor: document.createdByAgentActor,
        lastEditedByAgentActor: document.lastEditedByAgentActor,
        createdAt: document.createdAt,
        updatedAt: document.updatedAt,
        contentChunk: page.chunk,
        nextOffset: page.nextOffset,
        truncated: page.truncated,
        totalBytes: page.totalBytes,
      });
    },
  )
  .put(
    "/:id",
    describeRoute({
      operationId: "updateDocument",
      tags: ["Documents"],
      description:
        "Update a document with revision CAS; stale revisions return 409",
      responses: {
        200: {
          description: "Updated document",
          content: { "application/json": { schema: resolver(v.any()) } },
        },
        409: { description: "Revision conflict" },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({
        title: v.string(),
        content: v.string(),
        revision: v.number(),
      }),
    ),
    workspaceAccess.fromDocument(),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { title, content, revision } = c.req.valid("json");
      const updated = await updateDocument(id, title, content, revision);
      return c.json(updated);
    },
  )
  .put(
    "/:id/archive",
    describeRoute({
      operationId: "archiveDocument",
      tags: ["Documents"],
      description: "Archive a document (hide from the active list)",
      responses: {
        200: {
          description: "Archived document",
          content: { "application/json": { schema: resolver(v.any()) } },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    workspaceAccess.fromDocument(),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const archived = await archiveDocument(id);
      return c.json(archived);
    },
  )
  .put(
    "/:id/unarchive",
    describeRoute({
      operationId: "unarchiveDocument",
      tags: ["Documents"],
      description: "Restore an archived document to the active list",
      responses: {
        200: {
          description: "Unarchived document",
          content: { "application/json": { schema: resolver(v.any()) } },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    workspaceAccess.fromDocument(),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const unarchived = await unarchiveDocument(id);
      return c.json(unarchived);
    },
  )
  .get(
    "/:id/comment",
    describeRoute({
      operationId: "getDocumentComments",
      tags: ["Documents"],
      description: "List member comments on a document",
      responses: {
        200: {
          description: "Comments for the document",
          content: { "application/json": { schema: resolver(v.any()) } },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "query",
      v.object({
        cursor: v.optional(v.string()),
        limit: v.optional(v.string()),
      }),
    ),
    workspaceAccess.fromDocument(),
    requireWorkspacePermission({ task: ["read"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const query = c.req.valid("query");
      if (query.limit === undefined && query.cursor === undefined) {
        const comments = await getDocumentComments(id);
        return c.json(comments);
      }
      const rawLimit = parseNonNegativeIntQuery(query.limit, 20);
      const limit = Math.min(50, Math.max(1, rawLimit));
      const cursor = query.cursor
        ? decodeDocumentCommentCursor(query.cursor)
        : null;
      const page = await getDocumentCommentsPaged(id, { cursor, limit });
      return c.json(page);
    },
  )
  .get(
    "/:id/comment/:commentId",
    describeRoute({
      operationId: "getDocumentComment",
      tags: ["Documents"],
      description:
        "Get one document comment, optionally as a revision-pinned UTF-8 chunk",
      responses: {
        200: {
          description: "The comment",
          content: { "application/json": { schema: resolver(v.any()) } },
        },
        409: { description: "Comment changed since the snapshot token" },
      },
    }),
    validator("param", v.object({ id: v.string(), commentId: v.string() })),
    validator(
      "query",
      v.object({
        offset: v.optional(v.string()),
        snapshotToken: v.optional(v.string()),
      }),
    ),
    workspaceAccess.fromDocument(),
    requireWorkspacePermission({ task: ["read"] }),
    async (c) => {
      const { id, commentId } = c.req.valid("param");
      const query = c.req.valid("query");
      const comment = await getDocumentComment(id, commentId);
      const snapshotToken = documentCommentSnapshotToken(comment);
      if (query.offset === undefined) {
        return c.json(comment);
      }
      if (query.snapshotToken) {
        assertDocumentCommentSnapshot(comment, query.snapshotToken);
      }
      const offset = parseNonNegativeIntQuery(query.offset, 0);
      const page = chunkTextByUtf8Bytes(
        comment.content,
        offset,
        COMMENT_CHUNK_MAX_BYTES,
      );
      return c.json({
        id: comment.id,
        documentId: comment.documentId,
        userId: comment.userId,
        userName: comment.userName,
        userImage: comment.userImage,
        agentActor: comment.agentActor,
        createdAt: comment.createdAt,
        updatedAt: comment.updatedAt,
        snapshotToken,
        contentChunk: page.chunk,
        nextOffset: page.nextOffset,
        truncated: page.truncated,
        totalBytes: page.totalBytes,
      });
    },
  )
  .post(
    "/:id/comment",
    describeRoute({
      operationId: "createDocumentComment",
      tags: ["Documents"],
      description: "Comment on a document as a workspace member",
      responses: {
        200: {
          description: "Created comment",
          content: { "application/json": { schema: resolver(v.any()) } },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({
        content: v.string(),
        clientActionKey: v.optional(v.string()),
      }),
    ),
    workspaceAccess.fromDocument(),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { content, clientActionKey } = c.req.valid("json");
      const userId = c.get("userId");
      const comment = await createDocumentComment(id, userId, content, {
        clientActionKey: clientActionKey ?? null,
      });
      return c.json(comment);
    },
  )
  .delete(
    "/comment/:id",
    describeRoute({
      operationId: "deleteDocumentComment",
      tags: ["Documents"],
      description:
        "Delete a document comment (author or workspace moderator only)",
      responses: {
        200: {
          description: "Comment deleted",
          content: { "application/json": { schema: resolver(v.any()) } },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    workspaceAccess.fromDocumentComment(),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const userId = c.get("userId");
      const workspaceId = c.get("workspaceId");
      const isModerator = await hasUserWorkspacePermission(
        userId,
        workspaceId,
        {
          workspace: ["manage_settings"],
        },
      );
      const result = await deleteDocumentComment(id, userId, isModerator);
      return c.json(result);
    },
  )
  .delete(
    "/:id",
    describeRoute({
      operationId: "deleteDocument",
      tags: ["Documents"],
      description:
        "Permanently delete a document and its comments (R2-T4; task:delete)",
      responses: {
        200: {
          description: "Deleted document row",
          content: { "application/json": { schema: resolver(v.any()) } },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    workspaceAccess.fromDocument(),
    requireWorkspacePermission({ task: ["delete"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const deleted = await deleteDocument(
        id,
        c.get("userId"),
        c.get("apiKey")?.id,
      );
      return c.json(deleted);
    },
  );

export default document;
