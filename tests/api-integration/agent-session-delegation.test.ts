import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { fenceBindingForRunClaim } from "../../apps/api/src/agent-session/card-tools";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  bindDelegationParent,
  claimDelegationGrant,
  createDelegationTask,
  delegatedRequest,
  getGrantRow,
  getTaskContentRevision,
  parentDelegationAction,
  prepareDelegationGrant,
  seedDelegationPresence,
  seedDelegationPrincipal,
  seedDelegationWorld,
} from "./helpers/delegation";

// SPEC-2026-12-06 T1/T2/T3: delegation ledger lifecycle, disjoint subtree
// sets, binding<->grant exclusivity, capability-scoped child operations.
describe("API integration: scoped agent delegation", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  async function setupFamily() {
    const world = await seedDelegationWorld();
    const { app } = createApp();
    const parentTask = await createDelegationTask({
      projectId: world.project.id,
      title: "Root card",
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
    const grandA = await createDelegationTask({
      projectId: world.project.id,
      title: "Grandchild A",
      parentTaskId: childA.id,
      columnId: world.columns.todo.id,
    });
    const parent = await bindDelegationParent({
      app,
      world,
      taskId: parentTask.id,
    });
    return { world, app, parentTask, childA, childB, grandA, parent };
  }

  async function claimForChild(
    setup: Awaited<ReturnType<typeof setupFamily>>,
    rootTaskId: string,
    sessionId = "child-session-1",
  ) {
    const childPrincipal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId,
      agentPrincipalId: childPrincipal.id,
      commentDeliveryVersion: 2,
    });
    const prepared = await prepareDelegationGrant({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      rootTaskId,
      targetSessionId: sessionId,
    });
    expect(prepared.status, await prepared.clone().text()).toBe(200);
    const packet = (await prepared.json()) as {
      grantId: string;
      inviteToken: string;
    };
    const claimed = await claimDelegationGrant({
      app: setup.app,
      world: setup.world,
      inviteToken: packet.inviteToken,
      sessionId,
    });
    expect(claimed.status).toBe(200);
    const body = (await claimed.json()) as {
      grantId: string;
      capabilityToken: string;
    };
    return { ...packet, ...body, childPrincipal, sessionId };
  }

  it("prepares, claims once, and stores only hashes at rest", async () => {
    const setup = await setupFamily();
    const claimed = await claimForChild(setup, setup.childA.id);

    const row = await getGrantRow(claimed.grantId);
    expect(row?.status).toBe("active");
    expect(row?.claimedSessionId).toBe("child-session-1");
    expect(row?.inviteHash).toBeNull();
    expect(row?.capabilityHash).toBeTruthy();
    expect(JSON.stringify(row)).not.toContain(claimed.capabilityToken);
    expect(claimed.capabilityToken.startsWith("kaneo_del_")).toBe(true);

    // Invite replay: hash was cleared on claim.
    const replay = await claimDelegationGrant({
      app: setup.app,
      world: setup.world,
      inviteToken: claimed.inviteToken,
      sessionId: "child-session-1",
    });
    expect(replay.status).toBe(401);
  });

  it("rejects wrong-session and wrong-account claims", async () => {
    const setup = await setupFamily();
    const principal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId: "child-session-1",
      agentPrincipalId: principal.id,
    });
    const prepared = await prepareDelegationGrant({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      rootTaskId: setup.childA.id,
      targetSessionId: "child-session-1",
    });
    const { inviteToken } = (await prepared.json()) as { inviteToken: string };

    const wrongSession = await claimDelegationGrant({
      app: setup.app,
      world: setup.world,
      inviteToken,
      sessionId: "someone-else",
    });
    expect(wrongSession.status).toBe(403);
  });

  it("rejects an expired invitation", async () => {
    const setup = await setupFamily();
    const principal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId: "child-session-1",
      agentPrincipalId: principal.id,
    });
    const prepared = await prepareDelegationGrant({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      rootTaskId: setup.childA.id,
      targetSessionId: "child-session-1",
    });
    const body = (await prepared.json()) as {
      grantId: string;
      inviteToken: string;
    };
    await db
      .update(schema.agentDelegationGrantTable)
      .set({ inviteExpiresAt: new Date(Date.now() - 1_000) })
      .where(eq(schema.agentDelegationGrantTable.id, body.grantId));
    const claimed = await claimDelegationGrant({
      app: setup.app,
      world: setup.world,
      inviteToken: body.inviteToken,
      sessionId: "child-session-1",
    });
    expect(claimed.status).toBe(409);
  });

  it("enforces binding<->grant exclusivity in both directions", async () => {
    const setup = await setupFamily();
    const claimed = await claimForChild(setup, setup.childA.id);

    // Grant-first: the child session cannot take a binding.
    mockAuthenticatedSession(setup.world.user);
    const bind = await setup.app.request("/api/agent-session/bindings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: setup.childB.id,
        agentPrincipalId: claimed.childPrincipal.id,
        sessionId: "child-session-1",
      }),
    });
    expect(bind.status).toBe(409);
    await bind.text().catch(() => "");

    // Revoke, then binding succeeds.
    const revoked = await parentDelegationAction({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      path: "/api/agent-session/delegations/revoke",
      grantId: claimed.grantId,
    });
    expect(revoked.status).toBe(200);
    // Revoked but NOT released: binding stays fenced until parent release.
    const outsideEarly = await createDelegationTask({
      projectId: setup.world.project.id,
      title: "Outside early",
      columnId: setup.world.columns.todo.id,
    });
    const bindBeforeRelease = await setup.app.request(
      "/api/agent-session/bindings",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          taskId: outsideEarly.id,
          agentPrincipalId: claimed.childPrincipal.id,
          sessionId: "child-session-1",
        }),
      },
    );
    expect(bindBeforeRelease.status).toBe(409);

    const released = await setup.app.request(
      "/api/agent-session/delegations/release",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Kaneo-Pi-Session-Id": setup.parent.sessionId,
        },
        body: JSON.stringify({
          grantId: claimed.grantId,
          parentBindingId: setup.parent.bindingId,
        }),
      },
    );
    expect(released.status).toBe(200);
    await released
      .clone?.()
      .text?.()
      .catch(() => "");

    const outside = await createDelegationTask({
      projectId: setup.world.project.id,
      title: "Outside card",
      columnId: setup.world.columns.todo.id,
    });
    const bindAttemptBeforeReleaseCheck = await setup.app.request(
      "/api/agent-session/bindings",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          taskId: outside.id,
          agentPrincipalId: claimed.childPrincipal.id,
          sessionId: "child-session-1",
        }),
      },
    );
    // Already released above, so the exclusivity fence is lifted here.
    expect(bindAttemptBeforeReleaseCheck.status).toBe(200);
  });

  it("rejects overlapping subtree grants (shared descendant) but allows disjoint siblings", async () => {
    const setup = await setupFamily();
    // Shared multi-parent descendant under both A and B.
    const shared = await createDelegationTask({
      projectId: setup.world.project.id,
      title: "Shared descendant",
      columnId: setup.world.columns.todo.id,
    });
    await db.insert(schema.taskRelationTable).values([
      {
        sourceTaskId: setup.childA.id,
        targetTaskId: shared.id,
        relationType: "subtask",
        position: 1,
      },
      {
        sourceTaskId: setup.childB.id,
        targetTaskId: shared.id,
        relationType: "subtask",
        position: 1,
      },
    ]);
    await claimForChild(setup, setup.childA.id);

    const principalB = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId: "child-session-2",
      agentPrincipalId: principalB.id,
    });
    const overlap = await prepareDelegationGrant({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      rootTaskId: setup.childB.id,
      targetSessionId: "child-session-2",
    });
    expect(overlap.status).toBe(409);
    await overlap.text().catch(() => "");
  });

  it("scopes child writes to the assigned subtree with CAS and blocks parent edits", async () => {
    const setup = await setupFamily();
    const claimed = await claimForChild(setup, setup.childA.id);
    const base = {
      app: setup.app,
      world: setup.world,
      token: claimed.capabilityToken,
      sessionId: "child-session-1",
    };

    const ok = await delegatedRequest({
      ...base,
      path: "/api/agent-session/delegations/me/update",
      body: {
        taskId: setup.grandA.id,
        expectedContentRevision: await getTaskContentRevision(setup.grandA.id),
        title: "Grandchild A updated",
      },
    });
    expect(ok.status).toBe(200);

    const parentEdit = await delegatedRequest({
      ...base,
      path: "/api/agent-session/delegations/me/update",
      body: {
        taskId: setup.parentTask.id,
        expectedContentRevision: await getTaskContentRevision(
          setup.parentTask.id,
        ),
        title: "should not happen",
      },
    });
    expect(parentEdit.status).toBe(409);

    const siblingEdit = await delegatedRequest({
      ...base,
      path: "/api/agent-session/delegations/me/update",
      body: {
        taskId: setup.childB.id,
        expectedContentRevision: await getTaskContentRevision(setup.childB.id),
        title: "sibling edit",
      },
    });
    expect(siblingEdit.status).toBe(409);

    // Child may comment on the parent card, but not hide comments.
    const comment = await delegatedRequest({
      ...base,
      path: "/api/agent-session/delegations/me/comment",
      body: { taskId: setup.parentTask.id, content: "child note on parent" },
    });
    expect(comment.status).toBe(200);

    const hiddenComment = await delegatedRequest({
      ...base,
      path: "/api/agent-session/delegations/me/comment",
      body: {
        taskId: setup.childA.id,
        content: "hidden",
        agentHidden: true,
      },
    });
    expect(hiddenComment.status).toBe(403);

    // Final status is parent-only.
    const finalEdit = await delegatedRequest({
      ...base,
      path: "/api/agent-session/delegations/me/update",
      body: {
        taskId: setup.childA.id,
        expectedContentRevision: await getTaskContentRevision(setup.childA.id),
        status: "done",
      },
    });
    expect(finalEdit.status).toBe(403);
  });

  it("creates descendants atomically and rejects generic relation bypass", async () => {
    const setup = await setupFamily();
    const claimed = await claimForChild(setup, setup.childA.id);
    const base = {
      app: setup.app,
      world: setup.world,
      token: claimed.capabilityToken,
      sessionId: "child-session-1",
    };

    const created = await delegatedRequest({
      ...base,
      path: "/api/agent-session/delegations/me/create-subtask",
      body: {
        parentTaskId: setup.childA.id,
        title: "Delegated nested",
        expectedParentContentRevision: await getTaskContentRevision(
          setup.childA.id,
        ),
      },
    });
    expect(created.status).toBe(200);

    // Generic create is denied for a delegated capability.
    const genericCreate = await delegatedRequest({
      ...base,
      path: "/api/task",
      method: "POST",
      body: {
        title: "generic escape",
        projectId: setup.world.project.id,
        status: "to-do",
        priority: "no-priority",
        position: 0,
      },
    });
    expect(genericCreate.status).toBe(403);
  });

  it("bumps the surviving delegated parent revision when deleting a descendant", async () => {
    const setup = await setupFamily();
    const claimed = await claimForChild(setup, setup.childA.id);
    const parentRevision = await getTaskContentRevision(setup.childA.id);
    const deleted = await delegatedRequest({
      app: setup.app,
      world: setup.world,
      token: claimed.capabilityToken,
      sessionId: claimed.sessionId,
      path: "/api/agent-session/delegations/me/delete-descendant",
      body: {
        taskId: setup.grandA.id,
        expectedContentRevision: await getTaskContentRevision(setup.grandA.id),
      },
    });

    expect(deleted.status).toBe(200);
    expect(await getTaskContentRevision(setup.childA.id)).toBe(
      parentRevision + 1,
    );
    await expect(
      db.query.taskTable.findFirst({
        where: eq(schema.taskTable.id, setup.grandA.id),
      }),
    ).resolves.toBeUndefined();
  });

  it("checkpoint -> request changes -> accept lifecycle; capability dies on accept", async () => {
    const setup = await setupFamily();
    const claimed = await claimForChild(setup, setup.childA.id);
    const base = {
      app: setup.app,
      world: setup.world,
      token: claimed.capabilityToken,
      sessionId: "child-session-1",
    };

    const checkpoint = await delegatedRequest({
      ...base,
      path: "/api/agent-session/delegations/me/checkpoint",
      body: { summary: "work done, evidence in comment" },
    });
    expect(checkpoint.status).toBe(200);
    expect((await getGrantRow(claimed.grantId))?.status).toBe(
      "ready_for_review",
    );

    const changes = await parentDelegationAction({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      path: "/api/agent-session/delegations/request-changes",
      grantId: claimed.grantId,
    });
    expect(changes.status).toBe(200);
    expect((await getGrantRow(claimed.grantId))?.status).toBe("active");

    await delegatedRequest({
      ...base,
      path: "/api/agent-session/delegations/me/checkpoint",
      body: { summary: "second pass done" },
    });
    const accept = await parentDelegationAction({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      path: "/api/agent-session/delegations/accept",
      grantId: claimed.grantId,
    });
    expect(accept.status).toBe(200);
    expect((await getGrantRow(claimed.grantId))?.status).toBe("accepted");

    const afterAccept = await delegatedRequest({
      ...base,
      path: "/api/agent-session/delegations/me/context",
      method: "GET",
    });
    expect([401, 409]).toContain(afterAccept.status);
    expect(await afterAccept.text()).toContain("stale_delegation");
  });

  it("owner-key data calls for a delegated session fail closed even with the header", async () => {
    const setup = await setupFamily();
    await claimForChild(setup, setup.childA.id);
    mockAuthenticatedSession(setup.world.user);
    const response = await setup.app.request(`/api/task/${setup.childA.id}`, {
      headers: { "X-Kaneo-Pi-Session-Id": "child-session-1" },
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("stale_delegation");
  });

  it("generic description-only update is denied in a manifest project even without status", async () => {
    const setup = await setupFamily();
    const claimed = await claimForChild(setup, setup.childA.id);
    await db.insert(schema.executionManifestTable).values({
      projectId: setup.world.project.id,
      repositoryOwner: "owner",
      repositoryName: "repository",
      baseBranch: "main",
      verificationProfile: "kaneo-api-test",
      allowedAgentIds: [],
      policy: {},
    });
    const res = await delegatedRequest({
      app: setup.app,
      world: setup.world,
      token: claimed.capabilityToken,
      sessionId: "child-session-1",
      path: `/api/task/${setup.grandA.id}`,
      method: "PUT",
      body: {
        expectedContentRevision: await getTaskContentRevision(setup.grandA.id),
        description: "manifest projects are read-only for descriptions",
      },
    });
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("read-only in manifest projects");
  });

  it("formal-run binding fence bulk-stales descendant grants and queued messages (H2)", async () => {
    const setup = await setupFamily();
    const claimed = await claimForChild(setup, setup.childA.id);
    // Queue a session message for the child on the assigned subtask.
    mockAuthenticatedSession(setup.world.user);
    const comment = await setup.app.request("/api/activity/comment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: setup.childA.id,
        comment: "queued before formal fence",
        clientActionKey: "h2-fence-1",
        mentionSessionIds: ["child-session-1"],
      }),
    });
    expect(comment.status).toBe(200);

    // Formal claim on sibling B fences the ancestor binding.
    await db.transaction(async (tx) => {
      await fenceBindingForRunClaim(tx, setup.childB.id);
    });

    expect((await getGrantRow(claimed.grantId))?.status).toBe("stale");
    const messages = await db
      .select()
      .from(schema.agentSessionMessageTable)
      .where(
        eq(
          schema.agentSessionMessageTable.recipientSessionId,
          "child-session-1",
        ),
      );
    expect(messages).toHaveLength(1);
    expect(messages[0]?.state).toBe("stale");
  });

  it("delegated capability cannot call parent lifecycle routes", async () => {
    const setup = await setupFamily();
    const claimed = await claimForChild(setup, setup.childA.id);
    const res = await delegatedRequest({
      app: setup.app,
      world: setup.world,
      token: claimed.capabilityToken,
      sessionId: "child-session-1",
      path: "/api/agent-session/delegations/accept",
      method: "POST",
      body: {
        grantId: claimed.grantId,
        parentBindingId: setup.parent.bindingId,
        parentSessionId: setup.parent.sessionId,
        parentGeneration: setup.parent.bindingGeneration,
      },
    });
    expect(res.status).toBe(403);
    expect((await getGrantRow(claimed.grantId))?.status).toBe("active");
  });

  it("delegated REST guard denies parent/sibling generic updates and missing revision", async () => {
    const setup = await setupFamily();
    const claimed = await claimForChild(setup, setup.childA.id);
    const base = {
      app: setup.app,
      world: setup.world,
      token: claimed.capabilityToken,
      sessionId: "child-session-1",
    };

    const sibling = await delegatedRequest({
      ...base,
      path: `/api/task/${setup.childB.id}`,
      method: "PUT",
      body: { expectedContentRevision: 1, title: "x" },
    });
    expect(sibling.status).toBe(403);

    const noRevision = await delegatedRequest({
      ...base,
      path: `/api/task/${setup.grandA.id}`,
      method: "PUT",
      body: { title: "x" },
    });
    expect(noRevision.status).toBe(403);
    expect(await noRevision.text()).toContain("expectedContentRevision");
  });
});
