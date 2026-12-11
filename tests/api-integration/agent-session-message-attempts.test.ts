import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  bindDelegationParent,
  createDelegationTask,
  seedDelegationPresence,
  seedDelegationPrincipal,
  seedDelegationWorld,
} from "./helpers/delegation";

// SPEC-2026-12-06 T4: outbox idempotency, attempt receipts, resend rules,
// claim-commit disclosure boundary, enqueued preservation on rebind.
describe("API integration: session message attempts", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  async function setupMentions() {
    const world = await seedDelegationWorld();
    const { app } = createApp();
    const parentTask = await createDelegationTask({
      projectId: world.project.id,
      title: "Root",
      columnId: world.columns.todo.id,
    });
    const recipientPrincipal = await seedDelegationPrincipal(world.user.id);
    await seedDelegationPresence({
      sessionId: "recipient-1",
      agentPrincipalId: recipientPrincipal.id,
      commentDeliveryVersion: 2,
      title: "Recipient",
    });
    const comment = async (
      key: string,
      content = "hello recipient",
      recipients: string[] = ["recipient-1"],
    ) => {
      mockAuthenticatedSession(world.user);
      return app.request("/api/activity/comment", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          taskId: parentTask.id,
          comment: content,
          clientActionKey: key,
          mentionSessionIds: recipients,
        }),
      });
    };
    const claim = async (sessionId = "recipient-1") => {
      mockAuthenticatedSession(world.user);
      return app.request("/api/agent-session/session-messages/claim", {
        headers: { "X-Kaneo-Pi-Session-Id": sessionId },
      });
    };
    const ack = async (messageId: string, outcome: string) => {
      mockAuthenticatedSession(world.user);
      return app.request("/api/agent-session/session-messages/ack", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Kaneo-Pi-Session-Id": "recipient-1",
        },
        body: JSON.stringify({ messageId, outcome }),
      });
    };
    const rowsFor = async (commentId: string) =>
      db
        .select()
        .from(schema.agentSessionMessageTable)
        .where(eq(schema.agentSessionMessageTable.commentId, commentId));
    return { world, app, parentTask, comment, claim, ack, rowsFor };
  }

  it("replays the same clientActionKey to the same comment and attempt; changed recipients conflict", async () => {
    const setup = await setupMentions();
    const first = await setup.comment("key-1");
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as {
      id: string;
      sessionMessageReceipts?: Array<{ messageId: string }>;
    };
    expect(firstBody.sessionMessageReceipts).toHaveLength(1);

    const replay = await setup.comment("key-1");
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as { id: string };
    expect(replayBody.id).toBe(firstBody.id);
    expect(await setup.rowsFor(firstBody.id)).toHaveLength(1);

    const conflict = await setup.comment("key-1", "hello recipient", [
      "recipient-1",
      "other-session",
    ]);
    expect(conflict.status).toBe(409);
  });

  it("explicit resend after enqueued creates a distinct preserved attempt; key replay returns it", async () => {
    const setup = await setupMentions();
    const created = await setup.comment("key-2");
    const body = (await created.json()) as { id: string };

    const claimRes = await setup.claim();
    const claimed = (await claimRes.json()) as {
      message: { messageId: string } | null;
    };
    expect(claimed.message?.messageId).toBeTruthy();
    const ackRes = await setup.ack(claimed.message!.messageId, "enqueued");
    expect(ackRes.status).toBe(200);

    mockAuthenticatedSession(setup.world.user);
    const resend = await setup.app.request(
      "/api/agent-session/session-messages/resend",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commentId: body.id,
          recipientSessionId: "recipient-1",
          resendActionKey: "resend-1",
        }),
      },
    );
    expect(resend.status).toBe(200);
    const resendBody = (await resend.json()) as {
      duplicate: boolean;
      receipt: { messageId: string; state: string };
    };
    expect(resendBody.duplicate).toBe(false);
    expect(resendBody.receipt.state).toBe("queued");

    const rows = await setup.rowsFor(body.id);
    expect(rows).toHaveLength(2);
    expect(rows.some((row) => row.state === "enqueued")).toBe(true);

    const replay = await setup.app.request(
      "/api/agent-session/session-messages/resend",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commentId: body.id,
          recipientSessionId: "recipient-1",
          resendActionKey: "resend-1",
        }),
      },
    );
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as {
      duplicate: boolean;
      receipt: { messageId: string };
    };
    expect(replayBody.duplicate).toBe(true);
    expect(replayBody.receipt.messageId).toBe(resendBody.receipt.messageId);
    expect(await setup.rowsFor(body.id)).toHaveLength(2);
  });

  it("resend while queued is rejected", async () => {
    const setup = await setupMentions();
    const created = await setup.comment("key-3");
    const body = (await created.json()) as { id: string };
    mockAuthenticatedSession(setup.world.user);
    const resend = await setup.app.request(
      "/api/agent-session/session-messages/resend",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commentId: body.id,
          recipientSessionId: "recipient-1",
          resendActionKey: "resend-early",
        }),
      },
    );
    expect(resend.status).toBe(409);
  });

  it("expired claim lease becomes terminal unknown and a late ack cannot upgrade it", async () => {
    const setup = await setupMentions();
    const created = await setup.comment("key-4");
    const body = (await created.json()) as { id: string };
    const claimRes = await setup.claim();
    const claimed = (await claimRes.json()) as {
      message: { messageId: string };
    };
    await db
      .update(schema.agentSessionMessageTable)
      .set({ claimedLeaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(
        eq(schema.agentSessionMessageTable.id, claimed.message.messageId),
      );

    // Next claim transitions the expired lease to unknown and returns nothing.
    const second = await setup.claim();
    const secondBody = (await second.json()) as { message: unknown };
    expect(secondBody.message).toBeNull();
    const [row] = await setup.rowsFor(body.id);
    expect(row?.state).toBe("unknown");

    const lateAck = await setup.ack(claimed.message.messageId, "enqueued");
    expect(lateAck.status).toBe(200);
    const [after] = await setup.rowsFor(body.id);
    expect(after?.state).toBe("unknown");
  });

  it("resend after unknown creates a fresh attempt; same key replays and different payload conflicts", async () => {
    const setup = await setupMentions();
    const otherPrincipal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId: "recipient-2",
      agentPrincipalId: otherPrincipal.id,
      commentDeliveryVersion: 2,
    });
    const created = await setup.comment("key-unknown-1");
    const body = (await created.json()) as { id: string };
    const claimRes = await setup.claim();
    const claimed = (await claimRes.json()) as {
      message: { messageId: string };
    };
    await db
      .update(schema.agentSessionMessageTable)
      .set({ claimedLeaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(
        eq(schema.agentSessionMessageTable.id, claimed.message.messageId),
      );
    const second = await setup.claim();
    expect(((await second.json()) as { message: unknown }).message).toBeNull();

    const resend = async (key: string, recipient: string) => {
      mockAuthenticatedSession(setup.world.user);
      return setup.app.request("/api/agent-session/session-messages/resend", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commentId: body.id,
          recipientSessionId: recipient,
          resendActionKey: key,
        }),
      });
    };
    const resent = await resend("resend-unknown-1", "recipient-1");
    expect(resent.status).toBe(200);
    const resentBody = (await resent.json()) as {
      duplicate: boolean;
      receipt: { messageId: string; state: string };
    };
    expect(resentBody.duplicate).toBe(false);
    expect(resentBody.receipt.state).toBe("queued");

    const replay = await resend("resend-unknown-1", "recipient-1");
    expect(replay.status).toBe(200);
    const replayBody = (await replay.json()) as {
      duplicate: boolean;
      receipt: { messageId: string };
    };
    expect(replayBody.duplicate).toBe(true);
    expect(replayBody.receipt.messageId).toBe(resentBody.receipt.messageId);
    expect(await setup.rowsFor(body.id)).toHaveLength(2);

    const conflict = await resend("resend-unknown-1", "recipient-2");
    expect(conflict.status).toBe(409);
    expect(await setup.rowsFor(body.id)).toHaveLength(2);
  });

  it("resend after expiry creates a fresh attempt and preserves the expired one", async () => {
    const setup = await setupMentions();
    const created = await setup.comment("key-expired-1");
    const body = (await created.json()) as { id: string };
    await db
      .update(schema.agentSessionMessageTable)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(schema.agentSessionMessageTable.commentId, body.id));
    mockAuthenticatedSession(setup.world.user);
    const resend = await setup.app.request(
      "/api/agent-session/session-messages/resend",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commentId: body.id,
          recipientSessionId: "recipient-1",
          resendActionKey: "resend-expired-1",
        }),
      },
    );
    expect(resend.status).toBe(200);
    const rows = await setup.rowsFor(body.id);
    expect(rows).toHaveLength(2);
    expect(rows.some((row) => row.state === "expired")).toBe(true);
    expect(rows.some((row) => row.state === "queued")).toBe(true);
  });

  it("parent rebind fences queued to stale but preserves enqueued receipts", async () => {
    const setup = await setupMentions();
    const parent = await bindDelegationParent({
      app: setup.app,
      world: setup.world,
      taskId: setup.parentTask.id,
    });
    void parent;

    const enqueuedComment = await setup.comment("key-5");
    const enqueuedBody = (await enqueuedComment.json()) as { id: string };
    const queuedComment = await setup.comment("key-6");
    const queuedBody = (await queuedComment.json()) as { id: string };

    const claimRes = await setup.claim();
    const claimed = (await claimRes.json()) as {
      message: { messageId: string; commentId: string };
    };
    expect(claimed.message.commentId).toBe(enqueuedBody.id);
    await setup.ack(claimed.message.messageId, "enqueued");

    // Rebind root to a fresh parent session.
    const newPrincipal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId: "parent-2",
      agentPrincipalId: newPrincipal.id,
    });
    mockAuthenticatedSession(setup.world.user);
    const rebind = await setup.app.request("/api/agent-session/bindings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: setup.parentTask.id,
        agentPrincipalId: newPrincipal.id,
        sessionId: "parent-2",
      }),
    });
    expect(rebind.status).toBe(200);

    const [enqueuedRow] = await setup.rowsFor(enqueuedBody.id);
    const [queuedRow] = await setup.rowsFor(queuedBody.id);
    expect(enqueuedRow?.state).toBe("enqueued");
    expect(queuedRow?.state).toBe("stale");
  });
});
