import { createId } from "@paralleldrive/cuid2";
import { and, desc, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, resolver, validator } from "hono-openapi";
import * as v from "valibot";
import db, { schema } from "../database";
import { isProjectAgentControlled } from "../project/controllers/public-project-dto";
import {
  isCommentEffectivelyAgentHidden,
  isTaskEffectivelyAgentHidden,
} from "../task/agent-hidden-visibility";
import { requireWorkspacePermission } from "../utils/require-workspace-permission";
import {
  isSharePermission,
  isShareResourceType,
  type ShareResourceType,
} from "./resolve-share-link";
import {
  decryptShareToken,
  encryptShareToken,
  generateShareToken,
  hashShareToken,
  shareLinkTokenAad,
} from "./token";

// Authenticated share-link management. Ordinary view/edit links retain the
// existing `project:share` behavior. Full-link create/list/revoke is narrower:
// only workspace owner/admin (or instance admin) may manage them, and listing
// never re-reveals a full bearer URL after its one-time create response.

const EDIT_LINK_TTL_DAYS = 30;

const shareLinkSchema = v.object({
  id: v.string(),
  resourceType: v.string(),
  resourceId: v.string(),
  permission: v.string(),
  expiresAt: v.nullable(v.string()),
  revokedAt: v.nullable(v.string()),
  createdAt: v.string(),
  url: v.nullable(v.string()),
});

async function lookupResourceWorkspaceId(
  resourceType: ShareResourceType,
  resourceId: string,
): Promise<string | null> {
  if (resourceType === "project") {
    const [row] = await db
      .select({ workspaceId: schema.projectTable.workspaceId })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, resourceId))
      .limit(1);
    return row?.workspaceId ?? null;
  }
  if (resourceType === "document") {
    const [row] = await db
      .select({ workspaceId: schema.projectTable.workspaceId })
      .from(schema.documentTable)
      .innerJoin(
        schema.projectTable,
        eq(schema.documentTable.projectId, schema.projectTable.id),
      )
      .where(eq(schema.documentTable.id, resourceId))
      .limit(1);
    return row?.workspaceId ?? null;
  }
  if (resourceType === "goal") {
    const [row] = await db
      .select({ workspaceId: schema.goalTable.workspaceId })
      .from(schema.goalTable)
      .where(eq(schema.goalTable.id, resourceId))
      .limit(1);
    return row?.workspaceId ?? null;
  }
  if (resourceType === "task_description") {
    const [row] = await db
      .select({ workspaceId: schema.projectTable.workspaceId })
      .from(schema.taskTable)
      .innerJoin(
        schema.projectTable,
        eq(schema.taskTable.projectId, schema.projectTable.id),
      )
      .where(eq(schema.taskTable.id, resourceId))
      .limit(1);
    return row?.workspaceId ?? null;
  }
  if (resourceType === "task") {
    // Explicit task branch BEFORE the activity-comment fallback: a task id
    // must resolve through task.project, never by probing the activity table.
    const [row] = await db
      .select({ workspaceId: schema.projectTable.workspaceId })
      .from(schema.taskTable)
      .innerJoin(
        schema.projectTable,
        eq(schema.taskTable.projectId, schema.projectTable.id),
      )
      .where(eq(schema.taskTable.id, resourceId))
      .limit(1);
    return row?.workspaceId ?? null;
  }
  const [row] = await db
    .select({ workspaceId: schema.projectTable.workspaceId })
    .from(schema.activityTable)
    .innerJoin(
      schema.taskTable,
      eq(schema.activityTable.taskId, schema.taskTable.id),
    )
    .innerJoin(
      schema.projectTable,
      eq(schema.taskTable.projectId, schema.projectTable.id),
    )
    .where(
      and(
        eq(schema.activityTable.id, resourceId),
        eq(schema.activityTable.type, "comment"),
      ),
    )
    .limit(1);
  return row?.workspaceId ?? null;
}

