import { eq } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver, validator } from "hono-openapi";
import * as v from "valibot";
import db from "../database";
import {
  assetTable,
  projectTable,
  taskTable,
  workspaceTable,
} from "../database/schema";
import { publishEvent } from "../events";
import {
  assertBulkTaskIdsGuard,
  assertProjectTaskCreationGuard,
  getPhaseCardContext,
  phaseCardTaskGuard,
  requestActorIsAgent,
} from "../execution/phase-progress";
import { taskSchema } from "../schemas";
import { hasShareUploadCleanupMarker } from "../share/resolve-share-link";
import {
  assertTaskImageKeyMatchesContext,
  createTaskImageUploadUrl,
  isImageContentType,
  validateTaskAssetUploadInput,
} from "../storage/s3";
import { normalizeApiServerUrl } from "../utils/openapi-spec";
import {
  assertUserWorkspacePermission,
  hasWorkspacePermission,
  requireWorkspacePermission,
} from "../utils/require-workspace-permission";
import { validateWorkspaceAccess } from "../utils/validate-workspace-access";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import {
  agentHiddenNotFound,
  getEffectivelyHiddenTaskIdsInProject,
  isTaskEffectivelyAgentHidden,
} from "./agent-hidden-visibility";
import bulkUpdateTasks from "./controllers/bulk-update-tasks";
import createOwnerSubtask from "./controllers/create-owner-subtask";
import createTask from "./controllers/create-task";
import deleteTask from "./controllers/delete-task";
import exportTasks from "./controllers/export-tasks";
import getTask from "./controllers/get-task";
import getTasks from "./controllers/get-tasks";
import importTasks from "./controllers/import-tasks";
import moveTask from "./controllers/move-task";
import reorderProjectTasks, {
  type ReorderLaneSnapshot,
  type ReorderTaskDelta,
} from "./controllers/reorder-project-tasks";
import updateTask from "./controllers/update-task";
import updateTaskAssignee from "./controllers/update-task-assignee";
import updateTaskDescription from "./controllers/update-task-description";
import updateTaskDueDate from "./controllers/update-task-due-date";
import updateTaskPriority from "./controllers/update-task-priority";
import updateTaskStatus from "./controllers/update-task-status";
import updateTaskTitle from "./controllers/update-task-title";
import updateWorkMarkers from "./controllers/update-work-markers";
import { lockBindingProjectScope } from "./lock-binding-project-scope";
import { parseTaskDateInput, VALID_PRIORITIES } from "./validate-task-fields";
import { normalizeWorkMarkerCounts } from "./work-marker-counts";

const workMarkerCountSchema = v.pipe(
  v.number(),
  v.integer("Marker count must be an integer"),
  v.minValue(0, "Marker count must be between 0 and 99"),
  v.maxValue(99, "Marker count must be between 0 and 99"),
);

const workMarkerCountsSchema = v.strictObject({
  redCross: workMarkerCountSchema,
  boxedRedCross: workMarkerCountSchema,
  redCircle: workMarkerCountSchema,
  greenCheck: workMarkerCountSchema,
});

// SPEC-2026-11-10-kaneo-card-agent-collaboration T2: every task-field write
// carries the contentRevision the client last read. Stale writes fail with
// 409 + current revision instead of last-write-wins.
const contentRevisionField = v.pipe(
  v.number(),
  v.integer("expectedContentRevision must be an integer"),
  v.minValue(1, "expectedContentRevision must be a positive integer"),
);

export { contentRevisionField };

// Reorder stores both values in PostgreSQL `integer` columns. Reject values
// outside that storage domain as malformed instead of surfacing a DB 500.
const reorderPositionField = v.pipe(
  v.number(),
  v.integer("position must be an integer"),
  v.minValue(
    -2_147_483_648,
    "position is outside the PostgreSQL integer range",
  ),
  v.maxValue(2_147_483_647, "position is outside the PostgreSQL integer range"),
);
const reorderContentRevisionField = v.pipe(
  contentRevisionField,
  v.maxValue(
    2_147_483_647,
    "expectedContentRevision is outside the PostgreSQL integer range",
  ),
);

