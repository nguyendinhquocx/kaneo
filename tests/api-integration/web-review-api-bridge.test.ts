import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db, { getDatabase, schema } from "../../apps/api/src/database";
import {
  canonicalSha256,
  computeSourcePhaseMapHash,
  validatePhaseMapInput,
} from "../../apps/api/src/execution/validation";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSessions } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";
import { mockGithubAppReceipts } from "./helpers/github-app";

const WORKER_SCOPES = [
  "agent:read",
  "agent:comment",
  "run:claim",
  "run:heartbeat",
  "run:report",
];
const PHASE_FILES = ["src/one.mjs", "src/two.mjs", "src/three.mjs"];
const UNION_FILES = [...PHASE_FILES].sort();
const SHA_A = "a".repeat(40);

type BridgeRequest = {
  path: string;
  idempotencyKey: string | undefined;
  body: string;
};
type ApiApp = ReturnType<typeof createApp>["app"];
type FullRunFixture = Awaited<ReturnType<typeof createFullRunFixture>>;

function sha40(prefix: string) {
  return (prefix + "0".repeat(64)).slice(0, 40);
}

function workerContractDescription(specId: string) {
  const contract = {
    schema: 1,
    agent: "pi-prodesk",
    repo: "owner/repository",
    path: ".",
    state: "ready",
    spec_id: specId,
    task_id: "FULL",
    files: UNION_FILES,
    scope: UNION_FILES,
    writes: UNION_FILES,
  };
  const phaseMap = {
    execution_mode: "full_run",
    phases: PHASE_FILES.map((file, index) => ({
      phase_id: `P${index + 1}`,
      parser_task_id: `T${index + 1}`,
      ordinal: index + 1,
      required: true,
      title: `Phase ${index + 1}`,
      files: [file],
      verify: [`node --check ${file}`],
    })),
  };
  return `${JSON.stringify(contract)}\n${JSON.stringify(phaseMap)}`;
}

function graphPublishBody() {
  const phases = PHASE_FILES.map((file, index) => ({
    phaseId: `P${index + 1}`,
    parserTaskId: `T${index + 1}`,
    ordinal: index + 1,
    required: true,
    title: `Phase ${index + 1}`,
    files: [file],
    verify: [`node --check ${file}`],
  }));
  const validatedMap = validatePhaseMapInput(phases);
  const specId = "SPEC-kaneo-v34-http-bridge";
  return {
    planHash: canonicalSha256({ plan: "v34 real web/API bridge" }),
    expectedProjectRevision: 1,
    changeSetId: "cs-v34-http-bridge",
    specId,
    specSha256: canonicalSha256({ specId }),
    sourcePhaseMapSha256: computeSourcePhaseMapHash(validatedMap),
    baseBranch: "main",
    full: {
      title: "FULL: v34 real web/API bridge",
      description: workerContractDescription(specId),
      scope: UNION_FILES,
      verify: ["pnpm test"],
      taskExecutionState: "published",
    },
    phases: phases.map((phase) => ({
      phaseId: phase.phaseId,
      parserTaskId: phase.parserTaskId,
      ordinal: phase.ordinal,
      required: phase.required,
      title: phase.title,
      description: `Do ${phase.phaseId}`,
      files: phase.files,
      verify: phase.verify,
      status: "to-do",
    })),
  };
}

