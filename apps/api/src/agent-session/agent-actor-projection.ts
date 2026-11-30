// SPEC-2026-11-30-kaneo-agent-comment-collaboration T2: viewer-aware typed
// actor projection. Every API/comment output rebuilds the projection from
// the stored row — raw eventData.agentActor is never passed through, and
// the source-card snapshot is included only when THIS viewer (user +
// API-key workspace restrictions) can read the snapshot root task.
import { eq } from "drizzle-orm";
import db, { schema } from "../database";
import type { PermissionMap } from "../utils/require-workspace-permission";
import {
  apiKeySatisfiesPermissions,
  hasUserWorkspacePermission,
} from "../utils/require-workspace-permission";
import {
  type AgentActorBindingSnapshot,
  type ActivityLikeRow,
  parseTrustedAgentActor,
} from "./agent-actor";

export type AgentActorViewer = {
  userId: string;
  // undefined for session-cookie callers; API keys carry their permission
  // map — projection gates any actor/snapshot data on it.
  apiKey?: { id?: string; permissions?: PermissionMap | null };
};

export type ProjectedAgentActor = {
  actorType: "agent_session" | "execution_run";
  sessionId?: string;
  sessionTitle?: string;
  hostId?: string;
  executionContext?: {
    runId: string;
    taskRunId: string;
    leaseEpoch: number;
  };
  bindingAtCreation?: AgentActorBindingSnapshot & {
    projectId?: string;
    workspaceId?: string;
  };
};

type ActorSourceRow = { id: string } & Pick<
  ActivityLikeRow,
  "externalSource" | "eventData"
>;

/**
 * Batch-project agent actors for a page of activity/comment rows. Rows
 * without a trusted actor project to null (legacy/human/external behave
 * exactly as before). Source-card snapshots are gated per viewer: the
 * snapshot surfaces only when the viewer holds task-read on the snapshot
 * task's workspace, including API-key workspace restrictions.
 */
export async function projectAgentActorsForViewer(
  rows: ActorSourceRow[],
  viewer: AgentActorViewer,
): Promise<Map<string, ProjectedAgentActor | null>> {
  const result = new Map<string, ProjectedAgentActor | null>();
  const actorByRow = new Map<string, ReturnType<typeof parseTrustedAgentActor>>();
  const sourceTaskIds = new Set<string>();

  for (const row of rows) {
    const actor = parseTrustedAgentActor(row);
    actorByRow.set(row.id, actor);
    if (!actor) {
      result.set(row.id, null);
      continue;
    }
    if (actor.bindingAtCreation) {
      sourceTaskIds.add(actor.bindingAtCreation.taskId);
    }
    result.set(row.id, {
      actorType: actor.actorType,
      sessionId: actor.actorType === "agent_session" ? actor.sessionId : undefined,
      // execution_run carries the session title ONLY when fresh presence
      // matched the run principal at write time — a verified attachment to
      // the run label, never a per-process attestation.
      sessionTitle: actor.sessionTitle ?? "",
      hostId: actor.hostId,
      executionContext:
        actor.actorType === "execution_run"
          ? (actor.executionContext ?? undefined)
          : undefined,
    });
  }

  if (sourceTaskIds.size === 0) return result;

  // API-key workspace restrictions are a hard gate: a restricted key never
  // sees any snapshot, even one inside an allowed workspace's project it
  // cannot read.
  const readableTasks = await readableTaskLocationForViewer(
    viewer,
    [...sourceTaskIds],
  );

  for (const [activityId, actor] of actorByRow) {
    if (!actor?.bindingAtCreation) continue;
    const location = readableTasks.get(actor.bindingAtCreation.taskId);
    if (!location) {
      // Permission missing/revoked: hide the whole context chip, never leak
      // id/title of the source card.
      const projected = result.get(activityId);
      if (projected) delete projected.bindingAtCreation;
    } else {
      const projected = result.get(activityId);
      if (projected) {
        projected.bindingAtCreation = {
          ...actor.bindingAtCreation,
          projectId: location.projectId,
          workspaceId: location.workspaceId,
        };
      }
    }
  }
  return result;
}

async function readableTaskLocationForViewer(
  viewer: AgentActorViewer,
  taskIds: string[],
): Promise<Map<string, { projectId: string; workspaceId: string }>> {
  const readable = new Map<string, { projectId: string; workspaceId: string }>();
  // Session-cookie callers pass this gate implicitly; API keys must satisfy
  // the task:read scope map on top of the workspace check below.
  if (!apiKeySatisfiesPermissions(viewer.apiKey, { task: ["read"] })) {
    return readable;
  }
  for (const taskId of new Set(taskIds)) {
    const [task] = await db
      .select({ projectId: schema.taskTable.projectId })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, taskId))
      .limit(1);
    if (!task) continue;
    const [project] = await db
      .select({ workspaceId: schema.projectTable.workspaceId })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, task.projectId))
      .limit(1);
    if (!project) continue;
    if (
      await hasUserWorkspacePermission(viewer.userId, project.workspaceId, {
        task: ["read"],
      })
    ) {
      readable.set(taskId, {
        projectId: task.projectId,
        workspaceId: project.workspaceId,
      });
    }
  }
  return readable;
}

// Strip the reserved namespace from a raw eventData JSONB value before it
// reaches any response; system event payloads (status/priority/assignee
// deltas) survive unchanged.
export function stripReservedActorFromEventData(
  eventData: unknown,
): unknown {
  if (!eventData || typeof eventData !== "object" || Array.isArray(eventData)) {
    return eventData;
  }
  const record = eventData as Record<string, unknown>;
  if (!("agentActor" in record)) return eventData;
  const cleaned = { ...record };
  delete cleaned.agentActor;
  return cleaned;
}
