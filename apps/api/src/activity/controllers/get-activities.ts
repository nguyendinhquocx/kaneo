import { desc, eq } from "drizzle-orm";
import db from "../../database";
import { activityTable } from "../../database/schema";
import {
  projectAgentActorsForViewer,
  stripReservedActorFromEventData,
} from "../../agent-session/agent-actor-projection";
import type { AgentActorViewer } from "../../agent-session/agent-actor-projection";

async function getActivitiesFromTaskId(
  taskId: string,
  viewer?: AgentActorViewer,
  visibility?: { actorIsAgent?: boolean; parentTaskEffectivelyHidden?: boolean },
) {
  const activities = await db.query.activityTable.findMany({
    where: eq(activityTable.taskId, taskId),
    orderBy: [desc(activityTable.createdAt)],
  });

  // SPEC-2026-12-02-kaneo-agent-hidden-context-items: agent audiences never
  // receive hidden comment rows; humans get marker fields on comments.
  const actorIsAgent = visibility?.actorIsAgent ?? false;
  const parentTaskHidden = visibility?.parentTaskEffectivelyHidden ?? false;
  const visibleActivities = activities.filter(
    (activity) => !actorIsAgent || !activity.agentHidden,
  );

  // SPEC-2026-11-30: rebuild the typed actor projection per viewer and strip
  // the reserved namespace from raw eventData — the feed never passes the
  // stored JSONB actor through.
  const projections = viewer
    ? await projectAgentActorsForViewer(activities, viewer)
    : null;

  visibleActivities.forEach((x) => {
    if (x.content) {
      x.content = x.content.replace(/\n+/g, "\n");
    }
    x.eventData = stripReservedActorFromEventData(x.eventData);
  });

  if (actorIsAgent) {
    return visibleActivities.map((activity) => {
      const { agentHidden: _agentHidden, ...rest } = activity;
      void _agentHidden;
      return rest;
    });
  }
  return visibleActivities.map((activity) => ({
    ...activity,
    ...(activity.type === "comment"
      ? {
          effectiveAgentHidden: activity.agentHidden || parentTaskHidden,
        }
      : {}),
    agentActor: projections?.get(activity.id) ?? null,
  }));
}

export default getActivitiesFromTaskId;
