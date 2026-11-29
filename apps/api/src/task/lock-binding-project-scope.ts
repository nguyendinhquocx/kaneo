import { eq, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type db from "../database";
import { schema } from "../database";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Establishes the common lock order for operations that can overlap an
 * ad-hoc bound task subtree:
 *
 *   project row KEY SHARE -> binding-project advisory lock -> task rows
 *
 * The project row lock must precede the advisory lock. Lane/status writers
 * take project FOR UPDATE before touching tasks, and asset inserts need a
 * project FK KEY SHARE lock. Taking these in one order prevents a card scope
 * operation from holding the advisory lock while waiting for a project row
 * held by a writer that is itself waiting for that advisory lock.
 *
 * The advisory key intentionally matches binding-service.ts so binding,
 * delivery and card-scope operations participate in the same mutex. The
 * project-level key also covers overlapping bindings rooted at a parent and
 * one of its descendants; a task-root key would not.
 */
export async function lockBindingProjectScope(
  tx: Transaction,
  projectIds: string[],
): Promise<void> {
  const orderedIds = [...new Set(projectIds)].sort();
  if (orderedIds.length === 0) return;

  // Lock one row per query in stable order; don't rely on a multi-row SELECT's
  // plan to define the order in which PostgreSQL acquires row locks.
  const foundIds = new Set<string>();
  for (const projectId of orderedIds) {
    const [project] = await tx
      .select({ id: schema.projectTable.id })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, projectId))
      .for("key share")
      .limit(1);
    if (project) foundIds.add(project.id);
  }
  if (foundIds.size !== orderedIds.length) {
    throw new HTTPException(404, { message: "Project not found" });
  }

  // Keep the established binding-service key for mixed-version compatibility.
  for (const projectId of orderedIds) {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`binding-project:${projectId}`}))`,
    );
  }
}
