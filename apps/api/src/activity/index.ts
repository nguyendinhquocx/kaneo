import { Hono } from "hono";
import { describeRoute, resolver, validator } from "hono-openapi";
import * as v from "valibot";
import db from "../database";
import { subscribeToEvent } from "../events";
import {
  agentHiddenNotFound,
  isTaskEffectivelyAgentHidden,
} from "../task/agent-hidden-visibility";
import {
  fingerprintOwnerRequest,
  OWNER_OPERATION_COMMENT_CREATE,
  receiptGone,
  resolveOwnerMutationReceipt,
} from "../task/owner-mutation-receipt";
import {
  assertCommentMutationGuard,
  phaseCardTaskGuard,
  requestActorIsAgent,
} from "../execution/phase-progress";
import { activitySchema } from "../schemas";
import { extractAssetIds } from "../storage/cleanup-assets";
import { requireWorkspacePermission } from "../utils/require-workspace-permission";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import createActivity from "./controllers/create-activity";
import createComment from "./controllers/create-comment";
import deleteComment from "./controllers/delete-comment";
import getActivities from "./controllers/get-activities";
import updateComment from "./controllers/update-comment";

const activity = new Hono<{
  Variables: {
    userId: string;
    apiKey?: { id: string };
    piSessionId?: string | null;
    authMode?: string;
    delegation?: unknown;
  };
}>()
  .get(
    "/:taskId",
    describeRoute({
      operationId: "getActivities",
      tags: ["Activity"],
      description: "Get all activities for a specific task",
      responses: {
        200: {
          description: "List of activities for the task",
          content: {
            "application/json": { schema: resolver(v.array(activitySchema)) },
          },
        },
      },
    }),
    validator("param", v.object({ taskId: v.string() })),
    workspaceAccess.fromTaskId(),
    async (c) => {
      const { taskId } = c.req.valid("param");
      const actorIsAgent = requestActorIsAgent(c);
      const taskHidden = await isTaskEffectivelyAgentHidden(taskId);
      // SPEC-2026-12-02-kaneo-agent-hidden-context-items: direct agent read
      // of a hidden card is a generic 404, not an empty feed.
      if (actorIsAgent && taskHidden) throw agentHiddenNotFound();
      const activities = await getActivities(
        taskId,
        {
          userId: c.get("userId"),
          apiKey: c.get("apiKey"),
        },
        { actorIsAgent, parentTaskEffectivelyHidden: taskHidden },
      );
      return c.json(activities);
    },
  )
  .post(
    "/create",
    describeRoute({
      operationId: "createActivity",
      tags: ["Activity"],
      description: "Create a new activity (system-generated event)",
      responses: {
        200: {
          description: "Activity created successfully",
          content: {
            "application/json": { schema: resolver(activitySchema) },
          },
        },
      },
    }),
    validator(
      "json",
      v.object({
        taskId: v.string(),
        userId: v.string(),
        message: v.nullable(v.string()),
        type: v.string(),
        eventData: v.optional(v.nullable(v.record(v.string(), v.unknown()))),
      }),
    ),
    workspaceAccess.fromTaskId(),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { taskId, userId, message, type, eventData } = c.req.valid("json");
      const activity = await createActivity(
        taskId,
        type,
        userId,
        message,
        eventData,
        { userId: c.get("userId"), apiKeyId: c.get("apiKey")?.id },
      );
      return c.json(activity);
    },
  )
  .post(
    "/comment",
    describeRoute({
      operationId: "createComment",
      tags: ["Activity"],
      description: "Create a new comment on a task",
      responses: {
        200: {
          description: "Comment created successfully",
          content: {
            "application/json": { schema: resolver(activitySchema) },
          },
        },
      },
    }),
    validator(
      "json",
      v.object({
        taskId: v.string(),
        comment: v.string(),
        agentHidden: v.optional(v.boolean()),
        clientActionKey: v.optional(
          v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
        ),
        mentionSessionIds: v.optional(
          v.pipe(
            v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
            v.maxLength(20),
          ),
        ),
      }),
    ),
    async (c, next) => {
      const userId = c.get("userId");
      const actorIsAgent = requestActorIsAgent(c);
      const body = c.req.valid("json");
      if (!userId || actorIsAgent || !body.clientActionKey) return next();
      const mentionIds = [...new Set(body.mentionSessionIds ?? [])];
      const resolution = await resolveOwnerMutationReceipt(db, {
        actorUserId: userId,
        operation: OWNER_OPERATION_COMMENT_CREATE,
        clientActionKey: body.clientActionKey,
        fingerprint: fingerprintOwnerRequest({
          taskId: body.taskId,
          content: body.comment,
          agentHidden: body.agentHidden === true,
          ...(mentionIds.length > 0
            ? {
                mentionSessionIds: mentionIds,
                attachmentIds: [...extractAssetIds(body.comment)].sort(),
              }
            : {}),
        }),
      });
      // The workspace-access middleware below queries the parent task. Check
      // a known tombstone first so deleting the parent still returns 410 for
      // the original key instead of a misleading 404 (even if payload changed).
      if (resolution.kind === "deleted" || resolution.kind === "expired") {
        throw receiptGone();
      }
      return next();
    },
    workspaceAccess.fromTaskId(),
    phaseCardTaskGuard("body", "taskId"),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { taskId, comment, agentHidden, clientActionKey, mentionSessionIds } =
        c.req.valid("json");
      const userId = c.get("userId");
      const actorIsAgent = requestActorIsAgent(c);
      const newComment = await createComment(
        taskId,
        userId,
        comment,
        actorIsAgent,
        {
          agentHidden: actorIsAgent ? false : agentHidden,
          clientActionKey: actorIsAgent ? undefined : clientActionKey,
          mentionSessionIds,
          senderSessionId:
            (c.get("piSessionId") as string | null | undefined) ?? null,
          credentialFingerprint: c.get("apiKey")?.id
            ? `apikey:${c.get("apiKey")!.id}`
            : null,
          authMode: c.get("apiKey") ? "x-api-key" : null,
        },
      );

      return c.json(newComment);
    },
  )
  .put(
    "/comment",
    describeRoute({
      operationId: "updateComment",
      tags: ["Activity"],
      description: "Update an existing comment",
      responses: {
        200: {
          description: "Comment updated successfully",
          content: {
            "application/json": { schema: resolver(activitySchema) },
          },
        },
      },
    }),
    validator(
      "json",
      v.object({
        activityId: v.string(),
        comment: v.string(),
      }),
    ),
    workspaceAccess.fromActivity("activityId"),
    async (c, next) => {
      // SPEC-kaneo-phase-cards-full-run-server-v0-1: comment mutation guard.
      await assertCommentMutationGuard(db, {
        commentId: c.req.valid("json").activityId,
        actorIsAgent: requestActorIsAgent(c),
      });
      return next();
    },
    async (c) => {
      const { activityId, comment } = c.req.valid("json");
      const userId = c.get("userId");
      const updatedComment = await updateComment(userId, activityId, comment, {
        apiKey: c.get("apiKey"),
      });
      return c.json(updatedComment);
    },
  )
  .delete(
    "/comment",
    describeRoute({
      operationId: "deleteComment",
      tags: ["Activity"],
      description: "Delete a comment",
      responses: {
        200: {
          description: "Comment deleted successfully",
          content: {
            "application/json": { schema: resolver(activitySchema) },
          },
        },
      },
    }),
    validator(
      "json",
      v.object({
        activityId: v.string(),
      }),
    ),
    workspaceAccess.fromActivity("activityId"),
    async (c, next) => {
      await assertCommentMutationGuard(db, {
        commentId: c.req.valid("json").activityId,
        actorIsAgent: requestActorIsAgent(c),
      });
      return next();
    },
    async (c) => {
      const { activityId } = c.req.valid("json");
      const userId = c.get("userId");
      const deletedComment = await deleteComment(userId, activityId);
      return c.json(deletedComment);
    },
  );

