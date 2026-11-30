import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../../database";
import {
  AGENT_SESSION_SOURCE,
  stripReservedAgentActor,
} from "../../agent-session/agent-actor";
import {
  assertContentAssetReferencesAvailable,
  extractAssetIds,
} from "../../storage/cleanup-assets";
import { lockBindingProjectScope } from "../../task/lock-binding-project-scope";
import { assertUserWorkspacePermission } from "../../utils/require-workspace-permission";
import { validateWorkspaceAccess } from "../../utils/validate-workspace-access";

type ActivityTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];
type ActivityExecutor = typeof db | ActivityTransaction;
type ActivityValues = typeof schema.activityTable.$inferInsert;

type CreateActivityAuthorization = {
  userId: string;
  apiKeyId?: string;
};

type ExternalCommentInput = {
  taskId: string;
  content: string;
  externalSource: string;
  externalUrl: string;
  externalUserName: string;
  externalUserAvatar?: string | null;
  eventData?: Record<string, unknown> | null;
};

async function insertActivityRow(
  executor: ActivityExecutor,
  values: ActivityValues,
  dedupeExternalComment: boolean,
) {
  if (dedupeExternalComment) {
    const [row] = await executor
      .insert(schema.activityTable)
      .values(values)
      .onConflictDoNothing({
        target: [
          schema.activityTable.taskId,
          schema.activityTable.externalSource,
          schema.activityTable.externalUrl,
        ],
      })
      .returning();
    return row;
  }

  const [row] = await executor
    .insert(schema.activityTable)
    .values(values)
    .returning();
  return row;
}

async function insertActivityWithAssetGuard(
  values: ActivityValues,
  options?: {
    authorization?: CreateActivityAuthorization;
    dedupeExternalComment?: boolean;
  },
) {
  const content = values.content ?? null;
  const dedupeExternalComment = options?.dedupeExternalComment ?? false;

  // Plain text/system events cannot reference an asset, so keep their existing
  // lightweight path. Asset-bearing content shares the owner's cleanup lock.
  if (extractAssetIds(content).size === 0) {
    return insertActivityRow(db, values, dedupeExternalComment);
  }

  const taskId = values.taskId;
  if (!taskId) throw new HTTPException(404, { message: "Task not found" });
  const [taskSnapshot] = await db
    .select({ projectId: schema.taskTable.projectId })
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, taskId))
    .limit(1);
  if (!taskSnapshot)
    throw new HTTPException(404, { message: "Task not found" });

  return db.transaction(async (tx) => {
    await lockBindingProjectScope(tx, [taskSnapshot.projectId]);
    const [task] = await tx
      .select({ projectId: schema.taskTable.projectId })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, taskId))
      .for("update")
      .limit(1);
    if (!task || task.projectId !== taskSnapshot.projectId) {
      throw new HTTPException(409, {
        message: "Task changed; refresh and retry",
      });
    }

    const [project] = await tx
      .select({ workspaceId: schema.projectTable.workspaceId })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, task.projectId))
      .limit(1);
    if (!project) throw new HTTPException(404, { message: "Task not found" });

    if (options?.authorization) {
      await validateWorkspaceAccess(
        options.authorization.userId,
        project.workspaceId,
        options.authorization.apiKeyId,
        tx,
        { task: ["update"] },
      );
      await assertUserWorkspacePermission(
        options.authorization.userId,
        project.workspaceId,
        { task: ["update"] },
        tx,
      );
    }

    if (dedupeExternalComment) {
      const externalSource = values.externalSource;
      const externalUrl = values.externalUrl;
      if (!externalSource || !externalUrl) {
        throw new Error("External comment requires source and URL");
      }
      const [existing] = await tx
        .select({ id: schema.activityTable.id })
        .from(schema.activityTable)
        .where(
          and(
            eq(schema.activityTable.taskId, taskId),
            eq(schema.activityTable.externalSource, externalSource),
            eq(schema.activityTable.externalUrl, externalUrl),
          ),
        )
        .limit(1);
      if (existing) return undefined;
    }

    await assertContentAssetReferencesAvailable(content, { taskId }, tx);
    const activity = await insertActivityRow(tx, values, dedupeExternalComment);
    if (!activity && !dedupeExternalComment) {
      throw new HTTPException(500, { message: "Failed to create activity" });
    }
    return activity;
  });
}

async function createActivity(
  taskId: string,
  type: string,
  userId: string,
  content: string | null,
  eventData?: Record<string, unknown> | null,
  authorization?: CreateActivityAuthorization,
) {
  // SPEC-2026-11-30: the reserved agent-attribution namespace is server-
  // owned. Public writers strip eventData.agentActor regardless of type.
  // (externalSource is not an accepted field on this route, so the
  // agent-session sentinel cannot enter through here.)
  return insertActivityWithAssetGuard(
    {
      taskId,
      type,
      userId,
      content,
      eventData: stripReservedAgentActor(eventData) ?? null,
    },
    { authorization },
  );
}

export async function createExternalCommentActivity(
  input: ExternalCommentInput,
) {
  if (input.externalSource === AGENT_SESSION_SOURCE) {
    throw new HTTPException(403, {
      message: "externalSource is a reserved server value",
    });
  }
  return insertActivityWithAssetGuard(
    {
      taskId: input.taskId,
      type: "comment",
      content: input.content,
      externalSource: input.externalSource,
      externalUrl: input.externalUrl,
      externalUserName: input.externalUserName,
      externalUserAvatar: input.externalUserAvatar ?? null,
      eventData: stripReservedAgentActor(input.eventData) ?? null,
    },
    { dedupeExternalComment: true },
  );
}

export default createActivity;
