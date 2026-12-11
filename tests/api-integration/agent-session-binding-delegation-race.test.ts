import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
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
  prepareDelegationGrant,
  seedDelegationPresence,
  seedDelegationPrincipal,
  seedDelegationWorld,
} from "./helpers/delegation";

// SPEC-2026-12-06 T1: deterministic bind<->claim races serialize on the
// session identity lock — exactly one authority survives, the loser gets
// 409, and neither order deadlocks. Parent rebind bulk-fences grants.
describe("API integration: binding/delegation races", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  async function setupRace() {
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
    const outside = await createDelegationTask({
      projectId: world.project.id,
      title: "Outside",
      columnId: world.columns.todo.id,
    });
    const parent = await bindDelegationParent({ app, world, taskId: parentTask.id });
    return { world, app, parentTask, childA, outside, parent };
  }

  it("bind-first then claim is denied", async () => {
    const setup = await setupRace();
    const principal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId: "race-session",
      agentPrincipalId: principal.id,
    });
    const prepared = await prepareDelegationGrant({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      rootTaskId: setup.childA.id,
    });
    expect(prepared.status, await prepared.clone().text()).toBe(200);
    const { inviteToken } = (await prepared.json()) as { inviteToken: string };

    mockAuthenticatedSession(setup.world.user);
    const bind = await setup.app.request("/api/agent-session/bindings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: setup.outside.id,
        agentPrincipalId: principal.id,
        sessionId: "race-session",
      }),
    });
    expect(bind.status).toBe(200);

    const claim = await claimDelegationGrant({
      app: setup.app,
      world: setup.world,
      inviteToken,
      sessionId: "race-session",
    });
    expect(claim.status).toBe(409);
  });

  it("concurrent bind and claim yield exactly one authority", async () => {
    const setup = await setupRace();
    const principal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId: "race-session",
      agentPrincipalId: principal.id,
    });
    const prepared = await prepareDelegationGrant({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      rootTaskId: setup.childA.id,
    });
    const { inviteToken, grantId } = (await prepared.json()) as {
      inviteToken: string;
      grantId: string;
    };

    mockAuthenticatedSession(setup.world.user);
    const [bindRes, claimRes] = await Promise.all([
      setup.app.request("/api/agent-session/bindings", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          taskId: setup.outside.id,
          agentPrincipalId: principal.id,
          sessionId: "race-session",
        }),
      }),
      claimDelegationGrant({
        app: setup.app,
        world: setup.world,
        inviteToken,
        sessionId: "race-session",
      }),
    ]);
    const statuses = [bindRes.status, claimRes.status].sort();
    expect(statuses).toEqual([200, 409]);

    const bindings = await db
      .select()
      .from(schema.agentSessionBindingTable)
      .where(eq(schema.agentSessionBindingTable.sessionId, "race-session"));
    const grant = await getGrantRow(grantId);
    const hasBinding = bindings.some((row) => row.status === "active");
    const hasGrant = grant?.status === "active";
    expect(hasBinding !== hasGrant).toBe(true);
  });

  it("parent rebind bulk-fences a claimed grant to stale", async () => {
    const setup = await setupRace();
    const childPrincipal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId: "child-1",
      agentPrincipalId: childPrincipal.id,
      commentDeliveryVersion: 2,
    });
    const prepared = await prepareDelegationGrant({
      app: setup.app,
      world: setup.world,
      parent: setup.parent,
      rootTaskId: setup.childA.id,
      targetSessionId: "child-1",
    });
    const { inviteToken, grantId } = (await prepared.json()) as {
      inviteToken: string;
      grantId: string;
    };
    const claimedRes = await claimDelegationGrant({
      app: setup.app,
      world: setup.world,
      inviteToken,
      sessionId: "child-1",
    });
    const claimed = (await claimedRes.json()) as { capabilityToken: string };

    // Rebind the root card to a fresh parent session.
    const newPrincipal = await seedDelegationPrincipal(setup.world.user.id);
    await seedDelegationPresence({
      sessionId: "parent-session-2",
      agentPrincipalId: newPrincipal.id,
    });
    mockAuthenticatedSession(setup.world.user);
    const rebind = await setup.app.request("/api/agent-session/bindings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: setup.parentTask.id,
        agentPrincipalId: newPrincipal.id,
        sessionId: "parent-session-2",
      }),
    });
    expect(rebind.status).toBe(200);

    const grant = await getGrantRow(grantId);
    expect(grant?.status).toBe("stale");

    const after = await delegatedRequest({
      app: setup.app,
      world: setup.world,
      path: "/api/agent-session/delegations/me/context",
      token: claimed.capabilityToken,
      sessionId: "child-1",
      method: "GET",
    });
    expect([401, 409]).toContain(after.status);
  });
});
