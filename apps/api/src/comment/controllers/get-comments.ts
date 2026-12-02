import { and, asc, eq, isNotNull } from "drizzle-orm";
import db, { schema } from "../../database";
import {
  type AgentActorViewer,
  projectAgentActorsForViewer,
} from "../../agent-session/agent-actor-projection";
import { agentSessionDisplayName } from "../../agent-session/agent-actor";

async function getComments(
  taskId: string,
  viewer?: AgentActorViewer,
  visibility?: { actorIsAgent?: boolean; parentTaskEffectivelyHidden?: boolean },
) {
  // LEFT JOIN (not inner): agent-session comments keep the authenticated
  // account on userId for audit, but their display identity is the projected
  // actor — a missing user row must not drop the comment from the list.
  const comments = await db
    .select({
      id: schema.activityTable.id,
      taskId: schema.activityTable.taskId,
      userId: schema.activityTable.userId,
      content: schema.activityTable.content,
      createdAt: schema.activityTable.createdAt,
      updatedAt: schema.activityTable.updatedAt,
      externalSource: schema.activityTable.externalSource,
      eventData: schema.activityTable.eventData,
      // SPEC-2026-12-02-kaneo-agent-hidden-context-items: agents receive
      // only comments where this is false and the parent task is visible.
      agentHidden: schema.activityTable.agentHidden,
      userName: schema.userTable.name,
      userImage: schema.userTable.image,
    })
    .from(schema.activityTable)
    .leftJoin(schema.userTable, eq(schema.activityTable.userId, schema.userTable.id))
    .where(
      and(
        eq(schema.activityTable.taskId, taskId),
        eq(schema.activityTable.type, "comment"),
        isNotNull(schema.activityTable.userId),
        isNotNull(schema.activityTable.content),
      ),
    )
    .orderBy(asc(schema.activityTable.createdAt));

  const projections = viewer
    ? await projectAgentActorsForViewer(comments, viewer)
    : null;

  const actorIsAgent = visibility?.actorIsAgent ?? false;
  const parentTaskHidden = visibility?.parentTaskEffectivelyHidden ?? false;

  return comments
    .filter((c) => !actorIsAgent || !c.agentHidden)
    .map((c) => {
    const projection = projections?.get(c.id) ?? null;
    const isAgentSession =
      projection?.actorType === "agent_session" && projection.sessionId;
    const display = isAgentSession
      ? agentSessionDisplayName({
          sessionId: projection.sessionId!,
          sessionTitle: projection.sessionTitle,
          hostId: projection.hostId ?? "",
        })
      : null;
    return {
      id: c.id,
      taskId: c.taskId,
      userId: c.userId,
      content: c.content as string,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
      ...(actorIsAgent
        ? {}
        : {
            // SPEC-2026-12-02-kaneo-agent-hidden-context-items: owner
            // marker state; agent/share DTOs never carry the flag.
            agentHidden: c.agentHidden,
            effectiveAgentHidden: c.agentHidden || parentTaskHidden,
          }),
      user: {
        // Session display identity replaces the account name for agent
        // comments; the audit userId stays on the row for policy checks.
        name: display ? display.name : (c.userName ?? "Unknown"),
        image: display ? null : (c.userImage ?? null),
      },
      agentActor: projection,
    };
  });
}

export default getComments;
