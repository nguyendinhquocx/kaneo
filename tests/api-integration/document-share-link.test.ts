import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

// SPEC-2026-12-06 T5: document-only VIEW share links with bounded TTL and
// exact-scope revoke. Browser-created view links keep legacy behavior
// (no expiry when TTL omitted); agent links always carry 1..30 day TTL.

describe("document share link TTL + scoped revoke", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  async function seedDoc() {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [doc] = await db
      .insert(schema.documentTable)
      .values({ projectId: project.id, title: "Shared doc", content: "body" })
      .returning();
    if (!doc) throw new Error("fixture failed");
    mockAuthenticatedSession(admin.user);
    return { admin, project, doc, app: createApp().app };
  }

  async function createLink(
    app: ReturnType<typeof createApp>["app"],
    docId: string,
    extra: Record<string, unknown> = {},
  ) {
    return app.request("/api/share-manage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        resourceType: "document",
        resourceId: docId,
        permission: "view",
        ...extra,
      }),
    });
  }

  it("creates 1/7/30-day view links and rejects out-of-range TTLs", async () => {
    const { doc, app } = await seedDoc();

    for (const days of [1, 7, 30]) {
      const before = Date.now();
      const response = await createLink(app, doc.id, { expiresInDays: days });
      expect(response.status).toBe(200);
      const link = (await response.json()) as {
        id: string;
        expiresAt: string | null;
        permission: string;
        url: string;
      };
      expect(link.permission).toBe("view");
      expect(link.url).toContain("/share/document/");
      const expiresAt = Date.parse(link.expiresAt ?? "");
      expect(expiresAt).toBeGreaterThan(
        before + days * 24 * 60 * 60 * 1000 - 60_000,
      );
      expect(expiresAt).toBeLessThan(
        before + days * 24 * 60 * 60 * 1000 + 60_000,
      );
    }

    for (const days of [0, 31]) {
      const response = await createLink(app, doc.id, { expiresInDays: days });
      expect(response.status).toBe(400);
    }

    const editWithTtl = await app.request("/api/share-manage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        resourceType: "document",
        resourceId: doc.id,
        permission: "edit",
        expiresInDays: 7,
      }),
    });
    expect(editWithTtl.status).toBe(400);

    // Legacy browser path: view without TTL stays non-expiring.
    const legacy = await createLink(app, doc.id);
    expect(legacy.status).toBe(200);
    const legacyBody = (await legacy.json()) as { expiresAt: string | null };
    expect(legacyBody.expiresAt).toBeNull();
  });

  it("scoped revoke rejects wrong document/permission without mutating, then revokes exactly", async () => {
    const { admin, doc, app } = await seedDoc();
    const created = await createLink(app, doc.id, { expiresInDays: 7 });
    const link = (await created.json()) as { id: string; token: string };

    const wrongDoc = await app.request(
      `/api/share-manage/${link.id}?resourceType=document&resourceId=other-doc&permission=view`,
      { method: "DELETE" },
    );
    expect(wrongDoc.status).toBe(404);

    const wrongPermission = await app.request(
      `/api/share-manage/${link.id}?resourceType=document&resourceId=${doc.id}&permission=edit`,
      { method: "DELETE" },
    );
    expect(wrongPermission.status).toBe(404);

    mockAnonymousSession();
    const { app: anonApp } = createApp();
    const stillValid = await anonApp.request(
      `/api/share/document/${link.token}`,
    );
    expect(stillValid.status).toBe(200);

    mockAuthenticatedSession(admin.user);
    const revoked = await app.request(
      `/api/share-manage/${link.id}?resourceType=document&resourceId=${doc.id}&permission=view`,
      { method: "DELETE" },
    );
    expect(revoked.status).toBe(200);

    mockAnonymousSession();
    const { app: anon2 } = createApp();
    const afterRevoke = await anon2.request(
      `/api/share/document/${link.token}`,
    );
    expect(afterRevoke.status).toBe(404);
  });

  it("expired links fail on the next request", async () => {
    const { doc, app } = await seedDoc();
    const created = await createLink(app, doc.id, { expiresInDays: 1 });
    const link = (await created.json()) as { id: string; token: string };

    await db
      .update(schema.shareLinkTable)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.shareLinkTable.id, link.id));

    mockAnonymousSession();
    const { app: anonApp } = createApp();
    const read = await anonApp.request(`/api/share/document/${link.token}`);
    expect(read.status).toBe(404);
  });
});
