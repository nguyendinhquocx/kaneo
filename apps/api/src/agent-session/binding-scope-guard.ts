import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type db from "../database";
import { schema } from "../database";
import { resolveTaskSubtreeScope } from "../share/task-share-access";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Relation mutations must not connect tasks that already belong to active
 * binding trees. Binding creation enforces the same non-overlap invariant, but
 * that alone is insufficient: a later subtask edge could join two roots that
 * were independent when each binding was created. Call under the common
 * binding-project lock so the check and relation write are atomic with binds.
 */
export async function assertNoActiveBindingTreeTouchesTasks(
  tx: Transaction,
  projectIds: string[],
  taskIds: string[],
): Promise<void> {
  const projectIdsToCheck = [...new Set(projectIds)];
  const taskIdsToCheck = new Set(taskIds);
  if (projectIdsToCheck.length === 0 || taskIdsToCheck.size === 0) return;

  for (const projectId of projectIdsToCheck) {
    const activeBindings = await tx
      .select({ taskId: schema.agentSessionBindingTable.taskId })
      .from(schema.agentSessionBindingTable)
      .where(
        and(
          eq(schema.agentSessionBindingTable.projectId, projectId),
          eq(schema.agentSessionBindingTable.status, "active"),
        ),
      );

    for (const binding of activeBindings) {
      let scope: Awaited<ReturnType<typeof resolveTaskSubtreeScope>>;
      try {
        scope = await resolveTaskSubtreeScope(binding.taskId, projectId, tx);
      } catch {
        // A broken active binding cannot be safely excluded from the overlap
        // check; fail closed rather than mutate a potentially shared tree.
        throw new HTTPException(409, {
          message: "Active agent binding scope could not be verified",
        });
      }
      if (scope.tasks.some((task) => taskIdsToCheck.has(task.id))) {
        throw new HTTPException(409, {
          message:
            "Cannot change a task relation inside an active agent binding tree",
        });
      }
    }
  }
}