async function hasFullLinkAdminAccess(
  userId: string,
  workspaceId: string,
): Promise<boolean> {
  const [user, membership] = await Promise.all([
    db
      .select({ role: schema.userTable.role })
      .from(schema.userTable)
      .where(eq(schema.userTable.id, userId))
      .limit(1),
    db
      .select({ role: schema.workspaceUserTable.role })
      .from(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.userId, userId),
          eq(schema.workspaceUserTable.workspaceId, workspaceId),
        ),
      )
      .limit(1),
  ]);

  return (
    user[0]?.role === "admin" ||
    membership[0]?.role === "admin" ||
    membership[0]?.role === "owner"
  );
}

async function assertFullLinkAdmin(userId: string, workspaceId: string) {
  if (!(await hasFullLinkAdminAccess(userId, workspaceId))) {
    throw new HTTPException(403, {
      message: "Only workspace owners and admins can manage full project links",
    });
  }
}

const shareManage = new Hono<{
  Variables: {
    userId: string;
    workspaceId: string;
  };
}>()
  .use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    await next();
  })
  .post(
    "/",
    describeRoute({
      operationId: "createShareLink",
      tags: ["Share"],
      description:
        "Create a capability share link for one resource. The raw token is returned once.",
      responses: {
        200: {
          description: "Created share link with one-time token",
          content: { "application/json": { schema: resolver(v.any()) } },
        },
      },
    }),
    validator(
      "json",
      v.object({
        resourceType: v.picklist([
          "project",
          "document",
          "goal",
          "task",
          "task_description",
          "activity_comment",
        ]),
        resourceId: v.string(),
        permission: v.picklist(["view", "edit", "full"]),
        // SPEC-2026-12-06 T5: optional bounded TTL for view links. Omitted
        // preserves the legacy no-expiry browser behavior; edit/full keep
        // their fixed TTL and reject the field.
        expiresInDays: v.optional(
          v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(30)),
        ),
      }),
    ),
    async (c) => {
      const { resourceType, resourceId, permission, expiresInDays } =
        c.req.valid("json");
      if (expiresInDays !== undefined && permission !== "view") {
        throw new HTTPException(400, {
          message: "expiresInDays is only supported for view links",
        });
      }
      const userId = c.get("userId");

      if (
        (resourceType === "task_description" ||
          resourceType === "activity_comment") &&
        permission !== "view"
      ) {
        throw new HTTPException(400, {
          message: "This share resource only supports view links",
        });
      }

      // SPEC-2026-10-22 full-project-share-link: `full` is a project-only
      // capability — a single link must never carry whole-project powers for
      // a document, goal, or single task resource.
      if (permission === "full" && resourceType !== "project") {
        throw new HTTPException(400, {
          message: "Full links are only available for projects",
        });
      }

      const workspaceId = await lookupResourceWorkspaceId(
        resourceType,
        resourceId,
      );
      if (!workspaceId) {
        throw new HTTPException(404, { message: "Resource not found" });
      }
      c.set("workspaceId", workspaceId);

      const permissionMiddleware = requireWorkspacePermission({
        project: ["share"],
      });
      await permissionMiddleware(c, async () => {});

      // A custom role may manage view/edit links, but full capabilities are
      // owner/admin-only even if it carries project:share.
      if (resourceType === "project" && permission === "full") {
        await assertFullLinkAdmin(userId, workspaceId);
      }

      if (
        resourceType === "project" &&
        permission === "edit" &&
        (await isProjectAgentControlled(resourceId))
      ) {
        throw new HTTPException(403, {
          message: "Agent-controlled projects do not support public edit links",
        });
      }
      // NOTE: `full` links are intentionally allowed for agent-controlled
      // projects — restrictions are enforced per object at use time (spec
      // Assumptions + T1 matrix §B). Only the basic-edit guard stays.

      if (resourceType === "task_description") {
        const [task] = await db
          .select({ projectId: schema.taskTable.projectId })
          .from(schema.taskTable)
          .where(eq(schema.taskTable.id, resourceId))
          .limit(1);
        if (!task || (await isProjectAgentControlled(task.projectId))) {
          throw new HTTPException(403, {
            message: "This task does not support public description links",
          });
        }
      }

      // SPEC-2026-12-02-kaneo-agent-hidden-context-items: hidden tasks and
      // hidden comments can never get a direct bearer link — their bearer
      // projection would 404 anyway. Project/parent links keep working and
      // simply filter the hidden content at read time.
      if (resourceType === "task" || resourceType === "task_description") {
        if (await isTaskEffectivelyAgentHidden(resourceId)) {
          throw new HTTPException(404, { message: "Resource not found" });
        }
      }
      if (resourceType === "activity_comment") {
        if (await isCommentEffectivelyAgentHidden(resourceId)) {
          throw new HTTPException(404, { message: "Resource not found" });
        }
      }

      const rawToken = generateShareToken();
      const linkId = createId();
      let tokenCiphertext: string;
      try {
        tokenCiphertext = encryptShareToken(
          rawToken,
          shareLinkTokenAad({
            id: linkId,
            resourceType,
            resourceId,
            permission,
          }),
        );
      } catch {
        throw new HTTPException(503, {
          message: "Share-link encryption is not configured",
        });
      }
      const expiresAt =
        permission === "edit" || permission === "full"
          ? new Date(Date.now() + EDIT_LINK_TTL_DAYS * 24 * 60 * 60 * 1000)
          : expiresInDays !== undefined
            ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000)
            : null;

      const created = await db
        .insert(schema.shareLinkTable)
        .values({
          id: linkId,
          resourceType,
          resourceId,
          permission,
          tokenHash: hashShareToken(rawToken),
          tokenCiphertext,
          workspaceId,
          createdByUserId: userId || null,
          expiresAt,
        })
        .returning({ id: schema.shareLinkTable.id });
      if (!created[0]) {
        throw new HTTPException(500, {
          message: "Failed to create share link",
        });
      }

      const clientUrl = (
        process.env.KANEO_CLIENT_URL || "http://localhost:5173"
      ).replace(/\/$/, "");

      return c.json({
        id: created[0].id,
        resourceType,
        resourceId,
        permission,
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
        createdAt: new Date().toISOString(),
        // One-time secret: never persisted in raw form, never returned again.
        token: rawToken,
        url: `${clientUrl}/share/${resourceType}/${rawToken}`,
      });
    },
  )
  .get(
    "/",
    describeRoute({
      operationId: "listShareLinks",
      tags: ["Share"],
      description: "List share links for a resource (no tokens).",
      responses: {
        200: {
          description: "Share links for the resource",
          content: {
            "application/json": { schema: resolver(v.array(shareLinkSchema)) },
          },
        },
      },
    }),
    validator(
      "query",
      v.object({
        resourceType: v.picklist([
          "project",
          "document",
          "goal",
          "task",
          "task_description",
          "activity_comment",
        ]),
        resourceId: v.string(),
        includeRevoked: v.optional(v.string()),
      }),
    ),
    async (c) => {
      const { resourceType, resourceId, includeRevoked } = c.req.valid("query");

      if (!isShareResourceType(resourceType)) {
        throw new HTTPException(400, { message: "Invalid resource type" });
      }

      const workspaceId = await lookupResourceWorkspaceId(
        resourceType,
        resourceId,
      );
      if (!workspaceId) {
        throw new HTTPException(404, { message: "Resource not found" });
      }
      c.set("workspaceId", workspaceId);

      const permissionMiddleware = requireWorkspacePermission({
        project: ["share"],
      });
      await permissionMiddleware(c, async () => {});

      const canManageFullLinks =
        resourceType === "project"
          ? await hasFullLinkAdminAccess(c.get("userId"), workspaceId)
          : false;
      const conditions = [
        eq(schema.shareLinkTable.resourceType, resourceType),
        eq(schema.shareLinkTable.resourceId, resourceId),
      ];
      if (includeRevoked !== "true") {
        conditions.push(isNull(schema.shareLinkTable.revokedAt));
      }

      const links = await db
        .select({
          id: schema.shareLinkTable.id,
          resourceType: schema.shareLinkTable.resourceType,
          resourceId: schema.shareLinkTable.resourceId,
          permission: schema.shareLinkTable.permission,
          expiresAt: schema.shareLinkTable.expiresAt,
          revokedAt: schema.shareLinkTable.revokedAt,
          createdAt: schema.shareLinkTable.createdAt,
          tokenHash: schema.shareLinkTable.tokenHash,
          tokenCiphertext: schema.shareLinkTable.tokenCiphertext,
        })
        .from(schema.shareLinkTable)
        .where(and(...conditions))
        .orderBy(desc(schema.shareLinkTable.createdAt));

      const clientUrl = (
        process.env.KANEO_CLIENT_URL || "http://localhost:5173"
      ).replace(/\/$/, "");

      const visibleLinks = canManageFullLinks
        ? links
        : links.filter((link) => link.permission !== "full");

      return c.json(
        visibleLinks.map((link) => {
          const active =
            link.revokedAt === null &&
            (link.expiresAt === null || link.expiresAt.getTime() > Date.now());
          let url: string | null = null;
          // Full URLs are one-time secrets. The creator already received it
          // in the create response; listing exposes metadata only.
          if (link.permission !== "full" && active && link.tokenCiphertext) {
            try {
              const rawToken = decryptShareToken(
                link.tokenCiphertext,
                link.tokenHash,
                shareLinkTokenAad({
                  id: link.id,
                  resourceType: link.resourceType,
                  resourceId: link.resourceId,
                  permission: link.permission,
                }),
              );
              url = `${clientUrl}/share/${link.resourceType}/${rawToken}`;
            } catch {
              throw new HTTPException(503, {
                message: "Share-link encryption is unavailable",
              });
            }
          }
          return {
            id: link.id,
            resourceType: link.resourceType,
            resourceId: link.resourceId,
            permission: link.permission,
            expiresAt: link.expiresAt ? link.expiresAt.toISOString() : null,
            revokedAt: link.revokedAt ? link.revokedAt.toISOString() : null,
            createdAt: link.createdAt.toISOString(),
            url,
          };
        }),
      );
    },
  )
  .delete(
    "/:id",
    describeRoute({
      operationId: "revokeShareLink",
      tags: ["Share"],
      description: "Revoke a share link by ID.",
      responses: {
        200: {
          description: "Link revoked",
          content: { "application/json": { schema: resolver(v.any()) } },
        },
      },
    }),
    validator("param", v.object({ id: v.string() })),
    validator(
      "query",
      v.object({
        // SPEC-2026-12-06 T5: optional exact-scope fence for agent revoke.
        // When present, the link must match resourceType/resourceId/
        // permission exactly or the revoke fails with a generic 404 and
        // mutates nothing. Browser callers omit it (legacy behavior).
        resourceType: v.optional(v.string()),
        resourceId: v.optional(v.string()),
        permission: v.optional(v.string()),
      }),
    ),
    async (c) => {
      const { id } = c.req.valid("param");
      const scope = c.req.valid("query");
      const scoped =
        scope.resourceType !== undefined ||
        scope.resourceId !== undefined ||
        scope.permission !== undefined;

      const [link] = await db
        .select()
        .from(schema.shareLinkTable)
        .where(eq(schema.shareLinkTable.id, id))
        .limit(1);

      if (!link) {
        throw new HTTPException(404, { message: "Share link not found" });
      }
      c.set("workspaceId", link.workspaceId);

      const permissionMiddleware = requireWorkspacePermission({
        project: ["share"],
      });
      await permissionMiddleware(c, async () => {});
      if (link.permission === "full") {
        await assertFullLinkAdmin(c.get("userId"), link.workspaceId);
      }

      if (scoped) {
        // Atomic exact-scope check under the link row lock: a mismatched
        // scope (task/project/edit/full link) returns the generic 404 and
        // the row is never mutated.
        await db.transaction(async (tx) => {
          const [locked] = await tx
            .select()
            .from(schema.shareLinkTable)
            .where(eq(schema.shareLinkTable.id, id))
            .for("update")
            .limit(1);
          if (
            !locked ||
            locked.resourceType !== scope.resourceType ||
            locked.resourceId !== scope.resourceId ||
            locked.permission !== scope.permission
          ) {
            throw new HTTPException(404, {
              message: "Share link not found",
            });
          }
          await tx
            .update(schema.shareLinkTable)
            .set({ revokedAt: new Date() })
            .where(eq(schema.shareLinkTable.id, id));
        });
        return c.json({ success: true });
      }

      await db
        .update(schema.shareLinkTable)
        .set({ revokedAt: new Date() })
        .where(eq(schema.shareLinkTable.id, id));

      return c.json({ success: true });
    },
  );

export default shareManage;

// Re-exported for tests that need to assert valid shapes without importing
// valibot internals.
export { isSharePermission };