async function createFullRunFixture() {
  const workerOwner = await createWorkspaceMember({
    userName: "Web bridge worker owner",
    role: "admin",
  });
  const parentUser = await createWorkspaceMember({
    userName: "Web bridge parent",
    role: "admin",
  });
  await db
    .update(schema.userTable)
    .set({ role: "admin" })
    .where(eq(schema.userTable.id, workerOwner.user.id));
  await db
    .update(schema.userTable)
    .set({ role: "admin" })
    .where(eq(schema.userTable.id, parentUser.user.id));
  const { project, columns } = await createProjectFixture({
    workspaceId: workerOwner.workspace.id,
  });
  await db.insert(schema.githubIntegrationTable).values({
    projectId: project.id,
    repositoryOwner: "owner",
    repositoryName: "repository",
    installationId: 1,
    isActive: true,
  });
  const [principal] = await db
    .insert(schema.agentPrincipalTable)
    .values({
      userId: workerOwner.user.id,
      runtimeId: "pi-prodesk",
      hostId: "prodesk-home",
      scopes: WORKER_SCOPES,
    })
    .returning();
  if (!principal) throw new Error("Web bridge agent fixture missing");
  await db.insert(schema.executionManifestTable).values({
    projectId: project.id,
    repositoryOwner: "owner",
    repositoryName: "repository",
    baseBranch: "main",
    verificationProfile: "kaneo-api-test",
    allowedAgentIds: [principal.id],
    policy: { allowPrCreate: true, allowMerge: true },
  });

  const { app } = createApp();
  mockAuthenticatedSessions(workerOwner.user, {
    "worker-owner-token": workerOwner.user,
    "parent-token": parentUser.user,
  });
  const publish = await app.request(
    `/api/execution/project/${project.id}/full-run-graphs`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer parent-token",
        "Idempotency-Key": "web-bridge-graph-publish",
        "X-Kaneo-Change-Set": "cs-v34-http-bridge",
      },
      body: JSON.stringify(graphPublishBody()),
    },
  );
  if (publish.status !== 200) {
    throw new Error(`Failed to publish FULL graph: ${publish.status}`);
  }
  const receipt = (await publish.json()) as {
    graphId: string;
    projectRevision: number;
    fullTaskId: string;
    phaseCards: Array<{ phaseId: string; childTaskId: string }>;
    planHash: string;
    taskRevision: number;
  };
  const ready = await app.request(
    `/api/execution/project/${project.id}/full-run-graphs/${receipt.graphId}/ready`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer parent-token",
        "Idempotency-Key": "web-bridge-graph-ready",
      },
      body: JSON.stringify({
        planHash: receipt.planHash,
        expectedProjectRevision: receipt.projectRevision,
        expectedTaskRevision: receipt.taskRevision,
      }),
    },
  );
  if (ready.status !== 200)
    throw new Error(`Failed to ready FULL graph: ${ready.status}`);
  const claim = await app.request(
    `/api/execution/task/${receipt.fullTaskId}/runs/claim`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer worker-owner-token",
        "Idempotency-Key": `web-bridge-claim-${randomUUID()}`,
      },
      body: JSON.stringify({
        agentPrincipalId: principal.id,
        scope: UNION_FILES,
      }),
    },
  );
  if (claim.status !== 201)
    throw new Error(`Failed to claim FULL run: ${claim.status}`);
  const run = (await claim.json()) as {
    id: string;
    leaseEpoch: number;
    leaseToken: string;
    branchName: string;
  };
  return {
    app,
    columns,
    parentUser,
    workerOwner,
    project,
    principal,
    receipt,
    run,
  };
}

function baseHeaders(fixture: FullRunFixture, key: string) {
  return {
    "content-type": "application/json",
    Authorization: "Bearer worker-owner-token",
    "X-Kaneo-Lease-Token": fixture.run.leaseToken,
    "Idempotency-Key": key,
  };
}

