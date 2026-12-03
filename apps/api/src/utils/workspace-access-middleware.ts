import { and, eq, inArray } from "drizzle-orm";
import type { Context, Next } from "hono";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";
import {
  getEffectivelyHiddenTaskIds,
  isTaskEffectivelyAgentHidden,
} from "../task/agent-hidden-visibility";
import { validateWorkspaceAccess } from "./validate-workspace-access";

type WorkspaceIdSource =
  | { type: "query"; key: string }
  | { type: "body"; key: string }
  | { type: "param"; key: string }
  | {
      type: "lookup";
      resource:
        | "project"
        | "task"
        | "schedule"
        | "label"
        | "timeEntry"
        | "activity"
        | "comment"
        | "column"
        | "workflowRule"
        | "document"
        | "documentComment"
        | "goal"
        | "goalCheckin";
      idKey: string;
    }
  | { type: "lookupTasks"; idsKey: string };

type WorkspaceAccessMiddlewareConfig = {
  sources: WorkspaceIdSource[];
};

async function readJsonObjectBody(
  c: Context,
): Promise<Record<string, unknown>> {
  const raw = (await c.req.json().catch(() => ({}))) || {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return {};
  }
  return raw as Record<string, unknown>;
}

export function workspaceAccessMiddleware(
  config: WorkspaceAccessMiddlewareConfig,
) {
  return async (c: Context, next: Next) => {
    const userId = c.get("userId");

    if (!userId) {
      throw new HTTPException(401, { message: "Unauthorized" });
    }

    let workspaceId: string | null = null;
    // SPEC-2026-12-02-kaneo-agent-hidden-context-items: when the workspace
    // resolves through a task-anchored resource, remember the task id so
    // agent (API-key) callers can be handed a generic 404 for effectively
    // hidden targets. Human browser sessions are never filtered here.
    let anchorTaskId: string | null = null;
    let anchorTaskIds: string[] | null = null;

    for (const source of config.sources) {
      if (source.type === "query") {
        workspaceId = c.req.query(source.key) || null;
      } else if (source.type === "body") {
        const body = await readJsonObjectBody(c);
        const value = body[source.key];
        workspaceId = typeof value === "string" ? value : null;
      } else if (source.type === "param") {
        workspaceId = c.req.param(source.key) || null;
      } else if (source.type === "lookup") {
        const body = await readJsonObjectBody(c);
        const bodyValue = body[source.idKey];
        const idFromBody = typeof bodyValue === "string" ? bodyValue : null;
        const id =
          c.req.param(source.idKey) || c.req.query(source.idKey) || idFromBody;
        if (typeof id === "string" && id) {
          const anchor = await lookupWorkspaceAnchor(source.resource, id);
          workspaceId = anchor.workspaceId;
          anchorTaskId = anchor.taskId;
        }
      } else if (source.type === "lookupTasks") {
        const body = await readJsonObjectBody(c);
        const taskIds = body[source.idsKey];
        if (
          Array.isArray(taskIds) &&
          taskIds.length > 0 &&
          taskIds.every((id): id is string => typeof id === "string" && !!id)
        ) {
          const anchor = await lookupWorkspaceIdForTasks(taskIds);
          workspaceId = anchor.workspaceId;
          anchorTaskIds = anchor.taskIds;
        }
      }

      if (workspaceId) {
        break;
      }
    }

    if (!workspaceId) {
      throw new HTTPException(400, {
        message: "Workspace ID could not be determined",
      });
    }

    const apiKey = c.get("apiKey");
    const apiKeyId = apiKey?.id;

    // SPEC-2026-12-02-kaneo-agent-hidden-context-items: every API-key
    // caller is an agent audience (`requestActorIsAgent` is authority).
    // Reads AND writes anchored to an effectively hidden task return a
    // generic 404 — including execution, schedule, activity, comment,
    // time-entry and label surfaces reached through the hidden task.
    if (apiKey) {
      if (anchorTaskId) {
        if (await isTaskEffectivelyAgentHidden(anchorTaskId)) {
          throw new HTTPException(404, { message: "Not found" });
        }
      }
      if (anchorTaskIds && anchorTaskIds.length > 0) {
        const hidden = await getEffectivelyHiddenTaskIds(anchorTaskIds);
        if (anchorTaskIds.some((id) => hidden.has(id))) {
          throw new HTTPException(404, { message: "Not found" });
        }
      }
    }

    await validateWorkspaceAccess(userId, workspaceId, apiKeyId);

    c.set("workspaceId", workspaceId);

    return next();
  };
}

