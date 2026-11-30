import { beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import {
  AGENT_SESSION_SOURCE,
  reducedShareExcludesAgentComment,
} from "../../apps/api/src/agent-session/agent-actor";
import { createExternalCommentActivity } from "../../apps/api/src/activity/controllers/create-activity";
import {
  mockAuthenticatedSession,
  mockAuthenticatedSessions,
} from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  seedSessionPresence,
} from "./helpers/fixtures";

// SPEC-2026-11-30-kaneo-agent-comment-collaboration: session-attributed
// comments, reserved actor protection, delivery protocol gating and the
// read-only comment context tool.

async function seedPrincipal(userId: string, suffix: string) {
  const [principal] = await db
    .insert(schema.agentPrincipalTable)
    .values({
      userId,
      runtimeId: `pi-runtime-${suffix}-${Math.random().toString(36).slice(2, 8)}`,
      hostId: "test-host",
      scopes: ["run:claim"],
      isActive: true,
    })
    .returning();
  return principal;
}

async function seedFreshPresence(input: {
  userId: string;
  sessionId: string;
  agentPrincipalId: string;
  title?: string;
  commentDeliveryVersion?: number;
}) {
  await seedSessionPresence({
    userId: input.userId,
    sessionId: input.sessionId,
    agentPrincipalId: input.agentPrincipalId,
    title: input.title,
  });
  if (input.commentDeliveryVersion !== undefined) {
    await db
      .update(schema.agentSessionPresenceTable)
      .set({
        commentDeliveryVersion: input.commentDeliveryVersion,
        lastSeenAt: new Date(),
      })
      .where(
        eq(
          schema.agentSessionPresenceTable.sessionId,
          input.sessionId,
        ),
      );
  }
}

