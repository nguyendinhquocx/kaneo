import { and, eq, inArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { stripReservedActorFromEventData } from "../../agent-session/agent-actor-projection";
import { findActiveBindingForTask } from "../../agent-session/binding-service";
import {
  enqueueSessionMentions,
  listSessionMessageReceiptsForComment,
  presentSessionMessageReceipt,
} from "../../agent-session/session-message-service";
import db from "../../database";
import {
  activityTable,
  assetTable,
  projectTable,
  taskTable,
  userTable,
} from "../../database/schema";
import { publishEvent } from "../../events";
import { maybeSteerActiveRunFromComment } from "../../execution/service";
import createNotification from "../../notification/controllers/create-notification";
import {
  assertContentAssetReferencesAvailable,
  extractAssetIds,
} from "../../storage/cleanup-assets";
import { lockBindingProjectScope } from "../../task/lock-binding-project-scope";
import { isTaskEffectivelyAgentHidden } from "../../task/agent-hidden-visibility";
import {
  fingerprintOwnerRequest,
  OWNER_OPERATION_COMMENT_CREATE,
  receiptGone,
  recordOwnerMutationReceipt,
  resolveOwnerMutationReceipt,
} from "../../task/owner-mutation-receipt";
import { parseMentionIds } from "../../utils/parse-mentions";

async function createComment(
  taskId: string,
  userId: string,
  content: string,
  actorIsAgent: boolean,
  options: {
    agentHidden?: boolean;
    clientActionKey?: string;
    mentionSessionIds?: string[];
    senderSessionId?: string | null;
    credentialFingerprint?: string | null;
    authMode?: string | null;
  } = {},
) {
  const mentionSessionIds = [...new Set(options.mentionSessionIds ?? [])];
  const hasMentions = mentionSessionIds.length > 0;
  let sessionMessageReceipts:
    | ReturnType<typeof presentSessionMessageReceipt>[]
    | undefined;
  const [taskSnapshot] = await db
    .select({ projectId: taskTable.projectId })
    .from(taskTable)
    .where(eq(taskTable.id, taskId))
    .limit(1);
  if (!taskSnapshot)
    throw new HTTPException(404, { message: "Task not found" });

  const requestedHidden = !actorIsAgent && options.agentHidden === true;
  const fingerprint = fingerprintOwnerRequest({
    taskId,
    content,
    agentHidden: requestedHidden,
    // SPEC-2026-12-06 T4: recipient/attachment changes under the same
    // clientActionKey conflict instead of replaying the wrong delivery.
    ...(hasMentions
      ? {
          mentionSessionIds,
          attachmentIds: [...extractAssetIds(content)].sort(),
        }
      : {}),
  });
  const hasReceiptKey = Boolean(!actorIsAgent && options.clientActionKey);

  const activity = await db.transaction(async (tx) => {
    await lockBindingProjectScope(tx, [taskSnapshot.projectId]);
    const [lockedTask] = await tx
      .select({ projectId: taskTable.projectId })
      .from(taskTable)
      .where(eq(taskTable.id, taskId))
      .for("update")
      .limit(1);
    if (!lockedTask || lockedTask.projectId !== taskSnapshot.projectId) {
      throw new HTTPException(404, { message: "Task not found" });
    }

    if (hasReceiptKey) {
      const resolution = await resolveOwnerMutationReceipt(tx, {
        actorUserId: userId,
        operation: OWNER_OPERATION_COMMENT_CREATE,
        clientActionKey: options.clientActionKey!,
        fingerprint,
      });
      if (resolution.kind === "deleted" || resolution.kind === "expired") {
        throw receiptGone();
      }
      if (resolution.kind === "replayed") {
        const [replay] = await tx
          .select()
          .from(activityTable)
          .where(eq(activityTable.id, resolution.receipt.resultActivityId ?? ""))
          .limit(1);
        if (!replay) throw receiptGone();
        if (hasMentions) {
          const rows = await listSessionMessageReceiptsForComment(
            tx,
            replay.id,
            options.clientActionKey ?? null,
          );
          sessionMessageReceipts = rows.map(presentSessionMessageReceipt);
        }
        return replay;
      }
    }

    const parentEffectivelyHidden = await isTaskEffectivelyAgentHidden(taskId, tx);
    const persistedHidden = requestedHidden || parentEffectivelyHidden;
    if (hasMentions && persistedHidden) {
      throw new HTTPException(400, {
        message: "hidden comments cannot mention agent sessions",
      });
    }
    await assertContentAssetReferencesAvailable(content, { taskId }, tx);
    const [row] = await tx
      .insert(activityTable)
      .values({
        taskId,
        type: "comment",
        userId,
        content,
        agentHidden: persistedHidden,
      })
      .returning();
    if (!row) {
      throw new HTTPException(500, {
        message: "Failed to create activity",
      });
    }

    if (hasReceiptKey) {
      await recordOwnerMutationReceipt(tx, {
        actorUserId: userId,
        operation: OWNER_OPERATION_COMMENT_CREATE,
        clientActionKey: options.clientActionKey!,
        fingerprint,
        resultActivityId: row.id,
      });
    }

    const referencedAssetIds = [...extractAssetIds(content)];
    if (referencedAssetIds.length > 0) {
      await tx
        .update(assetTable)
        .set({ activityId: row.id })
        .where(
          and(
            eq(assetTable.taskId, taskId),
            eq(assetTable.surface, "comment"),
            inArray(assetTable.id, referencedAssetIds),
          ),
        );
    }
    if (hasMentions) {
      const rows = await enqueueSessionMentions(tx, {
        commentId: row.id,
        taskId,
        senderUserId: userId,
        senderSessionId: options.senderSessionId ?? null,
        recipientSessionIds: mentionSessionIds,
        clientActionKey: options.clientActionKey ?? null,
        credentialFingerprint: options.credentialFingerprint ?? null,
        authMode: options.authMode ?? null,
      });
      sessionMessageReceipts = rows.map(presentSessionMessageReceipt);
    }
    return row;
  });

  // SPEC-2026-11-10 T5: ordinary comments never become implicit Pi prompts
  // for an ad-hoc bound session. API-key/MCP agents never self-steer either.
  // Attachment-only comments are metadata, not a human instruction. Formal
  // task_run behavior remains unchanged for a human browser-session comment.
  const steerableText = content
    .replace(/<kaneo-attachment\b[^>]*\/\s*>/gi, "")
    .trim();
  // SPEC-2026-12-06 T4: a comment with explicit session mentions skips the
  // implicit formal-run steer to avoid an unresolvable duplicate recipient.
  if (!actorIsAgent && !activity.agentHidden && steerableText && !hasMentions) {
    let hasAdHocBinding = true;
    try {
      hasAdHocBinding = Boolean(await findActiveBindingForTask(taskId));
    } catch {
      // Fail closed: if routing state is unavailable, do not guess a Pi
      // target or run the no-active-run fallback from a plain discussion.
      hasAdHocBinding = true;
    }
    if (!hasAdHocBinding) {
      maybeSteerActiveRunFromComment({
        taskId,
        userId,
        content: steerableText,
      }).catch(() => {});
    }
  }

  const [user] = await db
    .select({ name: userTable.name })
    .from(userTable)
    .where(eq(userTable.id, userId));

  const [task] = await db
    .select({
      assigneeId: taskTable.userId,
      projectId: taskTable.projectId,
      title: taskTable.title,
      workspaceId: projectTable.workspaceId,
    })
    .from(taskTable)
    .innerJoin(projectTable, eq(taskTable.projectId, projectTable.id))
    .where(eq(taskTable.id, taskId));

  if (task) {
    if (activity.agentHidden) {
      // Hidden content must not enter comment.created subscribers (plugins,
      // generic webhook deliveries or future agent consumers). The dedicated
      // hidden event carries only refresh coordinates; the WS adapter emits
      // COMMENT_UPDATED with project/task IDs and no body.
      await publishEvent("comment.hidden_created", {
        id: activity.id,
        taskId: activity.taskId,
        type: activity.type,
        projectId: task.projectId,
        userId,
      });
    } else {
      await publishEvent("comment.created", {
        ...activity,
        comment: `**${user?.name}** commented:\n> ${content}`,
        projectId: task.projectId,
      });
    }
  }

  // Notify any workspace members @mentioned in the comment (not the author).
  const mentionedIds = parseMentionIds(content).filter((id) => id !== userId);
  for (const mentionedId of mentionedIds) {
    await createNotification({
      userId: mentionedId,
      type: "task_mention",
      eventData: {
        taskTitle: task?.title ?? null,
        mentionerName: user?.name ?? null,
        projectId: task?.projectId ?? null,
        workspaceId: task?.workspaceId ?? null,
      },
      resourceId: taskId,
      resourceType: "task",
    });
  }

  if (
    task?.assigneeId &&
    task.assigneeId !== userId &&
    !mentionedIds.includes(task.assigneeId)
  ) {
    await createNotification({
      userId: task.assigneeId,
      type: "task_comment",
      eventData: {
        taskTitle: task.title,
        commenterName: user?.name ?? null,
        commentPreview: content.slice(0, 160),
        projectId: task.projectId,
        workspaceId: task.workspaceId,
      },
      resourceId: taskId,
      resourceType: "task",
    });
  }

  return {
    ...activity,
    effectiveAgentHidden: activity.agentHidden,
    eventData: stripReservedActorFromEventData(activity.eventData),
    ...(sessionMessageReceipts !== undefined
      ? { sessionMessageReceipts }
      : {}),
  };
}

export default createComment;
