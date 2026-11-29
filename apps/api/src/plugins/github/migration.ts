import { and, eq, sql } from "drizzle-orm";
import db from "../../database";
import { assertContentAssetReferencesAvailable } from "../../storage/cleanup-assets";
import { lockBindingProjectScope } from "../../task/lock-binding-project-scope";
import {
  externalLinkTable,
  integrationTable,
  taskTable,
} from "../../database/schema";
import { defaultGitHubConfig } from "./config";

async function tableExists(tableName: string): Promise<boolean> {
  try {
    const result = await db.execute(sql`
			SELECT EXISTS (
				SELECT FROM information_schema.tables 
				WHERE table_schema = 'public'
				AND table_name = ${tableName}
			);
		`);
    return (result.rows[0] as { exists: boolean })?.exists === true;
  } catch {
    return false;
  }
}

export async function migrateGitHubIntegration() {
  const oldTableExists = await tableExists("github_integration");

  if (!oldTableExists) {
    console.log("No old github_integration table found, skipping migration");
    return;
  }

  console.log("🔄 Starting GitHub integration migration...");

  try {
    const oldIntegrations = await db.query.githubIntegrationTable.findMany();

    if (oldIntegrations.length === 0) {
      console.log(
        "No old integrations to migrate; keeping compatibility table",
      );
      return;
    }

    let migratedCount = 0;

    for (const old of oldIntegrations) {
      const existingIntegration = await db.query.integrationTable.findFirst({
        where: and(
          eq(integrationTable.projectId, old.projectId),
          eq(integrationTable.type, "github"),
        ),
      });

      if (existingIntegration) {
        continue;
      }

      await db.insert(integrationTable).values({
        projectId: old.projectId,
        type: "github",
        config: JSON.stringify({
          repositoryOwner: old.repositoryOwner,
          repositoryName: old.repositoryName,
          installationId: old.installationId,
          ...defaultGitHubConfig,
        }),
        isActive: old.isActive ?? true,
        createdAt: old.createdAt,
        updatedAt: old.updatedAt,
      });

      migratedCount++;
    }

    console.log(`✓ Migrated ${migratedCount} integrations`);

    await migrateTaskLinks();

    console.log(
      "✅ GitHub integration migration complete; compatibility table retained!",
    );
  } catch (error) {
    console.error("Failed to migrate GitHub integration:", error);
    throw error;
  }
}

async function migrateTaskLinks() {
  console.log("🔄 Migrating task links from descriptions...");

  const tasks = await db.query.taskTable.findMany();

  let linksCreated = 0;
  let descriptionsUpdated = 0;

  for (const task of tasks) {
    if (!task.description) continue;

    const linkMatch = task.description.match(
      /(Linked to|Created from) GitHub issue: (https:\/\/github\.com\/([^/]+)\/([^/]+)\/issues\/(\d+))/,
    );

    if (!linkMatch) continue;

    const linkType = linkMatch[1];
    const url = linkMatch[2];
    const owner = linkMatch[3];
    const repo = linkMatch[4];
    const issueNumber = linkMatch[5];

    if (!url || !owner || !repo || !issueNumber) continue;

    const integration = await db.query.integrationTable.findFirst({
      where: and(
        eq(integrationTable.projectId, task.projectId),
        eq(integrationTable.type, "github"),
      ),
    });

    if (!integration) continue;

    const config = JSON.parse(integration.config);
    if (config.repositoryOwner !== owner || config.repositoryName !== repo) {
      continue;
    }

    const existingLink = await db.query.externalLinkTable.findFirst({
      where: and(
        eq(externalLinkTable.taskId, task.id),
        eq(externalLinkTable.integrationId, integration.id),
        eq(externalLinkTable.resourceType, "issue"),
      ),
    });

    if (!existingLink) {
      await db.insert(externalLinkTable).values({
        taskId: task.id,
        integrationId: integration.id,
        resourceType: "issue",
        externalId: issueNumber,
        url: url,
        title: null,
        metadata: JSON.stringify({
          migrated: true,
          createdFrom: linkType === "Created from" ? "github" : "kaneo",
        }),
      });
      linksCreated++;
    }

    const cleaned = await db.transaction(async (tx) => {
      await lockBindingProjectScope(tx, [task.projectId]);
      const [currentTask] = await tx
        .select({
          projectId: taskTable.projectId,
          description: taskTable.description,
        })
        .from(taskTable)
        .where(eq(taskTable.id, task.id))
        .for("update")
        .limit(1);
      if (!currentTask || currentTask.projectId !== task.projectId)
        return false;

      const currentDescription = currentTask.description ?? "";
      const cleanedDescription = currentDescription
        .replace(/\n\n---\n\n\*.*GitHub issue:.*\*/g, "")
        .replace(/\n---\n<sub>Task:.*<\/sub>/g, "")
        .trim();
      if (cleanedDescription === currentDescription) return false;

      await assertContentAssetReferencesAvailable(
        cleanedDescription,
        { taskId: task.id },
        tx,
      );
      await tx
        .update(taskTable)
        .set({ description: cleanedDescription || null })
        .where(eq(taskTable.id, task.id));
      return true;
    });
    if (cleaned) descriptionsUpdated++;
  }

  console.log(`✓ Created ${linksCreated} external links`);
  console.log(`✓ Cleaned ${descriptionsUpdated} task descriptions`);
}
