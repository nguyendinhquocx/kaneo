import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver, validator } from "hono-openapi";
import * as v from "valibot";
import db from "../database";
import { projectTable, taskRelationTable, taskTable } from "../database/schema";
import {
  assertRelationTargetsGuard,
  requestActorIsAgent,
} from "../execution/phase-progress";
import { requireWorkspacePermission } from "../utils/require-workspace-permission";
import { validateWorkspaceAccess } from "../utils/validate-workspace-access";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import {
  agentHiddenNotFound,
  getEffectivelyHiddenTaskIds,
  isTaskEffectivelyAgentHidden,
} from "../task/agent-hidden-visibility";
import createTaskRelation from "./controllers/create-task-relation";
import deleteTaskRelation from "./controllers/delete-task-relation";
import getTaskRelations from "./controllers/get-task-relations";
import { reorderSubtasks } from "./controllers/reorder-subtasks";

function hasTaskReadScope(
  apiKey: { permissions: Record<string, string[]> | null } | undefined,
): boolean {
  return (
    apiKey === undefined ||
    (apiKey.permissions !== null &&
      apiKey.permissions?.task?.includes("read") === true)
  );
}

// SPEC-2026-12-02-kaneo-agent-hidden-context-items: agent DTOs never carry
// the raw hidden flag; human DTOs get the effective marker state.
function stripVisibility<Task extends { agentHidden?: boolean }>(task: Task) {
  const { agentHidden: _agentHidden, ...rest } = task;
  void _agentHidden;
  return rest;
}

function withEffectiveHidden<
  Task extends { id: string; agentHidden?: boolean },
>(task: Task, hidden: Set<string>) {
  return {
    ...task,
    effectiveAgentHidden: Boolean(task.agentHidden) || hidden.has(task.id),
  };
}

const taskRelationSchema = v.object({
  id: v.string(),
  sourceTaskId: v.string(),
  targetTaskId: v.string(),
  relationType: v.string(),
  position: v.number(),
  createdAt: v.date(),
});

