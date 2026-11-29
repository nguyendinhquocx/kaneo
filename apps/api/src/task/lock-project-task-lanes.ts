import { eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import type db from "../database";
import { schema } from "../database";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

// Shared serialization point for lane membership/order writes. Writers that
// insert, move, reindex, or change status acquire project rows in sorted ID
// order before task rows; this also serializes empty-lane moves. Deletes
// serialize on their locked task rows.
export async function lockProjectTaskLanes(
  tx: Transaction,
  projectIds: string[],
): Promise<void> {
  const orderedIds = [...new Set(projectIds)].sort();
  if (orderedIds.length === 0) return;

  // Issue one row lock at a time in canonical order rather than depending on
  // a multi-row query plan to acquire locks in the order of its result set.
  for (const projectId of orderedIds) {
    const [project] = await tx
      .select({ id: schema.projectTable.id })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, projectId))
      .for("update")
      .limit(1);
    if (!project)
      throw new HTTPException(404, { message: "Project not found" });
  }
}