async function bindCard(
  app: ReturnType<typeof createApp>["app"],
  taskId: string,
  userId: string,
  sessionId: string,
  agentPrincipalId: string,
) {
  const response = await app.request("/api/agent-session/bindings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ taskId, agentPrincipalId, sessionId }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { bindingId: string };
}

async function createTask(
  projectId: string,
  title: string,
  number: number,
) {
  const [task] = await db
    .insert(schema.taskTable)
    .values({
      projectId,
      title,
      status: "to-do",
      number,
    })
    .returning();
  return task;
}

describe("agent session comment collaboration (SPEC-2026-11-30)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("creates an attributed unbound comment and projects the actor on read", async () => {
    const owner = await createWorkspaceMember();
    mockAuthenticatedSession(owner.user);
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const principal = await seedPrincipal(owner.user.id, "a");
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "session-author-a",
      agentPrincipalId: principal.id,
      title: "letter refactor",
    });
    const target = await createTask(project.id, "Target card", 1);
    const { app } = createApp();

    const response = await app.request("/api/agent-session/comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: target.id,
        content: "collab note from an unbound session",
        sessionId: "session-author-a",
      }),
    });
    expect(response.status).toBe(200);
    const created = (await response.json()) as {
      id: string;
      userId: string | null;
      agentActor: {
        actorType: string;
        sessionId?: string;
        hostId?: string;
        bindingAtCreation?: unknown;
      } | null;
    };
    expect(created.userId).toBe(owner.user.id);
    expect(created.agentActor?.actorType).toBe("agent_session");
    expect(created.agentActor?.sessionId).toBe("session-author-a");
    // Viewer-aware projection: no readable snapshot -> the key is absent.
    expect(created.agentActor?.bindingAtCreation).toBeUndefined();

    const [stored] = await db
      .select()
      .from(schema.activityTable)
      .where(eq(schema.activityTable.id, created.id));
    expect(stored.externalSource).toBe(AGENT_SESSION_SOURCE);
    const actorData = (stored.eventData as { agentActor?: Record<string, unknown> })
      .agentActor;
    expect(actorData?.actorType).toBe("agent_session");
    expect(actorData?.shareVisibilityAtCreation).toBe("member");
    expect(actorData?.bindingAtCreation).toBeNull();

    // Workspace reader projection: typed actor, raw eventData never passed.
    const feed = await app.request(`/api/activity/${target.id}`);
    expect(feed.status).toBe(200);
    const activities = (await feed.json()) as Array<{
      id: string;
      eventData?: Record<string, unknown> | null;
      agentActor?: { sessionId?: string } | null;
    }>;
    const projected = activities.find((activity) => activity.id === created.id);
    expect(projected?.agentActor?.sessionId).toBe("session-author-a");
    expect(projected?.eventData && "agentActor" in projected.eventData).toBe(
      false,
    );
  });

  it("fails closed for an unknown or stale unbound session", async () => {
    const owner = await createWorkspaceMember();
    mockAuthenticatedSession(owner.user);
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const principal = await seedPrincipal(owner.user.id, "b");
    const target = await createTask(project.id, "Freshness", 1);
    const { app } = createApp();

    const unknown = await app.request("/api/agent-session/comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: target.id,
        content: "no such session",
        sessionId: "session-ghost",
      }),
    });
    expect(unknown.status).toBe(403);

    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "session-stale",
      agentPrincipalId: principal.id,
    });
    await db
      .update(schema.agentSessionPresenceTable)
      .set({ lastSeenAt: new Date(Date.now() - 30 * 60_000) })
      .where(eq(schema.agentSessionPresenceTable.sessionId, "session-stale"));
    const stale = await app.request("/api/agent-session/comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: target.id,
        content: "stale presence",
        sessionId: "session-stale",
      }),
    });
    expect(stale.status).toBe(403);
  });

  it("rejects the generic route for a bound session and snapshots the root card on collaboration comments", async () => {
    const owner = await createWorkspaceMember();
    mockAuthenticatedSession(owner.user);
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const principal = await seedPrincipal(owner.user.id, "c");
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "session-bound-c",
      agentPrincipalId: principal.id,
      title: "bound session",
    });
    const root = await createTask(project.id, "Bound root", 1);
    const other = await createTask(project.id, "Other card", 2);
    const { app } = createApp();
    await bindCard(app, root.id, owner.user.id, "session-bound-c", principal.id);

    // Generic route fail-closed while bound.
    const generic = await app.request("/api/agent-session/comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: other.id,
        content: "bound sessions cannot use the generic route",
        sessionId: "session-bound-c",
      }),
    });
    expect(generic.status).toBe(409);

    // Collaboration route snapshots the author's OWN root card.
    const collab = await app.request("/api/agent-session/collaboration-comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: other.id,
        content: "cross-card comment while bound",
        sessionId: "session-bound-c",
      }),
    });
    expect(collab.status).toBe(200);
    const created = (await collab.json()) as {
      id: string;
      agentActor: { bindingAtCreation?: { taskId?: string } } | null;
    };
    expect(created.agentActor?.bindingAtCreation?.taskId).toBe(root.id);

    const [stored] = await db
      .select()
      .from(schema.activityTable)
      .where(eq(schema.activityTable.id, created.id));
    const actorData = (stored.eventData as { agentActor?: Record<string, unknown> })
      .agentActor;
    expect(actorData?.shareVisibilityAtCreation).toBe("bound_agent");

    // Reduced-share filter excludes bound_agent rows fail-closed and keeps
    // a plain member-authored comment untouched.
    expect(reducedShareExcludesAgentComment(stored)).toBe(true);
    const [humanRow] = await db
      .insert(schema.activityTable)
      .values({
        taskId: other.id,
        type: "comment",
        userId: owner.user.id,
        content: "human member note",
      })
      .returning();
    expect(reducedShareExcludesAgentComment(humanRow)).toBe(false);
  });

  it("strips forged agentActor from public writers and rejects the sentinel", async () => {
    const owner = await createWorkspaceMember();
    mockAuthenticatedSession(owner.user);
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const target = await createTask(project.id, "Forged", 1);
    const { app } = createApp();

    const forged = await app.request("/api/activity/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: target.id,
        userId: owner.user.id,
        message: null,
        type: "comment",
        eventData: {
          agentActor: { actorType: "agent_session", sessionId: "forged" },
        },
      }),
    });
    expect(forged.status).toBe(200);
    const [stored] = await db
      .select()
      .from(schema.activityTable)
      .where(
        and(
          eq(schema.activityTable.taskId, target.id),
          eq(schema.activityTable.type, "comment"),
        ),
      );
    const eventData = (stored?.eventData ?? {}) as Record<string, unknown>;
    expect("agentActor" in eventData).toBe(false);

    await expect(
      createExternalCommentActivity({
        taskId: target.id,
        content: "sentinel attempt",
        externalSource: AGENT_SESSION_SOURCE,
        externalUrl: "https://example.com/x",
        externalUserName: "attacker",
      }),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("delivers an agent comment only to a different session at version 1, with the original author in the claim", async () => {
    const owner = await createWorkspaceMember();
    mockAuthenticatedSession(owner.user);
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const authorPrincipal = await seedPrincipal(owner.user.id, "author");
    const recipientPrincipal = await seedPrincipal(owner.user.id, "recipient");
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "session-author-a",
      agentPrincipalId: authorPrincipal.id,
      title: "author session",
    });
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "session-recipient-b",
      agentPrincipalId: recipientPrincipal.id,
      title: "recipient session",
      commentDeliveryVersion: 1,
    });
    const recipientRoot = await createTask(project.id, "Recipient root", 1);
    const { app } = createApp();
    const binding = await bindCard(
      app,
      recipientRoot.id,
      owner.user.id,
      "session-recipient-b",
      recipientPrincipal.id,
    );

    // Author (unbound) comments onto the recipient's card.
    const created = await app.request("/api/agent-session/comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: recipientRoot.id,
        content: "hey recipient, take a look",
        sessionId: "session-author-a",
      }),
    });
    expect(created.status).toBe(200);
    const comment = (await created.json()) as { id: string };

    const queued = await app.request(
      `/api/agent-session/bindings/${binding.bindingId}/deliveries`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "session-recipient-b",
          generation: 1,
          commentId: comment.id,
          clientActionKey: `key-${comment.id}`,
        }),
      },
    );
    expect(queued.status).toBe(200);

    const claimed = await app.request(
      `/api/agent-session/bindings/${binding.bindingId}/deliveries/claim?sessionId=session-recipient-b&generation=1&waitMs=0`,
    );
    expect(claimed.status).toBe(200);
    const claim = (await claimed.json()) as {
      delivery: {
        content: string;
        commentAuthor?: {
          type: string;
          sessionId?: string;
          sessionTitle?: string;
          hostId?: string;
        };
      } | null;
    };
    expect(claim.delivery?.content).toBe("hey recipient, take a look");
    expect(claim.delivery?.commentAuthor?.type).toBe("agent_session");
    expect(claim.delivery?.commentAuthor?.sessionId).toBe("session-author-a");
    expect(claim.delivery?.commentAuthor?.sessionTitle).toBe("author session");
    expect(claim.delivery?.commentAuthor?.hostId).toBe("test-host");

    // A version-0 recipient cannot be queued agent deliveries.
    await db
      .update(schema.agentSessionPresenceTable)
      .set({ commentDeliveryVersion: 0 })
      .where(
        eq(
          schema.agentSessionPresenceTable.sessionId,
          "session-recipient-b",
        ),
      );
    const secondComment = await app.request("/api/agent-session/comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: recipientRoot.id,
        content: "another one",
        sessionId: "session-author-a",
      }),
    });
    const second = (await secondComment.json()) as { id: string };
    const queuedV0 = await app.request(
      `/api/agent-session/bindings/${binding.bindingId}/deliveries`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "session-recipient-b",
          generation: 1,
          commentId: second.id,
          clientActionKey: `key-${second.id}`,
        }),
      },
    );
    expect(queuedV0.status).toBe(409);

    // Same-session send is rejected at queue time.
    await db
      .update(schema.agentSessionPresenceTable)
      .set({ commentDeliveryVersion: 1 })
      .where(
        eq(
          schema.agentSessionPresenceTable.sessionId,
          "session-recipient-b",
        ),
      );
    const selfComment = await app.request(
      "/api/agent-session/collaboration-comments",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          taskId: recipientRoot.id,
          content: "from the bound session itself",
          sessionId: "session-recipient-b",
        }),
      },
    );
    expect(selfComment.status).toBe(200);
    const self = (await selfComment.json()) as { id: string };
    const queuedSelf = await app.request(
      `/api/agent-session/bindings/${binding.bindingId}/deliveries`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: "session-recipient-b",
          generation: 1,
          commentId: self.id,
          clientActionKey: `key-${self.id}`,
        }),
      },
    );
    expect(queuedSelf.status).toBe(404);
  });

  it("serves bounded source-card context only behind a trusted attribution", async () => {
    const owner = await createWorkspaceMember();
    const outsider = await createWorkspaceMember();
    mockAuthenticatedSessions(owner.user, { outsider: outsider.user });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const principal = await seedPrincipal(owner.user.id, "ctx");
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "session-ctx",
      agentPrincipalId: principal.id,
      title: "ctx session",
    });
    const sourceRoot = await createTask(project.id, "Source card", 1);
    await db
      .update(schema.taskTable)
      .set({ description: "source description" })
      .where(eq(schema.taskTable.id, sourceRoot.id));
    const other = await createTask(project.id, "Other card", 2);
    const { app } = createApp();
    await bindCard(app, sourceRoot.id, owner.user.id, "session-ctx", principal.id);

    const created = await app.request("/api/agent-session/collaboration-comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: other.id,
        content: "comment that remembers its root",
        sessionId: "session-ctx",
      }),
    });
    const comment = (await created.json()) as { id: string };

    // Trusted actor + allowed viewer: bounded card context.
    const ok = await app.request(
      `/api/agent-session/comments/${comment.id}/context`,
    );
    expect(ok.status).toBe(200);
    const context = (await ok.json()) as {
      card: { id: string; description: string | null };
      children: { items: unknown[] };
      comments: { items: unknown[] };
    };
    expect(context.card.id).toBe(sourceRoot.id);
    expect(context.card.description).toContain("source description");

    // Untrusted attribution (human comment) -> indistinguishable 404.
    const [humanComment] = await db
      .insert(schema.activityTable)
      .values({
        taskId: other.id,
        type: "comment",
        userId: owner.user.id,
        content: "human note",
      })
      .returning();
    const humanContext = await app.request(
      `/api/agent-session/comments/${humanComment.id}/context`,
    );
    expect(humanContext.status).toBe(404);

    // Outsider workspace viewer: same 404 shape, no metadata leak.
    const outsiderContext = await app.request(
      `/api/agent-session/comments/${comment.id}/context`,
      { headers: { authorization: "Bearer outsider" } },
    );
    expect(outsiderContext.status).toBe(404);
    const outsiderBody = await outsiderContext.text();
    expect(outsiderBody).not.toContain("Source card");
  });
});
