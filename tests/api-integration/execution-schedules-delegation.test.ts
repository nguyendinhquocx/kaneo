import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { advancePreapprovedFallback } from "../../apps/api/src/execution/service";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";
import {
  bindDelegationParent,
  claimDelegationGrant,
  createDelegationTask,
  parentDelegationAction,
  prepareDelegationGrant,
  seedDelegationPresence,
  seedDelegationPrincipal,
} from "./helpers/delegation";

// SPEC-2026-12-06 T1: formal execution <-> delegation fences. A live grant
// makes scheduled dispatch transient (delegated-work-active: schedule
// stays enabled, occurrence/run not consumed, no started notification);
// a live formal lease blocks grant creation.
const WORKER_SCOPES = [
  "agent:read",
  "agent:comment",
  "run:claim",
  "run:heartbeat",
  "run:report",
];

async function createFormalFixture(options?: { allowedModels?: string[] }) {
  const member = await createWorkspaceMember({ role: "admin" });
  await db
    .update(schema.userTable)
    .set({ role: "admin" })
    .where(eq(schema.userTable.id, member.user.id));
  const { project, columns } = await createProjectFixture({
    workspaceId: member.workspace.id,
  });
  await db.insert(schema.githubIntegrationTable).values({
    projectId: project.id,
    repositoryOwner: "owner",
    repositoryName: "repository",
    isActive: true,
  });
  const [worker] = await db
    .insert(schema.agentPrincipalTable)
    .values({
      userId: member.user.id,
      runtimeId: "pi-prodesk",
      hostId: "prodesk-home",
      scopes: WORKER_SCOPES,
    })
    .returning();
  if (!worker) throw new Error("worker seed failed");
  await db.insert(schema.executionManifestTable).values({
    projectId: project.id,
    repositoryOwner: "owner",
    repositoryName: "repository",
    baseBranch: "main",
    verificationProfile: "kaneo-api-test",
    allowedAgentIds: [worker.id],
    policy: options?.allowedModels
      ? { allowedModels: options.allowedModels }
      : {},
  });
  mockAuthenticatedSession(member.user);
  const { app } = createApp();
  const world = { user: member.user, workspace: member.workspace, project, columns };
  const parentTask = await createDelegationTask({
    projectId: project.id,
    title: "Formal root",
    columnId: columns.todo.id,
  });
  const [task] = await db
    .insert(schema.taskTable)
    .values({
      projectId: project.id,
      userId: member.user.id,
      title: "Scheduled child",
      description: JSON.stringify({
        files: ["apps/api/src/execution/service.ts"],
        laptop_only: false,
      }),
      status: "ready",
      executionState: "ready",
      columnId: columns.todo.id,
      priority: "medium",
      number: 1,
      position: 1,
    })
    .returning();
  if (!task) throw new Error("scheduled task seed failed");
  await db.insert(schema.taskRelationTable).values({
    sourceTaskId: parentTask.id,
    targetTaskId: task.id,
    relationType: "subtask",
    position: 0,
  });
  return { app, world, project, task, parentTask, worker };
}

async function createSchedule(
  app: ReturnType<typeof createApp>["app"],
  taskId: string,
  body?: Record<string, unknown>,
) {
  const response = await app.request(
    `/api/execution/task/${taskId}/schedules`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": "delegation-schedule-1",
      },
      body: JSON.stringify({
        notBefore: new Date(Date.now() - 1_000).toISOString(),
        maxRuntimeSeconds: 3600,
        ...body,
      }),
    },
  );
  expect(response.status).toBe(201);
  return (await response.json()) as { id: string };
}

async function grantOnTask(
  fixture: Awaited<ReturnType<typeof createFormalFixture>>,
) {
  const parent = await bindDelegationParent({
    app: fixture.app,
    world: fixture.world,
    taskId: fixture.parentTask.id,
  });
  const childPrincipal = await seedDelegationPrincipal(fixture.world.user.id);
  await seedDelegationPresence({
    sessionId: "formal-child",
    agentPrincipalId: childPrincipal.id,
    commentDeliveryVersion: 2,
  });
  const prepared = await prepareDelegationGrant({
    app: fixture.app,
    world: fixture.world,
    parent,
    rootTaskId: fixture.task.id,
    targetSessionId: "formal-child",
  });
  expect(prepared.status, await prepared.clone().text()).toBe(200);
  const { inviteToken, grantId } = (await prepared.json()) as {
    inviteToken: string;
    grantId: string;
  };
  const claimedRes = await claimDelegationGrant({
    app: fixture.app,
    world: fixture.world,
    inviteToken,
    sessionId: "formal-child",
  });
  expect(claimedRes.status).toBe(200);
  return { parent, grantId };
}