async function lookupWorkspaceIdForTasks(
  taskIds: string[],
): Promise<{ workspaceId: string | null; taskIds: string[] }> {
  const uniqueTaskIds = [...new Set(taskIds)];
  const rows = await db
    .select({ workspaceId: schema.projectTable.workspaceId })
    .from(schema.taskTable)
    .innerJoin(
      schema.projectTable,
      eq(schema.taskTable.projectId, schema.projectTable.id),
    )
    .where(inArray(schema.taskTable.id, uniqueTaskIds));

  const workspaceIds = [...new Set(rows.map((row) => row.workspaceId))];
  return {
    workspaceId:
      rows.length === uniqueTaskIds.length && workspaceIds.length === 1
        ? (workspaceIds[0] ?? null)
        : null,
    taskIds: uniqueTaskIds,
  };
}

async function lookupWorkspaceAnchor(
  resource:
    | "project"
    | "task"
    | "schedule"
    | "label"
    | "timeEntry"
    | "activity"
    | "comment"
    | "column"
    | "workflowRule"
    | "document"
    | "goal"
    | "goalCheckin"
    | "documentComment",
  id: string,
): Promise<{ workspaceId: string | null; taskId: string | null }> {
  const notTaskAnchored = { taskId: null };
  try {
    switch (resource) {
      case "project": {
        const [project] = await db
          .select({ workspaceId: schema.projectTable.workspaceId })
          .from(schema.projectTable)
          .where(eq(schema.projectTable.id, id))
          .limit(1);
        return { workspaceId: project?.workspaceId || null, ...notTaskAnchored };
      }

      case "task": {
        const [task] = await db
          .select({
            workspaceId: schema.projectTable.workspaceId,
          })
          .from(schema.taskTable)
          .innerJoin(
            schema.projectTable,
            eq(schema.taskTable.projectId, schema.projectTable.id),
          )
          .where(eq(schema.taskTable.id, id))
          .limit(1);
        return { workspaceId: task?.workspaceId || null, taskId: id };
      }

      case "schedule": {
        // SPEC-kaneo-wavefix-v0-2 (T4 fix): PATCH /schedules/:id resolves the
        // workspace through schedule -> task -> project -> workspace.
        const [row] = await db
          .select({ workspaceId: schema.projectTable.workspaceId })
          .from(schema.executionScheduleTable)
          .innerJoin(
            schema.taskTable,
            eq(schema.executionScheduleTable.taskId, schema.taskTable.id),
          )
          .innerJoin(
            schema.projectTable,
            eq(schema.taskTable.projectId, schema.projectTable.id),
          )
          .where(eq(schema.executionScheduleTable.id, id))
          .limit(1);
        const [taskIdRow] = await db
          .select({ taskId: schema.executionScheduleTable.taskId })
          .from(schema.executionScheduleTable)
          .where(eq(schema.executionScheduleTable.id, id))
          .limit(1);
        return {
          workspaceId: row?.workspaceId || null,
          taskId: taskIdRow?.taskId ?? null,
        };
      }

      case "label": {
        const [label] = await db
          .select({
            workspaceId: schema.labelTable.workspaceId,
            taskId: schema.labelTable.taskId,
          })
          .from(schema.labelTable)
          .where(eq(schema.labelTable.id, id))
          .limit(1);
        return {
          workspaceId: label?.workspaceId || null,
          taskId: label?.taskId ?? null,
        };
      }

      case "timeEntry": {
        const [timeEntry] = await db
          .select({
            workspaceId: schema.projectTable.workspaceId,
            taskId: schema.timeEntryTable.taskId,
          })
          .from(schema.timeEntryTable)
          .innerJoin(
            schema.taskTable,
            eq(schema.timeEntryTable.taskId, schema.taskTable.id),
          )
          .innerJoin(
            schema.projectTable,
            eq(schema.taskTable.projectId, schema.projectTable.id),
          )
          .where(eq(schema.timeEntryTable.id, id))
          .limit(1);
        return {
          workspaceId: timeEntry?.workspaceId || null,
          taskId: timeEntry?.taskId ?? null,
        };
      }

      case "activity": {
        const [activity] = await db
          .select({
            workspaceId: schema.projectTable.workspaceId,
          })
          .from(schema.activityTable)
          .innerJoin(
            schema.taskTable,
            eq(schema.activityTable.taskId, schema.taskTable.id),
          )
          .innerJoin(
            schema.projectTable,
            eq(schema.taskTable.projectId, schema.projectTable.id),
          )
          .where(eq(schema.activityTable.id, id))
          .limit(1);
        const [anchor] = await db
          .select({ taskId: schema.activityTable.taskId })
          .from(schema.activityTable)
          .where(eq(schema.activityTable.id, id))
          .limit(1);
        return {
          workspaceId: activity?.workspaceId || null,
          taskId: anchor?.taskId ?? null,
        };
      }

      case "comment": {
        const [comment] = await db
          .select({
            workspaceId: schema.projectTable.workspaceId,
          })
          .from(schema.activityTable)
          .innerJoin(
            schema.taskTable,
            eq(schema.activityTable.taskId, schema.taskTable.id),
          )
          .innerJoin(
            schema.projectTable,
            eq(schema.taskTable.projectId, schema.projectTable.id),
          )
          .where(
            and(
              eq(schema.activityTable.id, id),
              eq(schema.activityTable.type, "comment"),
            ),
          )
          .limit(1);
        const [anchor] = await db
          .select({ taskId: schema.activityTable.taskId })
          .from(schema.activityTable)
          .where(
            and(
              eq(schema.activityTable.id, id),
              eq(schema.activityTable.type, "comment"),
            ),
          )
          .limit(1);
        return {
          workspaceId: comment?.workspaceId || null,
          taskId: anchor?.taskId ?? null,
        };
      }

      case "column": {
        const [column] = await db
          .select({
            workspaceId: schema.projectTable.workspaceId,
          })
          .from(schema.columnTable)
          .innerJoin(
            schema.projectTable,
            eq(schema.columnTable.projectId, schema.projectTable.id),
          )
          .where(eq(schema.columnTable.id, id))
          .limit(1);
        return { workspaceId: column?.workspaceId || null, taskId: null };
      }

      case "workflowRule": {
        const [workflowRule] = await db
          .select({
            workspaceId: schema.projectTable.workspaceId,
          })
          .from(schema.workflowRuleTable)
          .innerJoin(
            schema.projectTable,
            eq(schema.workflowRuleTable.projectId, schema.projectTable.id),
          )
          .where(eq(schema.workflowRuleTable.id, id))
          .limit(1);
        return { workspaceId: workflowRule?.workspaceId || null, taskId: null };
      }

      case "document": {
        const [document] = await db
          .select({ workspaceId: schema.projectTable.workspaceId })
          .from(schema.documentTable)
          .innerJoin(
            schema.projectTable,
            eq(schema.documentTable.projectId, schema.projectTable.id),
          )
          .where(eq(schema.documentTable.id, id))
          .limit(1);
        return { workspaceId: document?.workspaceId || null, taskId: null };
      }

      case "documentComment": {
        const [documentComment] = await db
          .select({ workspaceId: schema.projectTable.workspaceId })
          .from(schema.documentCommentTable)
          .innerJoin(
            schema.documentTable,
            eq(schema.documentCommentTable.documentId, schema.documentTable.id),
          )
          .innerJoin(
            schema.projectTable,
            eq(schema.documentTable.projectId, schema.projectTable.id),
          )
          .where(eq(schema.documentCommentTable.id, id))
          .limit(1);
        return { workspaceId: documentComment?.workspaceId || null, taskId: null };
      }

      case "goal": {
        const [goal] = await db
          .select({ workspaceId: schema.goalTable.workspaceId })
          .from(schema.goalTable)
          .where(eq(schema.goalTable.id, id))
          .limit(1);
        return { workspaceId: goal?.workspaceId || null, taskId: null };
      }

      case "goalCheckin": {
        const [goalCheckin] = await db
          .select({ workspaceId: schema.goalTable.workspaceId })
          .from(schema.goalCheckinTable)
          .innerJoin(
            schema.goalTable,
            eq(schema.goalCheckinTable.goalId, schema.goalTable.id),
          )
          .where(eq(schema.goalCheckinTable.id, id))
          .limit(1);
        return { workspaceId: goalCheckin?.workspaceId || null, taskId: null };
      }

      default:
        return { workspaceId: null, taskId: null };
    }
  } catch (error) {
    console.error(`Error looking up workspaceId for ${resource}:`, error);
    return { workspaceId: null, taskId: null };
  }
}