const task = new Hono<{
  Variables: {
    userId: string;
    workspaceId: string;
    apiKey?: { id: string };
  };
}>()
  .get(
    "/tasks/:projectId",
    describeRoute({
      operationId: "listTasks",
      tags: ["Tasks"],
      description: "Get all tasks for a specific project",
      responses: {
        200: {
          description: "Project with tasks organized by columns",
          content: {
            "application/json": { schema: resolver(v.any()) },
          },
        },
      },
    }),
    validator("param", v.object({ projectId: v.string() })),
    validator(
      "query",
      v.optional(
        v.object({
          status: v.optional(v.string()),
          priority: v.optional(v.string()),
          assigneeId: v.optional(v.string()),
          page: v.optional(v.pipe(v.string(), v.transform(Number))),
          limit: v.optional(v.pipe(v.string(), v.transform(Number))),
          sortBy: v.optional(
            v.picklist([
              "createdAt",
              "priority",
              "dueDate",
              "position",
              "title",
              "number",
            ]),
          ),
          sortOrder: v.optional(v.picklist(["asc", "desc"])),
          dueBefore: v.optional(v.string()),
          dueAfter: v.optional(v.string()),
          // SPEC-2026-12-04 T5: opt-in per-card agent assignment projection
          // (title/host/online). Honored for workspace humans only.
          includeAgentAssignments: v.optional(v.picklist(["true", "false"])),
        }),
      ),
    ),
    workspaceAccess.fromProject("projectId"),
    async (c) => {
      const { projectId } = c.req.valid("param");
      const filters = c.req.valid("query") || {};

      // SPEC-2026-12-02-kaneo-agent-hidden-context-items: agent audiences
      // (any API-key caller) never see hidden branches, their previews, or
      // the raw flag — exclusion happens inside the query so counts and
      // pagination cannot leak hidden rows either. Workspace humans keep
      // full rows plus the effective marker state.
      const hidden = await getEffectivelyHiddenTaskIdsInProject(projectId);
      const excludeIds =
        hidden.size > 0 && requestActorIsAgent(c) ? [...hidden] : [];
      // SPEC-2026-12-04 T5: the agent assignment projection is only for
      // human callers with task:read. Preserve this endpoint's existing
      // membership-only task-list behavior, but do not add agent title/host
      // for a member whose role lacks the explicit read permission.
      const includeAgentAssignmentsRequested =
        !requestActorIsAgent(c) && filters.includeAgentAssignments === "true";
      const includeAgentAssignments =
        includeAgentAssignmentsRequested &&
        (await hasWorkspacePermission(c, { task: ["read"] }));
      const { includeAgentAssignments: _flag, ...humanFilters } = filters;
      void _flag;
      const tasks = await getTasks(projectId, {
        ...humanFilters,
        excludeTaskIds: excludeIds,
        includeAgentAssignments,
      });

      if (!requestActorIsAgent(c)) return c.json(tasks);

      const stripTask = <
        T extends {
          agentHidden?: boolean;
          effectiveAgentHidden?: boolean;
          agentAssignment?: unknown;
        },
      >(
        task: T,
      ) => {
        const {
          agentHidden: _agentHidden,
          effectiveAgentHidden: _effectiveAgentHidden,
          agentAssignment: _agentAssignment,
          ...rest
        } = task;
        void _agentHidden;
        void _effectiveAgentHidden;
        void _agentAssignment;
        return rest;
      };
      const data = tasks.data;
      const agentProjection = {
        ...tasks,
        data: {
          ...data,
          columns: data.columns.map((column) => ({
            ...column,
            tasks: column.tasks.map(stripTask),
          })),
          archivedTasks: data.archivedTasks.map(stripTask),
          plannedTasks: data.plannedTasks.map(stripTask),
        },
      } as typeof tasks;
      return c.json(agentProjection);
    },
  )
  .post(
    "/:id/subtasks",
    describeRoute({
      operationId: "createOwnerSubtask",
      tags: ["Tasks"],
      description:
        "Create a subtask under a parent task atomically (task + relation in one transaction, optional agentHidden flag)",
      responses: {
        200: {
          description: "Subtask created (or replayed by clientActionKey)",
          content: {
            "application/json": { schema: resolver(v.any()) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({
        title: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
        agentHidden: v.optional(v.boolean()),
        expectedParentContentRevision: contentRevisionField,
        clientActionKey: v.optional(
          v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
        ),
      }),
    ),
    workspaceAccess.fromTaskId("id"),
    phaseCardTaskGuard("param", "id"),
    requireWorkspacePermission({ task: ["create"] }),
    requireWorkspacePermission({ task: ["update"] }),
    async (c, next) => {
      const actorIsAgent = requestActorIsAgent(c);
      if (!actorIsAgent) return next();
      const { id } = c.req.valid("param");
      const [parent] = await db
        .select({ projectId: taskTable.projectId })
        .from(taskTable)
        .where(eq(taskTable.id, id))
        .limit(1);
      if (!parent) throw new HTTPException(404, { message: "Task not found" });
      await assertProjectTaskCreationGuard(db, {
        projectId: parent.projectId,
        actorIsAgent: true,
      });
      return next();
    },
    async (c) => {
      const { id } = c.req.valid("param");
      const body = c.req.valid("json");
      const userId = c.get("userId");
      if (!userId) {
        throw new HTTPException(401, { message: "Unauthorized" });
      }
      // SPEC-2026-12-02-kaneo-agent-hidden-context-items: only an
      // authenticated workspace-human writer may set agentHidden; API-key
      // callers (agents) always create shared children and cannot hold a
      // receipt key (idempotency is a web-composer contract).
      const actorIsAgent = requestActorIsAgent(c);
      const result = await createOwnerSubtask({
        parentTaskId: id,
        workspaceId: c.get("workspaceId"),
        userId,
        title: body.title,
        agentHidden: actorIsAgent ? false : body.agentHidden,
        expectedParentContentRevision: body.expectedParentContentRevision,
        clientActionKey: actorIsAgent
          ? undefined
          : body.clientActionKey?.trim() || undefined,
      });
      if (!actorIsAgent) return c.json(result);
      const {
        agentHidden: _agentHidden,
        effectiveAgentHidden: _effectiveAgentHidden,
        ...agentTask
      } = result.task;
      void _agentHidden;
      void _effectiveAgentHidden;
      return c.json({ ...result, task: agentTask });
    },
  )
  .patch(
    "/bulk",
    describeRoute({
      operationId: "bulkUpdateTasks",
      tags: ["Tasks"],
      description: "Perform bulk operations on multiple tasks",
      responses: {
        200: {
          description: "Bulk operation completed successfully",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  success: v.boolean(),
                  updatedCount: v.number(),
                }),
              ),
            },
          },
        },
      },
    }),
    validator(
      "json",
      v.object({
        taskIds: v.pipe(v.array(v.string()), v.minLength(1)),
        operation: v.picklist([
          "updateStatus",
          "updatePriority",
          "updateAssignee",
          "delete",
          "addLabel",
          "removeLabel",
          "updateDueDate",
        ] as const),
        value: v.optional(v.nullable(v.string())),
        expectedContentRevisions: v.optional(
          v.record(v.string(), contentRevisionField),
        ),
      }),
    ),
    workspaceAccess.fromTaskIds(),
    async (c, next) => {
      const { operation } = c.req.valid("json");
      const requiredPermission =
        operation === "delete"
          ? { task: ["delete"] }
          : operation === "updateAssignee"
            ? { task: ["assign"] }
            : { task: ["update"] };
      return requireWorkspacePermission(requiredPermission)(c, next);
    },
    async (c) => {
      const { taskIds, operation, value, expectedContentRevisions } =
        c.req.valid("json");
      // SPEC-kaneo-phase-cards-full-run-server-v0-1: bulk write guard.
      await assertBulkTaskIdsGuard(db, {
        taskIds,
        actorIsAgent: requestActorIsAgent(c),
      });
      const userId = c.get("userId");

      if (!userId) {
        throw new HTTPException(401, { message: "Unauthorized" });
      }

      if (
        operation !== "delete" &&
        operation !== "updateDueDate" &&
        value === undefined
      ) {
        throw new HTTPException(400, {
          message: "Value is required for this operation",
        });
      }

      const result = await bulkUpdateTasks({
        taskIds,
        operation,
        value,
        userId,
        expectedContentRevisions,
      });

      return c.json(result);
    },
  )
  .post(
    "/:projectId",
    describeRoute({
      operationId: "createTask",
      tags: ["Tasks"],
      description: "Create a new task in a project",
      responses: {
        200: {
          description: "Task created successfully",
          content: {
            "application/json": { schema: resolver(taskSchema) },
          },
        },
      },
    }),
    validator(
      "json",
      v.object({
        title: v.string(),
        description: v.string(),
        startDate: v.optional(v.string()),
        dueDate: v.optional(v.string()),
        priority: v.optional(v.picklist(VALID_PRIORITIES)),
        status: v.optional(v.string()),
        userId: v.optional(v.string()),
      }),
    ),
    workspaceAccess.fromProject("projectId"),
    requireWorkspacePermission({ task: ["create"] }),
    async (c, next) => {
      // SPEC-kaneo-phase-cards-full-run-server-v0-1: agent create_task is
      // denied while a FULL graph is active in this project.
      await assertProjectTaskCreationGuard(db, {
        projectId: c.req.param("projectId"),
        actorIsAgent: requestActorIsAgent(c),
      });
      return next();
    },
    async (c) => {
      const { projectId } = c.req.param();
      const {
        title,
        description,
        startDate,
        dueDate,
        priority,
        status,
        userId,
      } = c.req.valid("json");

      const task = await createTask({
        projectId,
        workspaceId: c.get("workspaceId"),
        currentUserId: c.get("userId"),
        userId: userId,
        title,
        description,
        startDate: startDate ? new Date(startDate) : undefined,
        dueDate: dueDate ? new Date(dueDate) : undefined,
        priority: priority ?? "",
        status: status ?? "",
      });

      return c.json(task);
    },
  )
  .get(
    "/:id",
    describeRoute({
      operationId: "getTask",
      tags: ["Tasks"],
      description: "Get a specific task by ID",
      responses: {
        200: {
          description: "Task details",
          content: {
            "application/json": { schema: resolver(taskSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    workspaceAccess.fromTask(),
    async (c) => {
      const { id } = c.req.valid("param");

      const task = await getTask(id);

      // SPEC-2026-12-02-kaneo-agent-hidden-context-items: an effectively
      // hidden task is a generic 404 for agent audiences; humans get the
      // marker state instead.
      if (requestActorIsAgent(c)) {
        if (task.agentHidden || (await isTaskEffectivelyAgentHidden(id))) {
          throw agentHiddenNotFound();
        }
        const { agentHidden: _agentHidden, ...rest } = task;
        void _agentHidden;
        return c.json(rest);
      }
      return c.json({
        ...task,
        effectiveAgentHidden:
          task.agentHidden || (await isTaskEffectivelyAgentHidden(id)),
      });
    },
  )
  .put(
    "/move/:id",
    describeRoute({
      operationId: "moveTask",
      tags: ["Tasks"],
      description: "Move a task to another project",
      responses: {
        200: {
          description: "Task moved successfully",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  task: taskSchema,
                  sourceProjectId: v.string(),
                  destinationProjectId: v.string(),
                }),
              ),
            },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({
        destinationProjectId: v.string(),
        destinationStatus: v.optional(v.string()),
        expectedContentRevision: contentRevisionField,
      }),
    ),
    workspaceAccess.fromTask(),
    phaseCardTaskGuard("param", "id"),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const {
        destinationProjectId,
        destinationStatus,
        expectedContentRevision,
      } = c.req.valid("json");
      const currentUserId = c.get("userId");

      const result = await moveTask({
        taskId: id,
        destinationProjectId,
        destinationStatus,
        currentUserId,
        expectedContentRevision,
      });

      return c.json(result);
    },
  )
  .put(
    "/reorder/:projectId",
    describeRoute({
      operationId: "reorderProjectTasks",
      tags: ["Tasks"],
      description:
        "Batch lane reorder: persist status/position deltas for many tasks in one transaction",
      responses: {
        200: {
          description: "Reordered tasks",
          content: {
            "application/json": {
              schema: resolver(
                v.object({
                  updated: v.array(
                    v.object({
                      id: v.string(),
                      status: v.string(),
                      position: v.number(),
                      contentRevision: v.number(),
                    }),
                  ),
                }),
              ),
            },
          },
        },
      },
    }),
    validator("param", v.object({ projectId: v.string() })),
    validator(
      "json",
      v.object({
        snapshot: v.pipe(
          v.array(
            v.object({
              slug: v.string(),
              isFinal: v.boolean(),
              cards: v.pipe(
                v.array(
                  v.object({
                    id: v.string(),
                    position: v.nullable(reorderPositionField),
                    expectedContentRevision: reorderContentRevisionField,
                  }),
                ),
                v.maxLength(5000),
              ),
            }),
          ),
          v.maxLength(8),
        ),
        tasks: v.pipe(
          v.array(
            v.object({
              id: v.string(),
              status: v.string(),
              position: reorderPositionField,
              expectedContentRevision: reorderContentRevisionField,
              expectedSourceStatus: v.pipe(v.string(), v.minLength(1)),
            }),
          ),
          v.maxLength(5000),
        ),
      }),
    ),
    workspaceAccess.fromProject("projectId"),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { projectId } = c.req.valid("param");
      const { snapshot, tasks } = c.req.valid("json");
      const currentUserId = c.get("userId");

      const result = await reorderProjectTasks(
        projectId,
        snapshot as ReorderLaneSnapshot[],
        tasks as ReorderTaskDelta[],
        currentUserId,
      );

      return c.json(result);
    },
  )
  .put(
    "/:id",
    describeRoute({
      operationId: "updateTask",
      tags: ["Tasks"],
      description: "Update all fields of a task",
      responses: {
        200: {
          description: "Task updated successfully",
          content: {
            "application/json": { schema: resolver(taskSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({
        title: v.string(),
        description: v.string(),
        startDate: v.optional(v.string()),
        dueDate: v.optional(v.string()),
        priority: v.picklist(VALID_PRIORITIES),
        status: v.string(),
        projectId: v.string(),
        position: v.number(),
        userId: v.optional(v.string()),
        expectedContentRevision: contentRevisionField,
      }),
    ),
    workspaceAccess.fromTask(),
    phaseCardTaskGuard("param", "id"),
    async (c, next) => {
      const body = c.req.valid("json");
      const requiredPermission =
        body.userId !== undefined ? { task: ["assign"] } : { task: ["update"] };
      return requireWorkspacePermission(requiredPermission)(c, next);
    },
    async (c) => {
      const { id } = c.req.valid("param");
      const {
        title,
        description,
        startDate,
        dueDate,
        priority,
        status,
        projectId,
        position,
        userId,
        expectedContentRevision,
      } = c.req.valid("json");

      const currentUserId = c.get("userId");

      const task = await updateTask(
        id,
        title,
        status,
        startDate ? parseTaskDateInput("startDate", startDate) : undefined,
        dueDate ? parseTaskDateInput("dueDate", dueDate) : undefined,
        projectId,
        c.get("workspaceId"),
        description,
        priority,
        position,
        expectedContentRevision,
        userId,
        currentUserId,
      );

      return c.json(task);
    },
  )
  .get(
    "/export/:projectId",
    describeRoute({
      operationId: "exportTasks",
      tags: ["Tasks"],
      description: "Export all tasks from a project",
      responses: {
        200: {
          description: "Exported tasks data",
          content: {
            "application/json": { schema: resolver(v.any()) },
          },
        },
      },
    }),
    validator("param", v.object({ projectId: v.string() })),
    workspaceAccess.fromProject("projectId"),
    async (c) => {
      const { projectId } = c.req.valid("param");

      const exportData = await exportTasks(projectId);

      return c.json(exportData);
    },
  )
  .post(
    "/import/:projectId",
    describeRoute({
      operationId: "importTasks",
      tags: ["Tasks"],
      description: "Import multiple tasks into a project",
      responses: {
        200: {
          description: "Tasks imported successfully",
          content: {
            "application/json": { schema: resolver(v.any()) },
          },
        },
      },
    }),
    validator("param", v.object({ projectId: v.string() })),
    validator(
      "json",
      v.object({
        tasks: v.array(
          v.object({
            title: v.string(),
            description: v.optional(v.string()),
            status: v.string(),
            priority: v.optional(v.string()),
            startDate: v.optional(v.nullable(v.string())),
            dueDate: v.optional(v.nullable(v.string())),
            userId: v.optional(v.nullable(v.string())),
          }),
        ),
      }),
    ),
    workspaceAccess.fromProject("projectId"),
    requireWorkspacePermission({ task: ["create"] }),
    async (c, next) => {
      // SPEC-kaneo-phase-cards-full-run-server-v0-1: agent import is denied
      // while a FULL graph is active in this project.
      await assertProjectTaskCreationGuard(db, {
        projectId: c.req.valid("param").projectId,
        actorIsAgent: requestActorIsAgent(c),
      });
      return next();
    },
    async (c) => {
      const { projectId } = c.req.valid("param");
      const { tasks } = c.req.valid("json");
      const currentUserId = c.get("userId");

      const result = await importTasks(projectId, tasks, currentUserId);

      return c.json(result);
    },
  )
  .delete(
    "/:id",
    describeRoute({
      operationId: "deleteTask",
      tags: ["Tasks"],
      description: "Delete a task by ID",
      responses: {
        200: {
          description: "Task deleted successfully",
          content: {
            "application/json": { schema: resolver(taskSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    workspaceAccess.fromTask(),
    phaseCardTaskGuard("param", "id"),
    requireWorkspacePermission({ task: ["delete"] }),
    async (c) => {
      const { id } = c.req.valid("param");

      const currentUserId = c.get("userId");
      const task = await deleteTask(
        id,
        currentUserId,
        requestActorIsAgent(c),
        c.get("apiKey")?.id,
      );

      // SPEC-2026-12-02-kaneo-agent-hidden-context-items: agent DTOs never
      // carry the raw hidden flag.
      if (requestActorIsAgent(c)) {
        const { agentHidden: _agentHidden, ...rest } = task;
        void _agentHidden;
        return c.json(rest);
      }
      return c.json(task);
    },
  )
  .put(
    "/status/:id",
    describeRoute({
      operationId: "updateTaskStatus",
      tags: ["Tasks"],
      description: "Update only the status of a task",
      responses: {
        200: {
          description: "Task status updated successfully",
          content: {
            "application/json": { schema: resolver(taskSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({
        status: v.string(),
        expectedContentRevision: contentRevisionField,
      }),
    ),
    workspaceAccess.fromTask(),
    phaseCardTaskGuard("param", "id"),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { status, expectedContentRevision } = c.req.valid("json");
      const currentUserId = c.get("userId");

      const task = await updateTaskStatus({
        id,
        status,
        currentUserId,
        expectedContentRevision,
      });

      return c.json(task);
    },
  )
  .put(
    "/priority/:id",
    describeRoute({
      operationId: "updateTaskPriority",
      tags: ["Tasks"],
      description: "Update only the priority of a task",
      responses: {
        200: {
          description: "Task priority updated successfully",
          content: {
            "application/json": { schema: resolver(taskSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({
        priority: v.picklist(VALID_PRIORITIES),
        expectedContentRevision: contentRevisionField,
      }),
    ),
    workspaceAccess.fromTask(),
    phaseCardTaskGuard("param", "id"),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { priority, expectedContentRevision } = c.req.valid("json");
      const currentUserId = c.get("userId");

      const task = await updateTaskPriority({
        id,
        priority,
        currentUserId,
        expectedContentRevision,
      });

      return c.json(task);
    },
  )
  .put(
    "/work-markers/:id",
    describeRoute({
      operationId: "updateWorkMarkers",
      tags: ["Tasks"],
      description:
        "Replace the full work marker count map of a task (visual cues only)",
      responses: {
        200: {
          description: "Work marker counts updated successfully",
          content: {
            "application/json": { schema: resolver(taskSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({
        workMarkerCounts: workMarkerCountsSchema,
        expectedContentRevision: contentRevisionField,
      }),
    ),
    workspaceAccess.fromTask(),
    phaseCardTaskGuard("param", "id"),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { workMarkerCounts, expectedContentRevision } = c.req.valid("json");

      const task = await updateWorkMarkers({
        id,
        workMarkerCounts,
        expectedContentRevision,
      });

      return c.json({
        ...task,
        workMarkerCounts: normalizeWorkMarkerCounts(task.workMarkerCounts),
      });
    },
  )
  .put(
    "/assignee/:id",
    describeRoute({
      operationId: "updateTaskAssignee",
      tags: ["Tasks"],
      description: "Assign or unassign a task to a user",
      responses: {
        200: {
          description: "Task assignee updated successfully",
          content: {
            "application/json": { schema: resolver(taskSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({
        userId: v.nullable(v.string()),
        expectedContentRevision: contentRevisionField,
      }),
    ),
    workspaceAccess.fromTask(),
    phaseCardTaskGuard("param", "id"),
    requireWorkspacePermission({ task: ["assign"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { userId, expectedContentRevision } = c.req.valid("json");
      const currentUserId = c.get("userId");

      const task = await updateTaskAssignee({
        id,
        userId,
        currentUserId,
        expectedContentRevision,
      });

      return c.json(task);
    },
  )
  .put(
    "/due-date/:id",
    describeRoute({
      operationId: "updateTaskDueDate",
      tags: ["Tasks"],
      description: "Update only the due date of a task",
      responses: {
        200: {
          description: "Task due date updated successfully",
          content: {
            "application/json": { schema: resolver(taskSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({
        dueDate: v.optional(v.string()),
        expectedContentRevision: contentRevisionField,
      }),
    ),
    workspaceAccess.fromTask(),
    phaseCardTaskGuard("param", "id"),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { dueDate = null, expectedContentRevision } = c.req.valid("json");
      const currentUserId = c.get("userId");

      const task = await updateTaskDueDate({
        id,
        dueDate: dueDate ? new Date(dueDate) : null,
        currentUserId,
        expectedContentRevision,
      });

      return c.json(task);
    },
  )

  .put(
    "/title/:id",
    describeRoute({
      operationId: "updateTaskTitle",
      tags: ["Tasks"],
      description: "Update only the title of a task",
      responses: {
        200: {
          description: "Task title updated successfully",
          content: {
            "application/json": { schema: resolver(taskSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({
        title: v.string(),
        expectedContentRevision: contentRevisionField,
      }),
    ),
    workspaceAccess.fromTask(),
    phaseCardTaskGuard("param", "id"),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { title, expectedContentRevision } = c.req.valid("json");
      const currentUserId = c.get("userId");

      const task = await updateTaskTitle({
        id,
        title,
        currentUserId,
        expectedContentRevision,
      });

      return c.json(task);
    },
  )

  .put(
    "/image-upload/:id",
    describeRoute({
      operationId: "createTaskImageUpload",
      tags: ["Tasks"],
      description:
        "Create a presigned image upload URL for a task description or comment",
      responses: {
        200: {
          description: "Image upload URL created successfully",
          content: {
            "application/json": { schema: resolver(v.any()) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({
        filename: v.string(),
        contentType: v.string(),
        size: v.number(),
        surface: v.picklist(["description", "comment"] as const),
      }),
    ),
    workspaceAccess.fromTask(),
    phaseCardTaskGuard("param", "id"),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { filename, contentType, size, surface } = c.req.valid("json");

      try {
        validateTaskAssetUploadInput(contentType, size);
      } catch (error) {
        throw new HTTPException(400, {
          message:
            error instanceof Error
              ? error.message
              : "Invalid image upload request",
        });
      }

      const [taskContext] = await db
        .select({
          taskId: taskTable.id,
          projectId: taskTable.projectId,
          workspaceId: workspaceTable.id,
        })
        .from(taskTable)
        .innerJoin(projectTable, eq(taskTable.projectId, projectTable.id))
        .innerJoin(
          workspaceTable,
          eq(projectTable.workspaceId, workspaceTable.id),
        )
        .where(eq(taskTable.id, id))
        .limit(1);

      if (!taskContext) {
        throw new HTTPException(404, { message: "Task not found" });
      }

      try {
        const upload = await createTaskImageUploadUrl({
          workspaceId: taskContext.workspaceId,
          projectId: taskContext.projectId,
          taskId: taskContext.taskId,
          surface,
          filename,
          contentType,
        });

        return c.json(upload);
      } catch (error) {
        throw new HTTPException(503, {
          message:
            error instanceof Error
              ? error.message
              : "Image uploads are not configured",
        });
      }
    },
  )
  .post(
    "/image-upload/:id/finalize",
    describeRoute({
      operationId: "finalizeTaskImageUpload",
      tags: ["Tasks"],
      description:
        "Finalize an uploaded task image and create a private asset record",
      responses: {
        200: {
          description: "Image upload finalized successfully",
          content: {
            "application/json": { schema: resolver(v.any()) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({
        key: v.string(),
        filename: v.string(),
        contentType: v.string(),
        size: v.number(),
        surface: v.picklist(["description", "comment"] as const),
      }),
    ),
    workspaceAccess.fromTask(),
    phaseCardTaskGuard("param", "id"),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { key, filename, contentType, size, surface } = c.req.valid("json");
      const userId = c.get("userId");

      try {
        validateTaskAssetUploadInput(contentType, size);
      } catch (error) {
        throw new HTTPException(400, {
          message:
            error instanceof Error
              ? error.message
              : "Invalid image upload request",
        });
      }

      const [taskContext] = await db
        .select({
          taskId: taskTable.id,
          projectId: taskTable.projectId,
          workspaceId: workspaceTable.id,
        })
        .from(taskTable)
        .innerJoin(projectTable, eq(taskTable.projectId, projectTable.id))
        .innerJoin(
          workspaceTable,
          eq(projectTable.workspaceId, workspaceTable.id),
        )
        .where(eq(taskTable.id, id))
        .limit(1);

      if (!taskContext) {
        throw new HTTPException(404, { message: "Task not found" });
      }

      const normalizedKey = key.trim();
      if (
        !assertTaskImageKeyMatchesContext(normalizedKey, {
          workspaceId: taskContext.workspaceId,
          projectId: taskContext.projectId,
          taskId: taskContext.taskId,
          surface,
        })
      ) {
        throw new HTTPException(400, {
          message: "Image upload key does not match the task context.",
        });
      }

      const asset = await db.transaction(async (tx) => {
        await lockBindingProjectScope(tx, [taskContext.projectId]);
        const [lockedTask] = await tx
          .select({ id: taskTable.id, projectId: taskTable.projectId })
          .from(taskTable)
          .where(eq(taskTable.id, taskContext.taskId))
          .for("update")
          .limit(1);
        if (!lockedTask || lockedTask.projectId !== taskContext.projectId) {
          throw new HTTPException(404, { message: "Task not found" });
        }
        const [project] = await tx
          .select({ workspaceId: projectTable.workspaceId })
          .from(projectTable)
          .where(eq(projectTable.id, lockedTask.projectId))
          .limit(1);
        if (!project)
          throw new HTTPException(404, { message: "Task not found" });
        await validateWorkspaceAccess(
          userId,
          project.workspaceId,
          c.get("apiKey")?.id,
          tx,
          { task: ["update"] },
        );
        await assertUserWorkspacePermission(
          userId,
          project.workspaceId,
          { task: ["update"] },
          tx,
        );
        const phaseContext = await getPhaseCardContext(tx, lockedTask.id);
        if (phaseContext.isPhaseChild) {
          throw new HTTPException(409, {
            message: "phase_card_guard: target task is a phase child card",
          });
        }
        if (phaseContext.isFullRun && requestActorIsAgent(c)) {
          throw new HTTPException(409, {
            message:
              "use_phase_progress: agent principals must not generically mutate a FULL run task",
          });
        }
        if (
          !assertTaskImageKeyMatchesContext(normalizedKey, {
            workspaceId: project.workspaceId,
            projectId: lockedTask.projectId,
            taskId: lockedTask.id,
            surface,
          })
        ) {
          throw new HTTPException(400, {
            message: "Image upload key does not match the task context.",
          });
        }
        if (await hasShareUploadCleanupMarker(tx, normalizedKey)) {
          throw new HTTPException(409, {
            message: "Upload key is no longer available.",
          });
        }

        const [existingAsset] = await tx
          .select({ id: assetTable.id })
          .from(assetTable)
          .where(eq(assetTable.objectKey, normalizedKey))
          .for("update")
          .limit(1);
        const values = {
          workspaceId: project.workspaceId,
          projectId: lockedTask.projectId,
          taskId: lockedTask.id,
          filename,
          mimeType: contentType,
          size,
          kind: isImageContentType(contentType) ? "image" : "attachment",
          surface,
          createdBy: userId || null,
        };
        const [row] = existingAsset
          ? await tx
              .update(assetTable)
              .set(values)
              .where(eq(assetTable.id, existingAsset.id))
              .returning({ id: assetTable.id })
          : await tx
              .insert(assetTable)
              .values({ ...values, objectKey: normalizedKey })
              .returning({ id: assetTable.id });
        return row;
      });

      if (!asset) {
        throw new HTTPException(500, {
          message: "Failed to persist task asset",
        });
      }

      const apiBaseUrl = normalizeApiServerUrl(
        process.env.KANEO_PUBLIC_API_URL ||
          process.env.KANEO_API_URL ||
          new URL(c.req.url).origin,
      );
      await publishEvent("asset.created", {
        taskId: taskContext.taskId,
        projectId: taskContext.projectId,
      });

      return c.json({
        id: asset.id,
        url: `${apiBaseUrl}/asset/${asset.id}`,
      });
    },
  )
  .put(
    "/description/:id",
    describeRoute({
      operationId: "updateTaskDescription",
      tags: ["Tasks"],
      description: "Update only the description of a task",
      responses: {
        200: {
          description: "Task description updated successfully",
          content: {
            "application/json": { schema: resolver(taskSchema) },
          },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "json",
      v.object({
        description: v.string(),
        expectedContentRevision: contentRevisionField,
      }),
    ),
    workspaceAccess.fromTask(),
    phaseCardTaskGuard("param", "id"),
    requireWorkspacePermission({ task: ["update"] }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { description, expectedContentRevision } = c.req.valid("json");
      const currentUserId = c.get("userId");

      const task = await updateTaskDescription({
        id,
        description,
        currentUserId,
        expectedContentRevision,
      });

      return c.json(task);
    },
  );

export default task;