async function completeFullRunAndReportInReview(
  fixture: FullRunFixture,
  prefix: string,
) {
  let previousBase = SHA_A;
  for (const [index, card] of fixture.receipt.phaseCards.entries()) {
    const commitSha = sha40(`b${index + 1}`);
    const begin = await fixture.app.request(
      `/api/execution/task/${fixture.receipt.fullTaskId}/runs/${fixture.run.id}/phase-progress`,
      {
        method: "POST",
        headers: baseHeaders(fixture, `${prefix}-begin-${card.phaseId}`),
        body: JSON.stringify({
          leaseEpoch: fixture.run.leaseEpoch,
          phaseId: card.phaseId,
          action: "begin",
        }),
      },
    );
    if (begin.status !== 200)
      throw new Error(`Phase begin failed: ${begin.status}`);
    const checkpoint = await fixture.app.request(
      `/api/execution/task/${fixture.receipt.fullTaskId}/runs/${fixture.run.id}/phase-checkpoints`,
      {
        method: "POST",
        headers: baseHeaders(fixture, `${prefix}-checkpoint-${card.phaseId}`),
        body: JSON.stringify({
          leaseEpoch: fixture.run.leaseEpoch,
          phaseId: card.phaseId,
          headSha: commitSha,
          commitSha,
          baseSha: previousBase,
          guardReceipt: {
            receiptId: `${prefix}-${card.phaseId}`,
            remoteRef: fixture.run.branchName,
            headSha: commitSha,
            commitSha,
            receiptHash: "v34-bridge-receipt-hash",
          },
          commands: ["pnpm test"],
          artifactHashes: {},
        }),
      },
    );
    if (checkpoint.status !== 200) {
      throw new Error(`Phase checkpoint failed: ${checkpoint.status}`);
    }
    const checkpointBody = (await checkpoint.json()) as {
      checkpointId: string;
    };
    const complete = await fixture.app.request(
      `/api/execution/task/${fixture.receipt.fullTaskId}/runs/${fixture.run.id}/phase-progress`,
      {
        method: "POST",
        headers: baseHeaders(fixture, `${prefix}-complete-${card.phaseId}`),
        body: JSON.stringify({
          leaseEpoch: fixture.run.leaseEpoch,
          phaseId: card.phaseId,
          action: "complete",
          checkpointId: checkpointBody.checkpointId,
        }),
      },
    );
    if (complete.status !== 200) {
      throw new Error(`Phase complete failed: ${complete.status}`);
    }
    previousBase = commitSha;
  }

  const report = await fixture.app.request(
    `/api/execution/task/${fixture.receipt.fullTaskId}/runs/${fixture.run.id}/report`,
    {
      method: "POST",
      headers: baseHeaders(fixture, `${prefix}-report`),
      body: JSON.stringify({
        leaseEpoch: fixture.run.leaseEpoch,
        state: "in_review",
        baseSha: SHA_A,
        commitSha: sha40("b3"),
      }),
    },
  );
  if (report.status !== 200)
    throw new Error(`Run report failed: ${report.status}`);
  mockAuthenticatedSessions(fixture.parentUser.user, {
    "worker-owner-token": fixture.workerOwner.user,
    "parent-token": fixture.parentUser.user,
  });
}

function injectExternalWritesBeforeTransactions(
  count: number,
  write: (attempt: number) => Promise<void>,
) {
  const database = getDatabase();
  const originalTransaction = database.transaction.bind(database);
  let attempts = 0;
  const spy = vi
    .spyOn(database, "transaction")
    .mockImplementation((transaction, config) => {
      if (attempts >= count) return originalTransaction(transaction, config);
      const attempt = attempts++;
      return write(attempt).then(() =>
        originalTransaction(transaction, config),
      );
    });
  return { spy, attempts: () => attempts };
}

