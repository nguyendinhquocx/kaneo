import { client } from "@kaneo/libs";
import type { TaskReorderRequest } from "@/lib/task-reorder";

export type ReorderTaskDelta = TaskReorderRequest["tasks"][number];

export type ReorderProjectTasksResult = {
  updated: Array<{
    id: string;
    status: string;
    position: number;
    contentRevision: number;
  }>;
};

/**
 * Batch lane reorder (SPEC-2026-11-10 R4): one request per drag instead of
 * one PATCH per changed card, so a populated lane no longer bursts the
 * Postgres connection pool or serializes the next drag behind pending writes.
 */
export class TaskReorderHttpError extends Error {
  constructor(
    readonly status: number,
    readonly rawBody: string,
  ) {
    super(rawBody || `API error ${status}`);
    this.name = "TaskReorderHttpError";
  }
}

export default async function reorderProjectTasksBatch(
  projectId: string,
  request: TaskReorderRequest,
): Promise<ReorderProjectTasksResult> {
  const response = await client.task.reorder[":projectId"].$put({
    param: { projectId },
    json: request,
  });

  if (!response.ok) {
    const rawBody = await response.text().catch(() => "");
    throw new TaskReorderHttpError(response.status, rawBody);
  }

  return response.json();
}
