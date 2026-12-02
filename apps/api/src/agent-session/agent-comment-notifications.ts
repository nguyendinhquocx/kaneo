// SPEC-2026-12-02 T1: selective notifications for committed agent-session
// comments. Recipient law (owner-approved): @mention -> task_mention (a
// self-mention of the agent's own account counts), different-account
// assignee -> task_comment unless also mentioned, same-account unmentioned
// stays silent. Every recipient must hold a CURRENT workspace_member row in
// the TARGET task's workspace AND effective task:read — checked in that
// order, locally, without touching the global permission helper semantics.
//
// Delivery contract: at-most-once best-effort, post-commit only. A crashed
// process or a failed notification attempt can lose the bell row; the
// comment row remains the source of truth and is never failed by a
// notification error (per-recipient isolation).
import { and, eq } from "drizzle-orm";
import db, { schema } from "../database";
import createNotification from "../notification/controllers/create-notification";
import { parseMentionIds } from "../utils/parse-mentions";
import { hasUserWorkspacePermission } from "../utils/require-workspace-permission";

const COMMENT_PREVIEW_MAX_LENGTH = 160;
const DISPLAY_TITLE_MAX_LENGTH = 120;
const FALLBACK_AGENT_NAME = "Pi agent";

export type AgentCommentNotificationInput = {
  // Account the agent commented under (the notification author account).
  accountUserId: string;
  commentContent: string;
  // Target-task facts proven inside the comment transaction.
  taskId: string;
  taskTitle: string;
  assigneeId: string | null;
  projectId: string;
  workspaceId: string;
  // Bounded display identity: presence title + principal host id only.
  agentHostId: string;
  agentSessionTitle: string | null | undefined;
};

/**
 * One-line display name for notification eventData. Order per spec:
 * clamp to 120 chars, control characters/CR/LF -> space, collapse
 * whitespace, trim; empty -> fixed "Pi agent" fallback; then hostId.
 * Deliberately NOT the stored externalUserName, whose fallback embeds an
 * 8-char session id; no sessionId/agentActor/principal id ever travels in
 * the payload.
 */
export function buildAgentCommentDisplayName(
  rawTitle: string | null | undefined,
  hostId: string,
): string {
  const normalized = (rawTitle ?? "")
    .slice(0, DISPLAY_TITLE_MAX_LENGTH)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const title = normalized.length > 0 ? normalized : FALLBACK_AGENT_NAME;
  return hostId ? `${title} · ${hostId}` : title;
}

/**
 * Membership guard + effective read permission, in that order, for ONE
 * notification recipient. The membership check is local to notification
 * recipient selection: a global admin without a current workspace_member
 * row is skipped even though hasUserWorkspacePermission alone would pass.
 */
async function recipientCanReadTask(
  userId: string,
  workspaceId: string,
): Promise<boolean> {
  const [membership] = await db
    .select({ id: schema.workspaceUserTable.id })
    .from(schema.workspaceUserTable)
    .where(
      and(
        eq(schema.workspaceUserTable.workspaceId, workspaceId),
        eq(schema.workspaceUserTable.userId, userId),
      ),
    )
    .limit(1);
  if (!membership) return false;
  return hasUserWorkspacePermission(userId, workspaceId, { task: ["read"] });
}

export async function notifyAgentCommentRecipients(
  input: AgentCommentNotificationInput,
): Promise<void> {
  const displayName = buildAgentCommentDisplayName(
    input.agentSessionTitle,
    input.agentHostId,
  );
  const mentionedIds = parseMentionIds(input.commentContent);

  for (const mentionedId of mentionedIds) {
    try {
      if (!(await recipientCanReadTask(mentionedId, input.workspaceId))) {
        continue;
      }
      await createNotification({
        userId: mentionedId,
        type: "task_mention",
        eventData: {
          taskTitle: input.taskTitle,
          mentionerName: displayName,
          projectId: input.projectId,
          workspaceId: input.workspaceId,
        },
        resourceId: input.taskId,
        resourceType: "task",
      });
    } catch (error) {
      // One broken recipient must never suppress the others, and must
      // never fail the already-committed comment.
      console.error("agent comment mention notification failed", {
        taskId: input.taskId,
        recipientUserId: mentionedId,
        error,
      });
    }
  }

  if (
    input.assigneeId &&
    input.assigneeId !== input.accountUserId &&
    !mentionedIds.includes(input.assigneeId)
  ) {
    try {
      if (!(await recipientCanReadTask(input.assigneeId, input.workspaceId))) {
        return;
      }
      await createNotification({
        userId: input.assigneeId,
        type: "task_comment",
        eventData: {
          taskTitle: input.taskTitle,
          commenterName: displayName,
          commentPreview: input.commentContent.slice(
            0,
            COMMENT_PREVIEW_MAX_LENGTH,
          ),
          projectId: input.projectId,
          workspaceId: input.workspaceId,
        },
        resourceId: input.taskId,
        resourceType: "task",
      });
    } catch (error) {
      console.error("agent comment assignee notification failed", {
        taskId: input.taskId,
        recipientUserId: input.assigneeId,
        error,
      });
    }
  }
}
