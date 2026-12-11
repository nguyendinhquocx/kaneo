import { Hono } from "hono";
import { describeRoute, resolver, validator } from "hono-openapi";
import * as v from "valibot";
import db from "../database";
import {
  agentHiddenNotFound,
  isTaskEffectivelyAgentHidden,
} from "../task/agent-hidden-visibility";
import {
  assertCommentMutationGuard,
  phaseCardTaskGuard,
  requestActorIsAgent,
} from "../execution/phase-progress";
import { commentSchema } from "../schemas";
import { requireWorkspacePermission } from "../utils/require-workspace-permission";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import createComment from "./controllers/create-comment";
import deleteComment from "./controllers/delete-comment";
import getComments from "./controllers/get-comments";
import updateComment from "./controllers/update-comment";

const comment = new Hono<{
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
      operationId: "getTaskComments",
      tags: ["Comments"],
      description: "Get all comments for a specific task",
      responses: {
        200: {
          description: "List of comments for the task",
          content: {
            "application/json": {
              schema: resolver(v.array(commentSchema)),
            },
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
      // of a hidden card is a generic 404, not an empty list.
      if (actorIsAgent && taskHidden) throw agentHiddenNotFound();
      const comments = await getComments(
        taskId,
        {
          userId: c.get("userId"),
          apiKey: c.get("apiKey"),
        },
        { actorIsAgent, parentTaskEffectivelyHidden: taskHidden },
      );
      return c.json(comments);
    },
  )
  .post(
    "/:taskId",
    describeRoute({
      operationId: "createTaskComment",
      tags: ["Comments"],
      description: "Create a new comment on a task",
      responses: {
        200: {
          description: "Comment created successfully",
          content: {
            "application/json": { schema: resolver(commentSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ taskId: v.string() })),
    validator(
      "json",
      v.object({
        content: v.pipe(v.string(), v.minLength(1)),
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
    workspaceAccess.fromTaskId(),
    phaseCardTaskGuard("param", "taskId"),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { taskId } = c.req.valid("param");
      const { content, agentHidden, clientActionKey, mentionSessionIds } =
        c.req.valid("json");
      const userId = c.get("userId");
      const actorIsAgent = requestActorIsAgent(c);
      const newComment = await createComment(
        taskId,
        userId,
        content,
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
    "/:id",
    describeRoute({
      operationId: "updateTaskComment",
      tags: ["Comments"],
      description: "Update an existing comment (author only)",
      responses: {
        200: {
          description: "Comment updated successfully",
          content: {
            "application/json": { schema: resolver(commentSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({ content: v.pipe(v.string(), v.minLength(1)) }),
    ),
    workspaceAccess.fromComment(),
    requireWorkspacePermission({ task: ["update"] }),
    async (c, next) => {
      // SPEC-kaneo-phase-cards-full-run-server-v0-1: comment mutation guard.
      await assertCommentMutationGuard(db, {
        commentId: c.req.valid("param").id,
        actorIsAgent: requestActorIsAgent(c),
      });
      return next();
    },
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { content } = c.req.valid("json");
      const userId = c.get("userId");
      const updated = await updateComment(userId, id, content, {
        apiKey: c.get("apiKey"),
      });
      return c.json(updated);
    },
  )
  .delete(
    "/:id",
    describeRoute({
      operationId: "deleteTaskComment",
      tags: ["Comments"],
      description: "Delete a comment (author only)",
      responses: {
        200: {
          description: "Comment deleted successfully",
          content: {
            "application/json": { schema: resolver(commentSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    workspaceAccess.fromComment(),
    requireWorkspacePermission({ task: ["update"] }),
    async (c, next) => {
      await assertCommentMutationGuard(db, {
        commentId: c.req.valid("param").id,
        actorIsAgent: requestActorIsAgent(c),
      });
      return next();
    },
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const userId = c.get("userId");
      const deleted = await deleteComment(userId, id);
      return c.json(deleted);
    },
  );

export default comment;