async function startApiBridge(app: ApiApp, dropReviewResponseOnCall?: number) {
  const reviewRequests: BridgeRequest[] = [];
  let reviewCount = 0;
  let reconcileCount = 0;
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of request) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = Buffer.concat(chunks).toString("utf8");
      const path = request.url ?? "/";
      if (request.method === "POST" && path.endsWith("/review")) {
        reviewCount += 1;
        reviewRequests.push({
          path,
          idempotencyKey: request.headers["idempotency-key"] as
            | string
            | undefined,
          body,
        });
      }
      if (
        request.method === "POST" &&
        path.endsWith("/phase-projections/reconcile")
      ) {
        reconcileCount += 1;
      }

      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) {
        if (value === undefined || name === "host" || name === "connection")
          continue;
        headers.set(name, Array.isArray(value) ? value.join(",") : value);
      }
      const apiResponse = await app.request(path, {
        method: request.method,
        headers,
        ...(body ? { body } : {}),
      });
      if (
        dropReviewResponseOnCall === reviewCount &&
        path.endsWith("/review")
      ) {
        response.destroy();
        return;
      }
      apiResponse.headers.forEach((value, name) => {
        response.setHeader(name, value);
      });
      response.writeHead(apiResponse.status);
      response.end(await apiResponse.text());
    } catch {
      if (!response.headersSent) response.writeHead(500);
      response.end(JSON.stringify({ message: "bridge failure" }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("API bridge did not bind a TCP address");
  }
  return {
    baseUrl: `http://127.0.0.1:${(address as AddressInfo).port}`,
    reviewRequests,
    get reviewCount() {
      return reviewCount;
    },
    get reconcileCount() {
      return reconcileCount;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

async function loadWebCallers(baseUrl: string) {
  vi.stubEnv("VITE_API_URL", baseUrl);
  vi.resetModules();
  const [reviewModule, reconcileModule] = await Promise.all([
    import("../../apps/web/src/fetchers/execution/review-task-run"),
    import("../../apps/web/src/fetchers/execution/reconcile-phase-projections"),
  ]);
  return {
    reviewTaskRun: reviewModule.default,
    reconcilePhaseProjections: reconcileModule.default,
    ReviewTaskRunError: reviewModule.ReviewTaskRunError,
  };
}

function validReviewRequest(fixture: FullRunFixture, idempotencyKey: string) {
  return {
    taskId: fixture.receipt.fullTaskId,
    runId: fixture.run.id,
    idempotencyKey,
    json: {
      decision: "approve" as const,
      action: "merge" as const,
      reviewHeadSha: sha40("b3"),
      verification: {
        verificationProfile: "kaneo-api-test",
        baseSha: SHA_A,
        commitSha: sha40("b3"),
        changedFiles: UNION_FILES,
        commands: ["pnpm test"],
        diffWithinScope: true,
        branchValid: true,
        testsPassed: true,
      },
      prResult: {
        status: "PASS",
        operation: "merge",
        prNumber: 42,
        prUrl: "https://github.com/owner/repository/pull/42",
      },
    },
  };
}

beforeEach(async () => {
  vi.restoreAllMocks();
  mockGithubAppReceipts();
  await resetTestDatabase();
});

const bridges: Array<Awaited<ReturnType<typeof startApiBridge>>> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  await Promise.all(bridges.splice(0).map((bridge) => bridge.close()));
});

describe("real web review fetchers through a local bridge to the API app", () => {
  it("recovers a real merged review and replays a dropped success with identical key/body", async () => {
    const fixture = await createFullRunFixture();
    await completeFullRunAndReportInReview(fixture, "web-api-recovery");
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(
        eq(
          schema.executionPhaseProjectionTable.fullTaskId,
          fixture.receipt.fullTaskId,
        ),
      );
    await db.insert(schema.executionPhaseProjectionTable).values(
      Array.from({ length: 51 }, (_, index) => ({
        fullTaskId: fixture.receipt.fullTaskId,
        phaseId: `web-api-backlog-${index}`,
        projectionKind: "kanban_column",
        ledgerVersion: index + 1000,
        childTaskId,
        desiredColumnSlug: "to-do",
        markerPayload: {},
        markerHash: `web-api-backlog-${index}`,
      })),
    );
    const githubMock = mockGithubAppReceipts({
      mergeShaByPullNumber: { 42: sha40("c9") },
      runIdByPullNumber: { 42: fixture.run.id },
    });
    const bridge = await startApiBridge(fixture.app, 2);
    bridges.push(bridge);
    const callers = await loadWebCallers(bridge.baseUrl);
    const request = validReviewRequest(fixture, "web-api-review-stable-key");

    await expect(callers.reviewTaskRun(request)).rejects.toMatchObject({
      kind: "projection",
      code: "projection_backlog",
      status: 409,
    });
    const firstTick = await callers.reconcilePhaseProjections({
      taskId: fixture.receipt.fullTaskId,
      resetFailed: false,
      excludeReset: [],
    });
    expect(firstTick).toMatchObject({
      displayPending: true,
      eligible: 1,
      applied: 50,
    });
    const secondTick = await callers.reconcilePhaseProjections({
      taskId: fixture.receipt.fullTaskId,
      resetFailed: false,
      excludeReset: [],
    });
    expect(secondTick).toMatchObject({
      displayPending: false,
      eligible: 0,
      applied: 1,
    });

    await expect(callers.reviewTaskRun(request)).rejects.toMatchObject({
      kind: "ambiguous",
      status: null,
    });
    const replayed = await callers.reviewTaskRun(request);
    expect(replayed).toMatchObject({
      id: fixture.run.id,
      state: "finalized",
    });
    expect(replayed.finalizationReceipt).toMatchObject({
      mergeCommitSha: sha40("c9"),
    });
    expect(bridge.reviewCount).toBe(3);
    expect(bridge.reconcileCount).toBe(2);
    expect(bridge.reviewRequests.map((row) => row.idempotencyKey)).toEqual([
      request.idempotencyKey,
      request.idempotencyKey,
      request.idempotencyKey,
    ]);
    expect(bridge.reviewRequests[0]?.body).toBe(bridge.reviewRequests[1]?.body);
    expect(bridge.reviewRequests[1]?.body).toBe(bridge.reviewRequests[2]?.body);
    const wireBody = JSON.parse(bridge.reviewRequests[0]?.body ?? "{}") as {
      prResult?: Record<string, unknown>;
    };
    expect(wireBody.prResult).not.toHaveProperty("prState");
    expect(wireBody.prResult).not.toHaveProperty("mergeCommitSha");
    expect(githubMock.installationIds).toEqual([1, 1]);
    expect(githubMock.pullRequests).toEqual([
      { owner: "owner", repo: "repository", pullNumber: 42 },
      { owner: "owner", repo: "repository", pullNumber: 42 },
    ]);
  });

  it("retries the same real review request after projection-drift exhaustion without a reservation", async () => {
    const fixture = await createFullRunFixture();
    await completeFullRunAndReportInReview(fixture, "web-api-drift");
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(
        eq(
          schema.executionPhaseProjectionTable.fullTaskId,
          fixture.receipt.fullTaskId,
        ),
      );
    await db.insert(schema.executionPhaseProjectionTable).values({
      fullTaskId: fixture.receipt.fullTaskId,
      phaseId: "web-api-drift-base",
      projectionKind: "kanban_column",
      ledgerVersion: 1300,
      childTaskId,
      desiredColumnSlug: "to-do",
      markerPayload: {},
      markerHash: "web-api-drift-base",
    });
    const githubMock = mockGithubAppReceipts({
      mergeShaByPullNumber: { 42: sha40("c9") },
      runIdByPullNumber: { 42: fixture.run.id },
    });
    const bridge = await startApiBridge(fixture.app);
    bridges.push(bridge);
    const callers = await loadWebCallers(bridge.baseUrl);
    const requestKey = "web-api-drift-retry-key";
    const request = validReviewRequest(fixture, requestKey);
    const injector = injectExternalWritesBeforeTransactions(
      3,
      async (attempt) => {
        await db.insert(schema.executionPhaseProjectionTable).values({
          fullTaskId: fixture.receipt.fullTaskId,
          phaseId: `web-api-drift-external-${attempt}`,
          projectionKind: "kanban_column",
          ledgerVersion: 1301 + attempt,
          childTaskId,
          desiredColumnSlug: "to-do",
          markerPayload: {},
          markerHash: `web-api-drift-external-${attempt}`,
        });
      },
    );
    try {
      await expect(callers.reviewTaskRun(request)).rejects.toMatchObject({
        kind: "projection",
        code: "projection_drift",
        status: 409,
        snapshot: { eligible: 4, terminalFailed: 0 },
      });
      expect(injector.attempts()).toBe(3);
    } finally {
      injector.spy.mockRestore();
    }

    const [reservation] = await db
      .select({ id: schema.executionIdempotencyTable.id })
      .from(schema.executionIdempotencyTable)
      .where(eq(schema.executionIdempotencyTable.requestKey, requestKey))
      .limit(1);
    expect(reservation).toBeUndefined();
    await expect(callers.reviewTaskRun(request)).resolves.toMatchObject({
      id: fixture.run.id,
      state: "finalized",
    });
    expect(bridge.reviewCount).toBe(2);
    expect(
      bridge.reviewRequests.every((row) => row.idempotencyKey === requestKey),
    ).toBe(true);
    expect(githubMock.installationIds).toEqual([1, 1]);
    expect(githubMock.pullRequests).toEqual([
      { owner: "owner", repo: "repository", pullNumber: 42 },
      { owner: "owner", repo: "repository", pullNumber: 42 },
    ]);
  });

  it("stops a real caller after two no-progress HTTP reconciliation ticks", async () => {
    const fixture = await createFullRunFixture();
    await completeFullRunAndReportInReview(fixture, "web-api-no-progress");
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(
        eq(
          schema.executionPhaseProjectionTable.fullTaskId,
          fixture.receipt.fullTaskId,
        ),
      );
    const [terminalProjection] = await db
      .insert(schema.executionPhaseProjectionTable)
      .values({
        fullTaskId: fixture.receipt.fullTaskId,
        phaseId: "web-api-terminal-missing-column",
        projectionKind: "kanban_column",
        ledgerVersion: 1200,
        childTaskId,
        desiredColumnSlug: "web-api-missing-column",
        markerPayload: {},
        markerHash: "web-api-terminal-missing-column",
        state: "failed",
        attempts: 5,
        lastError: "fixture terminal projection",
      })
      .returning({ id: schema.executionPhaseProjectionTable.id });
    if (!terminalProjection)
      throw new Error("terminal projection fixture missing");
    mockGithubAppReceipts({
      mergeShaByPullNumber: { 42: sha40("c9") },
      runIdByPullNumber: { 42: fixture.run.id },
    });
    const bridge = await startApiBridge(fixture.app);
    bridges.push(bridge);
    const callers = await loadWebCallers(bridge.baseUrl);
    const request = validReviewRequest(fixture, "web-api-no-progress-key");

    let projectionError: { kind?: string; code?: string; message?: string } =
      {};
    try {
      await callers.reviewTaskRun(request);
    } catch (error) {
      projectionError = error as typeof projectionError;
    }
    expect(projectionError).toMatchObject({
      kind: "projection",
      code: "projection_terminal_failed",
    });
    expect(projectionError.message).toContain("Projection");

    let eligible = 0;
    let terminalFailed = 1;
    let previousTotal = 1;
    let noProgressTicks = 0;
    const excludeReset = new Set<string>();
    for (let tick = 0; tick < 2; tick += 1) {
      const result = await callers.reconcilePhaseProjections({
        taskId: fixture.receipt.fullTaskId,
        resetFailed: eligible === 0 && terminalFailed > 0,
        excludeReset: [...excludeReset],
      });
      expect(result).toMatchObject({
        displayPending: true,
        eligible: 1,
        terminalFailed: 0,
        applied: 0,
        failed: 1,
      });
      for (const row of result.rows) {
        if (row.resetOccurred) excludeReset.add(row.identity);
      }
      const currentTotal = result.eligible + result.terminalFailed;
      const madeProgress = result.applied > 0 || currentTotal < previousTotal;
      noProgressTicks = madeProgress ? 0 : noProgressTicks + 1;
      eligible = result.eligible;
      terminalFailed = result.terminalFailed;
      previousTotal = currentTotal;
      expect(result.rows).toContainEqual({
        identity: terminalProjection.id,
        state: "pending",
        attempts: tick + 1,
        resetOccurred: tick === 0,
      });
    }
    expect(noProgressTicks).toBe(2);
    expect(excludeReset).toEqual(new Set([terminalProjection.id]));
    expect(bridge.reconcileCount).toBe(2);
    expect(bridge.reviewCount).toBe(1);
    const [storedProjection] = await db
      .select({
        state: schema.executionPhaseProjectionTable.state,
        attempts: schema.executionPhaseProjectionTable.attempts,
      })
      .from(schema.executionPhaseProjectionTable)
      .where(
        eq(schema.executionPhaseProjectionTable.id, terminalProjection.id),
      );
    expect(storedProjection).toEqual({ state: "pending", attempts: 2 });
  });
});