export const workspaceAccess = {
  fromQuery: (key = "workspaceId") =>
    workspaceAccessMiddleware({ sources: [{ type: "query", key }] }),

  fromBody: (key = "workspaceId") =>
    workspaceAccessMiddleware({ sources: [{ type: "body", key }] }),

  fromParam: (key = "workspaceId") =>
    workspaceAccessMiddleware({ sources: [{ type: "param", key }] }),

  fromProject: (idKey = "id") =>
    workspaceAccessMiddleware({
      sources: [{ type: "lookup", resource: "project", idKey }],
    }),

  // SPEC-kaneo-wavefix-v0-2 (T4 fix): PATCH /execution/schedules/:id —
  // workspace resolved through schedule -> task -> project.
  fromSchedule: (idKey = "id") =>
    workspaceAccessMiddleware({
      sources: [{ type: "lookup", resource: "schedule", idKey }],
    }),

  fromTask: (idKey = "id") =>
    workspaceAccessMiddleware({
      sources: [
        { type: "lookup", resource: "task", idKey },
        { type: "query", key: "workspaceId" },
      ],
    }),

  fromTaskId: (idKey = "taskId") =>
    workspaceAccessMiddleware({
      sources: [
        { type: "lookup", resource: "task", idKey },
        { type: "query", key: "workspaceId" },
      ],
    }),

  fromTaskIds: (idsKey = "taskIds") =>
    workspaceAccessMiddleware({
      sources: [{ type: "lookupTasks", idsKey }],
    }),

  fromLabel: (idKey = "id") =>
    workspaceAccessMiddleware({
      sources: [
        { type: "lookup", resource: "label", idKey },
        { type: "query", key: "workspaceId" },
      ],
    }),

  fromTimeEntry: (idKey = "id") =>
    workspaceAccessMiddleware({
      sources: [
        { type: "lookup", resource: "timeEntry", idKey },
        { type: "query", key: "workspaceId" },
      ],
    }),

  fromActivity: (idKey = "id") =>
    workspaceAccessMiddleware({
      sources: [
        { type: "lookup", resource: "activity", idKey },
        { type: "query", key: "workspaceId" },
      ],
    }),

  fromComment: (idKey = "id") =>
    workspaceAccessMiddleware({
      sources: [
        { type: "lookup", resource: "comment", idKey },
        { type: "query", key: "workspaceId" },
      ],
    }),

  fromColumn: (idKey = "id") =>
    workspaceAccessMiddleware({
      sources: [
        { type: "lookup", resource: "column", idKey },
        { type: "query", key: "workspaceId" },
      ],
    }),

  fromWorkflowRule: (idKey = "id") =>
    workspaceAccessMiddleware({
      sources: [
        { type: "lookup", resource: "workflowRule", idKey },
        { type: "query", key: "workspaceId" },
      ],
    }),

  fromDocument: (idKey = "id") =>
    workspaceAccessMiddleware({
      sources: [
        { type: "lookup", resource: "document", idKey },
        { type: "query", key: "workspaceId" },
      ],
    }),

  fromDocumentComment: (idKey = "id") =>
    workspaceAccessMiddleware({
      sources: [
        { type: "lookup", resource: "documentComment", idKey },
        { type: "query", key: "workspaceId" },
      ],
    }),

  fromGoal: (idKey = "id") =>
    workspaceAccessMiddleware({
      sources: [
        { type: "lookup", resource: "goal", idKey },
        { type: "query", key: "workspaceId" },
      ],
    }),

  fromGoalCheckin: (idKey = "id") =>
    workspaceAccessMiddleware({
      sources: [
        { type: "lookup", resource: "goalCheckin", idKey },
        { type: "query", key: "workspaceId" },
      ],
    }),

  // SPEC-2026-10-08-kaneo-workspace-collaboration: project documents resolve
  // their workspace through the owning project.
  fromProjectId: (idKey = "projectId") =>
    workspaceAccessMiddleware({
      sources: [{ type: "lookup", resource: "project", idKey }],
    }),
};