subscribeToEvent<{
  taskId: string;
  currentUserId: string;
  type: string;
  content: string | null;
}>("task.created", async (data) => {
  if (!data.currentUserId || !data.taskId || !data.type) {
    return;
  }
  await createActivity(data.taskId, data.type, data.currentUserId, null, {});
});

subscribeToEvent<{
  taskId: string;
  userId: string;
  type: string;
  content: string;
  fromProjectId: string;
  fromProjectName: string;
  toProjectId: string;
  toProjectName: string;
  oldStatus: string;
  newStatus: string;
}>("task.moved", async (data) => {
  const {
    fromProjectId,
    fromProjectName,
    toProjectId,
    toProjectName,
    oldStatus,
    newStatus,
  } = data;

  await createActivity(data.taskId, data.type, data.userId, null, {
    fromProjectId,
    fromProjectName,
    toProjectId,
    toProjectName,
    oldStatus,
    newStatus,
  });
});

subscribeToEvent<{
  taskId: string;
  userId: string;
  oldStatus: string;
  newStatus: string;
  title: string;
  assigneeId?: string;
  type: string;
}>("task.status_changed", async (data) => {
  await createActivity(data.taskId, data.type, data.userId, null, {
    oldStatus: data.oldStatus,
    newStatus: data.newStatus,
  });
});

subscribeToEvent<{
  taskId: string;
  userId: string;
  oldPriority: string;
  newPriority: string;
  title: string;
  type: string;
}>("task.priority_changed", async (data) => {
  await createActivity(data.taskId, data.type, data.userId, null, {
    oldPriority: data.oldPriority,
    newPriority: data.newPriority,
  });
});

subscribeToEvent<{
  taskId: string;
  userId: string;
  title: string;
  type: string;
}>("task.unassigned", async (data) => {
  await createActivity(data.taskId, data.type, data.userId, null, {});
});

subscribeToEvent<{
  taskId: string;
  userId: string;
  oldAssignee: string | null;
  newAssignee: string;
  newAssigneeId: string;
  title: string;
  type: string;
}>("task.assignee_changed", async (data) => {
  await createActivity(data.taskId, data.type, data.userId, null, {
    newAssigneeId: data.newAssigneeId,
    newAssignee: data.newAssignee,
    isSelfAssigned: data.userId === data.newAssigneeId,
  });
});

subscribeToEvent<{
  taskId: string;
  userId: string;
  oldDueDate: Date | null;
  newDueDate: Date;
  title: string;
  type: string;
}>("task.due_date_changed", async (data) => {
  await createActivity(data.taskId, data.type, data.userId, null, {
    oldDueDate:
      data.oldDueDate instanceof Date
        ? data.oldDueDate.toISOString()
        : data.oldDueDate,
    newDueDate:
      data.newDueDate instanceof Date
        ? data.newDueDate.toISOString()
        : data.newDueDate,
  });
});

subscribeToEvent<{
  taskId: string;
  userId: string;
  oldTitle: string;
  newTitle: string;
  title: string;
  type: string;
}>("task.title_changed", async (data) => {
  await createActivity(data.taskId, data.type, data.userId, null, {
    oldTitle: data.oldTitle,
    newTitle: data.newTitle,
  });
});

export default activity;
