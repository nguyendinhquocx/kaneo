import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  seedSessionPresence,
} from "./helpers/fixtures";

// SPEC-2026-12-06 T4: server-derived agent attribution for Vault writes.
// The actor comes from the caller's presence/principal rows; model-supplied
// actor fields are never trusted, human writers clear stale attribution,
// and public share projections never expose actor metadata.

async function seedAgentSession(userId: string, sessionId: string) {
  const [principal] = await db
    .insert(schema.agentPrincipalTable)
    .values({
      userId,
      runtimeId: `pi-runtime-${Math.random().toString(36).slice(2, 10)}`,
      hostId: "test-host",
      scopes: [],
      isActive: true,
    })
    .returning();
  if (!principal) throw new Error("principal fixture failed");
  await seedSessionPresence({
    userId,
    sessionId,
    agentPrincipalId: principal.id,
    host: "test-host",
    title: "Doc Worker",
  });
  return principal;
}

describe("document agent actor attribution", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("stores server-derived creator/editor actors and ignores spoofed body fields", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const principal = await seedAgentSession(admin.user.id, "session-doc-1");

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();

    const created = await app.request("/api/agent-session/documents", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        projectId: project.id,
        title: "Agent doc",
        content: "hello",
        sessionId: "session-doc-1",
        agentActor: { sessionTitle: "Spoofed Name", hostId: "evil-host" },
        createdByAgentActor: { sessionTitle: "Spoofed Creator" },
      }),
    });
    expect(created.status).toBe(200);
    const createdBody = (await created.json()) as {
      id: string;
      revision: number;
    };
    expect(JSON.stringify(createdBody)).not.toContain("Spoofed");

    const [stored] = await db
      .select()
      .from(schema.documentTable)
      .where(eq(schema.documentTable.id, createdBody.id));
    const creator = stored?.createdByAgentActor as {
      sessionTitle?: string;
      agentPrincipalId?: string;
      hostId?: string;
    } | null;
    expect(creator?.sessionTitle).toBe("Doc Worker");
    expect(creator?.agentPrincipalId).toBe(principal.id);
    expect(creator?.hostId).toBe("test-host");

    // Session-aware update sets last editor; stale CAS must not mutate it.
    const updated = await app.request(
      `/api/agent-session/documents/${createdBody.id}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Agent doc v2",
          content: "hello v2",
          expectedRevision: createdBody.revision,
          sessionId: "session-doc-1",
        }),
      },
    );
    expect(updated.status).toBe(200);

    const stale = await app.request(
      `/api/agent-session/documents/${createdBody.id}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Stale write",
          content: "bad",
          expectedRevision: createdBody.revision,
          sessionId: "session-doc-1",
        }),
      },
    );
    expect(stale.status).toBe(409);
    const [afterStale] = await db
      .select()
      .from(schema.documentTable)
      .where(eq(schema.documentTable.id, createdBody.id));
    expect(afterStale?.title).toBe("Agent doc v2");

    // Human writer clears last-edited attribution in the same CAS.
    const human = await app.request(`/api/document/${createdBody.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Human edit",
        content: "human",
        revision: createdBody.revision + 1,
      }),
    });
    expect(human.status).toBe(200);
    const [afterHuman] = await db
      .select()
      .from(schema.documentTable)
      .where(eq(schema.documentTable.id, createdBody.id));
    expect(afterHuman?.lastEditedByAgentActor).toBeNull();
    expect(afterHuman?.createdByAgentActor).not.toBeNull();
  });

  it("rejects an unknown session and attributes session comments without echoing the body", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [doc] = await db
      .insert(schema.documentTable)
      .values({ projectId: project.id, title: "Doc", content: "x" })
      .returning();
    if (!doc) throw new Error("fixture failed");
    await seedAgentSession(admin.user.id, "session-doc-2");

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();

    const unknown = await app.request(
      `/api/agent-session/documents/${doc.id}/comments`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content: "hi",
          sessionId: "no-such-session",
          clientActionKey: "k-unknown",
        }),
      },
    );
    expect(unknown.status).toBe(403);

    const commented = await app.request(
      `/api/agent-session/documents/${doc.id}/comments`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content: "agent comment body",
          sessionId: "session-doc-2",
          clientActionKey: "k-1",
        }),
      },
    );
    expect(commented.status).toBe(200);
    const commentBody = (await commented.json()) as Record<string, unknown>;
    expect(commentBody).not.toHaveProperty("content");

    const [storedComment] = await db
      .select()
      .from(schema.documentCommentTable)
      .where(eq(schema.documentCommentTable.documentId, doc.id));
    const actor = storedComment?.agentActor as {
      sessionTitle?: string;
    } | null;
    expect(actor?.sessionTitle).toBe("Doc Worker");

    // Generic REST comment with a forged actor field stays account-authored.
    const forged = await app.request(`/api/document/${doc.id}/comment`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: "forged",
        agentActor: { sessionTitle: "Spoofed" },
      }),
    });
    expect(forged.status).toBe(200);
    const [forgedRow] = await db
      .select()
      .from(schema.documentCommentTable)
      .where(eq(schema.documentCommentTable.id, (await forged.json()).id));
    expect(forgedRow?.agentActor).toBeNull();
  });

  it("never exposes actor metadata on the public document share projection", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [doc] = await db
      .insert(schema.documentTable)
      .values({
        projectId: project.id,
        title: "Shared",
        content: "readable",
        createdByAgentActor: {
          version: 1,
          actorType: "agent_session",
          agentPrincipalId: "principal-secret",
          hostId: "test-host",
          sessionId: "session-secret-id",
          sessionTitle: "Secret Worker Title",
          executionContext: null,
          bindingAtCreation: null,
          shareVisibilityAtCreation: "member",
        },
      })
      .returning();
    if (!doc) throw new Error("fixture failed");

    mockAuthenticatedSession(admin.user);
    let { app } = createApp();
    const linkResponse = await app.request("/api/share-manage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        resourceType: "document",
        resourceId: doc.id,
        permission: "view",
      }),
    });
    expect(linkResponse.status).toBe(200);
    const link = (await linkResponse.json()) as { token: string };

    const { mockAnonymousSession } = await import("./helpers/auth");
    mockAnonymousSession();
    ({ app } = createApp());
    const read = await app.request(`/api/share/document/${link.token}`);
    expect(read.status).toBe(200);
    const text = await read.text();
    expect(text).not.toContain("Secret Worker Title");
    expect(text).not.toContain("session-secret-id");
    expect(text).not.toContain("principal-secret");
    expect(text).not.toContain("agentActor");
  });
});
