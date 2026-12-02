import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import { taskTable, userTable } from "../../database/schema";
import { normalizeWorkMarkerCounts } from "../work-marker-counts";

async function getTask(taskId: string) {
  const task = await db
    .select({
      id: taskTable.id,
      title: taskTable.title,
      number: taskTable.number,
      description: taskTable.description,
      status: taskTable.status,
      priority: taskTable.priority,
      startDate: taskTable.startDate,
      dueDate: taskTable.dueDate,
      position: taskTable.position,
      createdAt: taskTable.createdAt,
      userId: taskTable.userId,
      workMarkerCounts: taskTable.workMarkerCounts,
      // Optimistic concurrency token for card-field writes.
      contentRevision: taskTable.contentRevision,
      // SPEC-2026-12-02-kaneo-agent-hidden-context-items: workspace-human
      // routes strip this for agent callers and attach effectiveAgentHidden.
      agentHidden: taskTable.agentHidden,
      assigneeName: userTable.name,
      assigneeId: userTable.id,
      projectId: taskTable.projectId,
    })
    .from(taskTable)
    .leftJoin(userTable, eq(taskTable.userId, userTable.id))
    .where(eq(taskTable.id, taskId))
    .limit(1);

  if (!task.length || !task[0]) {
    throw new HTTPException(404, {
      message: "Task not found",
    });
  }

  return {
    ...task[0],
    workMarkerCounts: normalizeWorkMarkerCounts(task[0].workMarkerCounts),
  };
}

export default getTask;