const taskRelation = new Hono<{
  Variables: {
    userId: string;
    workspaceId: string;
    apiKey?: {
      id: string;
      permissions: Record<string, string[]> | null;
    };
  };
}>()
  .get(
    "/:taskId",
    describeRoute({
      operationId: "getTaskRelations",
      tags: ["Task Relations"],
      description: "Get all relations for a task",
      responses: {
        200: {
          description: "Task relations with associated task data",
          content: {
            "application/json": { schema: resolver(v.any()) },
          },
        },
      },
    }),
    validator("param", v.object({ taskId: v.string() })),
    workspaceAccess.fromTaskId("taskId"),
    async (c) => {
      const { taskId } = c.req.valid("param");
      const actorIsAgent = requestActorIsAgent(c);
      // SPEC-2026-12-02-kaneo-agent-hidden-context-items: a hidden pivot
      // task is a generic 404 for agent audiences; its relations must not
      // enumerate hidden descendants either.
      if (actorIsAgent && (await isTaskEffectivelyAgentHidden(taskId))) {
        throw agentHiddenNotFound();
      }
      const relations = await getTaskRelations(taskId, c.get("workspaceId"));
      if (actorIsAgent) {
        const endpointIds = [
          ...new Set(
            relations.flatMap((relation) => [
              relation.sourceTaskId,
              relation.targetTaskId,
            ]),
          ),
        ];
        const hidden = await getEffectivelyHiddenTaskIds(endpointIds);
        const filtered = relations
          .filter(
            (relation) =>
              !hidden.has(relation.sourceTaskId) &&
              !hidden.has(relation.targetTaskId),
          )
          .map((relation) => ({
            ...relation,
            sourceTask: relation.sourceTask
              ? stripVisibility(relation.sourceTask)
              : null,
            targetTask: relation.targetTask
              ? stripVisibility(relation.targetTask)
              : null,
          }));
        return c.json(filtered);
      }
      const endpointIds = [
        ...new Set(
          relations.flatMap((relation) => [
            relation.sourceTaskId,
            relation.targetTaskId,
          ]),
        ),
      ];
      const hidden = await getEffectivelyHiddenTaskIds(endpointIds);
      return c.json(
        relations.map((relation) => ({
          ...relation,
          sourceTask: relation.sourceTask
            ? withEffectiveHidden(relation.sourceTask, hidden)
            : null,
          targetTask: relation.targetTask
            ? withEffectiveHidden(relation.targetTask, hidden)
            : null,
        })),
      );
    },
  )
  .post(
    "/",
    describeRoute({
      operationId: "createTaskRelation",
      tags: ["Task Relations"],
      description: "Create a relation between two tasks",
      responses: {
        200: {
          description: "Task relation created successfully",
          content: {
            "application/json": { schema: resolver(taskRelationSchema) },
          },
        },
      },
    }),
    validator(
      "json",
      v.object({
        sourceTaskId: v.string(),
        targetTaskId: v.string(),
        relationType: v.picklist(["subtask", "blocks", "related"]),
        // Required for subtask edges: parent card content CAS.
        expectedParentContentRevision: v.optional(
          v.pipe(v.number(), v.integer(), v.minValue(1)),
        ),
      }),
    ),
    async (c, next) => {
      const userId = c.get("userId");
      if (!userId) {
        throw new HTTPException(401, { message: "Unauthorized" });
      }
      const { sourceTaskId } = c.req.valid("json");
      const [task] = await db
        .select({ workspaceId: projectTable.workspaceId })
        .from(taskTable)
        .innerJoin(projectTable, eq(taskTable.projectId, projectTable.id))
        .where(eq(taskTable.id, sourceTaskId))
        .limit(1);
      if (!task) {
        throw new HTTPException(404, { message: "Source task not found" });
      }
      await validateWorkspaceAccess(
        userId,
        task.workspaceId,
        c.get("apiKey")?.id,
      );
      if (!hasTaskReadScope(c.get("apiKey"))) {
        throw new HTTPException(403, {
          message: "Insufficient API key scope",
        });
      }
      c.set("workspaceId", task.workspaceId);
      // SPEC-kaneo-phase-cards-full-run-server-v0-1: relation forge guard.
      await assertRelationTargetsGuard(db, {
        sourceTaskId: c.req.valid("json").sourceTaskId,
        targetTaskId: c.req.valid("json").targetTaskId,
        actorIsAgent: requestActorIsAgent(c),
      });
      return next();
    },
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const userId = c.get("userId");
      const { sourceTaskId, targetTaskId, relationType, expectedParentContentRevision } =
        c.req.valid("json");
      const relation = await createTaskRelation({
        sourceTaskId,
        targetTaskId,
        relationType,
        userId,
        workspaceId: c.get("workspaceId"),
        expectedParentContentRevision,
      });
      return c.json(relation);
    },
  )
  .put(
    "/subtasks/:taskId/order",
    describeRoute({
      operationId: "reorderTaskSubtasks",
      tags: ["Task Relations"],
      description:
        "Persist subtask order and synchronize the sibling card order within each status lane",
      responses: {
        200: {
          description: "Ordered subtask relations",
          content: { "application/json": { schema: resolver(v.any()) } },
        },
      },
    }),
    validator("param", v.object({ taskId: v.string() })),
    validator(
      "json",
      v.object({
        orderedTargetTaskIds: v.array(v.string()),
        expectedParentContentRevision: v.pipe(
          v.number(),
          v.integer(),
          v.minValue(1),
        ),
      }),
    ),
    workspaceAccess.fromTaskId("taskId"),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { taskId } = c.req.valid("param");
      const { orderedTargetTaskIds, expectedParentContentRevision } =
        c.req.valid("json");
      const actorIsAgent = requestActorIsAgent(c);

      for (const targetTaskId of orderedTargetTaskIds) {
        await assertRelationTargetsGuard(db, {
          sourceTaskId: taskId,
          targetTaskId,
          actorIsAgent,
        });
      }

      const relations = await reorderSubtasks({
        parentTaskId: taskId,
        orderedTargetTaskIds,
        workspaceId: c.get("workspaceId"),
        expectedParentContentRevision,
      });
      return c.json(relations);
    },
  )
  .delete(
    "/:id",
    describeRoute({
      operationId: "deleteTaskRelation",
      tags: ["Task Relations"],
      description: "Delete a task relation",
      responses: {
        200: {
          description: "Task relation deleted successfully",
          content: {
            "application/json": { schema: resolver(taskRelationSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "query",
      v.optional(
        v.object({
          // Required when deleting a subtask edge: parent card content CAS.
          expectedParentContentRevision: v.optional(
            v.pipe(v.string(), v.transform(Number)),
          ),
        }),
      ),
    ),
    async (c, next) => {
      const userId = c.get("userId");
      if (!userId) {
        throw new HTTPException(401, { message: "Unauthorized" });
      }
      const { id } = c.req.valid("param");
      const [rel] = await db
        .select({
          sourceTaskId: taskRelationTable.sourceTaskId,
          targetTaskId: taskRelationTable.targetTaskId,
        })
        .from(taskRelationTable)
        .where(eq(taskRelationTable.id, id))
        .limit(1);
      if (!rel) {
        throw new HTTPException(404, { message: "Task relation not found" });
      }
      const [task] = await db
        .select({ workspaceId: projectTable.workspaceId })
        .from(taskTable)
        .innerJoin(projectTable, eq(taskTable.projectId, projectTable.id))
        .where(eq(taskTable.id, rel.sourceTaskId))
        .limit(1);
      if (!task) {
        throw new HTTPException(404, { message: "Task not found" });
      }
      await validateWorkspaceAccess(
        userId,
        task.workspaceId,
        c.get("apiKey")?.id,
      );
      if (!hasTaskReadScope(c.get("apiKey"))) {
        throw new HTTPException(403, {
          message: "Insufficient API key scope",
        });
      }
      c.set("workspaceId", task.workspaceId);
      // SPEC-kaneo-phase-cards-full-run-server-v0-1: relation delete guard —
      // deny when the relation touches a phase child or, for agent callers,
      // a FULL run task.
      await assertRelationTargetsGuard(db, {
        sourceTaskId: rel?.sourceTaskId,
        targetTaskId: rel?.targetTaskId,
        actorIsAgent: requestActorIsAgent(c),
      });
      return next();
    },
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const userId = c.get("userId");
      const { id } = c.req.valid("param");
      const query = c.req.valid("query");
      const relation = await deleteTaskRelation(
        id,
        userId,
        query?.expectedParentContentRevision,
        requestActorIsAgent(c),
      );
      return c.json(relation);
    },
  );

export default taskRelation;
