import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { fenceSessionMessagesForSourceBinding } from "../../apps/api/src/agent-session/delegation-service";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  bindDelegationParent,
  claimDelegationGrant,
  createDelegationTask,
  delegatedRequest,
  parentDelegationAction,
  prepareDelegationGrant,
  seedDelegationPresence,
  seedDelegationPrincipal,
  seedDelegationWorld,
} from "./helpers/delegation";

// SPEC-2026-12-06 T4: recipient authorization at enqueue and claim,
// hidden-source fencing, sender-self, and protocol-version gating.
describe("API integration: session message recipient scope", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  async function setupScope() {
    const world = await seedDelegationWorld();
    const { app } = createApp();
    const parentTask = await createDelegationTask({
      projectId: world.project.id,
      title: "Root",
      columnId: world.columns.todo.id,
    });
    const childA = await createDelegationTask({
      projectId: world.project.id,
      title: "Child A",
      parentTaskId: parentTask.id,
      columnId: world.columns.todo.id,
    });
    const childB = await createDelegationTask({
      projectId: world.project.id,
      title: "Child B",
      parentTaskId: parentTask.id,
      columnId: world.columns.todo.id,
    });
    const parent = await bindDelegationParent({
      app,
      world,
      taskId: parentTask.id,
    });
    return { world, app, parentTask, childA, childB, parent };
  }

  async function seedRecipient(
    setup: Awaited<ReturnType<typeof setupScope>>,
    sessionId: string,
    version: number,
  ) {
    const principal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId,
      agentPrincipalId: principal.id,
      commentDeliveryVersion: version,
      title: sessionId,
    });
    return principal;
  }

  const commentWithMention = async (
    setup: Awaited<ReturnType<typeof setupScope>>,
    input: {
      taskId: string;
      key: string;
      recipients: string[];
      content?: string;
      agentHidden?: boolean;
    },
  ) => {
    mockAuthenticatedSession(setup.world.user);
    return setup.app.request("/api/activity/comment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: input.taskId,
        comment: input.content ?? "mention body",
        clientActionKey: input.key,
        agentHidden: input.agentHidden ?? false,
        mentionSessionIds: input.recipients,
      }),
    });
  };

  it("creates no outbox rows without an explicit mention", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-1", 2);
    mockAuthenticatedSession(setup.world.user);
    const res = await setup.app.request("/api/activity/comment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: setup.parentTask.id,
        comment: "ordinary comment, no mention",
        clientActionKey: "plain-1",
      }),
    });
    expect(res.status).toBe(200);
    expect(await db.select().from(schema.agentSessionMessageTable)).toHaveLength(0);
  });

  it("rejects v1 recipients and hidden comments fail-closed", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-v1", 1);
    const v1 = await commentWithMention(setup, {
      taskId: setup.parentTask.id,
      key: "v1-1",
      recipients: ["recipient-v1"],
    });
    expect(v1.status).toBe(403);

    await seedRecipient(setup, "recipient-1", 2);
    const hidden = await commentWithMention(setup, {
      taskId: setup.parentTask.id,
      key: "hidden-1",
      recipients: ["recipient-1"],
      agentHidden: true,
    });
    expect(hidden.status).toBe(400);
    expect(await db.select().from(schema.agentSessionMessageTable)).toHaveLength(0);
  });

  it("claim returns the bounded payload only to the selected session", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-1", 2);
    const created = await commentWithMention(setup, {
      taskId: setup.childA.id,
      key: "claim-1",
      recipients: ["recipient-1"],
      content: "please review the subtask",
    });
    expect(created.status).toBe(200);
    const body = (await created.json()) as { id: string };

    mockAuthenticatedSession(setup.world.user);
    const wrong = await setup.app.request(
      "/api/agent-session/session-messages/claim",
      { headers: { "X-Kaneo-Pi-Session-Id": "someone-else" } },
    );
    expect(((await wrong.json()) as { message: unknown }).message).toBeNull();

    const right = await setup.app.request(
      "/api/agent-session/session-messages/claim",
      { headers: { "X-Kaneo-Pi-Session-Id": "recipient-1" } },
    );
    const claimed = (await right.json()) as {
      message: { commentId: string; content: string; taskId: string } | null;
    };
    expect(claimed.message?.commentId).toBe(body.id);
    expect(claimed.message?.content).toContain("please review");
    expect(claimed.message?.taskId).toBe(setup.childA.id);
  });

  it("edited source before claim goes stale with no payload", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-1", 2);
    const created = await commentWithMention(setup, {
      taskId: setup.parentTask.id,
      key: "edit-1",
      recipients: ["recipient-1"],
    });
    const body = (await created.json()) as { id: string };

    mockAuthenticatedSession(setup.world.user);
    const edit = await setup.app.request("/api/activity/comment", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        activityId: body.id,
        comment: "edited body after enqueue",
      }),
    });
    expect(edit.status).toBe(200);

    const claim = await setup.app.request(
      "/api/agent-session/session-messages/claim",
      { headers: { "X-Kaneo-Pi-Session-Id": "recipient-1" } },
    );
    expect(((await claim.json()) as { message: unknown }).message).toBeNull();
    const [row] = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.commentId, body.id));
    expect(row?.state).toBe("stale");
  });

  it("delegated recipient: sibling mention denied, parent-root mention delivered via capability", async () => {
    const setup = await setupScope();
    const childPrincipal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId: "delegated-child",
      agentPrincipalId: childPrincipal.id,
      commentDeliveryVersion: 2,
    });
    const prepared = await prepareDelegationGrant({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      rootTaskId: setup.childA.id,
      targetSessionId: "delegated-child",
    });
    const { inviteToken } = (await prepared.json()) as { inviteToken: string };
    const claimedRes = await claimDelegationGrant({
      app: setup.app,
      world: setup.world,
      inviteToken,
      sessionId: "delegated-child",
    });
    const claimed = (await claimedRes.json()) as { capabilityToken: string };

    const sibling = await commentWithMention(setup, {
      taskId: setup.childB.id,
      key: "sibling-1",
      recipients: ["delegated-child"],
    });
    expect(sibling.status).toBe(403);

    const parentMention = await commentWithMention(setup, {
      taskId: setup.parentTask.id,
      key: "parent-1",
      recipients: ["delegated-child"],
      content: "parent note for child",
    });
    expect(parentMention.status).toBe(200);

    const claim = await delegatedRequest({
      app: setup.app,
      world: setup.world,
      path: "/api/agent-session/session-messages/claim",
      token: claimed.capabilityToken,
      sessionId: "delegated-child",
      method: "GET",
    });
    expect(claim.status).toBe(200);
    const body = (await claim.json()) as {
      message: { content: string } | null;
    };
    expect(body.message?.content).toContain("parent note");
  });

  // Terra fp review 2026-12-12: sender-vs-claimant fingerprint equality
  // blocked every cross-credential delivery (delegated sender fingerprint
  // != ordinary recipient apikey). Claim authorization is recipient
  // session + account + permission re-checks under lock instead.
  it("delegated sender mention claims by ordinary recipient with a different credential", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-1", 2);
    const childPrincipal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId: "delegated-child",
      agentPrincipalId: childPrincipal.id,
      commentDeliveryVersion: 2,
    });
    const prepared = await prepareDelegationGrant({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      rootTaskId: setup.childA.id,
      targetSessionId: "delegated-child",
    });
    const { inviteToken } = (await prepared.json()) as { inviteToken: string };
    const claimedRes = await claimDelegationGrant({
      app: setup.app,
      world: setup.world,
      inviteToken,
      sessionId: "delegated-child",
    });
    const claimed = (await claimedRes.json()) as { capabilityToken: string };
    const sent = await delegatedRequest({
      app: setup.app,
      world: setup.world,
      path: "/api/agent-session/delegations/me/comment",
      token: claimed.capabilityToken,
      sessionId: "delegated-child",
      method: "POST",
      body: {
        taskId: setup.childA.id,
        content: "cross-credential mention",
        mentionSessionIds: ["recipient-1"],
        clientActionKey: "xcred-1",
      },
    });
    expect(sent.status).toBe(200);
    const [row] = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.recipientSessionId, "recipient-1"));
    expect(row?.credentialFingerprint).toBeNull();
    const rawKey = "recipient-claim-key";
    const hashed = createHash("sha256")
      .update(rawKey)
      .digest("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    await db.insert(schema.apikeyTable).values({
      id: "recipient-key-1",
      key: hashed,
      referenceId: setup.world.user.id,
      userId: setup.world.user.id,
      enabled: true,
      permissions: JSON.stringify({ task: ["read", "update"] }),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const claim = await setup.app.request("/api/agent-session/session-messages/claim", {
      headers: {
        authorization: `Bearer ${rawKey}`,
        "X-Kaneo-Pi-Session-Id": "recipient-1",
      },
    });
    expect(claim.status).toBe(200);
    const claimBody = (await claim.json()) as {
      message: { content: string } | null;
    };
    expect(claimBody.message?.content).toContain("cross-credential mention");
    const [after] = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.id, row!.id));
    expect(after?.state).toBe("claimed");
  });

  // Terra final review (blocker): a claim presenting an apiKey without
  // task:read is a credential-global denial — the row must stay queued
  // for a properly scoped key, not be terminalized by the bad claim.
  it("claim with scope-less apiKey is refused without staling the row", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-1", 2);
    const sent = await commentWithMention(setup, {
      taskId: setup.childA.id,
      key: "scope-1",
      recipients: ["recipient-1"],
      content: "scope guard mention",
    });
    expect(sent.status).toBe(200);
    const rawKey = "recipient-noscope-key";
    const hashed = createHash("sha256")
      .update(rawKey)
      .digest("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    await db.insert(schema.apikeyTable).values({
      id: "recipient-noscope-key-1",
      key: hashed,
      referenceId: setup.world.user.id,
      userId: setup.world.user.id,
      enabled: true,
      permissions: JSON.stringify({ task: ["update"] }),
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    const refused = await setup.app.request("/api/agent-session/session-messages/claim", {
      headers: {
        authorization: `Bearer ${rawKey}`,
        "X-Kaneo-Pi-Session-Id": "recipient-1",
      },
    });
    expect(refused.status).toBe(403);
    const [row] = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.recipientSessionId, "recipient-1"));
    expect(row?.state).toBe("queued");
    const claim = await setup.app.request("/api/agent-session/session-messages/claim", {
      headers: {
        authorization: `Bearer ${setup.world.apiKey}`,
        "X-Kaneo-Pi-Session-Id": "recipient-1",
      },
    });
    expect(claim.status).toBe(200);
    const claimBody = (await claim.json()) as {
      message: { content: string } | null;
    };
    expect(claimBody.message?.content).toContain("scope guard mention");
  });

  // Terra gate review: with waitMs=0 the claim must still drain a
  // poisoned head (comment edited after enqueue → integrity stale) and
  // deliver the next valid row in the SAME request.
  it("waitMs=0 claim drains an integrity-stale head and delivers the next row", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-1", 2);
    const first = await commentWithMention(setup, {
      taskId: setup.childA.id,
      key: "drain-1",
      recipients: ["recipient-1"],
      content: "first mention will be edited",
    });
    expect(first.status).toBe(200);
    const second = await commentWithMention(setup, {
      taskId: setup.childA.id,
      key: "drain-2",
      recipients: ["recipient-1"],
      content: "second mention survives",
    });
    expect(second.status).toBe(200);
    const rows = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .orderBy(schema.agentSessionMessageTable.createdAt);
    expect(rows).toHaveLength(2);
    await db
      .update(schema.activityTable)
      .set({ content: "edited after enqueue" })
      .where(eq(schema.activityTable.id, rows[0]!.commentId));
    const claim = await setup.app.request(
      "/api/agent-session/session-messages/claim?waitMs=0",
      {
        headers: {
          authorization: `Bearer ${setup.world.apiKey}`,
          "X-Kaneo-Pi-Session-Id": "recipient-1",
        },
      },
    );
    expect(claim.status).toBe(200);
    const claimBody = (await claim.json()) as {
      message: { content: string } | null;
    };
    expect(claimBody.message?.content).toContain("second mention survives");
    const after = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .orderBy(schema.agentSessionMessageTable.createdAt);
    expect(after[0]?.state).toBe("stale");
    expect(after[1]?.state).toBe("claimed");
  });

  // Terra gate-11: history must return the NEWEST 50 attempts, not the
  // oldest 50 — otherwise current state vanishes behind stale rows.
  it("receipt history returns the newest 50 attempts", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-1", 2);
    const sent = await commentWithMention(setup, {
      taskId: setup.childA.id,
      key: "hist-1",
      recipients: ["recipient-1"],
      content: "history window mention",
    });
    expect(sent.status).toBe(200);
    const [original] = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.recipientSessionId, "recipient-1"));
    const base = original!.createdAt.getTime();
    for (let i = 1; i <= 54; i += 1) {
      await db.insert(schema.agentSessionMessageTable).values({
        commentId: original!.commentId,
        taskId: original!.taskId,
        recipientSessionId: original!.recipientSessionId,
        recipientPrincipalId: original!.recipientPrincipalId,
        senderUserId: original!.senderUserId,
        senderSessionId: original!.senderSessionId,
        attemptId: `clone-${i}`,
        clientActionKey: `clone-${i}`,
        resendActionKey: null,
        credentialFingerprint: null,
        authMode: null,
        sourceBindingId: null,
        sourceBindingGeneration: null,
        commentUpdatedAt: original!.commentUpdatedAt,
        commentContentHash: original!.commentContentHash,
        state: "expired",
        createdAt: new Date(base + i * 60_000),
        expiresAt: new Date(base - 60_000),
        updatedAt: new Date(base + i * 60_000),
      });
    }
    const historyRes = await setup.app.request(
      `/api/agent-session/session-messages/by-comment/${original!.commentId}`,
      { headers: { authorization: `Bearer ${setup.world.apiKey}` } },
    );
    expect(historyRes.status).toBe(200);
    const history = (await historyRes.json()) as {
      attempts: Array<{ clientActionKey: string | null }>;
    };
    expect(history.attempts).toHaveLength(50);
    expect(history.attempts[0]?.clientActionKey).toBe("clone-5");
    expect(history.attempts.at(-1)?.clientActionKey).toBe("clone-54");
    expect(history.attempts.some((a) => a.clientActionKey === "hist-1")).toBe(false);
  });

  // Terra gate-12: resend carries the attempt the caller saw; a stale
  // expected id (another tab already resent) is refused instead of
  // silently duplicating.
  it("resend with a superseded expected attempt is refused", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-1", 2);
    const sent = await commentWithMention(setup, {
      taskId: setup.childA.id,
      key: "resend-occ-1",
      recipients: ["recipient-1"],
      content: "occ mention",
    });
    expect(sent.status).toBe(200);
    const [first] = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.recipientSessionId, "recipient-1"));
    await db
      .update(schema.agentSessionMessageTable)
      .set({ state: "expired" })
      .where(eq(schema.agentSessionMessageTable.id, first!.id));
    const resend = (key: string, expected: string) =>
      setup.app.request("/api/agent-session/session-messages/resend", {
        method: "POST",
        headers: {
          authorization: `Bearer ${setup.world.apiKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          commentId: first!.commentId,
          recipientSessionId: "recipient-1",
          resendActionKey: key,
          expectedLatestAttemptId: expected,
        }),
      });
    const okRes = await resend("occ-2", first!.id);
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { receipt: { messageId: string } };
    const staleRes = await resend("occ-3", first!.id);
    expect(staleRes.status).toBe(409);
    // B is still queued (in flight) — resend refuses until it settles.
    const inFlightRes = await resend("occ-4", okBody.receipt.messageId);
    expect(inFlightRes.status).toBe(409);
    await db
      .update(schema.agentSessionMessageTable)
      .set({ state: "expired" })
      .where(eq(schema.agentSessionMessageTable.id, okBody.receipt.messageId));
    const freshRes = await resend("occ-5", okBody.receipt.messageId);
    expect(freshRes.status).toBe(200);
  });

  // Terra gate-13: a task:update parent replaying its own resend key
  // (lost response) gets the duplicate receipt, not a sender 409.
  it("non-sender parent replaying a resend key gets the duplicate receipt", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-1", 2);
    const sent = await commentWithMention(setup, {
      taskId: setup.childA.id,
      key: "replay-orig-1",
      recipients: ["recipient-1"],
      content: "replay mention",
    });
    expect(sent.status).toBe(200);
    const [first] = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.recipientSessionId, "recipient-1"));
    await db
      .update(schema.agentSessionMessageTable)
      .set({ state: "expired" })
      .where(eq(schema.agentSessionMessageTable.id, first!.id));
    const parentUserId = `user-${Math.random().toString(36).slice(2, 10)}`;
    const [parentUser] = await db
      .insert(schema.userTable)
      .values({
        id: parentUserId,
        email: `${parentUserId}@example.com`,
        emailVerified: true,
        name: "Parent User",
      })
      .returning();
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: setup.world.workspace.id,
      userId: parentUser!.id,
      role: "admin",
      joinedAt: new Date(),
    });
    mockAuthenticatedSession(parentUser!);
    const resendAsParent = () =>
      setup.app.request("/api/agent-session/session-messages/resend", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commentId: first!.commentId,
          recipientSessionId: "recipient-1",
          resendActionKey: "parent-replay-key",
          expectedLatestAttemptId: first!.id,
        }),
      });
    const firstRes = await resendAsParent();
    expect(firstRes.status).toBe(200);
    const firstBody = (await firstRes.json()) as {
      duplicate: boolean;
      receipt: { messageId: string };
    };
    expect(firstBody.duplicate).toBe(false);
    const replayRes = await resendAsParent();
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as {
      duplicate: boolean;
      receipt: { messageId: string };
    };
    expect(replayBody.duplicate).toBe(true);
    expect(replayBody.receipt.messageId).toBe(firstBody.receipt.messageId);
  });

  it("legacy queued row carrying a sender fingerprint still claims", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-1", 2);
    const childPrincipal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId: "delegated-child",
      agentPrincipalId: childPrincipal.id,
      commentDeliveryVersion: 2,
    });
    const prepared = await prepareDelegationGrant({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      rootTaskId: setup.childA.id,
      targetSessionId: "delegated-child",
    });
    const { inviteToken } = (await prepared.json()) as { inviteToken: string };
    const claimedRes = await claimDelegationGrant({
      app: setup.app,
      world: setup.world,
      inviteToken,
      sessionId: "delegated-child",
    });
    const claimed = (await claimedRes.json()) as { capabilityToken: string };
    const sent = await delegatedRequest({
      app: setup.app,
      world: setup.world,
      path: "/api/agent-session/delegations/me/comment",
      token: claimed.capabilityToken,
      sessionId: "delegated-child",
      method: "POST",
      body: {
        taskId: setup.childA.id,
        content: "legacy fingerprint row mention",
        mentionSessionIds: ["recipient-1"],
        clientActionKey: "xcred-legacy-1",
      },
    });
    expect(sent.status).toBe(200);
    const [row] = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.recipientSessionId, "recipient-1"));
    // Simulate a pre-fix production row carrying the SENDER fingerprint.
    await db
      .update(schema.agentSessionMessageTable)
      .set({ credentialFingerprint: "delegated:legacy-grant:0123456789abcdef" })
      .where(eq(schema.agentSessionMessageTable.id, row!.id));
    const claim = await setup.app.request("/api/agent-session/session-messages/claim", {
      headers: {
        authorization: `Bearer ${setup.world.apiKey}`,
        "X-Kaneo-Pi-Session-Id": "recipient-1",
      },
    });
    expect(claim.status).toBe(200);
    const claimBody = (await claim.json()) as {
      message: { content: string } | null;
    };
    expect(claimBody.message?.content).toContain("legacy fingerprint row");
  });

  // Owner UAT 2026-12-12: revoking a binding must fence only mail to
  // that binding's own session and its grant children — mentions
  // addressed to independent sessions survive and stay claimable.
  it("source-binding fence spares independent recipients but fences grant children", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-1", 2);
    const childPrincipal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId: "delegated-child",
      agentPrincipalId: childPrincipal.id,
      commentDeliveryVersion: 2,
    });
    const prepared = await prepareDelegationGrant({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      rootTaskId: setup.childA.id,
      targetSessionId: "delegated-child",
    });
    const { inviteToken } = (await prepared.json()) as { inviteToken: string };
    await claimDelegationGrant({
      app: setup.app,
      world: setup.world,
      inviteToken,
      sessionId: "delegated-child",
    });
    const sent = await commentWithMention(setup, {
      taskId: setup.childA.id,
      key: "fence-scope-1",
      recipients: ["recipient-1", "delegated-child"],
      content: "fence scope mention",
    });
    expect(sent.status).toBe(200);
    const before = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .orderBy(schema.agentSessionMessageTable.createdAt);
    expect(before).toHaveLength(2);
    await db.transaction(async (tx) => {
      await fenceSessionMessagesForSourceBinding(tx, setup.parent.bindingId);
    });
    const after = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .orderBy(schema.agentSessionMessageTable.createdAt);
    const byRecipient = new Map(after.map((row) => [row.recipientSessionId, row.state]));
    expect(byRecipient.get("recipient-1")).toBe("queued");
    expect(byRecipient.get("delegated-child")).toBe("stale");
    const claim = await setup.app.request("/api/agent-session/session-messages/claim", {
      headers: {
        authorization: `Bearer ${setup.world.apiKey}`,
        "X-Kaneo-Pi-Session-Id": "recipient-1",
      },
    });
    expect(claim.status).toBe(200);
    const claimBody = (await claim.json()) as {
      message: { content: string } | null;
    };
    expect(claimBody.message?.content).toContain("fence scope mention");
  });

  it("ancestor hidden before claim returns no payload and marks stale", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-1", 2);
    const grandchild = await createDelegationTask({
      projectId: setup.world.project.id,
      title: "Grandchild",
      parentTaskId: setup.childA.id,
      columnId: setup.world.columns.todo.id,
    });
    const created = await commentWithMention(setup, {
      taskId: grandchild.id,
      key: "hidden-ancestry-1",
      recipients: ["recipient-1"],
    });
    expect(created.status).toBe(200);
    const body = (await created.json()) as { id: string };
    await db
      .update(schema.taskTable)
      .set({ agentHidden: true })
      .where(eq(schema.taskTable.id, setup.childA.id));
    mockAuthenticatedSession(setup.world.user);
    const claim = await setup.app.request("/api/agent-session/session-messages/claim", {
      headers: { "X-Kaneo-Pi-Session-Id": "recipient-1" },
    });
    expect(((await claim.json()) as { message: unknown }).message).toBeNull();
    const [row] = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.commentId, body.id));
    expect(row?.state).toBe("stale");
  });

  async function setupDelegatedMention() {
    const setup = await setupScope();
    const childPrincipal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId: "delegated-child",
      agentPrincipalId: childPrincipal.id,
      commentDeliveryVersion: 2,
    });
    const prepared = await prepareDelegationGrant({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      rootTaskId: setup.childA.id,
      targetSessionId: "delegated-child",
    });
    const { inviteToken, grantId } = (await prepared.json()) as {
      inviteToken: string;
      grantId: string;
    };
    const claimedRes = await claimDelegationGrant({
      app: setup.app,
      world: setup.world,
      inviteToken,
      sessionId: "delegated-child",
    });
    const claimed = (await claimedRes.json()) as { capabilityToken: string };
    return { ...setup, grantId, capabilityToken: claimed.capabilityToken };
  }

  it("invalidation before claim commit: revoke first -> no payload, row stale", async () => {
    const setup = await setupDelegatedMention();
    const created = await commentWithMention(setup, {
      taskId: setup.childA.id,
      key: "race-revoke-first",
      recipients: ["delegated-child"],
    });
    expect(created.status).toBe(200);
    const body = (await created.json()) as { id: string };
    const revoked = await parentDelegationAction({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      path: "/api/agent-session/delegations/revoke",
      grantId: setup.grantId,
    });
    expect(revoked.status).toBe(200);
    const claim = await delegatedRequest({
      app: setup.app,
      world: setup.world,
      path: "/api/agent-session/session-messages/claim",
      token: setup.capabilityToken,
      sessionId: "delegated-child",
      method: "GET",
    });
    expect([401, 403, 409]).toContain(claim.status);
    const [row] = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.commentId, body.id));
    expect(row?.state).toBe("stale");
  });

  it("claim commit before invalidation: payload returned, revoke -> unknown, late ack cannot upgrade", async () => {
    const setup = await setupDelegatedMention();
    const created = await commentWithMention(setup, {
      taskId: setup.childA.id,
      key: "race-claim-first",
      recipients: ["delegated-child"],
      content: "claim first payload",
    });
    expect(created.status).toBe(200);
    const body = (await created.json()) as { id: string };
    const claim = await delegatedRequest({
      app: setup.app,
      world: setup.world,
      path: "/api/agent-session/session-messages/claim",
      token: setup.capabilityToken,
      sessionId: "delegated-child",
      method: "GET",
    });
    expect(claim.status).toBe(200);
    const claimed = (await claim.json()) as {
      message: { messageId: string; content: string } | null;
    };
    expect(claimed.message?.content).toContain("claim first payload");
    const messageId = claimed.message!.messageId;
    const revoked = await parentDelegationAction({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      path: "/api/agent-session/delegations/revoke",
      grantId: setup.grantId,
    });
    expect(revoked.status).toBe(200);
    const [afterRevoke] = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.commentId, body.id));
    expect(afterRevoke?.state).toBe("unknown");
    mockAuthenticatedSession(setup.world.user);
    const lateAck = await setup.app.request(
      "/api/agent-session/session-messages/ack",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Kaneo-Pi-Session-Id": "delegated-child",
        },
        body: JSON.stringify({ messageId, outcome: "enqueued" }),
      },
    );
    // Owner-key ack after revoke is guard-blocked (403); either way the
    // terminal unknown receipt must not be upgraded by the late ack.
    expect([200, 403]).toContain(lateAck.status);
    const [finalRow] = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .where(eq(schema.agentSessionMessageTable.commentId, body.id));
    expect(finalRow?.state).toBe("unknown");
  });

  it("receipt history is reloadable by comment id", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-1", 2);
    const created = await commentWithMention(setup, {
      taskId: setup.parentTask.id,
      key: "history-1",
      recipients: ["recipient-1"],
    });
    const body = (await created.json()) as { id: string };
    mockAuthenticatedSession(setup.world.user);
    const history = await setup.app.request(
      `/api/agent-session/session-messages/by-comment/${body.id}`,
    );
    expect(history.status).toBe(200);
    const data = (await history.json()) as {
      attempts: Array<{ state: string; recipientSessionId: string }>;
    };
    expect(data.attempts).toHaveLength(1);
    expect(data.attempts[0]?.state).toBe("queued");
    expect(data.attempts[0]?.recipientSessionId).toBe("recipient-1");
  });

  // UAT 2026-12-12 regression: bound-card scoped comment routes silently
  // dropped session mentions (no mentionSessionIds accepted), so a parent
  // session could never wake a delegated child from its own comment tools
  // even with a <kaneo-session-mention> tag in the content.
  it("bound-card scoped comments enqueue mentions from explicit mentionSessionIds", async () => {
    const setup = await setupScope();
    await seedRecipient(setup, "recipient-card", 2);
    mockAuthenticatedSession(setup.world.user);
    const ctx = {
      bindingId: setup.parent.bindingId,
      sessionId: setup.parent.sessionId,
      generation: setup.parent.bindingGeneration,
    };
    const res = await setup.app.request(
      `/api/agent-session/card/subtasks/${setup.childA.id}/comments/create`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...ctx,
          content: "wake please",
          mentionSessionIds: ["recipient-card"],
        }),
      },
    );
    expect(res.status).toBe(200);
    const rows = await db.select().from(schema.agentSessionMessageTable);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.recipientSessionId).toBe("recipient-card");
    expect(rows[0]?.taskId).toBe(setup.childA.id);
    expect(rows[0]?.state).toBe("queued");

    const rootRes = await setup.app.request(
      "/api/agent-session/card/comments/create",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...ctx,
          content: "root wake please",
          mentionSessionIds: ["recipient-card"],
        }),
      },
    );
    expect(rootRes.status).toBe(200);
    const rowsAfterRoot = await db
      .select()
      .from(schema.agentSessionMessageTable);
    expect(rowsAfterRoot).toHaveLength(2);
    expect(rowsAfterRoot[1]?.taskId).toBe(setup.parentTask.id);
  });
});
