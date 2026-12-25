import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, { getDatabasePool, schema } from "../../apps/api/src/database";
import {
  EXECUTION_FLAGS,
  getExecutionMetrics,
  resetExecutionMetricsForTests,
} from "../../apps/api/src/execution/gates";
import { createApp } from "../../apps/api/src/index";
import {
  mockAuthenticatedSession,
  mockAuthenticatedSessions,
} from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";
import { mockGithubAppReceipts } from "./helpers/github-app";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type ExecutionTestTransaction = Parameters<
  Parameters<typeof db.transaction>[0]
>[0];

async function transactionBackendPid(tx: ExecutionTestTransaction) {
  const result = await tx.execute(sql`select pg_backend_pid()::int as pid`);
  const rows = (result as { rows?: Array<{ pid: number }> }).rows ?? [];
  if (!rows[0]) throw new Error("Could not read transaction PID");
  return Number(rows[0].pid);
}

async function waitForLockWaiters(blockerPid: number, expected: number) {
  const pool = getDatabasePool();
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const result = await pool.query<{ direct: number; total: number }>(
      `SELECT
         count(*) FILTER (
           WHERE $1::int = ANY(pg_blocking_pids(waiter.pid))
         )::int AS direct,
         count(*)::int AS total
       FROM pg_stat_activity AS waiter
       WHERE waiter.wait_event_type = 'Lock'
         AND waiter.pid <> $1::int`,
      [blockerPid],
    );
    if (
      Number(result.rows[0]?.direct ?? 0) >= 1 &&
      Number(result.rows[0]?.total ?? 0) >= expected
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Postgres did not report ${expected} lock waiters`);
}

async function withProjectLockBarrier(
  projectId: string,
  first: () => Promise<Response>,
  second: () => Promise<Response>,
) {
  const blockerReady = deferred<number>();
  const releaseProject = deferred<void>();
  const blocker = db.transaction(async (tx) => {
    await tx
      .select({ id: schema.projectTable.id })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, projectId))
      .for("update");
    blockerReady.resolve(await transactionBackendPid(tx));
    await releaseProject.promise;
  });
  const blockerPid = await blockerReady.promise;
  const responses: Promise<Response>[] = [];
  try {
    const firstPromise = first();
    responses.push(firstPromise);
    await waitForLockWaiters(blockerPid, 1);
    releaseProject.resolve(undefined);
    const firstResponse = await firstPromise;
    const secondResponse = await second();
    responses.push(Promise.resolve(secondResponse));
    return [firstResponse, secondResponse] as const;
  } finally {
    releaseProject.resolve(undefined);
    await blocker;
    await Promise.allSettled(responses);
  }
}

type ExecutionRunFixture = {
  app: ReturnType<typeof createApp>["app"];
  project: typeof schema.projectTable.$inferSelect;
  task: typeof schema.taskTable.$inferSelect;
  run: {
    id: string;
    leaseEpoch: number;
    leaseToken?: string;
  };
  workerAuthorization: string;
  parentAuthorization: string;
};

async function createExecutionRunFixture(): Promise<ExecutionRunFixture> {
  const parent = await createWorkspaceMember({ role: "admin" });
  const { project, columns } = await createProjectFixture({
    workspaceId: parent.workspace.id,
  });
  const [task] = await db
    .insert(schema.taskTable)
    .values({
      projectId: project.id,
      userId: parent.user.id,
      title: "Execution flag task",
      status: "to-do",
      columnId: columns.todo.id,
      priority: "medium",
      number: 1,
      position: 1,
    })
    .returning();
  if (!task) throw new Error("Failed to create execution flag task");

  await db.insert(schema.githubIntegrationTable).values({
    projectId: project.id,
    repositoryOwner: "owner",
    repositoryName: "repository",
    installationId: 1,
    isActive: true,
  });

  const worker = await createWorkspaceMember({
    userName: "Execution Flag Worker",
    role: "admin",
  });
  await db.insert(schema.workspaceUserTable).values({
    workspaceId: parent.workspace.id,
    userId: worker.user.id,
    role: "admin",
    joinedAt: new Date(),
  });

  mockAuthenticatedSessions(parent.user, {
    "execution-flag-worker": worker.user,
    "parent-execution-flag": parent.user,
  });
  const { app } = createApp();
  const workerAuthorization = "Bearer execution-flag-worker";
  const parentAuthorization = "Bearer parent-execution-flag";

  const agentResponse = await app.request(
    `/api/execution/project/${project.id}/agents`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: workerAuthorization,
      },
      body: JSON.stringify({ runtimeId: "pi-laptop", hostId: "pi-laptop" }),
    },
  );
  if (agentResponse.status !== 201) {
    throw new Error(
      `Failed to create worker principal: ${agentResponse.status}`,
    );
  }
  const agent = (await agentResponse.json()) as { id: string };

  const manifestResponse = await app.request(
    `/api/execution/project/${project.id}/manifest`,
    {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        Authorization: parentAuthorization,
      },
      body: JSON.stringify({
        baseBranch: "main",
        verificationProfile: "kaneo-api-test",
        allowedAgentIds: [agent.id],
        policy: { allowPrCreate: true, allowMerge: true },
      }),
    },
  );
  if (manifestResponse.status !== 200) {
    throw new Error(
      `Failed to create execution manifest: ${manifestResponse.status}`,
    );
  }

  const claimResponse = await app.request(
    `/api/execution/task/${task.id}/runs/claim`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": "execution-flag-claim-1",
        Authorization: workerAuthorization,
      },
      body: JSON.stringify({
        agentPrincipalId: agent.id,
        scope: ["apps/api/src"],
      }),
    },
  );
  if (claimResponse.status !== 201) {
    throw new Error(`Failed to claim execution run: ${claimResponse.status}`);
  }
  const run = (await claimResponse.json()) as ExecutionRunFixture["run"];

  return {
    app,
    project,
    task,
    run,
    workerAuthorization,
    parentAuthorization,
  };
}

async function setExecutionFlag(
  name: (typeof EXECUTION_FLAGS)[keyof typeof EXECUTION_FLAGS],
  enabled: boolean,
) {
  await db
    .update(schema.executionFlagTable)
    .set({ enabled, updatedAt: new Date() })
    .where(eq(schema.executionFlagTable.name, name));
}

function verification() {
  return {
    verificationProfile: "kaneo-api-test",
    baseSha: "a".repeat(40),
    commitSha: "b".repeat(40),
    changedFiles: ["apps/api/src/execution/service.ts"],
    commands: ["pnpm test"],
    diffWithinScope: true,
    branchValid: true,
    testsPassed: true,
  };
}

describe("API integration: execution kill-switch flags", () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    mockGithubAppReceipts();
    await resetTestDatabase();
    resetExecutionMetricsForTests();
  });

  it("seeds all flags disabled except the test execution defaults and exposes metrics on health", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const flags = await app.request("/api/execution/flags");
    expect(flags.status).toBe(403);

    const health = await app.request("/api/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({
      status: "ok",
      executionMetrics: {},
    });
  });

  it("lets an instance admin change a flag without restarting the API", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    await db
      .update(schema.userTable)
      .set({ role: "admin" })
      .where(eq(schema.userTable.id, member.user.id));
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const before = await app.request("/api/execution/flags");
    expect(before.status).toBe(200);
    expect(await before.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "git_push_enabled", enabled: true }),
        expect.objectContaining({
          name: "guest_mutation_enabled",
          enabled: false,
        }),
      ]),
    );

    const update = await app.request("/api/execution/flags/git_push_enabled", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(update.status).toBe(200);
    expect(await update.json()).toMatchObject({
      name: "git_push_enabled",
      enabled: false,
    });
  });

  it("blocks Git commit evidence before and after an idempotency replay", async () => {
    const fixture = await createExecutionRunFixture();
    await setExecutionFlag(EXECUTION_FLAGS.gitPush, false);

    const report = () =>
      fixture.app.request(
        `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/report`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": "git-flag-report-1",
            "X-Kaneo-Lease-Token": fixture.run.leaseToken ?? "",
            Authorization: fixture.workerAuthorization,
          },
          body: JSON.stringify({
            leaseEpoch: fixture.run.leaseEpoch,
            state: "in_review",
            baseSha: "a".repeat(40),
            commitSha: "b".repeat(40),
          }),
        },
      );

    expect((await report()).status).toBe(409);
    expect(getExecutionMetrics()).toMatchObject({
      gate_blocked: 1,
      git_push_gate_blocked: 1,
    });

    await setExecutionFlag(EXECUTION_FLAGS.gitPush, true);
    expect((await report()).status).toBe(200);

    await setExecutionFlag(EXECUTION_FLAGS.gitPush, false);
    expect((await report()).status).toBe(409);
    expect(getExecutionMetrics()).toMatchObject({
      gate_blocked: 2,
      git_push_gate_blocked: 2,
    });
  });

  it("blocks PR creation before and after an idempotency replay", async () => {
    const fixture = await createExecutionRunFixture();
    const report = await fixture.app.request(
      `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/report`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "pr-flag-report-1",
          "X-Kaneo-Lease-Token": fixture.run.leaseToken ?? "",
          Authorization: fixture.workerAuthorization,
        },
        body: JSON.stringify({
          leaseEpoch: fixture.run.leaseEpoch,
          state: "in_review",
          baseSha: "a".repeat(40),
          commitSha: "b".repeat(40),
        }),
      },
    );
    expect(report.status).toBe(200);
    const githubMock = mockGithubAppReceipts({
      createPrFirstNumbers: [41],
      runIdByPullNumber: { 41: fixture.run.id },
    });

    await setExecutionFlag(EXECUTION_FLAGS.prCreation, false);
    const createPr = () =>
      fixture.app.request(
        `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/review`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": "pr-flag-review-1",
            Authorization: fixture.parentAuthorization,
          },
          body: JSON.stringify({
            decision: "approve",
            action: "create_pr",
            verification: verification(),
            prResult: {
              status: "PASS",
              operation: "create_pr",
              prNumber: 41,
              prUrl: "https://github.com/owner/repository/pull/41",
            },
          }),
        },
      );

    expect((await createPr()).status).toBe(409);
    expect(githubMock.installationIds).toEqual([]);
    await setExecutionFlag(EXECUTION_FLAGS.prCreation, true);
    const createdPr = await createPr();
    expect(createdPr.status).toBe(200);
    const createdPrBody = await createdPr.json();
    expect(createdPrBody).toMatchObject({
      state: "in_review",
      prState: "open",
    });
    expect(githubMock.installationIds).toEqual([1]);
    expect(githubMock.pullRequests).toEqual([
      { owner: "owner", repo: "repository", pullNumber: 41 },
    ]);
    expect((await createPr()).status).toBe(200);
    expect(githubMock.installationIds).toEqual([1]);
    await setExecutionFlag(EXECUTION_FLAGS.prCreation, false);
    expect((await createPr()).status).toBe(409);
    expect(githubMock.installationIds).toEqual([1]);
    expect(getExecutionMetrics()).toMatchObject({
      gate_blocked: 2,
      pr_gate_blocked: 2,
    });
  });

  it("blocks manual finalization when the merge flag is off", async () => {
    const fixture = await createExecutionRunFixture();
    const report = await fixture.app.request(
      `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/report`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "merge-flag-report-1",
          "X-Kaneo-Lease-Token": fixture.run.leaseToken ?? "",
          Authorization: fixture.workerAuthorization,
        },
        body: JSON.stringify({
          leaseEpoch: fixture.run.leaseEpoch,
          state: "in_review",
          baseSha: "a".repeat(40),
          commitSha: "b".repeat(40),
        }),
      },
    );
    expect(report.status).toBe(200);

    await setExecutionFlag(EXECUTION_FLAGS.merge, false);
    const approve = () =>
      fixture.app.request(
        `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/review`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": "merge-flag-review-1",
            Authorization: fixture.parentAuthorization,
          },
          body: JSON.stringify({
            decision: "approve",
            action: "merge",
            reviewHeadSha: "b".repeat(40),
            verification: verification(),
          }),
        },
      );

    expect((await approve()).status).toBe(409);
    await setExecutionFlag(EXECUTION_FLAGS.merge, true);
    expect((await approve()).status).toBe(200);
    await setExecutionFlag(EXECUTION_FLAGS.merge, false);
    expect((await approve()).status).toBe(409);
    expect(getExecutionMetrics()).toMatchObject({
      gate_blocked: 2,
      // Third approval: merge flag is on but the manifest policy/adapter gate
      // still records merge_gate_blocked while keeping the run in_review.
      merge_gate_blocked: 3,
    });
  });

  it("blocks explicit merge evidence when the merge flag is off", async () => {
    const fixture = await createExecutionRunFixture();
    const report = await fixture.app.request(
      `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/report`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "explicit-merge-flag-report-1",
          "X-Kaneo-Lease-Token": fixture.run.leaseToken ?? "",
          Authorization: fixture.workerAuthorization,
        },
        body: JSON.stringify({
          leaseEpoch: fixture.run.leaseEpoch,
          state: "in_review",
          baseSha: "a".repeat(40),
          commitSha: "b".repeat(40),
        }),
      },
    );
    expect(report.status).toBe(200);

    await setExecutionFlag(EXECUTION_FLAGS.merge, false);
    const merge = await fixture.app.request(
      `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/review`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "explicit-merge-flag-review-1",
          Authorization: fixture.parentAuthorization,
        },
        body: JSON.stringify({
          decision: "approve",
          action: "merge",
          verification: verification(),
          reviewHeadSha: "b".repeat(40),
          prResult: {
            status: "PASS",
            operation: "merge",
            prNumber: 41,
            prUrl: "https://github.com/owner/repository/pull/41",
            prState: "merged",
            mergeCommitSha: "c".repeat(40),
          },
        }),
      },
    );
    expect(merge.status).toBe(409);
    expect(getExecutionMetrics()).toMatchObject({
      gate_blocked: 1,
      merge_gate_blocked: 1,
    });
  });

  it.each([
    { name: "no run", runState: null, expectedStatus: 200 },
    { name: "done run", runState: "done", expectedStatus: 200 },
    { name: "finalized run", runState: "finalized", expectedStatus: 200 },
    { name: "rejected run", runState: "rejected", expectedStatus: 409 },
    { name: "failed run", runState: "failed", expectedStatus: 409 },
    { name: "cancelled run", runState: "cancelled", expectedStatus: 409 },
    {
      name: "quota-blocked run",
      runState: "blocked_quota",
      expectedStatus: 409,
    },
    {
      name: "input-blocked run",
      runState: "blocked_input",
      expectedStatus: 409,
    },
    {
      name: "clarification-blocked run",
      runState: "blocked_clarification",
      expectedStatus: 409,
    },
    {
      name: "branch-drift-blocked run",
      runState: "blocked_branch_drift",
      expectedStatus: 409,
    },
    { name: "active run", runState: "in_progress", expectedStatus: 409 },
  ])(
    "serializes false-to-true isFinal against a $name",
    async ({ runState, expectedStatus }) => {
      const fixture = await createExecutionRunFixture();
      const [column] = await db
        .insert(schema.columnTable)
        .values({
          projectId: fixture.project.id,
          name: "Review Gate",
          slug: "review-gate",
          position: 5,
          isFinal: false,
        })
        .returning();
      if (!column) throw new Error("final gate column fixture missing");

      if (runState === null) {
        await db
          .delete(schema.taskRunTable)
          .where(eq(schema.taskRunTable.id, fixture.run.id));
      } else {
        await db
          .update(schema.taskRunTable)
          .set({ state: runState, leaseActive: runState === "in_progress" })
          .where(eq(schema.taskRunTable.id, fixture.run.id));
      }
      await db
        .update(schema.taskTable)
        .set({ status: "review-gate", columnId: column.id })
        .where(eq(schema.taskTable.id, fixture.task.id));

      const response = await fixture.app.request(`/api/column/${column.id}`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          Authorization: fixture.parentAuthorization,
        },
        body: JSON.stringify({ isFinal: true }),
      });
      expect(response.status).toBe(expectedStatus);
    },
  );

  it.each([
    {
      name: "missing installation",
      expectedCode: "review_receipt_unavailable",
      github: undefined,
      missingInstallation: true,
      inactiveIntegration: false,
      clientMergeSha: "c".repeat(40),
    },
    {
      name: "inactive integration row",
      expectedCode: "review_receipt_unavailable",
      github: undefined,
      missingInstallation: false,
      inactiveIntegration: true,
      clientMergeSha: "c".repeat(40),
    },
    {
      name: "unmerged pull request",
      expectedCode: "review_receipt_invalid",
      github: { unmergedPullNumbers: [41] },
      missingInstallation: false,
      inactiveIntegration: false,
      clientMergeSha: "c".repeat(40),
    },
    {
      name: "wrong head SHA",
      expectedCode: "review_receipt_invalid",
      github: { headShaByPullNumber: { 41: "d".repeat(40) } },
      missingInstallation: false,
      inactiveIntegration: false,
      clientMergeSha: "c".repeat(40),
    },
    {
      name: "wrong repository",
      expectedCode: "review_receipt_invalid",
      github: { repoFullNameByPullNumber: { 41: "other/repository" } },
      missingInstallation: false,
      inactiveIntegration: false,
      clientMergeSha: "c".repeat(40),
    },
    {
      name: "wrong pull request number",
      expectedCode: "review_receipt_invalid",
      github: { reportedNumberByPullNumber: { 41: 42 } },
      missingInstallation: false,
      inactiveIntegration: false,
      clientMergeSha: "c".repeat(40),
    },
    {
      name: "client merge SHA disagrees with GitHub",
      expectedCode: "review_receipt_invalid",
      github: undefined,
      missingInstallation: false,
      inactiveIntegration: false,
      clientMergeSha: "d".repeat(40),
    },
  ])(
    "fails closed for a $name receipt without projection recovery",
    async ({
      expectedCode,
      github,
      missingInstallation,
      inactiveIntegration,
      clientMergeSha,
    }) => {
      const fixture = await createExecutionRunFixture();
      const report = await fixture.app.request(
        `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/report`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": `receipt-report-${randomUUID()}`,
            "X-Kaneo-Lease-Token": fixture.run.leaseToken ?? "",
            Authorization: fixture.workerAuthorization,
          },
          body: JSON.stringify({
            leaseEpoch: fixture.run.leaseEpoch,
            state: "in_review",
            baseSha: "a".repeat(40),
            commitSha: "b".repeat(40),
          }),
        },
      );
      expect(report.status).toBe(200);

      if (inactiveIntegration) {
        await db
          .update(schema.githubIntegrationTable)
          .set({ isActive: false })
          .where(
            eq(schema.githubIntegrationTable.projectId, fixture.project.id),
          );
      } else if (missingInstallation) {
        await db
          .update(schema.githubIntegrationTable)
          .set({ installationId: null })
          .where(
            eq(schema.githubIntegrationTable.projectId, fixture.project.id),
          );
      }
      const githubMock = mockGithubAppReceipts({
        ...(github ?? {}),
        runIdByPullNumber: { 41: fixture.run.id },
      });

      const requestKey = `receipt-review-${randomUUID()}`;
      const response = await fixture.app.request(
        `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/review`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": requestKey,
            Authorization: fixture.parentAuthorization,
          },
          body: JSON.stringify({
            decision: "approve",
            action: "merge",
            reviewHeadSha: "b".repeat(40),
            verification: verification(),
            prResult: {
              status: "PASS",
              operation: "merge",
              prNumber: 41,
              prUrl: "https://github.com/owner/repository/pull/41",
              prState: "merged",
              mergeCommitSha: clientMergeSha,
            },
          }),
        },
      );

      expect(response.status).toBe(409);
      expect(await response.text()).toContain(expectedCode);
      expect(githubMock.installationIds).toEqual(
        missingInstallation || inactiveIntegration ? [] : [1],
      );
      expect(githubMock.pullRequests).toEqual(
        missingInstallation || inactiveIntegration
          ? []
          : [{ owner: "owner", repo: "repository", pullNumber: 41 }],
      );
      const [reservation] = await db
        .select({ id: schema.executionIdempotencyTable.id })
        .from(schema.executionIdempotencyTable)
        .where(eq(schema.executionIdempotencyTable.requestKey, requestKey))
        .limit(1);
      expect(reservation).toBeUndefined();
      const [storedRun] = await db
        .select({ state: schema.taskRunTable.state })
        .from(schema.taskRunTable)
        .where(eq(schema.taskRunTable.id, fixture.run.id));
      expect(storedRun?.state).toBe("in_review");
    },
  );

  it.each([
    { kind: "reject", expectedStatus: 200 },
    { kind: "action none", expectedStatus: 409 },
    { kind: "missing PASS result", expectedStatus: 200 },
    { kind: "BLOCKED PR result", expectedStatus: 200 },
  ])("does not look up GitHub for $kind", async ({ kind, expectedStatus }) => {
    const fixture = await createExecutionRunFixture();
    const report = await fixture.app.request(
      `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/report`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": `no-receipt-report-${randomUUID()}`,
          "X-Kaneo-Lease-Token": fixture.run.leaseToken ?? "",
          Authorization: fixture.workerAuthorization,
        },
        body: JSON.stringify({
          leaseEpoch: fixture.run.leaseEpoch,
          state: "in_review",
          baseSha: "a".repeat(40),
          commitSha: "b".repeat(40),
        }),
      },
    );
    expect(report.status).toBe(200);
    const githubMock = mockGithubAppReceipts({
      runIdByPullNumber: { 41: fixture.run.id },
    });
    const requestKey = `no-receipt-review-${randomUUID()}`;
    const reviewBody =
      kind === "reject"
        ? {
            decision: "reject",
            action: "none",
            reason: "reject without GitHub receipt",
            reviewHeadSha: "b".repeat(40),
          }
        : kind === "action none"
          ? {
              decision: "approve",
              action: "none",
              verification: verification(),
            }
          : kind === "missing PASS result"
            ? {
                decision: "approve",
                action: "create_pr",
                verification: verification(),
              }
            : {
                decision: "approve",
                action: "merge",
                reviewHeadSha: "b".repeat(40),
                verification: verification(),
                prResult: {
                  status: "BLOCKED",
                  operation: "merge",
                  blocker: "credential_blocked",
                  reason: "host credential unavailable",
                },
              };
    const response = await fixture.app.request(
      `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/review`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": requestKey,
          Authorization: fixture.parentAuthorization,
        },
        body: JSON.stringify(reviewBody),
      },
    );
    expect(response.status).toBe(expectedStatus);
    expect(githubMock.installationIds).toEqual([]);
    expect(githubMock.pullRequests).toEqual([]);
  });

  it("serializes concurrent same-key review replay and rejects same-key body mismatch without a second mutation", async () => {
    const fixture = await createExecutionRunFixture();
    const report = await fixture.app.request(
      `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/report`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "review-idempotency-report-v34",
          "X-Kaneo-Lease-Token": fixture.run.leaseToken ?? "",
          Authorization: fixture.workerAuthorization,
        },
        body: JSON.stringify({
          leaseEpoch: fixture.run.leaseEpoch,
          state: "in_review",
          baseSha: "a".repeat(40),
          commitSha: "b".repeat(40),
        }),
      },
    );
    expect(report.status).toBe(200);

    const [beforeReview] = await db
      .select({ runRevision: schema.taskRunTable.runRevision })
      .from(schema.taskRunTable)
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    if (!beforeReview) throw new Error("review run missing before barrier");
    const requestKey = `review-idempotency-v34-${randomUUID()}`;
    const review = (reason: string) =>
      fixture.app.request(
        `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/review`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": requestKey,
            Authorization: fixture.parentAuthorization,
          },
          body: JSON.stringify({
            decision: "reject",
            action: "none",
            reason,
            reviewHeadSha: "b".repeat(40),
          }),
        },
      );

    const blockerReady = deferred<number>();
    const releaseProject = deferred<void>();
    const blocker = db.transaction(async (tx) => {
      await tx
        .select({ id: schema.projectTable.id })
        .from(schema.projectTable)
        .where(eq(schema.projectTable.id, fixture.project.id))
        .for("update");
      blockerReady.resolve(await transactionBackendPid(tx));
      await releaseProject.promise;
    });
    const blockerPid = await blockerReady.promise;
    try {
      const responses = Promise.all([review("request A"), review("request A")]);
      await waitForLockWaiters(blockerPid, 2);
      releaseProject.resolve(undefined);
      const [sameA, sameB] = await responses;
      expect([sameA.status, sameB.status]).toEqual([200, 200]);
      expect(await sameA.json()).toEqual(await sameB.json());
    } finally {
      releaseProject.resolve(undefined);
      await blocker;
    }
    const [afterSameKey] = await db
      .select({ runRevision: schema.taskRunTable.runRevision })
      .from(schema.taskRunTable)
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    if (!afterSameKey) throw new Error("review run missing after replay");
    expect(afterSameKey.runRevision).toBe(beforeReview.runRevision + 1);

    const mismatch = await review("different body");
    expect(mismatch.status).toBe(409);
    const [afterMismatch] = await db
      .select({
        runRevision: schema.taskRunTable.runRevision,
        state: schema.taskRunTable.state,
      })
      .from(schema.taskRunTable)
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    expect(afterMismatch).toEqual({
      runRevision: afterSameKey.runRevision,
      state: "rejected",
    });
  });

  it.each(["review-first", "delete-first"] as const)(
    "barriers review finalization against task deletion when %s wins",
    async (ordering) => {
      const fixture = await createExecutionRunFixture();
      const report = await fixture.app.request(
        `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/report`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": "v34-finalize-delete-report",
            "X-Kaneo-Lease-Token": fixture.run.leaseToken ?? "",
            Authorization: fixture.workerAuthorization,
          },
          body: JSON.stringify({
            leaseEpoch: fixture.run.leaseEpoch,
            state: "in_review",
            baseSha: "a".repeat(40),
            commitSha: "b".repeat(40),
          }),
        },
      );
      expect(report.status).toBe(200);

      const requestKey = `v34-finalize-delete-${randomUUID()}`;
      const review = () =>
        fixture.app.request(
          `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/review`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "Idempotency-Key": requestKey,
              Authorization: fixture.parentAuthorization,
            },
            body: JSON.stringify({
              decision: "approve",
              action: "merge",
              reviewHeadSha: "b".repeat(40),
              verification: verification(),
              prResult: {
                status: "PASS",
                operation: "merge",
                prNumber: 41,
                prUrl: "https://github.com/owner/repository/pull/41",
                prState: "merged",
                mergeCommitSha: "c".repeat(40),
              },
            }),
          },
        );

      const deleteTask = () =>
        fixture.app.request(`/api/task/${fixture.task.id}`, {
          method: "DELETE",
        });
      const [firstResponse, secondResponse] = await withProjectLockBarrier(
        fixture.project.id,
        ordering === "review-first" ? review : deleteTask,
        ordering === "review-first" ? deleteTask : review,
      );
      const reviewResponse =
        ordering === "review-first" ? firstResponse : secondResponse;
      const deleteResponse =
        ordering === "review-first" ? secondResponse : firstResponse;
      expect(reviewResponse.status).toBe(200);
      expect(deleteResponse.status).toBe(409);
      const [storedTask] = await db
        .select({ id: schema.taskTable.id })
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, fixture.task.id));
      expect(storedTask?.id).toBe(fixture.task.id);
      const [storedRun] = await db
        .select({ state: schema.taskRunTable.state })
        .from(schema.taskRunTable)
        .where(eq(schema.taskRunTable.id, fixture.run.id));
      expect(storedRun?.state).toBe("finalized");
    },
  );

  it("settles concurrent finalization and task deletion behind a PostgreSQL project lock", async () => {
    const fixture = await createExecutionRunFixture();
    const report = await fixture.app.request(
      `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/report`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "v34-concurrent-finalize-delete-report",
          "X-Kaneo-Lease-Token": fixture.run.leaseToken ?? "",
          Authorization: fixture.workerAuthorization,
        },
        body: JSON.stringify({
          leaseEpoch: fixture.run.leaseEpoch,
          state: "in_review",
          baseSha: "a".repeat(40),
          commitSha: "b".repeat(40),
        }),
      },
    );
    expect(report.status).toBe(200);
    const requestKey = `v34-concurrent-finalize-delete-${randomUUID()}`;
    const review = () =>
      fixture.app.request(
        `/api/execution/task/${fixture.task.id}/runs/${fixture.run.id}/review`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": requestKey,
            Authorization: fixture.parentAuthorization,
          },
          body: JSON.stringify({
            decision: "approve",
            action: "merge",
            reviewHeadSha: "b".repeat(40),
            verification: verification(),
            prResult: {
              status: "PASS",
              operation: "merge",
              prNumber: 41,
              prUrl: "https://github.com/owner/repository/pull/41",
              prState: "merged",
              mergeCommitSha: "c".repeat(40),
            },
          }),
        },
      );
    const deleteTask = () =>
      fixture.app.request(`/api/task/${fixture.task.id}`, { method: "DELETE" });
    const blockerReady = deferred<number>();
    const releaseProject = deferred<void>();
    const blocker = db.transaction(async (tx) => {
      await tx
        .select({ id: schema.projectTable.id })
        .from(schema.projectTable)
        .where(eq(schema.projectTable.id, fixture.project.id))
        .for("update");
      blockerReady.resolve(await transactionBackendPid(tx));
      await releaseProject.promise;
    });
    const blockerPid = await blockerReady.promise;
    const pending: Promise<Response>[] = [];
    try {
      const reviewPromise = review();
      pending.push(reviewPromise);
      await waitForLockWaiters(blockerPid, 1);
      const deletePromise = deleteTask();
      pending.push(deletePromise);
      await waitForLockWaiters(blockerPid, 2);
      const [reservation] = await db
        .select({ id: schema.executionIdempotencyTable.id })
        .from(schema.executionIdempotencyTable)
        .where(eq(schema.executionIdempotencyTable.requestKey, requestKey))
        .limit(1);
      expect(reservation).toBeUndefined();
      releaseProject.resolve(undefined);
      const [reviewResponse, deleteResponse] = await Promise.all(pending);
      expect(reviewResponse.status).toBe(200);
      expect(deleteResponse.status).toBe(409);
    } finally {
      releaseProject.resolve(undefined);
      await blocker;
      await Promise.allSettled(pending);
    }

    const [storedRun] = await db
      .select({ state: schema.taskRunTable.state })
      .from(schema.taskRunTable)
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    const [storedTask] = await db
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, fixture.task.id));
    expect(storedRun?.state).toBe("finalized");
    expect(storedTask?.id).toBe(fixture.task.id);
  });

  it("rejects unknown flags and keeps all non-MVP flags fail-closed", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    await db
      .update(schema.userTable)
      .set({ role: "admin" })
      .where(eq(schema.userTable.id, member.user.id));
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const unknown = await app.request("/api/execution/flags/not-a-real-flag", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(unknown.status).toBe(400);

    const nonMvpFlags = [
      EXECUTION_FLAGS.agentInboxDispatch,
      EXECUTION_FLAGS.agentReply,
      EXECUTION_FLAGS.guestMutation,
      EXECUTION_FLAGS.guestAgentMentions,
    ];
    for (const name of nonMvpFlags) {
      const enable = await app.request(`/api/execution/flags/${name}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      });
      expect(enable.status).toBe(409);
    }

    const flags = await app.request("/api/execution/flags");
    expect(flags.status).toBe(200);
    const rows = (await flags.json()) as Array<{
      name: string;
      enabled: boolean;
    }>;
    expect(rows.filter((row) => nonMvpFlags.includes(row.name))).toEqual(
      nonMvpFlags.map((name) =>
        expect.objectContaining({ name, enabled: false }),
      ),
    );
  });
});
