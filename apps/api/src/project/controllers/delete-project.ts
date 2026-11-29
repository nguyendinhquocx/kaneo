import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../../database";
import { projectTable } from "../../database/schema";
import { deleteS3Keys } from "../../storage/cleanup-assets";
import { assertUserWorkspacePermission } from "../../utils/require-workspace-permission";
import { validateWorkspaceAccess } from "../../utils/validate-workspace-access";
import getProject from "./get-project";

async function deleteProject(
  id: string,
  workspaceId: string,
  userId: string,
  apiKeyId?: string,
) {
  const existingProject = await getProject(id, workspaceId);

  // SPEC-2026-10-22 full-project-share-link: share_link.resourceId is
  // polymorphic (no FK), so deleting a project would leave capabilities
  // dangling. Revoke every link pointing at the project in the same
  // transaction as the cascade delete.
  const deletion = await db.transaction(async (tx) => {
    // Match share finalization's project -> owner -> link lock order. The
    // polymorphic link rows cannot be locked before this cascade boundary.
    const [lockedProject] = await tx
      .select({
        id: projectTable.id,
        workspaceId: projectTable.workspaceId,
      })
      .from(projectTable)
      .where(eq(projectTable.id, id))
      .for("update")
      .limit(1);
    if (!lockedProject || lockedProject.workspaceId !== workspaceId) {
      throw new HTTPException(404, { message: "Project not found" });
    }
    await validateWorkspaceAccess(
      userId,
      lockedProject.workspaceId,
      apiKeyId,
      tx,
      { project: ["delete"] },
    );
    await assertUserWorkspacePermission(
      userId,
      lockedProject.workspaceId,
      { project: ["delete"] },
      tx,
    );

    // Goal deletes lock goal then asset. Lock project-bound goals first so the
    // project's FK SET NULL cannot wait on a goal after holding its assets.
    await tx
      .select({ id: schema.goalTable.id })
      .from(schema.goalTable)
      .where(eq(schema.goalTable.projectId, id))
      .orderBy(schema.goalTable.id)
      .for("update");
    const assets = await tx
      .select({ objectKey: schema.assetTable.objectKey })
      .from(schema.assetTable)
      .where(eq(schema.assetTable.projectId, id))
      .for("update");
    await tx
      .update(schema.shareLinkTable)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(schema.shareLinkTable.resourceType, "project"),
          eq(schema.shareLinkTable.resourceId, id),
        ),
      );
    const [deletedProject] = await tx
      .delete(projectTable)
      .where(eq(projectTable.id, id))
      .returning();
    return {
      deletedProject,
      assetKeys: assets.map((asset) => asset.objectKey),
    };
  });

  if (!deletion.deletedProject) {
    throw new HTTPException(500, {
      message: "Failed to delete project",
    });
  }

  await deleteS3Keys(deletion.assetKeys);
  return existingProject;
}

export default deleteProject;
