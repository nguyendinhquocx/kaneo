import { and, asc, eq, inArray, or } from "drizzle-orm";
import db from "../../database";
import {
  type TaskMarkerCounts,
  projectTable,
  taskRelationTable,
  taskTable,
  userTable,
} from "../../database/schema";
import { normalizeWorkMarkerCounts } from "../../task/work-marker-counts";

async function getTaskRelations(taskId: string, workspaceId: string) {
  const relations = await db
    .select({
      id: taskRelationTable.id,
      sourceTaskId: taskRelationTable.sourceTaskId,
      targetTaskId: taskRelationTable.targetTaskId,
      relationType: taskRelationTable.relationType,
      position: taskRelationTable.position,
      createdAt: taskRelationTable.createdAt,
    })
    .from(taskRelationTable)
    .where(
      or(
        eq(taskRelationTable.sourceTaskId, taskId),
        eq(taskRelationTable.targetTaskId, taskId),
      ),
    )
    .orderBy(asc(taskRelationTable.position), asc(taskRelationTable.createdAt));

  const taskIds = new Set<string>();
  for (const rel of relations) {
    taskIds.add(rel.sourceTaskId);
    taskIds.add(rel.targetTaskId);
  }

  const tasks = new Map<
    string,
    {
      id: string;
      title: string;
      status: string;
      priority: string | null;
      number: number | null;
      projectId: string;
      contentRevision: number;
      position: number | null;
      userId: string | null;
      workMarkerCounts: TaskMarkerCounts;
      assigneeName: string | null;
      agentHidden?: boolean;
    }
  >();

  if (taskIds.size > 0) {
    const taskRows = await db
      .select({
        id: taskTable.id,
        title: taskTable.title,
        status: taskTable.status,
        priority: taskTable.priority,
        number: taskTable.number,
        projectId: taskTable.projectId,
        contentRevision: taskTable.contentRevision,
        position: taskTable.position,
        userId: taskTable.userId,
        workMarkerCounts: taskTable.workMarkerCounts,
        // SPEC-2026-12-02-kaneo-agent-hidden-context-items: workspace-human
        // routes project visibility; agent routes drop hidden endpoints.
        agentHidden: taskTable.agentHidden,
        assigneeName: userTable.name,
      })
      .from(taskTable)
      .innerJoin(projectTable, eq(taskTable.projectId, projectTable.id))
      .leftJoin(userTable, eq(taskTable.userId, userTable.id))
      .where(
        and(
          inArray(taskTable.id, [...taskIds]),
          eq(projectTable.workspaceId, workspaceId),
        ),
      );

    for (const task of taskRows) {
      tasks.set(task.id, {
        ...task,
        workMarkerCounts: normalizeWorkMarkerCounts(task.workMarkerCounts),
      });
    }
  }

  return relations
    .filter((rel) => tasks.has(rel.sourceTaskId) && tasks.has(rel.targetTaskId))
    .map((rel) => ({
      ...rel,
      sourceTask: tasks.get(rel.sourceTaskId) ?? null,
      targetTask: tasks.get(rel.targetTaskId) ?? null,
    }));
}

export default getTaskRelations;
