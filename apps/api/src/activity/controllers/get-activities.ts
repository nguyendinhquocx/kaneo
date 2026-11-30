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
) {
  const activities = await db.query.activityTable.findMany({
    where: eq(activityTable.taskId, taskId),
    orderBy: [desc(activityTable.createdAt)],
  });

  // SPEC-2026-11-30: rebuild the typed actor projection per viewer and strip
  // the reserved namespace from raw eventData — the feed never passes the
  // stored JSONB actor through.
  const projections = viewer
    ? await projectAgentActorsForViewer(activities, viewer)
    : null;

  activities.forEach((x) => {
    if (x.content) {
      x.content = x.content.replace(/\n+/g, "\n");
    }
    x.eventData = stripReservedActorFromEventData(x.eventData);
  });

  if (!projections) return activities;
  return activities.map((activity) => ({
    ...activity,
    agentActor: projections.get(activity.id) ?? null,
  }));
}

export default getActivitiesFromTaskId;