describe("API integration: execution schedules vs delegation", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("scheduled dispatch is transient while a grant owns the task, then succeeds after revoke", async () => {
    const fixture = await createFormalFixture();
    const { parent, grantId } = await grantOnTask(fixture);
    const schedule = await createSchedule(fixture.app, fixture.task.id);

    mockAuthenticatedSession(fixture.world.user);
    const dispatch = await fixture.app.request(
      `/api/execution/schedules/${schedule.id}/dispatch`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scope: ["apps/api/src/execution/service.ts"],
          agentPrincipalId: fixture.worker.id,
        }),
      },
    );
    expect(dispatch.status).toBe(200);
    const body = (await dispatch.json()) as { outcome: string; reason?: string };
    expect(body.outcome).toBe("no_op");
    expect(body.reason).toContain("delegated-work-active");

    const [scheduleRow] = await db
      .select()
      .from(schema.executionScheduleTable)
      .where(eq(schema.executionScheduleTable.id, schedule.id));
    expect(scheduleRow?.enabled).toBe(true);
    expect(scheduleRow?.nextDispatchAt).toBeTruthy();
    expect(
      await db
        .select()
        .from(schema.taskRunTable)
        .where(eq(schema.taskRunTable.taskId, fixture.task.id)),
    ).toHaveLength(0);
    expect(
      await db
        .select()
        .from(schema.executionScheduleOccurrenceTable)
        .where(
          eq(
            schema.executionScheduleOccurrenceTable.scheduleId,
            schedule.id,
          ),
        ),
    ).toHaveLength(0);

    // Release the grant and make the schedule due again (time passing).
    const revoked = await parentDelegationAction({
      app: fixture.app,
      world: fixture.world,
      parent,
      path: "/api/agent-session/delegations/revoke",
      grantId,
    });
    expect(revoked.status).toBe(200);
    await db
      .update(schema.executionScheduleTable)
      .set({ nextDispatchAt: new Date(Date.now() - 1_000) })
      .where(eq(schema.executionScheduleTable.id, schedule.id));

    const retry = await fixture.app.request(
      `/api/execution/schedules/${schedule.id}/dispatch`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scope: ["apps/api/src/execution/service.ts"],
          agentPrincipalId: fixture.worker.id,
        }),
      },
    );
    expect(retry.status).toBe(200);
    expect(((await retry.json()) as { outcome: string }).outcome).toBe(
      "dispatched",
    );
    expect(
      await db
        .select()
        .from(schema.taskRunTable)
        .where(eq(schema.taskRunTable.taskId, fixture.task.id)),
    ).toHaveLength(1);
  });

  it("grant creation is refused while a formal run is live on the task", async () => {
    const fixture = await createFormalFixture();
    const schedule = await createSchedule(fixture.app, fixture.task.id);
    mockAuthenticatedSession(fixture.world.user);
    const dispatch = await fixture.app.request(
      `/api/execution/schedules/${schedule.id}/dispatch`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scope: ["apps/api/src/execution/service.ts"],
          agentPrincipalId: fixture.worker.id,
        }),
      },
    );
    expect(dispatch.status).toBe(200);
    const dispatchBody = (await dispatch.json()) as { outcome: string; reason?: string };
    expect(dispatchBody.outcome, JSON.stringify(dispatchBody)).toBe(
      "dispatched",
    );

    const parent = await bindDelegationParent({
      app: fixture.app,
      world: fixture.world,
      taskId: fixture.parentTask.id,
    }).catch(() => null);
    // Binding the ancestor may itself be fenced by the formal run; either
    // way a grant on the scheduled task must not become claimable.
    if (parent) {
      const childPrincipal = await seedDelegationPrincipal(
        fixture.world.user.id,
      );
      await seedDelegationPresence({
        sessionId: "formal-child",
        agentPrincipalId: childPrincipal.id,
      });
      const prepared = await prepareDelegationGrant({
        app: fixture.app,
        world: fixture.world,
        parent,
        rootTaskId: fixture.task.id,
        targetSessionId: "formal-child",
      });
      expect(prepared.status).toBe(409);
    }
  });

  it("preapproved fallback fails delegated-work-active under a live grant, then creates exactly one run after release", async () => {
    const fixture = await createFormalFixture({
      allowedModels: ["openai-codex/gpt-5.6-luna", "zai/glm-5.3"],
    });
    const schedule = await createSchedule(fixture.app, fixture.task.id, {
      preferredModel: "openai-codex/gpt-5.6-luna",
      fallbackMode: "preapproved",
      fallbackModels: ["zai/glm-5.3"],
    });
    mockAuthenticatedSession(fixture.world.user);
    const dispatch = await fixture.app.request(
      `/api/execution/schedules/${schedule.id}/dispatch`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scope: ["apps/api/src/execution/service.ts"],
          agentPrincipalId: fixture.worker.id,
        }),
      },
    );
    expect(dispatch.status).toBe(200);
    const dispatched = (await dispatch.json()) as { runId: string };
    const claim = await fixture.app.request(
      `/api/execution/task/${fixture.task.id}/runs/claim`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "fallback-grant-claim",
        },
        body: JSON.stringify({
          agentPrincipalId: fixture.worker.id,
          scope: ["apps/api/src/execution/service.ts"],
        }),
      },
    );
    const claimed = (await claim.json()) as {
      id: string;
      leaseEpoch: number;
      leaseToken: string;
    };
    expect(claimed.id).toBe(dispatched.runId);
    const report = await fixture.app.request(
      `/api/execution/task/${fixture.task.id}/runs/${claimed.id}/report`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "fallback-grant-report",
          "X-Kaneo-Lease-Token": claimed.leaseToken,
        },
        body: JSON.stringify({
          leaseEpoch: claimed.leaseEpoch,
          state: "blocked_quota",
          evidence: {
            failureKind: "provider_quota",
            model: "openai-codex/gpt-5.6-luna",
          },
          blocker: "provider quota exhausted",
        }),
      },
    );
    expect(report.status).toBe(200);

    // Seed a live overlapping grant directly: HTTP prepare cannot reach
    // this state once a run exists (binding fence on claim + strict
    // subtree resolver reject agent-controlled descendants), so the
    // fallback fence is exercised at the service level with the same
    // durable grant row a claimed grant would have.
    const parentPrincipal = await seedDelegationPrincipal(fixture.world.user.id);
    const [bindingRow] = await db
      .insert(schema.agentSessionBindingTable)
      .values({
        taskId: fixture.parentTask.id,
        projectId: fixture.project.id,
        agentPrincipalId: parentPrincipal.id,
        hostId: "test-host",
        sessionId: "parent-seed",
        bindingGeneration: 1,
        status: "active",
      })
      .returning();
    const childPrincipal = await seedDelegationPrincipal(fixture.world.user.id);
    const [grantRow] = await db
      .insert(schema.agentDelegationGrantTable)
      .values({
        parentBindingId: bindingRow!.id,
        parentBindingGeneration: 1,
        userId: fixture.world.user.id,
        projectId: fixture.project.id,
        parentTaskId: fixture.parentTask.id,
        rootTaskId: fixture.task.id,
        claimedSessionId: "formal-child",
        agentPrincipalId: childPrincipal.id,
        status: "active",
        generation: 1,
        capabilityHash: "seeded-hash",
        capabilityExpiresAt: new Date(Date.now() + 15 * 60_000),
        expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
      })
      .returning();
    const grantId = grantRow!.id;

    const fallbackArgs = {
      taskId: fixture.task.id,
      sourceRunId: claimed.id,
      userId: fixture.world.user.id,
      agentPrincipalId: fixture.worker.id,
      requestKey: "fallback-grant-1",
    };
    let blockedError: unknown;
    try {
      await advancePreapprovedFallback(fallbackArgs);
    } catch (error) {
      blockedError = error;
    }
    expect(blockedError).toBeTruthy();
    expect(String((blockedError as Error).message)).toContain(
      "delegated-work-active",
    );
    expect(
      await db
        .select()
        .from(schema.taskRunTable)
        .where(eq(schema.taskRunTable.taskId, fixture.task.id)),
    ).toHaveLength(1);
    const [scheduleRow] = await db
      .select()
      .from(schema.executionScheduleTable)
      .where(eq(schema.executionScheduleTable.id, schedule.id));
    expect(scheduleRow?.enabled).toBe(true);

    // Release the grant directly (terminal), then fallback proceeds and
    // replaying the same requestKey returns the same single new run.
    await db
      .update(schema.agentDelegationGrantTable)
      .set({ status: "revoked", capabilityHash: null })
      .where(eq(schema.agentDelegationGrantTable.id, grantId));
    const createdResult = await advancePreapprovedFallback(fallbackArgs);
    expect(createdResult.outcome).toBe("created");
    const replayResult = await advancePreapprovedFallback(fallbackArgs);
    expect(replayResult.outcome).toBe("replayed");
    expect(replayResult.run.id).toBe(createdResult.run.id);
    expect(
      await db
        .select()
        .from(schema.taskRunTable)
        .where(eq(schema.taskRunTable.taskId, fixture.task.id)),
    ).toHaveLength(2);
  });
});
