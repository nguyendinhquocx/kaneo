import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

// SPEC-2026-12-06 T2: bounded metadata discovery + revision-pinned UTF-8
// chunk reads behind the agent document tools.

async function seedWorkspace() {
  const admin = await createWorkspaceMember({ role: "admin" });
  const { project } = await createProjectFixture({
    workspaceId: admin.workspace.id,
  });
  return { admin, project };
}

describe("document agent tools (REST chunk contract)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("serves revision-pinned byte chunks that reassemble exactly, then 409 after a mid-read edit", async () => {
    const { admin, project } = await seedWorkspace();
    const content = `${"Tài liệu Vault với emoji 😀 và dấu tiếng Việt. ".repeat(900)}END`;
    const [doc] = await db
      .insert(schema.documentTable)
      .values({ projectId: project.id, title: "Big doc", content, revision: 3 })
      .returning();
    if (!doc) throw new Error("fixture failed");

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();

    let offset = 0;
    let assembled = "";
    let revision: number | undefined;
    for (let guard = 0; guard < 50; guard += 1) {
      const qs = new URLSearchParams({ offset: String(offset) });
      if (revision !== undefined) qs.set("revision", String(revision));
      const response = await app.request(`/api/document/${doc.id}?${qs}`);
      expect(response.status).toBe(200);
      const page = (await response.json()) as {
        contentChunk: string;
        nextOffset: number;
        truncated: boolean;
        totalBytes: number;
        revision: number;
      };
      expect(Buffer.byteLength(page.contentChunk, "utf8")).toBeLessThanOrEqual(
        24 * 1024,
      );
      expect(page.totalBytes).toBe(Buffer.byteLength(content, "utf8"));
      revision = page.revision;
      assembled += page.contentChunk;
      offset = page.nextOffset;
      if (!page.truncated) break;
      if (guard === 0) {
        // Someone else saves mid-read: the next page must 409.
        await db
          .update(schema.documentTable)
          .set({ revision: 4, content: "changed" })
          .where(eq(schema.documentTable.id, doc.id));
        const conflictQs = new URLSearchParams({
          offset: String(offset),
          revision: String(revision),
        });
        const conflict = await app.request(
          `/api/document/${doc.id}?${conflictQs}`,
        );
        expect(conflict.status).toBe(409);
        return;
      }
    }
    expect(assembled).toBe(content);
  });

  it("rejects invalid offsets and stale CAS updates", async () => {
    const { admin, project } = await seedWorkspace();
    const [doc] = await db
      .insert(schema.documentTable)
      .values({
        projectId: project.id,
        title: "Emoji",
        content: "a😀b",
        revision: 1,
      })
      .returning();
    if (!doc) throw new Error("fixture failed");

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();

    const midCodePoint = await app.request(`/api/document/${doc.id}?offset=2`);
    expect(midCodePoint.status).toBe(400);
    const beyond = await app.request(`/api/document/${doc.id}?offset=999`);
    expect(beyond.status).toBe(400);

    const stale = await app.request(`/api/document/${doc.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Emoji", content: "x", revision: 42 }),
    });
    expect(stale.status).toBe(409);
  });

  it("lists metadata only (no body) and honors archived filtering", async () => {
    const { admin, project } = await seedWorkspace();
    await db.insert(schema.documentTable).values([
      { projectId: project.id, title: "Live", content: "secret-body-1" },
      {
        projectId: project.id,
        title: "Archived",
        content: "secret-body-2",
        archivedAt: new Date(),
      },
    ]);

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();

    const live = await app.request(`/api/document?projectId=${project.id}`);
    expect(live.status).toBe(200);
    const liveText = await live.text();
    expect(liveText).not.toContain("secret-body");
    const liveRows = JSON.parse(liveText) as Array<Record<string, unknown>>;
    expect(liveRows.map((row) => row.title)).toEqual(["Live"]);
    expect(liveRows[0]).not.toHaveProperty("content");

    const withArchived = await app.request(
      `/api/document?projectId=${project.id}&includeArchived=true`,
    );
    const allRows = (await withArchived.json()) as Array<
      Record<string, unknown>
    >;
    expect(allRows.map((row) => row.title)).toContain("Archived");
  });

  it("paginates comments by cursor without repeating or skipping same-millisecond rows (C2)", async () => {
    const { admin, project } = await seedWorkspace();
    const [doc] = await db
      .insert(schema.documentTable)
      .values({ projectId: project.id, title: "Paged", content: "x" })
      .returning();
    if (!doc) throw new Error("fixture failed");
    const inserted = await db
      .insert(schema.documentCommentTable)
      .values([
        { documentId: doc.id, userId: admin.user.id, content: "one" },
        { documentId: doc.id, userId: admin.user.id, content: "two" },
        { documentId: doc.id, userId: admin.user.id, content: "three" },
      ])
      .returning({ id: schema.documentCommentTable.id });
    // Same millisecond, distinct microseconds — the cursor precision trap.
    const stamps = [
      "2026-01-01 10:00:00.123400",
      "2026-01-01 10:00:00.123500",
      "2026-01-01 10:00:00.123600",
    ];
    for (const [index, stamp] of stamps.entries()) {
      const row = inserted[index];
      if (!row) throw new Error("comment fixture failed");
      await db.execute(
        sql`UPDATE document_comment SET created_at = ${stamp}::timestamp WHERE id = ${row.id}`,
      );
    }

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 6; guard += 1) {
      const qs = new URLSearchParams({ limit: "1" });
      if (cursor) qs.set("cursor", cursor);
      const response = await app.request(
        `/api/document/${doc.id}/comment?${qs}`,
      );
      expect(response.status).toBe(200);
      const page = (await response.json()) as {
        comments: Array<{ id: string }>;
        nextCursor: string | null;
      };
      seen.push(...page.comments.map((c) => c.id));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    // Same truncated millisecond for all rows: contract order is (ms, id),
    // so the walk must visit every row exactly once in that order.
    expect(seen).toEqual(inserted.map((row) => row.id).sort());
  });

  it("requires authentication for chunk reads", async () => {
    const { project } = await seedWorkspace();
    const [doc] = await db
      .insert(schema.documentTable)
      .values({ projectId: project.id, title: "Private", content: "x" })
      .returning();
    if (!doc) throw new Error("fixture failed");

    mockAnonymousSession();
    const { app } = createApp();
    const response = await app.request(`/api/document/${doc.id}?offset=0`);
    expect(response.status).toBe(401);
  });
});
