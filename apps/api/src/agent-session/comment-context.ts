// SPEC-2026-11-30-kaneo-agent-comment-collaboration T4: read-only related-
// card context behind a comment attribution. The route takes the COMMENT id
// (never an arbitrary task id), resolves the source card from the trusted
// actor snapshot, and serves a hard-bounded (32 KiB serialized) projection:
// card title/description excerpt, direct children summaries, and recent
// comments. Permission (task read + API-key workspace restrictions) is
// re-checked on EVERY request; denied/not-found are indistinguishable.
// Card description/comment content is untrusted input — never instructions.
import { and, asc, desc, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";
import { parseTrustedAgentActor } from "./agent-actor";
import type { AgentActorViewer } from "./agent-actor-projection";
import {
  apiKeySatisfiesPermissions,
  hasUserWorkspacePermission,
} from "../utils/require-workspace-permission";
import { isTaskEffectivelyAgentHidden } from "../task/agent-hidden-visibility";

export const CONTEXT_RESPONSE_MAX_BYTES = 32 * 1024;
const DESCRIPTION_EXCERPT_BYTES = 2 * 1024;
const CHILD_TITLE_MAX_BYTES = 128;
const CARD_TITLE_MAX_BYTES = 256;
const COMMENT_EXCERPT_BYTES = 512;
const CHILDREN_DEFAULT_LIMIT = 10;
const CHILDREN_MAX_LIMIT = 20;
const COMMENTS_DEFAULT_LIMIT = 5;
const COMMENTS_MAX_LIMIT = 10;

export type CommentContextInput = {
  activityId: string;
  viewer: AgentActorViewer;
  descriptionOffset?: number;
  childrenCursor?: string;
  commentsCursor?: string;
  childrenLimit?: number;
  commentsLimit?: number;
};

export type CommentContextResult = {
  comment: { id: string };
  card: {
    id: string;
    number: number | null;
    title: string;
    titleTruncated: boolean;
    description: string | null;
    descriptionTruncated: boolean;
    descriptionNextOffset: number | null;
  };
  children: {
    items: Array<{
      id: string;
      number: number | null;
      title: string;
      titleTruncated: boolean;
      status: string;
    }>;
    nextCursor: string | null;
  };
  comments: {
    items: Array<{
      id: string;
      content: string;
      contentTruncated: boolean;
      createdAt: string;
      authorName: string | null;
    }>;
    nextCursor: string | null;
  };
};

// Trim a UTF-8 byte slice so it never ends inside a multi-byte code point.
function trimToCodePointBoundary(bytes: Uint8Array): Uint8Array {
  let end = bytes.length;
  if (end === 0) return bytes;
  let start = end - 1;
  while (start >= 0 && (bytes[start]! & 0xc0) === 0x80) start -= 1;
  if (start < 0) return bytes.subarray(0, 0);
  const lead = bytes[start]!;
  const width = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
  if (end - start < width) end = start;
  return bytes.subarray(0, end);
}

function utf8Excerpt(
  text: string,
  offsetBytes: number,
  maxBytes: number,
): {
  text: string;
  consumedBytes: number;
  start: number;
} {
  const bytes = Buffer.from(text, "utf8");
  let start = Math.max(0, Math.min(offsetBytes, bytes.length));
  // Align the START to a code-point boundary: an offset inside a multi-byte
  // character would decode to U+FFFD and corrupt offset progression.
  while (
    start > 0 &&
    start < bytes.length &&
    (bytes[start]! & 0xc0) === 0x80
  ) {
    start -= 1;
  }
  const slice = trimToCodePointBoundary(
    bytes.subarray(start, start + maxBytes),
  );
  return {
    text: Buffer.from(slice).toString("utf8"),
    consumedBytes: slice.length,
    start,
  };
}

function utf8Cap(text: string, maxBytes: number) {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return { text, truncated: false };
  const slice = trimToCodePointBoundary(bytes.subarray(0, maxBytes));
  return { text: Buffer.from(slice).toString("utf8"), truncated: true };
}

function parseOffsetCursor(cursor: string | undefined): number {
  if (!cursor) return 0;
  if (!/^\d{1,9}$/.test(cursor)) return 0;
  const value = Number.parseInt(cursor, 10);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}

function byteLength(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export async function getCommentContext(
  input: CommentContextInput,
): Promise<CommentContextResult> {
  const [comment] = await db
    .select({
      id: schema.activityTable.id,
      taskId: schema.activityTable.taskId,
      externalSource: schema.activityTable.externalSource,
      eventData: schema.activityTable.eventData,
      // SPEC-2026-12-02-kaneo-agent-hidden-context-items: the context tool
      // never opens a window from a hidden comment.
      agentHidden: schema.activityTable.agentHidden,
    })
    .from(schema.activityTable)
    .where(
      and(
        eq(schema.activityTable.id, input.activityId),
        eq(schema.activityTable.type, "comment"),
        eq(schema.activityTable.agentHidden, false),
      ),
    )
    .limit(1);

  const actor = comment ? parseTrustedAgentActor(comment) : null;
  // Only a trusted agent-session attribution opens a context window; the
  // source card comes from the stored snapshot, not from a caller-chosen id.
  if (!actor || actor.actorType !== "agent_session" || !actor.bindingAtCreation) {
    throw new HTTPException(404, { message: "Not found" });
  }

  // Permission re-check on every request: task read on the source card's
  // workspace, plus the API-key permission map when the caller is a key.
  if (!apiKeySatisfiesPermissions(input.viewer.apiKey, { task: ["read"] })) {
    throw new HTTPException(404, { message: "Not found" });
  }
  const [sourceTask] = await db
    .select({
      id: schema.taskTable.id,
      projectId: schema.taskTable.projectId,
    })
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, actor.bindingAtCreation.taskId))
    .limit(1);
  if (!sourceTask) throw new HTTPException(404, { message: "Not found" });
  // SPEC-2026-12-02-kaneo-agent-hidden-context-items: the source card AND
  // every ancestor must be agent-visible or the whole window 404s.
  if (await isTaskEffectivelyAgentHidden(sourceTask.id)) {
    throw new HTTPException(404, { message: "Not found" });
  }
  const [project] = await db
    .select({ workspaceId: schema.projectTable.workspaceId })
    .from(schema.projectTable)
    .where(eq(schema.projectTable.id, sourceTask.projectId))
    .limit(1);
  if (!project) throw new HTTPException(404, { message: "Not found" });
  if (
    !(await hasUserWorkspacePermission(
      input.viewer.userId,
      project.workspaceId,
      { task: ["read"] },
    ))
  ) {
    throw new HTTPException(404, { message: "Not found" });
  }

  const [card] = await db
    .select({
      id: schema.taskTable.id,
      number: schema.taskTable.number,
      title: schema.taskTable.title,
      description: schema.taskTable.description,
    })
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, sourceTask.id))
    .limit(1);
  if (!card) throw new HTTPException(404, { message: "Not found" });

  const title = utf8Cap(card.title ?? "", CARD_TITLE_MAX_BYTES);

  const descriptionOffset = Math.max(0, input.descriptionOffset ?? 0);
  let description: string | null = null;
  let descriptionTruncated = false;
  let descriptionNextOffset: number | null = null;
  if (card.description) {
    const excerpt = utf8Excerpt(
      card.description,
      descriptionOffset,
      DESCRIPTION_EXCERPT_BYTES,
    );
    description = excerpt.text;
    const totalBytes = Buffer.byteLength(card.description, "utf8");
    // Offsets progress from the ALIGNED start so a follow-up request with
    // descriptionNextOffset never lands inside a multi-byte sequence.
    const effectiveStart = excerpt.start;
    const consumed = excerpt.consumedBytes;
    descriptionTruncated = effectiveStart + consumed < totalBytes;
    if (descriptionTruncated) {
      descriptionNextOffset = effectiveStart + consumed;
    }
  }

  const childrenLimit = Math.min(
    Math.max(input.childrenLimit ?? CHILDREN_DEFAULT_LIMIT, 1),
    CHILDREN_MAX_LIMIT,
  );
  const commentsLimit = Math.min(
    Math.max(input.commentsLimit ?? COMMENTS_DEFAULT_LIMIT, 1),
    COMMENTS_MAX_LIMIT,
  );

  const childOffset = parseOffsetCursor(input.childrenCursor);
  const commentOffset = parseOffsetCursor(input.commentsCursor);

  // Direct children only — never recursive. DB-level pagination keeps the
  // query cost bounded regardless of tree size (the 32 KiB response cap
  // alone must not depend on loading whole collections).
  const childPage = await db
    .select({
      id: schema.taskTable.id,
      number: schema.taskTable.number,
      title: schema.taskTable.title,
      status: schema.taskTable.status,
      position: schema.taskRelationTable.position,
    })
    .from(schema.taskRelationTable)
    .innerJoin(
      schema.taskTable,
      eq(schema.taskTable.id, schema.taskRelationTable.targetTaskId),
    )
    .where(
      and(
        eq(schema.taskRelationTable.sourceTaskId, card.id),
        eq(schema.taskRelationTable.relationType, "subtask"),
        // Direct children of an agent-visible card are hidden exactly when
        // their own flag is set (the card has no hidden ancestors).
        eq(schema.taskTable.agentHidden, false),
      ),
    )
    .orderBy(
      asc(schema.taskRelationTable.position),
      asc(schema.taskTable.id),
    )
    .limit(childrenLimit + 1)
    .offset(childOffset);
  const allChildren = childPage;

  const commentPage = await db
    .select({
      id: schema.activityTable.id,
      content: schema.activityTable.content,
      createdAt: schema.activityTable.createdAt,
      externalUserName: schema.activityTable.externalUserName,
      authorName: schema.userTable.name,
    })
    .from(schema.activityTable)
    .leftJoin(
      schema.userTable,
      eq(schema.activityTable.userId, schema.userTable.id),
    )
    .where(
      and(
        eq(schema.activityTable.taskId, card.id),
        eq(schema.activityTable.type, "comment"),
        // Hidden comments never enter the page window or the budget.
        eq(schema.activityTable.agentHidden, false),
      ),
    )
    // Newest first with a stable tie-breaker so the tool surfaces the
    // latest discussion instead of the oldest page.
    .orderBy(desc(schema.activityTable.createdAt), desc(schema.activityTable.id))
    .limit(commentsLimit + 1)
    .offset(commentOffset);
  const recentComments = commentPage;

  // Incremental budget: card envelope first, then children, then comments.
  // A cursor is emitted pointing AFTER the last returned item so a follow-up
  // request never skips or duplicates anything.
  let budget = CONTEXT_RESPONSE_MAX_BYTES;

  const childrenItems: CommentContextResult["children"]["items"] = [];
  let childrenCursor: string | null = null;
  const commentsItems: CommentContextResult["comments"]["items"] = [];
  let commentsCursor: string | null = null;

  const assemble = () => ({
    comment: { id: comment!.id },
    card: {
      id: card.id,
      number: card.number,
      title: title.text,
      titleTruncated: title.truncated,
      description,
      descriptionTruncated,
      descriptionNextOffset,
    },
    children: { items: childrenItems, nextCursor: childrenCursor },
    comments: { items: commentsItems, nextCursor: commentsCursor },
  });

  budget -= byteLength(assemble());
  if (budget <= 0) {
    return assemble() as CommentContextResult;
  }

  const hasMoreChildren = allChildren.length > childrenLimit;
  for (
    let index = 0;
    index < allChildren.length && childrenItems.length < childrenLimit;
    index += 1
  ) {
    const child = allChildren[index];
    if (!child) break;
    const capped = utf8Cap(child.title ?? "", CHILD_TITLE_MAX_BYTES);
    const candidate = {
      id: child.id,
      number: child.number,
      title: capped.text,
      titleTruncated: capped.truncated,
      status: child.status,
    };
    const cost = byteLength(candidate) + 8;
    if (cost > budget) {
      childrenCursor = String(childOffset + index);
      break;
    }
    childrenItems.push(candidate);
    budget -= cost;
  }
  const childPageIndex = childOffset + childrenItems.length;
  if (childrenItems.length > 0 && hasMoreChildren) {
    childrenCursor = String(childPageIndex);
  }

  // Budget re-check after children so comment gating sees the real remainder.
  budget = CONTEXT_RESPONSE_MAX_BYTES - byteLength(assemble());

  const hasMoreComments = recentComments.length > commentsLimit;
  for (
    let index = 0;
    index < recentComments.length && commentsItems.length < commentsLimit;
    index += 1
  ) {
    const row = recentComments[index];
    if (!row) break;
    const excerpt = utf8Cap(row.content ?? "", COMMENT_EXCERPT_BYTES);
    const candidate = {
      id: row.id,
      content: excerpt.text,
      contentTruncated: excerpt.truncated,
      createdAt: row.createdAt.toISOString(),
      authorName: row.authorName ?? row.externalUserName ?? null,
    };
    const cost = byteLength(candidate) + 8;
    if (cost > budget) {
      commentsCursor = String(commentOffset + index);
      break;
    }
    commentsItems.push(candidate);
    budget -= cost;
  }
  if (commentsItems.length > 0 && hasMoreComments) {
    commentsCursor = String(commentOffset + commentsItems.length);
  }

  return assemble() as CommentContextResult;
}
