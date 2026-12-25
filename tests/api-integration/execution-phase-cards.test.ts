import { createHash, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { beforeEach, describe, expect, it, vi } from "vitest";
import db, {
  getDatabase,
  getDatabasePool,
  schema,
} from "../../apps/api/src/database";
import * as phaseProgress from "../../apps/api/src/execution/phase-progress";
import {
  discoverPhaseProjectionSet,
  lockProjectionProjectsAndTasks,
} from "../../apps/api/src/execution/phase-projection";
import {
  canonicalSha256,
  computeGraphId,
  computeSourcePhaseMapHash,
  createLeaseToken,
  validatePhaseMapInput,
} from "../../apps/api/src/execution/validation";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSessions } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  getTaskContentRevision,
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

function sha40(prefix: string) {
  return (prefix + "0".repeat(64)).slice(0, 40);
}

async function hashApiKeyForTest(key: string): Promise<string> {
  const hash = createHash("sha256").update(key).digest();
  return hash
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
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
    phases: ["P1", "P2", "P3"].map((phaseId, index) => ({
      phase_id: phaseId,
      parser_task_id: `T${index + 1}`,
      ordinal: index + 1,
      required: true,
      title: `Phase ${index + 1}`,
      files: [PHASE_FILES[index]],
      verify: [`node --check ${PHASE_FILES[index]}`],
    })),
  };
  return `${JSON.stringify(contract)}\n${JSON.stringify(phaseMap)}`;
}

function graphPublishBody(overrides?: Record<string, unknown>) {
  return {
    planHash: canonicalSha256({ plan: "fixture" }),
    expectedProjectRevision: 1,
    changeSetId: "cs-fixture-1",
    specId: "SPEC-kaneo-phase-cards-fixture",
    specSha256: canonicalSha256({ spec: "fixture" }),
    sourcePhaseMapSha256: computeSourcePhaseMapHash(
      validatePhaseMapInput(
        [0, 1, 2].map((index) => ({
          phaseId: `P${index + 1}`,
          parserTaskId: `T${index + 1}`,
          ordinal: index + 1,
          required: true,
          title: `Phase ${index + 1}`,
          files: [PHASE_FILES[index]],
          verify: [`node --check ${PHASE_FILES[index]}`],
        })),
      ),
    ),
    baseBranch: "main",
    full: {
      title: "FULL: server authority fixture",
      description: workerContractDescription("SPEC-kaneo-phase-cards-fixture"),
      scope: UNION_FILES,
      verify: ["pnpm test"],
      taskExecutionState: "published",
    },
    phases: [0, 1, 2].map((index) => ({
      phaseId: `P${index + 1}`,
      parserTaskId: `T${index + 1}`,
      ordinal: index + 1,
      required: true,
      title: `Phase ${index + 1}`,
      description: `Do phase ${index + 1}`,
      files: [PHASE_FILES[index]],
      verify: [`node --check ${PHASE_FILES[index]}`],
      status: "to-do",
    })),
    ...overrides,
  };
}

type Fixture = Awaited<ReturnType<typeof buildFullRunFixture>>;
type IntegrationTransaction = Parameters<
  Parameters<typeof db.transaction>[0]
>[0];

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function transactionBackendPid(tx: IntegrationTransaction) {
  const result = await tx.execute(sql`select pg_backend_pid()::int as pid`);
  const rows = (result as { rows?: Array<{ pid: number }> }).rows ?? [];
  if (!rows[0]) throw new Error("Could not read transaction PID");
  return Number(rows[0].pid);
}

function injectExternalWritesBeforeTransactions(
  count: number,
  write: (attempt: number) => Promise<void>,
) {
  const database = getDatabase();
  const originalTransaction = database.transaction.bind(database);
  let attempts = 0;
  let transactionCalls = 0;
  const spy = vi
    .spyOn(database, "transaction")
    .mockImplementation((transaction, config) => {
      transactionCalls += 1;
      if (attempts >= count) return originalTransaction(transaction, config);
      const attempt = attempts++;
      return write(attempt).then(() =>
        originalTransaction(transaction, config),
      );
    });
  return {
    spy,
    attempts: () => attempts,
    transactionCalls: () => transactionCalls,
  };
}

async function waitForProjectLockWaiters(blockerPid: number, expected: number) {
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
  throw new Error(
    `Postgres did not report ${expected} phase-progress lock waiters`,
  );
}

async function buildFullRunFixture() {
  const workerOwner = await createWorkspaceMember({
    userName: "Phase Worker Owner",
    role: "admin",
  });
  const parentUser = await createWorkspaceMember({
    userName: "Phase Parent",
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
  if (!principal) throw new Error("principal fixture missing");

  await db.insert(schema.executionManifestTable).values({
    projectId: project.id,
    repositoryOwner: "owner",
    repositoryName: "repository",
    baseBranch: "main",
    verificationProfile: "kaneo-api-test",
    allowedAgentIds: [principal.id],
    policy: { allowMerge: true, allowPrCreate: true },
  });

  const { app } = createApp();
  mockAuthenticatedSessions(workerOwner.user, {
    "worker-owner-token": workerOwner.user,
    "parent-token": parentUser.user,
  });

  // Parent publishes the graph transactionally.
  const publish = await app.request(
    `/api/execution/project/${project.id}/full-run-graphs`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer parent-token",
        "Idempotency-Key": "graph-key-1",
        "X-Kaneo-Change-Set": "cs-fixture-1",
      },
      body: JSON.stringify(graphPublishBody()),
    },
  );
  expect(publish.status).toBe(200);
  const receipt = (await publish.json()) as {
    schemaVersion: number;
    graphId: string;
    projectId: string;
    projectRevision: number;
    fullTaskId: string;
    phaseCards: Array<{
      phaseId: string;
      parserTaskId: string;
      childTaskId: string;
      ordinal: number;
      required: boolean;
    }>;
    sourcePhaseMapSha256: string;
    graphMapSha256: string;
    specSha256: string;
    changeSetId: string;
    planHash: string;
    taskRevision: number;
    receiptSha256: string;
  };

  // Parent readies the graph (CAS published -> ready).
  const ready = await app.request(
    `/api/execution/project/${project.id}/full-run-graphs/${receipt.graphId}/ready`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer parent-token",
        "Idempotency-Key": "ready-key-1",
      },
      body: JSON.stringify({
        planHash: receipt.planHash,
        expectedProjectRevision: receipt.projectRevision,
        expectedTaskRevision: receipt.taskRevision,
      }),
    },
  );
  expect(ready.status).toBe(200);

  // Worker claims the FULL task (normal claim; column CAS now passes).
  const claim = await app.request(
    `/api/execution/task/${receipt.fullTaskId}/runs/claim`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer worker-owner-token",
        "Idempotency-Key": `claim-${randomUUID()}`,
      },
      body: JSON.stringify({
        agentPrincipalId: principal.id,
        scope: UNION_FILES,
      }),
    },
  );
  expect(claim.status).toBe(201);
  const run = (await claim.json()) as {
    id: string;
    taskId: string;
    leaseEpoch: number;
    leaseToken: string;
    leaseActive: boolean;
    state: string;
    branchName: string;
    baseSha: string | null;
  };

  return {
    app,
    project,
    columns,
    principal,
    workerOwner,
    parentUser,
    receipt,
    run,
  };
}

function baseHeaders(fixture: Fixture, key: string, token?: string) {
  return {
    "content-type": "application/json",
    Authorization: "Bearer worker-owner-token",
    ...(token ? { "X-Kaneo-Lease-Token": token } : {}),
    "Idempotency-Key": key,
  };
}

function postPhaseProgress(
  fixture: Fixture,
  body: Record<string, unknown>,
  key: string,
  token = fixture.run.leaseToken,
  epoch = fixture.run.leaseEpoch,
) {
  return fixture.app.request(
    `/api/execution/task/${fixture.receipt.fullTaskId}/runs/${fixture.run.id}/phase-progress`,
    {
      method: "POST",
      headers: baseHeaders(fixture, key, token),
      body: JSON.stringify({ leaseEpoch: epoch, ...body }),
    },
  );
}

async function createPhaseCheckpointApi(
  fixture: Fixture,
  phaseId: string,
  commitSha: string,
  baseSha: string,
  key: string,
  token = fixture.run.leaseToken,
  epoch = fixture.run.leaseEpoch,
) {
  return fixture.app.request(
    `/api/execution/task/${fixture.receipt.fullTaskId}/runs/${fixture.run.id}/phase-checkpoints`,
    {
      method: "POST",
      headers: baseHeaders(fixture, key, token),
      body: JSON.stringify({
        leaseEpoch: epoch,
        phaseId,
        headSha: commitSha,
        commitSha,
        baseSha,
        guardReceipt: {
          receiptId: `receipt-${phaseId}`,
          remoteRef: fixture.run.branchName,
          headSha: commitSha,
          commitSha,
          receiptHash: "hash",
        },
        commands: ["pnpm test"],
        artifactHashes: {},
      }),
    },
  );
}

async function completeFullRunAndReportInReview(
  fixture: Fixture,
  prefix: string,
) {
  let previousBase = SHA_A;
  for (const [index, card] of fixture.receipt.phaseCards.entries()) {
    const commitSha = sha40(`b${index + 1}`);
    const begin = await postPhaseProgress(
      fixture,
      { phaseId: card.phaseId, action: "begin" },
      `${prefix}-begin-${card.phaseId}`,
    );
    expect(begin.status).toBe(200);
    const checkpoint = await createPhaseCheckpointApi(
      fixture,
      card.phaseId,
      commitSha,
      previousBase,
      `${prefix}-checkpoint-${card.phaseId}`,
    );
    expect(checkpoint.status).toBe(200);
    const checkpointBody = (await checkpoint.json()) as {
      checkpointId: string;
    };
    const complete = await postPhaseProgress(
      fixture,
      {
        phaseId: card.phaseId,
        action: "complete",
        checkpointId: checkpointBody.checkpointId,
      },
      `${prefix}-complete-${card.phaseId}`,
    );
    expect(complete.status).toBe(200);
    previousBase = commitSha;
  }

  const report = await fixture.app.request(
    `/api/execution/task/${fixture.receipt.fullTaskId}/runs/${fixture.run.id}/report`,
    {
      method: "POST",
      headers: baseHeaders(fixture, `${prefix}-report`, fixture.run.leaseToken),
      body: JSON.stringify({
        leaseEpoch: fixture.run.leaseEpoch,
        state: "in_review",
        baseSha: SHA_A,
        commitSha: sha40("b3"),
      }),
    },
  );
  expect(report.status).toBe(200);
}

async function insertPendingProjection(input: {
  fullTaskId: string;
  phaseId: string;
  childTaskId: string;
  ledgerVersion: number;
  id?: string;
  projectionKind?: string;
  desiredColumnSlug?: string | null;
  markerPayload?: Record<string, unknown>;
}) {
  const [row] = await db
    .insert(schema.executionPhaseProjectionTable)
    .values({
      ...(input.id ? { id: input.id } : {}),
      fullTaskId: input.fullTaskId,
      phaseId: input.phaseId,
      projectionKind: input.projectionKind ?? "kanban_column",
      ledgerVersion: input.ledgerVersion,
      childTaskId: input.childTaskId,
      desiredColumnSlug:
        input.desiredColumnSlug === undefined
          ? "to-do"
          : input.desiredColumnSlug,
      markerPayload: input.markerPayload ?? {},
      markerHash: `hash-${input.phaseId}`,
    })
    .returning({ id: schema.executionPhaseProjectionTable.id });
  if (!row) throw new Error(`Projection ${input.phaseId} fixture missing`);
  return row;
}

async function createAgentApiKeyFixture(
  member: typeof schema.userTable.$inferSelect,
) {
  const rawKey = `agent_key_${randomUUID()}`;
  const now = new Date();
  const hashedKey = await hashApiKeyForTest(rawKey);
  await db.insert(schema.apikeyTable).values({
    referenceId: member.id,
    userId: member.id,
    key: hashedKey,
    name: "agent key",
    start: rawKey.slice(0, 12),
    prefix: "kaneo",
    createdAt: now,
    updatedAt: now,
    permissions: JSON.stringify({
      task: ["create", "update", "delete", "read"],
      label: ["create", "update", "delete"],
    }),
  });
  return rawKey;
}

describe("API integration: FULL-run phase cards (SPEC-kaneo-phase-cards-full-run-server-v0-1)", () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    mockGithubAppReceipts({
      mergeShaByPullNumber: { 41: sha40("c1"), 42: sha40("c9") },
    });
    await resetTestDatabase();
  });

  it("returns the standalone projection reconciliation wire contract", async () => {
    const fixture = await buildFullRunFixture();
    const response = await fixture.app.request(
      `/api/execution/task/${fixture.receipt.fullTaskId}/phase-projections/reconcile`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
        },
        body: JSON.stringify({ resetFailed: true, excludeReset: [] }),
      },
    );

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(Object.keys(body).sort()).toEqual([
      "applied",
      "claimed",
      "displayPending",
      "drifted",
      "eligible",
      "failed",
      "rows",
      "terminalFailed",
    ]);
    expect(body).toMatchObject({
      displayPending: false,
      eligible: 0,
      terminalFailed: 0,
      drifted: 0,
      applied: 6,
      claimed: 6,
      failed: 0,
    });
    expect(body.rows).toHaveLength(6);
    expect(
      body.rows.every(
        (row: { state: string; resetOccurred: boolean }) =>
          row.state === "applied" && row.resetOccurred === false,
      ),
    ).toBe(true);
    expect(
      body.rows.every(
        (row: Record<string, unknown>) =>
          Object.keys(row).sort().join(",") ===
          "attempts,identity,resetOccurred,state",
      ),
    ).toBe(true);
  });

  it("reports a 51-row backlog over two real reconciliation HTTP ticks", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    await db.insert(schema.executionPhaseProjectionTable).values(
      Array.from({ length: 51 }, (_, index) => ({
        fullTaskId,
        phaseId: `v34-backlog-${index}`,
        projectionKind: "kanban_column",
        ledgerVersion: index + 100,
        childTaskId,
        desiredColumnSlug: "to-do",
        markerPayload: {},
        markerHash: `v34-backlog-${index}`,
      })),
    );

    const reconcile = () =>
      fixture.app.request(
        `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
          },
          body: JSON.stringify({ resetFailed: false, excludeReset: [] }),
        },
      );
    const first = await reconcile();
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({
      displayPending: true,
      eligible: 1,
      applied: 50,
      claimed: 50,
      failed: 0,
    });
    const second = await reconcile();
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({
      displayPending: false,
      eligible: 0,
      applied: 1,
      claimed: 1,
      failed: 0,
    });
  });

  it.each([48, 49, 50])(
    "selects a tied projection batch by row rank with %i earlier rows",
    async (beforeCount) => {
      const fixture = await buildFullRunFixture();
      const fullTaskId = fixture.receipt.fullTaskId;
      const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
      if (!childTaskId) throw new Error("phase child fixture missing");
      await db
        .update(schema.executionPhaseProjectionTable)
        .set({ state: "applied", appliedAt: new Date() })
        .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));

      const newAId = "v34-rank-new-a";
      const newBId = "v34-rank-new-b";
      const beforeRows = Array.from({ length: beforeCount }, (_, index) => {
        const suffix = String(index).padStart(3, "0");
        return {
          id: `v34-rank-before-${suffix}`,
          fullTaskId,
          phaseId: `v34-rank-before-${suffix}`,
          projectionKind: "kanban_column",
          ledgerVersion: 900,
          childTaskId,
          desiredColumnSlug: "to-do",
          markerPayload: {},
          markerHash: `v34-rank-before-${suffix}`,
        };
      });
      const newRows = [newAId, newBId].map((id) => ({
        id,
        fullTaskId,
        phaseId: id,
        projectionKind: "kanban_column",
        ledgerVersion: 900,
        childTaskId,
        desiredColumnSlug: "to-do",
        markerPayload: {},
        markerHash: id,
      }));
      const afterRows = Array.from({ length: 49 - beforeCount }, (_, index) => {
        const suffix = String(index).padStart(3, "0");
        return {
          id: `v34-rank-z-after-${suffix}`,
          fullTaskId,
          phaseId: `v34-rank-z-after-${suffix}`,
          projectionKind: "kanban_column",
          ledgerVersion: 900,
          childTaskId,
          desiredColumnSlug: "to-do",
          markerPayload: {},
          markerHash: `v34-rank-z-after-${suffix}`,
        };
      });
      await db
        .insert(schema.executionPhaseProjectionTable)
        .values([...beforeRows, ...newRows, ...afterRows]);

      const response = await fixture.app.request(
        `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
          },
          body: JSON.stringify({ resetFailed: false, excludeReset: [] }),
        },
      );
      expect(response.status).toBe(200);
      const persisted = await db
        .select({
          id: schema.executionPhaseProjectionTable.id,
          state: schema.executionPhaseProjectionTable.state,
        })
        .from(schema.executionPhaseProjectionTable)
        .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
      const stateById = new Map(persisted.map((row) => [row.id, row.state]));
      expect(stateById.get(newAId)).toBe(
        beforeCount < 50 ? "applied" : "pending",
      );
      expect(stateById.get(newBId)).toBe(
        beforeCount < 49 ? "applied" : "pending",
      );
    },
  );

  it("returns more than 50 reset projection rows with exact row fields", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    await db.insert(schema.executionPhaseProjectionTable).values(
      Array.from({ length: 51 }, (_, index) => ({
        fullTaskId,
        phaseId: `v34-reset-${index}`,
        projectionKind: "kanban_column",
        ledgerVersion: index + 200,
        childTaskId,
        desiredColumnSlug: "to-do",
        markerPayload: {},
        markerHash: `v34-reset-${index}`,
        state: "failed",
        attempts: 5,
        lastError: "fixture terminal failure",
      })),
    );

    const response = await fixture.app.request(
      `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
        },
        body: JSON.stringify({ resetFailed: true, excludeReset: [] }),
      },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      rows: Array<{
        identity: string;
        state: string;
        attempts: number;
        resetOccurred: boolean;
      }>;
    };
    expect(body.rows).toHaveLength(51);
    expect(body.rows.filter((row) => row.state === "applied")).toHaveLength(50);
    expect(body.rows.filter((row) => row.state === "pending")).toHaveLength(1);
    expect(
      body.rows
        .filter((row) => row.state === "applied")
        .every((row) => row.attempts === 1),
    ).toBe(true);
    expect(
      body.rows
        .filter((row) => row.state === "pending")
        .every((row) => row.attempts === 0),
    ).toBe(true);
    expect(body.rows.every((row) => row.resetOccurred)).toBe(true);
    expect(
      body.rows.every(
        (row) =>
          Object.keys(row).sort().join(",") ===
          "attempts,identity,resetOccurred,state",
      ),
    ).toBe(true);
  });

  it("rolls back a 50-row finalization attempt until a 51-row backlog is reconciled", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    await completeFullRunAndReportInReview(fixture, "v34-backlog-finalize");
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    await db.insert(schema.executionPhaseProjectionTable).values(
      Array.from({ length: 51 }, (_, index) => ({
        fullTaskId,
        phaseId: `v34-final-backlog-${index}`,
        projectionKind: "kanban_column",
        ledgerVersion: index + 300,
        childTaskId,
        desiredColumnSlug: "to-do",
        markerPayload: {},
        markerHash: `v34-final-backlog-${index}`,
      })),
    );

    const reviewKey = "v34-final-backlog-review";
    const review = () =>
      fixture.app.request(
        `/api/execution/task/${fullTaskId}/runs/${fixture.run.id}/review`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
            "Idempotency-Key": reviewKey,
          },
          body: JSON.stringify({
            decision: "approve",
            action: "merge",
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
              prState: "merged",
              mergeCommitSha: sha40("c9"),
            },
          }),
        },
      );

    const blocked = await review();
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toEqual({
      code: "projection_backlog",
      message: expect.any(String),
      snapshot: { eligible: 51, terminalFailed: 0 },
    });
    const [afterRollback] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.executionPhaseProjectionTable)
      .where(
        and(
          eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId),
          eq(schema.executionPhaseProjectionTable.state, "pending"),
        ),
      );
    expect(Number(afterRollback?.count ?? 0)).toBe(51);

    const reconcile = () =>
      fixture.app.request(
        `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
          },
          body: JSON.stringify({ resetFailed: false, excludeReset: [] }),
        },
      );
    const firstTick = await reconcile();
    expect(firstTick.status).toBe(200);
    expect(await firstTick.json()).toMatchObject({
      displayPending: true,
      eligible: 1,
      applied: 50,
    });
    const secondTick = await reconcile();
    expect(secondTick.status).toBe(200);
    expect(await secondTick.json()).toMatchObject({
      displayPending: false,
      eligible: 0,
      applied: 1,
    });

    const finalized = await review();
    expect(finalized.status).toBe(200);
    expect(await finalized.json()).toMatchObject({
      id: fixture.run.id,
      state: "finalized",
    });
  });

  it("drains backlog before resetting a terminal projection exactly once in mixed recovery", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    await completeFullRunAndReportInReview(
      fixture,
      "v34-mixed-backlog-terminal",
    );
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    await db.insert(schema.executionPhaseProjectionTable).values(
      Array.from({ length: 51 }, (_, index) => ({
        fullTaskId,
        phaseId: `v34-mixed-backlog-${index}`,
        projectionKind: "kanban_column",
        ledgerVersion: index + 300,
        childTaskId,
        desiredColumnSlug: "to-do",
        markerPayload: {},
        markerHash: `v34-mixed-backlog-${index}`,
      })),
    );
    const [terminalProjection] = await db
      .insert(schema.executionPhaseProjectionTable)
      .values({
        fullTaskId,
        phaseId: "v34-mixed-terminal",
        projectionKind: "kanban_column",
        ledgerVersion: 9999,
        childTaskId,
        desiredColumnSlug: "to-do",
        markerPayload: {},
        markerHash: "v34-mixed-terminal",
        state: "failed",
        attempts: 5,
        lastError: "fixture terminal failure",
      })
      .returning({ id: schema.executionPhaseProjectionTable.id });
    if (!terminalProjection)
      throw new Error("terminal projection fixture missing");

    const reviewKey = "v34-mixed-backlog-terminal-review";
    const review = () =>
      fixture.app.request(
        `/api/execution/task/${fullTaskId}/runs/${fixture.run.id}/review`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
            "Idempotency-Key": reviewKey,
          },
          body: JSON.stringify({
            decision: "approve",
            action: "merge",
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
              prState: "merged",
              mergeCommitSha: sha40("c9"),
            },
          }),
        },
      );
    const reconcile = (resetFailed: boolean, excludeReset: string[]) =>
      fixture.app.request(
        `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
          },
          body: JSON.stringify({ resetFailed, excludeReset }),
        },
      );

    const blockedReview = await review();
    expect(blockedReview.status).toBe(409);
    expect(await blockedReview.json()).toMatchObject({
      code: "projection_backlog",
      snapshot: { eligible: 51, terminalFailed: 1 },
    });

    const firstTick = await reconcile(false, []);
    expect(firstTick.status).toBe(200);
    expect(await firstTick.json()).toMatchObject({
      displayPending: true,
      eligible: 1,
      terminalFailed: 1,
      applied: 50,
    });
    const secondTick = await reconcile(false, []);
    expect(secondTick.status).toBe(200);
    expect(await secondTick.json()).toMatchObject({
      displayPending: false,
      eligible: 0,
      terminalFailed: 1,
      applied: 1,
    });

    const thirdTick = await reconcile(true, []);
    expect(thirdTick.status).toBe(200);
    const thirdTickBody = await thirdTick.json();
    expect(thirdTickBody).toMatchObject({
      displayPending: false,
      eligible: 0,
      terminalFailed: 0,
      applied: 1,
    });
    expect(thirdTickBody.rows).toContainEqual({
      identity: terminalProjection.id,
      state: "applied",
      attempts: 1,
      resetOccurred: true,
    });
    const excludeReset = thirdTickBody.rows
      .filter((row: { resetOccurred: boolean }) => row.resetOccurred)
      .map((row: { identity: string }) => row.identity);
    expect(excludeReset).toEqual([terminalProjection.id]);
    const [storedTerminal] = await db
      .select({
        state: schema.executionPhaseProjectionTable.state,
        attempts: schema.executionPhaseProjectionTable.attempts,
      })
      .from(schema.executionPhaseProjectionTable)
      .where(
        eq(schema.executionPhaseProjectionTable.id, terminalProjection.id),
      );
    expect(storedTerminal).toEqual({ state: "applied", attempts: 1 });

    const finalized = await review();
    expect(finalized.status).toBe(200);
    expect(await finalized.json()).toMatchObject({
      id: fixture.run.id,
      state: "finalized",
    });
  });

  it("returns the projection 409 with null snapshot counters when count queries exceed five seconds", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    await completeFullRunAndReportInReview(fixture, "v34-slow-snapshot");
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    await db.insert(schema.executionPhaseProjectionTable).values({
      fullTaskId,
      phaseId: "v34-slow-snapshot-terminal",
      projectionKind: "kanban_column",
      ledgerVersion: 9999,
      childTaskId,
      desiredColumnSlug: "to-do",
      markerPayload: {},
      markerHash: "v34-slow-snapshot-terminal",
      state: "failed",
      attempts: 5,
      lastError: "fixture terminal failure",
    });

    const database = getDatabase();
    const realSelect = database.select.bind(database) as (
      ...args: unknown[]
    ) => unknown;
    let delayedQueryTimer: ReturnType<typeof setTimeout> | undefined;
    const delayedCountQuery = {
      from: () => ({
        where: () =>
          new Promise((resolve) => {
            delayedQueryTimer = setTimeout(
              () => resolve([{ count: 0 }]),
              6_000,
            );
          }),
      }),
    };
    const selectSpy = vi.spyOn(database, "select").mockImplementation(((
      fields?: unknown,
    ) => {
      if (
        fields &&
        typeof fields === "object" &&
        Object.hasOwn(fields, "count")
      ) {
        return delayedCountQuery;
      }
      return realSelect(fields);
    }) as typeof database.select);
    try {
      const startedAt = Date.now();
      const response = await fixture.app.request(
        `/api/execution/task/${fullTaskId}/runs/${fixture.run.id}/review`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
            "Idempotency-Key": "v34-slow-snapshot-review",
          },
          body: JSON.stringify({
            decision: "approve",
            action: "merge",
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
              prState: "merged",
              mergeCommitSha: sha40("c9"),
            },
          }),
        },
      );
      expect(Date.now() - startedAt).toBeLessThan(5_800);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({
        code: "projection_terminal_failed",
        message: expect.any(String),
        snapshot: { eligible: null, terminalFailed: null },
      });
    } finally {
      if (delayedQueryTimer) clearTimeout(delayedQueryTimer);
      selectSpy.mockRestore();
    }
  });

  it("continues the projection batch after recoverable missing-column and asset-guard failures", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    const insertedRows = await db
      .insert(schema.executionPhaseProjectionTable)
      .values([
        {
          fullTaskId,
          phaseId: "v34-missing-column",
          projectionKind: "kanban_column",
          ledgerVersion: 800,
          childTaskId,
          desiredColumnSlug: "does-not-exist",
          markerPayload: {},
          markerHash: "v34-missing-column",
        },
        {
          fullTaskId,
          phaseId: "v34-asset-guard",
          projectionKind: "phase_marker",
          ledgerVersion: 801,
          childTaskId,
          desiredColumnSlug: null,
          markerPayload: {
            marker: "⭕",
            title: "asset /api/share/asset-ticket/test-token",
          },
          markerHash: "v34-asset-guard",
        },
        {
          fullTaskId,
          phaseId: "v34-valid-after-errors",
          projectionKind: "kanban_column",
          ledgerVersion: 802,
          childTaskId,
          desiredColumnSlug: "to-do",
          markerPayload: {},
          markerHash: "v34-valid-after-errors",
        },
      ])
      .returning({
        id: schema.executionPhaseProjectionTable.id,
        phaseId: schema.executionPhaseProjectionTable.phaseId,
      });
    const missingColumn = insertedRows.find(
      (row) => row.phaseId === "v34-missing-column",
    );
    const assetGuard = insertedRows.find(
      (row) => row.phaseId === "v34-asset-guard",
    );
    const validRow = insertedRows.find(
      (row) => row.phaseId === "v34-valid-after-errors",
    );
    if (!missingColumn || !assetGuard || !validRow) {
      throw new Error("projection failure-injection fixtures missing");
    }

    const response = await fixture.app.request(
      `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
        },
        body: JSON.stringify({ resetFailed: false, excludeReset: [] }),
      },
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      displayPending: true,
      eligible: 2,
      applied: 1,
      claimed: 3,
      failed: 2,
    });
    const persisted = await db
      .select({
        id: schema.executionPhaseProjectionTable.id,
        state: schema.executionPhaseProjectionTable.state,
        attempts: schema.executionPhaseProjectionTable.attempts,
      })
      .from(schema.executionPhaseProjectionTable)
      .where(
        inArray(schema.executionPhaseProjectionTable.id, [
          missingColumn.id,
          assetGuard.id,
          validRow.id,
        ]),
      );
    expect(persisted).toEqual(
      expect.arrayContaining([
        { id: missingColumn.id, state: "pending", attempts: 1 },
        { id: assetGuard.id, state: "pending", attempts: 1 },
        { id: validRow.id, state: "applied", attempts: 1 },
      ]),
    );
  });

  it("unwraps a real 23505 from a projection row and continues at its savepoint", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    const rows = await db
      .insert(schema.executionPhaseProjectionTable)
      .values([
        {
          fullTaskId,
          phaseId: "v34-23505-first",
          projectionKind: "phase_marker",
          ledgerVersion: 910,
          childTaskId,
          desiredColumnSlug: null,
          markerPayload: { marker: "⭕", title: "first unique comment" },
          markerHash: "v34-23505-first",
        },
        {
          fullTaskId,
          phaseId: "v34-23505-duplicate",
          projectionKind: "phase_marker",
          ledgerVersion: 911,
          childTaskId,
          desiredColumnSlug: null,
          markerPayload: { marker: "⭕", title: "second unique comment" },
          markerHash: "v34-23505-duplicate",
        },
        {
          fullTaskId,
          phaseId: "v34-23505-after",
          projectionKind: "kanban_column",
          ledgerVersion: 912,
          childTaskId,
          desiredColumnSlug: "to-do",
          markerPayload: {},
          markerHash: "v34-23505-after",
        },
      ])
      .returning({
        id: schema.executionPhaseProjectionTable.id,
        phaseId: schema.executionPhaseProjectionTable.phaseId,
      });
    const duplicateRow = rows.find(
      (row) => row.phaseId === "v34-23505-duplicate",
    );
    if (!duplicateRow) throw new Error("23505 projection row missing");

    const suffix = randomUUID().replaceAll("-", "");
    const triggerName = `v34_activity_23505_${suffix}`;
    const functionName = `v34_activity_23505_fn_${suffix}`;
    await db.execute(
      sql.raw(
        `CREATE FUNCTION "${functionName}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN NEW.external_url := 'v34-projection-unique-key'; RETURN NEW; END; $$`,
      ),
    );
    await db.execute(
      sql.raw(
        `CREATE TRIGGER "${triggerName}" BEFORE INSERT ON "activity" FOR EACH ROW WHEN (NEW.external_source = 'kaneo-phase-projection') EXECUTE FUNCTION "${functionName}"()`,
      ),
    );
    try {
      const response = await fixture.app.request(
        `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
          },
          body: JSON.stringify({ resetFailed: false, excludeReset: [] }),
        },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        displayPending: true,
        eligible: 1,
        applied: 2,
        claimed: 3,
        failed: 1,
      });
      const [failedRow] = await db
        .select({
          state: schema.executionPhaseProjectionTable.state,
          attempts: schema.executionPhaseProjectionTable.attempts,
        })
        .from(schema.executionPhaseProjectionTable)
        .where(eq(schema.executionPhaseProjectionTable.id, duplicateRow.id));
      expect(failedRow).toEqual({ state: "pending", attempts: 1 });
    } finally {
      await db.execute(
        sql.raw(`DROP TRIGGER IF EXISTS "${triggerName}" ON "activity"`),
      );
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS "${functionName}"()`));
    }
  });

  it("rolls back the whole batch for an unclassified SQL failure", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    const [firstRow, fatalRow] = await db
      .insert(schema.executionPhaseProjectionTable)
      .values([
        {
          fullTaskId,
          phaseId: "v34-fatal-first",
          projectionKind: "kanban_column",
          ledgerVersion: 920,
          childTaskId,
          desiredColumnSlug: "in-progress",
          markerPayload: {},
          markerHash: "v34-fatal-first",
        },
        {
          fullTaskId,
          phaseId: "v34-fatal-marker",
          projectionKind: "phase_marker",
          ledgerVersion: 921,
          childTaskId,
          desiredColumnSlug: null,
          markerPayload: { marker: "⭕", title: "v34 fatal marker" },
          markerHash: "v34-fatal-marker",
        },
      ])
      .returning({ id: schema.executionPhaseProjectionTable.id });
    if (!firstRow || !fatalRow)
      throw new Error("fatal projection fixtures missing");

    const suffix = randomUUID().replaceAll("-", "");
    const triggerName = `v34_activity_fatal_${suffix}`;
    const functionName = `v34_activity_fatal_fn_${suffix}`;
    await db.execute(
      sql.raw(
        `CREATE FUNCTION "${functionName}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.content LIKE '%v34 fatal marker%' THEN RAISE EXCEPTION 'unclassified projection failure' USING ERRCODE = '22000'; END IF; RETURN NEW; END; $$`,
      ),
    );
    await db.execute(
      sql.raw(
        `CREATE TRIGGER "${triggerName}" BEFORE INSERT ON "activity" FOR EACH ROW WHEN (NEW.external_source = 'kaneo-phase-projection') EXECUTE FUNCTION "${functionName}"()`,
      ),
    );
    const [childBefore] = await db
      .select({
        status: schema.taskTable.status,
        contentRevision: schema.taskTable.contentRevision,
      })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, childTaskId));
    try {
      const response = await fixture.app.request(
        `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
          },
          body: JSON.stringify({ resetFailed: false, excludeReset: [] }),
        },
      );
      expect(response.status).toBe(500);
      const [childAfter] = await db
        .select({
          status: schema.taskTable.status,
          contentRevision: schema.taskTable.contentRevision,
        })
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, childTaskId));
      expect(childAfter).toEqual(childBefore);
      const projectionRows = await db
        .select({
          id: schema.executionPhaseProjectionTable.id,
          state: schema.executionPhaseProjectionTable.state,
          attempts: schema.executionPhaseProjectionTable.attempts,
        })
        .from(schema.executionPhaseProjectionTable)
        .where(
          inArray(schema.executionPhaseProjectionTable.id, [
            firstRow.id,
            fatalRow.id,
          ]),
        );
      expect(projectionRows).toEqual(
        expect.arrayContaining([
          { id: firstRow.id, state: "pending", attempts: 0 },
          { id: fatalRow.id, state: "pending", attempts: 0 },
        ]),
      );
    } finally {
      await db.execute(
        sql.raw(`DROP TRIGGER IF EXISTS "${triggerName}" ON "activity"`),
      );
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS "${functionName}"()`));
    }
  });

  it("fails closed when the SQL savepoint rollback itself fails", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    const [projection] = await db
      .insert(schema.executionPhaseProjectionTable)
      .values({
        fullTaskId,
        phaseId: "v34-savepoint-rollback-failure",
        projectionKind: "kanban_column",
        ledgerVersion: 940,
        childTaskId,
        desiredColumnSlug: "missing-column-for-savepoint-failure",
        markerPayload: {},
        markerHash: "v34-savepoint-rollback-failure",
      })
      .returning({ id: schema.executionPhaseProjectionTable.id });
    if (!projection) throw new Error("savepoint failure projection missing");
    const [childBefore] = await db
      .select({
        status: schema.taskTable.status,
        contentRevision: schema.taskTable.contentRevision,
      })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, childTaskId));

    const database = getDatabase();
    const originalTransaction = database.transaction.bind(database);
    let rollbackAttempts = 0;
    const transactionSpy = vi
      .spyOn(database, "transaction")
      .mockImplementation((transaction, config) =>
        originalTransaction(async (tx) => {
          const originalExecute = tx.execute.bind(tx);
          vi.spyOn(tx, "execute").mockImplementation((query) => {
            const chunks =
              (query as { queryChunks?: Array<{ value?: unknown }> })
                .queryChunks ?? [];
            const sqlText = chunks
              .flatMap((chunk) =>
                Array.isArray(chunk.value) ? chunk.value : [],
              )
              .join("");
            if (sqlText.includes("ROLLBACK TO SAVEPOINT")) {
              rollbackAttempts += 1;
              throw new Error("injected ROLLBACK TO SAVEPOINT failure");
            }
            return originalExecute(query);
          });
          return transaction(tx);
        }, config),
      );
    try {
      const response = await fixture.app.request(
        `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
          },
          body: JSON.stringify({ resetFailed: false, excludeReset: [] }),
        },
      );
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({
        message: "Internal Server Error",
      });
      expect(rollbackAttempts).toBe(1);
      const [childAfter] = await db
        .select({
          status: schema.taskTable.status,
          contentRevision: schema.taskTable.contentRevision,
        })
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, childTaskId));
      expect(childAfter).toEqual(childBefore);
      const [storedProjection] = await db
        .select({
          state: schema.executionPhaseProjectionTable.state,
          attempts: schema.executionPhaseProjectionTable.attempts,
        })
        .from(schema.executionPhaseProjectionTable)
        .where(eq(schema.executionPhaseProjectionTable.id, projection.id));
      expect(storedProjection).toEqual({ state: "pending", attempts: 0 });
    } finally {
      transactionSpy.mockRestore();
      vi.restoreAllMocks();
    }
  });

  it("treats an unrelated HTTP 409 as fatal rather than a recoverable row failure", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    const rows = await db
      .insert(schema.executionPhaseProjectionTable)
      .values([
        {
          fullTaskId,
          phaseId: "v34-409-first",
          projectionKind: "kanban_column",
          ledgerVersion: 930,
          childTaskId,
          desiredColumnSlug: "in-progress",
          markerPayload: {},
          markerHash: "v34-409-first",
        },
        {
          fullTaskId,
          phaseId: "v34-409-unrelated",
          projectionKind: "phase_marker",
          ledgerVersion: 931,
          childTaskId,
          desiredColumnSlug: null,
          markerPayload: { marker: "⭕", title: "unrelated error" },
          markerHash: "v34-409-unrelated",
        },
      ])
      .returning({ id: schema.executionPhaseProjectionTable.id });
    if (rows.length !== 2) throw new Error("projection 409 fixtures missing");
    vi.spyOn(phaseProgress, "renderPhaseMarker").mockImplementation(() => {
      throw new HTTPException(409, {
        message: "unrelated marker render conflict",
      });
    });
    const [childBefore] = await db
      .select({
        status: schema.taskTable.status,
        contentRevision: schema.taskTable.contentRevision,
      })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, childTaskId));

    const response = await fixture.app.request(
      `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
        },
        body: JSON.stringify({ resetFailed: false, excludeReset: [] }),
      },
    );
    expect(response.status).toBe(409);
    expect(await response.text()).toContain("unrelated marker render conflict");
    const [childAfter] = await db
      .select({
        status: schema.taskTable.status,
        contentRevision: schema.taskTable.contentRevision,
      })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, childTaskId));
    expect(childAfter).toEqual(childBefore);
    const persisted = await db
      .select({
        state: schema.executionPhaseProjectionTable.state,
        attempts: schema.executionPhaseProjectionTable.attempts,
      })
      .from(schema.executionPhaseProjectionTable)
      .where(
        inArray(
          schema.executionPhaseProjectionTable.id,
          rows.map((row) => row.id),
        ),
      );
    expect(persisted).toEqual([
      { state: "pending", attempts: 0 },
      { state: "pending", attempts: 0 },
    ]);
  });

  it("keeps inline phase progress committed after a recoverable projection row failure", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    const [projection] = await db
      .insert(schema.executionPhaseProjectionTable)
      .values({
        fullTaskId,
        phaseId: "v34-inline-missing-column",
        projectionKind: "kanban_column",
        ledgerVersion: 950,
        childTaskId,
        desiredColumnSlug: "missing-inline-column",
        markerPayload: {},
        markerHash: "v34-inline-missing-column",
      })
      .returning({ id: schema.executionPhaseProjectionTable.id });
    if (!projection) throw new Error("inline projection fixture missing");

    const response = await postPhaseProgress(
      fixture,
      { phaseId: "P1", action: "begin" },
      `v34-inline-recoverable-${randomUUID()}`,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      phaseId: "P1",
      state: "in_progress",
      displayPending: true,
    });
    const [ledger] = await db
      .select({ state: schema.executionPhaseProgressTable.state })
      .from(schema.executionPhaseProgressTable)
      .where(
        and(
          eq(schema.executionPhaseProgressTable.fullTaskId, fullTaskId),
          eq(schema.executionPhaseProgressTable.phaseId, "P1"),
        ),
      );
    const [storedProjection] = await db
      .select({
        state: schema.executionPhaseProjectionTable.state,
        attempts: schema.executionPhaseProjectionTable.attempts,
      })
      .from(schema.executionPhaseProjectionTable)
      .where(eq(schema.executionPhaseProjectionTable.id, projection.id));
    expect(ledger?.state).toBe("in_progress");
    expect(storedProjection).toEqual({ state: "pending", attempts: 1 });
  });

  it("rolls back inline phase progress for an unclassified projection SQL error", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    const [projection] = await db
      .insert(schema.executionPhaseProjectionTable)
      .values({
        fullTaskId,
        phaseId: "v34-inline-fatal-marker",
        projectionKind: "phase_marker",
        ledgerVersion: 960,
        childTaskId,
        desiredColumnSlug: null,
        markerPayload: { marker: "⭕", title: "v34 inline fatal" },
        markerHash: "v34-inline-fatal-marker",
      })
      .returning({ id: schema.executionPhaseProjectionTable.id });
    if (!projection) throw new Error("inline fatal projection fixture missing");
    const suffix = randomUUID().replaceAll("-", "");
    const triggerName = `v34_inline_fatal_${suffix}`;
    const functionName = `v34_inline_fatal_fn_${suffix}`;
    await db.execute(
      sql.raw(
        `CREATE FUNCTION "${functionName}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.content LIKE '%v34 inline fatal%' THEN RAISE EXCEPTION 'injected inline projection failure' USING ERRCODE = '22000'; END IF; RETURN NEW; END; $$`,
      ),
    );
    await db.execute(
      sql.raw(
        `CREATE TRIGGER "${triggerName}" BEFORE INSERT ON "activity" FOR EACH ROW WHEN (NEW.external_source = 'kaneo-phase-projection') EXECUTE FUNCTION "${functionName}"()`,
      ),
    );
    const [ledgerBefore] = await db
      .select({
        state: schema.executionPhaseProgressTable.state,
        ledgerVersion: schema.executionPhaseProgressTable.ledgerVersion,
      })
      .from(schema.executionPhaseProgressTable)
      .where(
        and(
          eq(schema.executionPhaseProgressTable.fullTaskId, fullTaskId),
          eq(schema.executionPhaseProgressTable.phaseId, "P1"),
        ),
      );
    try {
      const response = await postPhaseProgress(
        fixture,
        { phaseId: "P1", action: "begin" },
        `v34-inline-fatal-${randomUUID()}`,
      );
      expect(response.status).toBe(500);
      const [ledgerAfter] = await db
        .select({
          state: schema.executionPhaseProgressTable.state,
          ledgerVersion: schema.executionPhaseProgressTable.ledgerVersion,
        })
        .from(schema.executionPhaseProgressTable)
        .where(
          and(
            eq(schema.executionPhaseProgressTable.fullTaskId, fullTaskId),
            eq(schema.executionPhaseProgressTable.phaseId, "P1"),
          ),
        );
      const [storedProjection] = await db
        .select({
          state: schema.executionPhaseProjectionTable.state,
          attempts: schema.executionPhaseProjectionTable.attempts,
        })
        .from(schema.executionPhaseProjectionTable)
        .where(eq(schema.executionPhaseProjectionTable.id, projection.id));
      expect(ledgerAfter).toEqual(ledgerBefore);
      expect(storedProjection).toEqual({ state: "pending", attempts: 0 });
    } finally {
      await db.execute(
        sql.raw(`DROP TRIGGER IF EXISTS "${triggerName}" ON "activity"`),
      );
      await db.execute(sql.raw(`DROP FUNCTION IF EXISTS "${functionName}"()`));
    }
  });

  it("rolls back a finalization parent transaction when a recoverable projection remains pending", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    await completeFullRunAndReportInReview(
      fixture,
      "v34-final-recoverable-row",
    );
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    const [projection] = await db
      .insert(schema.executionPhaseProjectionTable)
      .values({
        fullTaskId,
        phaseId: "v34-final-missing-column",
        projectionKind: "kanban_column",
        ledgerVersion: 970,
        childTaskId,
        desiredColumnSlug: "missing-final-column",
        markerPayload: {},
        markerHash: "v34-final-missing-column",
      })
      .returning({ id: schema.executionPhaseProjectionTable.id });
    if (!projection)
      throw new Error("final recoverable projection fixture missing");

    const response = await fixture.app.request(
      `/api/execution/task/${fullTaskId}/runs/${fixture.run.id}/review`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
          "Idempotency-Key": "v34-final-recoverable-row-review",
        },
        body: JSON.stringify({
          decision: "approve",
          action: "merge",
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
        }),
      },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      code: "projection_backlog",
      snapshot: { eligible: 1, terminalFailed: 0 },
    });
    const [storedRun] = await db
      .select({ state: schema.taskRunTable.state })
      .from(schema.taskRunTable)
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    const [storedProjection] = await db
      .select({
        state: schema.executionPhaseProjectionTable.state,
        attempts: schema.executionPhaseProjectionTable.attempts,
      })
      .from(schema.executionPhaseProjectionTable)
      .where(eq(schema.executionPhaseProjectionTable.id, projection.id));
    expect(storedRun?.state).toBe("in_review");
    expect(storedProjection).toEqual({ state: "pending", attempts: 0 });
  });

  it("does not reset terminal projection rows whose child left the phase map", async () => {
    const fixture = await buildFullRunFixture();
    const [todoColumn] = await db
      .select({ id: schema.columnTable.id })
      .from(schema.columnTable)
      .where(
        and(
          eq(schema.columnTable.projectId, fixture.project.id),
          eq(schema.columnTable.slug, "to-do"),
        ),
      )
      .limit(1);
    if (!todoColumn) throw new Error("todo column fixture missing");
    const [orphanChild] = await db
      .insert(schema.taskTable)
      .values({
        projectId: fixture.project.id,
        title: "Unmapped projection child",
        status: "to-do",
        columnId: todoColumn.id,
        priority: "medium",
        number: 9999,
        position: 99,
      })
      .returning({ id: schema.taskTable.id });
    if (!orphanChild) throw new Error("orphan child fixture missing");
    const [terminal] = await db
      .insert(schema.executionPhaseProjectionTable)
      .values({
        fullTaskId: fixture.receipt.fullTaskId,
        phaseId: "orphan-phase",
        projectionKind: "kanban_column",
        ledgerVersion: 9998,
        childTaskId: orphanChild.id,
        desiredColumnSlug: "to-do",
        markerPayload: {},
        markerHash: "orphan-terminal",
        state: "failed",
        attempts: 5,
        lastError: "child is no longer mapped",
      })
      .returning({ id: schema.executionPhaseProjectionTable.id });
    if (!terminal) throw new Error("terminal projection fixture missing");

    const response = await fixture.app.request(
      `/api/execution/task/${fixture.receipt.fullTaskId}/phase-projections/reconcile`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
        },
        body: JSON.stringify({ resetFailed: true, excludeReset: [] }),
      },
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.terminalFailed).toBe(1);
    expect(body.rows).toContainEqual({
      identity: terminal.id,
      state: "failed",
      attempts: 5,
      resetOccurred: false,
    });
    const [persisted] = await db
      .select({ attempts: schema.executionPhaseProjectionTable.attempts })
      .from(schema.executionPhaseProjectionTable)
      .where(eq(schema.executionPhaseProjectionTable.id, terminal.id));
    expect(persisted?.attempts).toBe(5);
  });

  it("publishes the graph transactionally with a self-hashing receipt and replays it idempotently", async () => {
    const fixture = await buildFullRunFixture();
    const { receipt, project } = fixture;

    expect(receipt.schemaVersion).toBe(1);
    expect(receipt.graphId).toBe(
      computeGraphId({
        projectId: project.id,
        changeSetId: "cs-fixture-1",
        planHash: receipt.planHash,
      }),
    );
    const { receiptSha256, ...rest } = receipt;
    expect(canonicalSha256(rest)).toBe(receiptSha256);
    expect(receipt.phaseCards).toHaveLength(3);
    expect(receipt.phaseCards.map((card) => card.phaseId)).toEqual([
      "P1",
      "P2",
      "P3",
    ]);

    const tasks = await db
      .select({
        id: schema.taskTable.id,
        executionState: schema.taskTable.executionState,
        title: schema.taskTable.title,
      })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.projectId, project.id));
    expect(tasks).toHaveLength(4); // 1 FULL + 3 children, no orphans

    const cards = await db.select().from(schema.executionPhaseCardTable);
    expect(cards).toHaveLength(3);
    expect(cards.every((card) => card.fullTaskId === receipt.fullTaskId)).toBe(
      true,
    );

    const ledger = await db
      .select()
      .from(schema.executionPhaseProgressTable)
      .where(
        eq(schema.executionPhaseProgressTable.fullTaskId, receipt.fullTaskId),
      );
    expect(ledger).toHaveLength(3);
    expect(ledger.every((row) => row.state === "pending")).toBe(true);

    const relations = await db
      .select()
      .from(schema.taskRelationTable)
      .where(eq(schema.taskRelationTable.sourceTaskId, receipt.fullTaskId));
    expect(relations).toHaveLength(3);
    expect(
      relations.every((relation) => relation.relationType === "subtask"),
    ).toBe(true);

    // Retry with the same key + payload replays the stored receipt.
    const retry = await fixture.app.request(
      `/api/execution/project/${project.id}/full-run-graphs`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
          "Idempotency-Key": "graph-key-1",
          "X-Kaneo-Change-Set": "cs-fixture-1",
        },
        body: JSON.stringify(graphPublishBody()),
      },
    );
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(receipt);
    expect(
      await db
        .select()
        .from(schema.taskTable)
        .where(eq(schema.taskTable.projectId, project.id)),
    ).toHaveLength(4);

    // Same key, different payload -> 409.
    const conflict = await fixture.app.request(
      `/api/execution/project/${project.id}/full-run-graphs`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
          "Idempotency-Key": "graph-key-1",
          "X-Kaneo-Change-Set": "cs-fixture-1",
        },
        body: JSON.stringify(
          graphPublishBody({ changeSetId: "cs-fixture-1", planHash: "other" }),
        ),
      },
    );
    expect(conflict.status).toBe(409);

    // GET by graphId and by requestKey both return the bounded receipt.
    const byGraph = await fixture.app.request(
      `/api/execution/project/${project.id}/full-run-graphs/${receipt.graphId}`,
      { headers: { Authorization: "Bearer parent-token" } },
    );
    expect(byGraph.status).toBe(200);
    expect(await byGraph.json()).toEqual(receipt);
    const byRequest = await fixture.app.request(
      `/api/execution/project/${project.id}/full-run-graphs/by-request?requestKey=graph-key-1`,
      { headers: { Authorization: "Bearer parent-token" } },
    );
    expect(byRequest.status).toBe(200);
    expect(await byRequest.json()).toEqual(receipt);
  });

  it("rejects asset references on tasks created by a FULL graph", async () => {
    const workerOwner = await createWorkspaceMember({
      userName: "Asset Graph Worker",
      role: "admin",
    });
    const parentUser = await createWorkspaceMember({
      userName: "Asset Graph Parent",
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
    const { project } = await createProjectFixture({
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
    if (!principal) throw new Error("principal fixture missing");
    await db.insert(schema.executionManifestTable).values({
      projectId: project.id,
      repositoryOwner: "owner",
      repositoryName: "repository",
      baseBranch: "main",
      verificationProfile: "kaneo-api-test",
      allowedAgentIds: [principal.id],
      policy: { allowMerge: true, allowPrCreate: true },
    });

    const body = graphPublishBody();
    const phases = body.phases.map((phase, index) => ({
      ...phase,
      description:
        index === 0
          ? '<img src="/api/asset/notattached123" />'
          : phase.description,
    }));
    const requestBody = {
      ...body,
      phases,
      sourcePhaseMapSha256: computeSourcePhaseMapHash(
        validatePhaseMapInput(phases),
      ),
    };
    const { app } = createApp();
    mockAuthenticatedSessions(workerOwner.user, {
      "parent-token": parentUser.user,
    });
    const response = await app.request(
      `/api/execution/project/${project.id}/full-run-graphs`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
          "Idempotency-Key": "graph-with-stale-asset",
          "X-Kaneo-Change-Set": "cs-fixture-1",
        },
        body: JSON.stringify(requestBody),
      },
    );
    expect(response.status).toBe(409);
    const tasks = await db
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.projectId, project.id));
    expect(tasks).toHaveLength(0);
  });

  it("rejects a bad source phase map hash and the 31st phase without creating rows", async () => {
    const { workerOwner, parentUser } = await buildFullRunFixture();
    const { project } = await (async () => ({
      project: (
        await db
          .select()
          .from(schema.projectTable)
          .where(eq(schema.projectTable.workspaceId, workerOwner.workspace.id))
          .limit(1)
      )[0]!,
    }))();
    const { app } = createApp();
    mockAuthenticatedSessions(workerOwner.user, {
      "parent-token": parentUser.user,
    });
    const badHash = await app.request(
      `/api/execution/project/${project.id}/full-run-graphs`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
          "Idempotency-Key": "graph-bad-hash",
          "X-Kaneo-Change-Set": "cs-x",
        },
        body: JSON.stringify(graphPublishBody({ changeSetId: "cs-x" })),
      },
    );
    // changeSet header mismatch is rejected first (header must equal body).
    expect([400, 409]).toContain(badHash.status);
    const tooMany = await app.request(
      `/api/execution/project/${project.id}/full-run-graphs`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
          "Idempotency-Key": "graph-too-many",
          "X-Kaneo-Change-Set": "cs-many",
        },
        body: JSON.stringify(
          graphPublishBody({
            changeSetId: "cs-many",
            phases: Array.from({ length: 31 }, (_, index) => ({
              phaseId: `P${index + 1}`,
              parserTaskId: `T${index + 1}`,
              ordinal: index + 1,
              required: true,
              title: `Phase ${index + 1}`,
              files: [`src/p${index + 1}.mjs`],
              verify: [`node --check src/p${index + 1}.mjs`],
              status: "to-do",
            })),
          }),
        ),
      },
    );
    expect(tooMany.status).toBe(409);
    expect(await tooMany.text()).toContain("phase_count_exceeds_limit");
  });

  it("blocks dispatch and claim while the FULL graph is published and passes after ready-CAS", async () => {
    const workerOwner = await createWorkspaceMember({
      userName: "Elig Worker",
      role: "admin",
    });
    const parentUser = await createWorkspaceMember({
      userName: "Elig Parent",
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
    const { project } = await createProjectFixture({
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
    if (!principal) throw new Error("principal fixture missing");
    await db.insert(schema.executionManifestTable).values({
      projectId: project.id,
      repositoryOwner: "owner",
      repositoryName: "repository",
      baseBranch: "main",
      verificationProfile: "kaneo-api-test",
      allowedAgentIds: [principal.id],
      policy: { allowMerge: true, allowPrCreate: true },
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
          "Idempotency-Key": "graph-elig",
          "X-Kaneo-Change-Set": "cs-elig",
        },
        body: JSON.stringify(graphPublishBody({ changeSetId: "cs-elig" })),
      },
    );
    expect(publish.status).toBe(200);
    const receipt = (await publish.json()) as {
      graphId: string;
      fullTaskId: string;
      projectRevision: number;
      taskRevision: number;
      planHash: string;
    };

    // Still published: claim is blocked by the execution_state column CAS.
    const earlyClaim = await app.request(
      `/api/execution/task/${receipt.fullTaskId}/runs/claim`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer worker-owner-token",
          "Idempotency-Key": `claim-early-${randomUUID()}`,
        },
        body: JSON.stringify({
          agentPrincipalId: principal.id,
          scope: UNION_FILES,
        }),
      },
    );
    expect(earlyClaim.status).toBe(409);
    expect(await earlyClaim.text()).toContain("full_run_not_ready");

    // Scheduled dispatch of a published FULL is a durable no-op.
    const createSchedule = await app.request(
      `/api/execution/task/${receipt.fullTaskId}/schedules`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer worker-owner-token",
          "Idempotency-Key": "sched-elig-1",
        },
        body: JSON.stringify({
          notBefore: new Date(Date.now() - 1_000).toISOString(),
          maxRuntimeSeconds: 3600,
        }),
      },
    );
    expect(createSchedule.status).toBe(201);
    const schedule = (await createSchedule.json()) as { id: string };
    const dispatch = await app.request(
      `/api/execution/schedules/${schedule.id}/dispatch`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scope: UNION_FILES,
          agentPrincipalId: principal.id,
        }),
      },
    );
    expect(dispatch.status).toBe(200);
    const dispatchBody = (await dispatch.json()) as {
      outcome: string;
      reason?: string;
    };
    expect(dispatchBody.outcome).toBe("no_op");
    expect(dispatchBody.reason).toContain("schedule_eligibility");

    // Ready-CAS flips the column; dispatch then passes.
    const ready = await app.request(
      `/api/execution/project/${project.id}/full-run-graphs/${receipt.graphId}/ready`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
          "Idempotency-Key": "ready-elig",
        },
        body: JSON.stringify({
          planHash: receipt.planHash,
          expectedProjectRevision: receipt.projectRevision,
          expectedTaskRevision: receipt.taskRevision,
        }),
      },
    );
    expect(ready.status).toBe(200);

    const readyDrift = await app.request(
      `/api/execution/project/${project.id}/full-run-graphs/${receipt.graphId}/ready`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
          "Idempotency-Key": `ready-drift-${randomUUID()}`,
        },
        body: JSON.stringify({
          planHash: receipt.planHash,
          expectedProjectRevision: 1,
          expectedTaskRevision: 1,
        }),
      },
    );
    expect(readyDrift.status).toBe(409);

    const schedule2 = await app.request(
      `/api/execution/task/${receipt.fullTaskId}/schedules`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer worker-owner-token",
          "Idempotency-Key": `sched-elig-2-${randomUUID()}`,
        },
        body: JSON.stringify({
          notBefore: new Date(Date.now() - 1_000).toISOString(),
          maxRuntimeSeconds: 3600,
        }),
      },
    );
    expect(schedule2.status).toBe(201);
    const schedule2Body = (await schedule2.json()) as { id: string };
    const dispatch2 = await app.request(
      `/api/execution/schedules/${schedule2Body.id}/dispatch`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          scope: UNION_FILES,
          agentPrincipalId: principal.id,
        }),
      },
    );
    expect(dispatch2.status).toBe(200);
    expect(await dispatch2.json()).toMatchObject({ outcome: "dispatched" });
  });

  it("runs fenced begin/complete in order with one-active, idempotency and checkpoint lineage", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    let token = fixture.run.leaseToken;
    let epoch = fixture.run.leaseEpoch;

    // Stale token is a read-only rejection: nothing mutates.
    const stale = await postPhaseProgress(
      fixture,
      { phaseId: "P1", action: "begin" },
      `begin-stale-${randomUUID()}`,
      "wrong-token",
    );
    expect(stale.status).toBe(409);
    expect(await stale.text()).toContain("stale_fence");
    const [runAfterStale] = await db
      .select()
      .from(schema.taskRunTable)
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    expect(runAfterStale?.state).toBe("in_progress");
    expect(runAfterStale?.leaseEpoch).toBe(fixture.run.leaseEpoch);

    // Predecessor order: P3 cannot begin before P1/P2.
    const skip = await postPhaseProgress(
      fixture,
      { phaseId: "P3", action: "begin" },
      `begin-skip-${randomUUID()}`,
    );
    expect(skip.status).toBe(409);
    expect(await skip.text()).toContain("phase_progress_predecessor");

    // Begin P1.
    const begin1 = await postPhaseProgress(
      fixture,
      { phaseId: "P1", action: "begin" },
      "phase-begin:begin-p1",
    );
    expect(begin1.status).toBe(200);
    expect(await begin1.json()).toMatchObject({
      phaseId: "P1",
      state: "in_progress",
    });

    // Checkpoint P1 at the current epoch, then simulate a same-row lease
    // renewal (epoch bump) — the older-epoch checkpoint still proves.
    const checkpoint = await createPhaseCheckpointApi(
      fixture,
      "P1",
      sha40("b1"),
      SHA_A,
      `phase-checkpoint:p1-${randomUUID()}`,
    );
    expect(checkpoint.status).toBe(200);
    const checkpointBody = (await checkpoint.json()) as {
      checkpointId: string;
      phaseId: string;
    };
    expect(checkpointBody.checkpointId).toBeTruthy();

    const renewed = createLeaseToken();
    epoch += 1;
    token = renewed.raw;
    await db
      .update(schema.taskRunTable)
      .set({
        leaseEpoch: epoch,
        leaseTokenHash: renewed.hash,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(schema.taskRunTable.id, fixture.run.id));

    // Wrong-phase checkpoint never proves (P1 still in_progress).
    const wrongCk = await createPhaseCheckpointApi(
      fixture,
      "P2",
      sha40("b2"),
      SHA_A,
      `phase-checkpoint:wrong-${randomUUID()}`,
      token,
      epoch,
    );
    expect(wrongCk.status).toBe(200);
    const wrongCkBody = (await wrongCk.json()) as { checkpointId: string };
    const complete1WithP2Ck = await postPhaseProgress(
      fixture,
      {
        phaseId: "P1",
        action: "complete",
        checkpointId: wrongCkBody.checkpointId,
      },
      `phase-complete:mismatch-${randomUUID()}`,
      token,
      epoch,
    );
    expect(complete1WithP2Ck.status).toBe(409);
    expect(await complete1WithP2Ck.text()).toContain(
      "phase_checkpoint_mismatch",
    );

    // Complete P1 with the epoch-1 checkpoint from the epoch-2 lease.
    const complete1 = await postPhaseProgress(
      fixture,
      {
        phaseId: "P1",
        action: "complete",
        checkpointId: checkpointBody.checkpointId,
      },
      `phase-complete:p1-${randomUUID()}`,
      token,
      epoch,
    );
    expect(complete1.status).toBe(200);
    expect(await complete1.json()).toMatchObject({
      phaseId: "P1",
      state: "done",
      checkpointId: checkpointBody.checkpointId,
    });

    // One-active: with P1 done and a non-required P2 in_progress, P3 cannot
    // begin (only one phase may be in_progress per FULL run).
    await db
      .update(schema.executionPhaseCardTable)
      .set({ required: false })
      .where(
        and(
          eq(schema.executionPhaseCardTable.fullTaskId, fullTaskId),
          eq(schema.executionPhaseCardTable.phaseId, "P2"),
        ),
      );
    const begin2Optional = await postPhaseProgress(
      fixture,
      { phaseId: "P2", action: "begin" },
      `phase-begin:p2-opt-${randomUUID()}`,
      token,
      epoch,
    );
    expect(begin2Optional.status).toBe(200);
    const begin3WhileActive = await postPhaseProgress(
      fixture,
      { phaseId: "P3", action: "begin" },
      `phase-begin:p3-active-${randomUUID()}`,
      token,
      epoch,
    );
    expect(begin3WhileActive.status).toBe(409);
    expect(await begin3WhileActive.text()).toContain(
      "phase_progress_one_active",
    );
    await db
      .update(schema.executionPhaseCardTable)
      .set({ required: true })
      .where(
        and(
          eq(schema.executionPhaseCardTable.fullTaskId, fullTaskId),
          eq(schema.executionPhaseCardTable.phaseId, "P2"),
        ),
      );

    // Complete without checkpoint id is a 400.
    const missingCheckpoint = await postPhaseProgress(
      fixture,
      { phaseId: "P2", action: "complete" },
      `phase-complete:missing-${randomUUID()}`,
      token,
      epoch,
    );
    expect(missingCheckpoint.status).toBe(400);

    // Complete P2 properly (its earlier optional begin already made it
    // in_progress; the checkpoint chain continues at b2 with base b1).
    const checkpoint2 = await createPhaseCheckpointApi(
      fixture,
      "P2",
      sha40("b2"),
      sha40("b1"),
      `phase-checkpoint:p2-${randomUUID()}`,
      token,
      epoch,
    );
    expect(checkpoint2.status).toBe(200);
    const checkpoint2Body = (await checkpoint2.json()) as {
      checkpointId: string;
    };

    // Broken ancestry: a P2 checkpoint claiming base SHA_A (instead of the
    // proven P1 commit) is rejected at complete time.
    const badAncestry = await createPhaseCheckpointApi(
      fixture,
      "P2",
      sha40("f2"),
      SHA_A,
      `phase-checkpoint:bad-ancestry-${randomUUID()}`,
      token,
      epoch,
    );
    expect(badAncestry.status).toBe(200);
    const badAncestryBody = (await badAncestry.json()) as {
      checkpointId: string;
    };
    const complete2Bad = await postPhaseProgress(
      fixture,
      {
        phaseId: "P2",
        action: "complete",
        checkpointId: badAncestryBody.checkpointId,
      },
      `phase-complete:p2-bad-${randomUUID()}`,
      token,
      epoch,
    );
    expect(complete2Bad.status).toBe(409);
    expect(await complete2Bad.text()).toContain("phase_checkpoint_mismatch");

    const complete2 = await postPhaseProgress(
      fixture,
      {
        phaseId: "P2",
        action: "complete",
        checkpointId: checkpoint2Body.checkpointId,
      },
      `phase-complete:p2-${randomUUID()}`,
      token,
      epoch,
    );
    expect(complete2.status).toBe(200);

    // Idempotency: pre-seed an EMPTY stored response (crash between reserve
    // and save) and verify re-execution instead of an empty replay.
    const emptyKey = `phase-begin:p3-empty-${randomUUID()}`;
    await db.insert(schema.executionIdempotencyTable).values({
      userId: fixture.workerOwner.user.id,
      runId: fixture.run.id,
      operation: "execution.phase_progress",
      requestKey: emptyKey,
      requestHash: canonicalSha256({
        action: "begin",
        taskId: fullTaskId,
        phaseId: "P3",
        failureKind: null,
        retryAt: null,
      }),
      response: {},
    });
    const begin3 = await postPhaseProgress(
      fixture,
      { phaseId: "P3", action: "begin" },
      emptyKey,
      token,
      epoch,
    );
    expect(begin3.status).toBe(200);
    const begin3Body = (await begin3.json()) as Record<string, unknown>;
    expect(begin3Body).toMatchObject({ phaseId: "P3", state: "in_progress" });
    expect(Object.keys(begin3Body).length).toBeGreaterThan(0);

    // Deterministic replay: same key + payload returns the stored response
    // even with a different epoch (fence/audit fields are not identity).
    const begin3Replay = await postPhaseProgress(
      fixture,
      { phaseId: "P3", action: "begin" },
      emptyKey,
      token,
      epoch,
    );
    expect(begin3Replay.status).toBe(200);
    expect(await begin3Replay.json()).toEqual(begin3Body);
  });

  it("blocks atomically and keeps the stale fence read-only after the lease dies", async () => {
    const fixture = await buildFullRunFixture();
    const begin1 = await postPhaseProgress(
      fixture,
      { phaseId: "P1", action: "begin" },
      `phase-begin:${randomUUID()}`,
    );
    expect(begin1.status).toBe(200);

    const block = await postPhaseProgress(
      fixture,
      {
        phaseId: "P1",
        action: "block",
        failureKind: "malformed_phase_map",
        reason: "phase map diverged from the source spec",
      },
      `phase-block:${randomUUID()}`,
    );
    expect(block.status).toBe(200);
    expect(await block.json()).toMatchObject({
      phaseId: "P1",
      state: "blocked",
      runState: "blocked_input",
      failureKind: "malformed_phase_map",
    });

    // Run blocked, lease inactive, evidence recorded — one transaction.
    const [run] = await db
      .select()
      .from(schema.taskRunTable)
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    expect(run?.state).toBe("blocked_input");
    expect(run?.leaseActive).toBe(false);
    const evidence = await db
      .select()
      .from(schema.taskRunEvidenceTable)
      .where(eq(schema.taskRunEvidenceTable.runId, fixture.run.id));
    expect(evidence.some((row) => row.kind === "phase_block")).toBe(true);
    const [phase1] = await db
      .select()
      .from(schema.executionPhaseProgressTable)
      .where(
        and(
          eq(
            schema.executionPhaseProgressTable.fullTaskId,
            fixture.receipt.fullTaskId,
          ),
          eq(schema.executionPhaseProgressTable.phaseId, "P1"),
        ),
      );
    expect(phase1?.state).toBe("blocked");
    expect(phase1?.failureKind).toBe("malformed_phase_map");

    // The old token is stale; the read-only fence must not resurrect the run.
    const staleBegin = await postPhaseProgress(
      fixture,
      { phaseId: "P1", action: "begin" },
      `phase-begin:stale-${randomUUID()}`,
    );
    expect(staleBegin.status).toBe(409);
    const [runAfter] = await db
      .select()
      .from(schema.taskRunTable)
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    expect(runAfter?.state).toBe("blocked_input");
    expect(runAfter?.leaseActive).toBe(false);

    // Blocked recovery: a fresh run on the same task opens the blocked phase.
    const claim = await fixture.app.request(
      `/api/execution/task/${fixture.receipt.fullTaskId}/runs/claim`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer worker-owner-token",
          "Idempotency-Key": `claim-recovery-${randomUUID()}`,
        },
        body: JSON.stringify({
          agentPrincipalId: fixture.principal.id,
          scope: UNION_FILES,
        }),
      },
    );
    expect(claim.status).toBe(201);
    const recoveryRun = (await claim.json()) as {
      id: string;
      leaseToken: string;
      leaseEpoch: number;
      parentRunId: string | null;
    };
    const begin1Recovery = await fixture.app.request(
      `/api/execution/task/${fixture.receipt.fullTaskId}/runs/${recoveryRun.id}/phase-progress`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer worker-owner-token",
          "X-Kaneo-Lease-Token": recoveryRun.leaseToken,
          "Idempotency-Key": `phase-begin:recovery-${randomUUID()}`,
        },
        body: JSON.stringify({
          leaseEpoch: recoveryRun.leaseEpoch,
          phaseId: "P1",
          action: "begin",
        }),
      },
    );
    expect(begin1Recovery.status).toBe(200);
    expect(await begin1Recovery.json()).toMatchObject({
      phaseId: "P1",
      state: "in_progress",
    });
  });

  it("denies every generic worker bypass on the FULL mapped run", async () => {
    const fixture = await buildFullRunFixture();
    const taskId = fixture.receipt.fullTaskId;
    const runPath = `/api/execution/task/${taskId}/runs/${fixture.run.id}`;

    // report(blocked_*) -> use_phase_progress
    const reportBlocked = await fixture.app.request(`${runPath}/report`, {
      method: "POST",
      headers: baseHeaders(
        fixture,
        `report-${randomUUID()}`,
        fixture.run.leaseToken,
      ),
      body: JSON.stringify({
        leaseEpoch: fixture.run.leaseEpoch,
        state: "blocked_quota",
        failureKind: "provider_quota",
        blocker: "quota exhausted",
      }),
    });
    expect(reportBlocked.status).toBe(409);
    expect(await reportBlocked.text()).toContain("use_phase_progress");

    // report(in_review) before required phases are done -> 409, lease alive.
    const reportReview = await fixture.app.request(`${runPath}/report`, {
      method: "POST",
      headers: baseHeaders(
        fixture,
        `report-${randomUUID()}`,
        fixture.run.leaseToken,
      ),
      body: JSON.stringify({
        leaseEpoch: fixture.run.leaseEpoch,
        state: "in_review",
      }),
    });
    expect(reportReview.status).toBe(409);
    expect(await reportReview.text()).toContain("phase_progress_incomplete");
    const [runAfterReview] = await db
      .select()
      .from(schema.taskRunTable)
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    expect(runAfterReview?.leaseActive).toBe(true);
    expect(runAfterReview?.state).toBe("in_progress");

    // release -> use_phase_progress
    const release = await fixture.app.request(`${runPath}/release`, {
      method: "POST",
      headers: baseHeaders(
        fixture,
        `release-${randomUUID()}`,
        fixture.run.leaseToken,
      ),
      body: JSON.stringify({
        leaseEpoch: fixture.run.leaseEpoch,
        state: "failed",
      }),
    });
    expect(release.status).toBe(409);
    expect(await release.text()).toContain("use_phase_progress");

    // generic checkpoint -> use_phase_checkpoint
    const genericCheckpoint = await fixture.app.request(
      `${runPath}/checkpoints`,
      {
        method: "POST",
        headers: baseHeaders(
          fixture,
          `checkpoint-${randomUUID()}`,
          fixture.run.leaseToken,
        ),
        body: JSON.stringify({
          leaseEpoch: fixture.run.leaseEpoch,
          headSha: sha40("c1"),
          commitSha: sha40("c1"),
          guardReceipt: {
            receiptId: "r",
            remoteRef: fixture.run.branchName,
            headSha: sha40("c1"),
            commitSha: sha40("c1"),
            receiptHash: "hash",
          },
        }),
      },
    );
    expect(genericCheckpoint.status).toBe(409);
    expect(await genericCheckpoint.text()).toContain("use_phase_checkpoint");

    // resume -> use_phase_progress (run put into a resumable state first)
    await db
      .update(schema.taskRunTable)
      .set({ state: "blocked_quota", leaseActive: false })
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    const resume = await fixture.app.request(`${runPath}/resume`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer worker-owner-token",
        "Idempotency-Key": `resume-${randomUUID()}`,
      },
      body: JSON.stringify({ agentPrincipalId: fixture.principal.id }),
    });
    expect(resume.status).toBe(409);
    expect(await resume.text()).toContain("use_phase_progress");

    // fallback -> use_phase_progress
    const fallback = await fixture.app.request(`${runPath}/fallback`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer worker-owner-token",
        "Idempotency-Key": `fallback-${randomUUID()}`,
      },
      body: JSON.stringify({ agentPrincipalId: fixture.principal.id }),
    });
    expect(fallback.status).toBe(409);
    expect(await fallback.text()).toContain("use_phase_progress");

    // Heartbeat stays open on FULL mapped runs (keep-alive) and renews.
    await db
      .update(schema.taskRunTable)
      .set({
        state: "in_progress",
        leaseActive: true,
        leaseEpoch: fixture.run.leaseEpoch,
        leaseTokenHash: (
          await db
            .select({ hash: schema.taskRunTable.leaseTokenHash })
            .from(schema.taskRunTable)
            .where(eq(schema.taskRunTable.id, fixture.run.id))
        )[0]?.hash,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    const heartbeat = await fixture.app.request(`${runPath}/heartbeat`, {
      method: "POST",
      headers: baseHeaders(
        fixture,
        `heartbeat-${randomUUID()}`,
        fixture.run.leaseToken,
      ),
      body: JSON.stringify({ leaseEpoch: fixture.run.leaseEpoch }),
    });
    expect(heartbeat.status).toBe(200);
    const [afterHeartbeat] = await db
      .select()
      .from(schema.taskRunTable)
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    expect(afterHeartbeat?.leaseActive).toBe(true);
  });

  it("guards phase children and agent FULL-task mutations across REST surfaces (and therefore MCP)", async () => {
    const fixture = await buildFullRunFixture();
    const childId = fixture.receipt.phaseCards[0].childTaskId;
    const fullId = fixture.receipt.fullTaskId;

    // Claim a phase child (normal) -> 409.
    const claimChild = await fixture.app.request(
      `/api/execution/task/${childId}/runs/claim`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer worker-owner-token",
          "Idempotency-Key": `claim-child-${randomUUID()}`,
        },
        body: JSON.stringify({
          agentPrincipalId: fixture.principal.id,
          scope: [PHASE_FILES[0]],
        }),
      },
    );
    expect(claimChild.status).toBe(409);
    expect(await claimChild.text()).toContain("phase_card_guard");

    // Schedule a phase child -> 409.
    const scheduleChild = await fixture.app.request(
      `/api/execution/task/${childId}/schedules`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer worker-owner-token",
          "Idempotency-Key": `sched-child-${randomUUID()}`,
        },
        body: JSON.stringify({
          notBefore: new Date(Date.now() - 1_000).toISOString(),
          maxRuntimeSeconds: 3600,
        }),
      },
    );
    expect(scheduleChild.status).toBe(409);

    // Task status mutation on a child -> 409.
    const statusChild = await fixture.app.request(
      `/api/task/status/${childId}`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer worker-owner-token",
        },
        body: JSON.stringify({
          status: "done",
          expectedContentRevision: await getTaskContentRevision(childId),
        }),
      },
    );
    expect(statusChild.status).toBe(409);

    // Comment on a child -> 409.
    const commentChild = await fixture.app.request(`/api/comment/${childId}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer worker-owner-token",
      },
      body: JSON.stringify({ content: "forge a comment" }),
    });
    expect(commentChild.status).toBe(409);

    // Relation forging to a child -> 409.
    const relation = await fixture.app.request("/api/task-relation", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer worker-owner-token",
      },
      body: JSON.stringify({
        sourceTaskId: fullId,
        targetTaskId: childId,
        relationType: "subtask",
        expectedParentContentRevision: await getTaskContentRevision(fullId),
      }),
    });
    expect(relation.status).toBe(409);

    // Label attach on a child -> 409.
    const [label] = await db
      .insert(schema.labelTable)
      .values({
        name: "agent-label",
        color: "#111111",
        workspaceId: fixture.workerOwner.workspace.id,
      })
      .returning();
    const attachLabel = await fixture.app.request(
      `/api/label/${label?.id}/task`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer worker-owner-token",
        },
        body: JSON.stringify({ taskId: childId }),
      },
    );
    expect(attachLabel.status).toBe(409);

    // Bulk operation touching a child -> 409.
    const bulk = await fixture.app.request("/api/task/bulk", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer worker-owner-token",
      },
      body: JSON.stringify({
        taskIds: [childId],
        operation: "updatePriority",
        value: "high",
        expectedContentRevisions: {
          [childId]: await getTaskContentRevision(childId),
        },
      }),
    });
    expect(bulk.status).toBe(409);

    // Agent principal (API key) status mutation on the FULL task -> 409.
    const agentKey = await createAgentApiKeyFixture(fixture.workerOwner.user);
    const agentStatus = await fixture.app.request(
      `/api/task/status/${fullId}`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-api-key": agentKey,
        },
        body: JSON.stringify({
          status: "in-progress",
          expectedContentRevision: await getTaskContentRevision(fullId),
        }),
      },
    );
    expect(agentStatus.status).toBe(409);
    expect(await agentStatus.text()).toContain("use_phase_progress");

    // Agent create_task while the FULL graph is active -> 409.
    const agentCreate = await fixture.app.request(
      `/api/task/${fixture.project.id}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": agentKey,
        },
        body: JSON.stringify({
          title: "smuggled task",
          description: "bypass",
          priority: "low",
          status: "to-do",
        }),
      },
    );
    expect(agentCreate.status).toBe(409);

    // Human session create_task still works (parent authority unaffected).
    const humanCreate = await fixture.app.request(
      `/api/task/${fixture.project.id}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
        },
        body: JSON.stringify({
          title: "human task",
          description: "parent-owned",
          priority: "low",
          status: "to-do",
        }),
      },
    );
    expect(humanCreate.status).toBe(200);

    // Agent import into a project with an active FULL graph -> 409.
    const agentImport = await fixture.app.request(
      `/api/task/import/${fixture.project.id}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": agentKey,
        },
        body: JSON.stringify({
          tasks: [{ title: "imported", status: "to-do" }],
        }),
      },
    );
    expect(agentImport.status).toBe(409);
  });

  it("reconciles projections idempotently and renders markers from structured receipts", async () => {
    const fixture = await buildFullRunFixture();
    const childId = fixture.receipt.phaseCards[0].childTaskId;

    const begin1 = await postPhaseProgress(
      fixture,
      { phaseId: "P1", action: "begin" },
      `phase-begin:${randomUUID()}`,
    );
    expect(begin1.status).toBe(200);
    const checkpoint = await createPhaseCheckpointApi(
      fixture,
      "P1",
      sha40("b1"),
      SHA_A,
      `phase-checkpoint:${randomUUID()}`,
    );
    const checkpointBody = (await checkpoint.json()) as {
      checkpointId: string;
    };
    const complete1 = await postPhaseProgress(
      fixture,
      {
        phaseId: "P1",
        action: "complete",
        checkpointId: checkpointBody.checkpointId,
      },
      `phase-complete:${randomUUID()}`,
    );
    expect(complete1.status).toBe(200);

    // SPEC-kaneo-r10c-description-guard-v0-1 (Fix 3): the outbox is applied
    // inline inside the complete transition, so nothing stays pending and
    // the child card is already done without a parent reconcile call.
    const pending = await db
      .select()
      .from(schema.executionPhaseProjectionTable)
      .where(
        and(
          eq(
            schema.executionPhaseProjectionTable.fullTaskId,
            fixture.receipt.fullTaskId,
          ),
          eq(schema.executionPhaseProjectionTable.state, "pending"),
        ),
      );
    expect(pending.length).toBe(0);

    const reconcile = await fixture.app.request(
      `/api/execution/task/${fixture.receipt.fullTaskId}/phase-projections/reconcile`,
      {
        method: "POST",
        headers: { Authorization: "Bearer parent-token" },
      },
    );
    expect(reconcile.status).toBe(200);
    const reconcileBody = (await reconcile.json()) as { applied: number };
    expect(reconcileBody.applied).toBe(0);

    // Child card now done + marker comment exists.
    const [child] = await db
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, childId));
    expect(child?.status).toBe("done");
    const markers = await db
      .select()
      .from(schema.activityTable)
      .where(eq(schema.activityTable.taskId, childId));
    const markerTexts = markers.map((marker) => marker.content);
    expect(markerTexts.some((text) => text?.includes("[⭕ DOING] P1"))).toBe(
      true,
    );
    expect(markerTexts.some((text) => text?.includes("[✅ DONE] P1"))).toBe(
      true,
    );

    // Reconcile is idempotent: no duplicate markers.
    const reconcile2 = await fixture.app.request(
      `/api/execution/task/${fixture.receipt.fullTaskId}/phase-projections/reconcile`,
      { method: "POST", headers: { Authorization: "Bearer parent-token" } },
    );
    expect(reconcile2.status).toBe(200);
    const markersAfter = await db
      .select()
      .from(schema.activityTable)
      .where(eq(schema.activityTable.taskId, childId));
    expect(markersAfter).toHaveLength(markers.length);
  });

  it("blocks finalization without complete phase proof and resets the ledger on parent reject", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;

    // Complete all three phases with a valid checkpoint chain.
    const token = fixture.run.leaseToken;
    const epoch = fixture.run.leaseEpoch;
    let previousBase = SHA_A;
    for (const [index, card] of fixture.receipt.phaseCards.entries()) {
      const commitSha = sha40(`b${index + 1}`);
      const begin = await postPhaseProgress(
        fixture,
        { phaseId: card.phaseId, action: "begin" },
        `phase-begin:${card.phaseId}-${randomUUID()}`,
        token,
        epoch,
      );
      expect(begin.status).toBe(200);
      const checkpoint = await createPhaseCheckpointApi(
        fixture,
        card.phaseId,
        commitSha,
        previousBase,
        `phase-checkpoint:${card.phaseId}-${randomUUID()}`,
        token,
        epoch,
      );
      expect(checkpoint.status).toBe(200);
      const checkpointBody = (await checkpoint.json()) as {
        checkpointId: string;
      };
      const complete = await postPhaseProgress(
        fixture,
        {
          phaseId: card.phaseId,
          action: "complete",
          checkpointId: checkpointBody.checkpointId,
        },
        `phase-complete:${card.phaseId}-${randomUUID()}`,
        token,
        epoch,
      );
      expect(complete.status).toBe(200);
      previousBase = commitSha;
    }

    // All required phases done: in_review is now allowed (lease deactivates).
    const reportReview = await fixture.app.request(
      `/api/execution/task/${fullTaskId}/runs/${fixture.run.id}/report`,
      {
        method: "POST",
        headers: baseHeaders(fixture, `report-final-${randomUUID()}`, token),
        body: JSON.stringify({
          leaseEpoch: epoch,
          state: "in_review",
          commitSha: sha40("b3"),
          baseSha: SHA_A,
        }),
      },
    );
    expect(reportReview.status).toBe(200);

    // Parent reject resets the whole ledger to pending atomically.
    const reject = await fixture.app.request(
      `/api/execution/task/${fullTaskId}/runs/${fixture.run.id}/review`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
          "Idempotency-Key": `reject-${randomUUID()}`,
        },
        body: JSON.stringify({
          decision: "reject",
          reason: "scope drifted",
          reviewHeadSha: sha40("b3"),
        }),
      },
    );
    expect(reject.status).toBe(200);
    const ledger = await db
      .select()
      .from(schema.executionPhaseProgressTable)
      .where(eq(schema.executionPhaseProgressTable.fullTaskId, fullTaskId));
    expect(ledger).toHaveLength(3);
    expect(ledger.every((row) => row.state === "pending")).toBe(true);
    expect(
      ledger.every(
        (row) => row.checkpointId === null && row.commitSha === null,
      ),
    ).toBe(true);
    const [resetTask] = await db
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, fullTaskId));
    expect(resetTask?.executionState).toBe("ready");
  });

  it("rejects finalization when a required phase lacks checkpoint proof", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;

    // Only P1 completes; P2/P3 stay pending. Force the run in_review so the
    // review route reaches the finalization gate.
    const begin1 = await postPhaseProgress(
      fixture,
      { phaseId: "P1", action: "begin" },
      `phase-begin:${randomUUID()}`,
    );
    expect(begin1.status).toBe(200);
    const checkpoint = await createPhaseCheckpointApi(
      fixture,
      "P1",
      sha40("b1"),
      SHA_A,
      `phase-checkpoint:${randomUUID()}`,
    );
    const checkpointBody = (await checkpoint.json()) as {
      checkpointId: string;
    };
    const complete1 = await postPhaseProgress(
      fixture,
      {
        phaseId: "P1",
        action: "complete",
        checkpointId: checkpointBody.checkpointId,
      },
      `phase-complete:${randomUUID()}`,
    );
    expect(complete1.status).toBe(200);
    await db
      .update(schema.taskRunTable)
      .set({
        state: "in_review",
        leaseActive: false,
        baseSha: SHA_A,
        commitSha: sha40("b1"),
      })
      .where(eq(schema.taskRunTable.id, fixture.run.id));

    const approve = await fixture.app.request(
      `/api/execution/task/${fullTaskId}/runs/${fixture.run.id}/review`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
          "Idempotency-Key": `approve-${randomUUID()}`,
        },
        body: JSON.stringify({
          decision: "approve",
          action: "merge",
          reviewHeadSha: sha40("b1"),
          verification: {
            verificationProfile: "kaneo-api-test",
            baseSha: SHA_A,
            commitSha: sha40("b1"),
            changedFiles: UNION_FILES,
            commands: ["pnpm test"],
            diffWithinScope: true,
            branchValid: true,
            testsPassed: true,
          },
          prResult: {
            status: "PASS",
            operation: "merge",
            prNumber: 41,
            prUrl: "https://github.com/owner/repository/pull/41",
            prState: "merged",
            mergeCommitSha: sha40("c1"),
          },
        }),
      },
    );
    expect(approve.status).toBe(409);
    expect(await approve.text()).toContain("phase_progress_incomplete");
    const [task] = await db
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, fullTaskId));
    expect(task?.status).not.toBe("done");
  });

  it("finalizes the FULL run once every phase is proven and the parent merges", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const token = fixture.run.leaseToken;
    const epoch = fixture.run.leaseEpoch;
    let previousBase = SHA_A;
    for (const [index, card] of fixture.receipt.phaseCards.entries()) {
      const commitSha = sha40(`b${index + 1}`);
      await postPhaseProgress(
        fixture,
        { phaseId: card.phaseId, action: "begin" },
        `phase-begin:${card.phaseId}-${randomUUID()}`,
        token,
        epoch,
      );
      const checkpoint = await createPhaseCheckpointApi(
        fixture,
        card.phaseId,
        commitSha,
        previousBase,
        `phase-checkpoint:${card.phaseId}-${randomUUID()}`,
        token,
        epoch,
      );
      const checkpointBody = (await checkpoint.json()) as {
        checkpointId: string;
      };
      await postPhaseProgress(
        fixture,
        {
          phaseId: card.phaseId,
          action: "complete",
          checkpointId: checkpointBody.checkpointId,
        },
        `phase-complete:${card.phaseId}-${randomUUID()}`,
        token,
        epoch,
      );
      previousBase = commitSha;
    }

    const reportReview = await fixture.app.request(
      `/api/execution/task/${fullTaskId}/runs/${fixture.run.id}/report`,
      {
        method: "POST",
        headers: baseHeaders(fixture, `report-final-${randomUUID()}`, token),
        body: JSON.stringify({
          leaseEpoch: epoch,
          state: "in_review",
          commitSha: sha40("b3"),
          baseSha: SHA_A,
        }),
      },
    );
    expect(reportReview.status).toBe(200);
    const firstCard = fixture.receipt.phaseCards[0];
    if (!firstCard) throw new Error("phase-card fixture missing");
    const [terminalProjection] = await db
      .insert(schema.executionPhaseProjectionTable)
      .values({
        fullTaskId,
        phaseId: firstCard.phaseId,
        projectionKind: "kanban_column",
        ledgerVersion: 9999,
        childTaskId: firstCard.childTaskId,
        desiredColumnSlug: "done",
        markerPayload: { marker: "✅ DONE", phaseId: firstCard.phaseId },
        markerHash: "fixture-terminal-projection",
        state: "failed",
        attempts: 5,
        lastError: "fixture terminal failure",
      })
      .returning({ id: schema.executionPhaseProjectionTable.id });
    if (!terminalProjection)
      throw new Error("terminal projection fixture missing");

    const reviewKey = `approve-final-${randomUUID()}`;
    const review = () =>
      fixture.app.request(
        `/api/execution/task/${fullTaskId}/runs/${fixture.run.id}/review`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
            "Idempotency-Key": reviewKey,
          },
          body: JSON.stringify({
            decision: "approve",
            action: "merge",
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
              prState: "merged",
              mergeCommitSha: sha40("c9"),
            },
          }),
        },
      );

    const blockedReview = await review();
    expect(blockedReview.status).toBe(409);
    const projectionError = await blockedReview.json();
    expect(projectionError).toEqual({
      code: "projection_terminal_failed",
      message: expect.any(String),
      snapshot: { eligible: 0, terminalFailed: 1 },
    });
    expect(Object.keys(projectionError.snapshot).sort()).toEqual([
      "eligible",
      "terminalFailed",
    ]);

    const reconcile = await fixture.app.request(
      `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
        },
        body: JSON.stringify({ resetFailed: true, excludeReset: [] }),
      },
    );
    expect(reconcile.status).toBe(200);
    const reconcileBody = await reconcile.json();
    expect(reconcileBody.rows).toContainEqual({
      identity: terminalProjection.id,
      state: "applied",
      attempts: 1,
      resetOccurred: true,
    });

    const approve = await review();
    expect(approve.status).toBe(200);
    const approvedBody = (await approve.json()) as Record<string, unknown>;
    expect(approvedBody).toMatchObject({
      id: fixture.run.id,
      state: "finalized",
      retryAt: null,
    });
    expect(Object.keys(approvedBody).sort()).toEqual(
      [
        "agentPrincipalId",
        "attempt",
        "baseBranch",
        "baseSha",
        "blocker",
        "branchName",
        "commitSha",
        "createdAt",
        "evidence",
        "failureKind",
        "finalizationReceipt",
        "hostId",
        "id",
        "lastCheckpointSha",
        "lastCommitSha",
        "lastHeartbeatAt",
        "leaseActive",
        "leaseEpoch",
        "leaseExpiresAt",
        "logicalSessionId",
        "manifestId",
        "manifestVersion",
        "manualRecoveryRequired",
        "maxAttempts",
        "modelFailed",
        "nextAction",
        "parentRunId",
        "prNumber",
        "prState",
        "prUrl",
        "protocolVersion",
        "repositoryName",
        "repositoryOwner",
        "retryAt",
        "role",
        "runRevision",
        "scheduleId",
        "scheduleRevision",
        "scope",
        "state",
        "taskId",
        "taskRevisionAtClaim",
        "updatedAt",
      ].sort(),
    );
    expect("leaseToken" in approvedBody).toBe(false);
    for (const key of [
      "createdAt",
      "updatedAt",
      "leaseExpiresAt",
      "lastHeartbeatAt",
    ]) {
      const value = approvedBody[key];
      expect(typeof value).toBe("string");
      expect(new Date(String(value)).toISOString()).toBe(value);
    }
    const [task] = await db
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, fullTaskId));
    expect(task?.status).toBe("done");
    expect(task?.executionState).toBe("done");
    const ledger = await db
      .select()
      .from(schema.executionPhaseProgressTable)
      .where(eq(schema.executionPhaseProgressTable.fullTaskId, fullTaskId));
    expect(ledger.every((row) => row.state === "done")).toBe(true);
  });

  // SPEC-kaneo-r10c-description-guard-v0-1 (Fix 1): outside writers (markdown
  // editors, sync clients, stray API calls) must never rewrite the FULL task
  // title/description — the dispatcher parses the contract JSON from it.
  it("r10c: FULL mapped task title/description are immutable while identical writes stay idempotent", async () => {
    const fixture = await buildFullRunFixture();
    const fullId = fixture.receipt.fullTaskId;
    const [full] = await db
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, fullId));
    expect(full).toBeTruthy();

    const putTask = (body: Record<string, unknown>, key: string) =>
      fixture.app.request(`/api/task/${fullId}`, {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          // Use a normal parent user so the regression reaches the
          // controller guard, not the earlier agent-principal middleware.
          Authorization: "Bearer parent-token",
          "Idempotency-Key": key,
        },
        body: JSON.stringify(body),
      });

    const base = {
      title: full?.title,
      description: full?.description,
      priority: full?.priority,
      projectId: full?.projectId,
      position: full?.position,
      status: full?.status,
      expectedContentRevision: full?.contentRevision,
    };

    const titleChange = await putTask(
      { ...base, title: "hijacked title" },
      `r10c-title-${randomUUID()}`,
    );
    expect(titleChange.status).toBe(409);
    expect(await titleChange.text()).toContain(
      "FULL run task fields are immutable",
    );

    const descChange = await putTask(
      { ...base, description: "hijacked description" },
      `r10c-desc-${randomUUID()}`,
    );
    expect(descChange.status).toBe(409);

    const patchDescription = await fixture.app.request(
      `/api/task/description/${fullId}`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
        },
        body: JSON.stringify({
          description: "hijacked via PATCH surface",
          expectedContentRevision: full?.contentRevision,
        }),
      },
    );
    expect(patchDescription.status).toBe(409);
    expect(await patchDescription.text()).toContain(
      "FULL run task fields are immutable",
    );

    const identical = await putTask(base, `r10c-same-${randomUUID()}`);
    expect(identical.status).toBe(200);

    // A non-FULL task keeps the old behaviour: freely mutable.
    const plain = await fixture.app.request(`/api/task/${fixture.project.id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer worker-owner-token",
        "Idempotency-Key": `r10c-plain-${randomUUID()}`,
      },
      body: JSON.stringify({
        title: "plain task",
        description: "plain",
        priority: "low",
        status: "to-do",
      }),
    });
    expect(plain.status).toBe(200);
    const plainTask = (await plain.json()) as {
      id: string;
      position: number;
      contentRevision: number;
    };
    const plainEdit = await fixture.app.request(`/api/task/${plainTask.id}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer worker-owner-token",
        "Idempotency-Key": `r10c-plain-edit-${randomUUID()}`,
      },
      body: JSON.stringify({
        title: "plain task edited",
        description: "plain",
        priority: "low",
        status: "to-do",
        projectId: fixture.project.id,
        position: plainTask.position ?? 0,
        expectedContentRevision: plainTask.contentRevision,
      }),
    });
    expect(plainEdit.status).toBe(200);
  });

  // SPEC-kaneo-r10c-description-guard-v0-1 (Fix 3 + Fix 2): projections apply
  // inline per transition, and an in_review report without commitSha derives
  // it from the last guarded push so the parent review gate can verify.
  it("r10c: begin/complete move cards inline and in_review derives commitSha from the last guarded push", async () => {
    const fixture = await buildFullRunFixture();
    const fullId = fixture.receipt.fullTaskId;
    const p1Child = fixture.receipt.phaseCards.find((c) => c.phaseId === "P1")
      ?.childTaskId as string;

    const begin1 = await postPhaseProgress(
      fixture,
      { phaseId: "P1", action: "begin" },
      "r10c-begin:p1",
    );
    expect(begin1.status).toBe(200);
    expect(await begin1.json()).toMatchObject({
      phaseId: "P1",
      state: "in_progress",
      displayPending: false,
    });
    const [p1Doing] = await db
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, p1Child));
    expect(p1Doing?.status).toBe("in-progress");

    const ck1 = await createPhaseCheckpointApi(
      fixture,
      "P1",
      sha40("c1"),
      SHA_A,
      "r10c-checkpoint:p1",
    );
    expect(ck1.status).toBe(200);
    const ck1Body = (await ck1.json()) as { checkpointId: string };

    const complete1 = await postPhaseProgress(
      fixture,
      {
        phaseId: "P1",
        action: "complete",
        checkpointId: ck1Body.checkpointId,
      },
      "r10c-complete:p1",
    );
    expect(complete1.status).toBe(200);
    expect(await complete1.json()).toMatchObject({
      phaseId: "P1",
      state: "done",
      displayPending: false,
    });
    const [p1Done] = await db
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, p1Child));
    expect(p1Done?.status).toBe("done");

    // Finish P2 and P3 (checkpoint ancestry chains P1 -> P2 -> P3).
    const ck2 = await createPhaseCheckpointApi(
      fixture,
      "P2",
      sha40("c2"),
      sha40("c1"),
      "r10c-checkpoint:p2",
    );
    expect(ck2.status).toBe(200);
    const ck2Body = (await ck2.json()) as { checkpointId: string };
    const begin2 = await postPhaseProgress(
      fixture,
      { phaseId: "P2", action: "begin" },
      "r10c-begin:p2",
    );
    expect(begin2.status).toBe(200);
    const complete2 = await postPhaseProgress(
      fixture,
      {
        phaseId: "P2",
        action: "complete",
        checkpointId: ck2Body.checkpointId,
      },
      "r10c-complete:p2",
    );
    expect(complete2.status).toBe(200);

    const ck3 = await createPhaseCheckpointApi(
      fixture,
      "P3",
      sha40("c3"),
      sha40("c2"),
      "r10c-checkpoint:p3",
    );
    expect(ck3.status).toBe(200);
    const ck3Body = (await ck3.json()) as { checkpointId: string };
    const begin3 = await postPhaseProgress(
      fixture,
      { phaseId: "P3", action: "begin" },
      "r10c-begin:p3",
    );
    expect(begin3.status).toBe(200);
    const complete3 = await postPhaseProgress(
      fixture,
      {
        phaseId: "P3",
        action: "complete",
        checkpointId: ck3Body.checkpointId,
      },
      "r10c-complete:p3",
    );
    expect(complete3.status).toBe(200);

    // Fix 2: report in_review WITHOUT commitSha derives it from the latest
    // durable checkpoint (set by the guarded phase-checkpoint route only).
    const [runBeforeReport] = await db
      .select()
      .from(schema.taskRunTable)
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    expect(runBeforeReport?.lastCommitSha).toBe(sha40("c3"));
    const reportPath = `/api/execution/task/${fullId}/runs/${fixture.run.id}/report`;
    const report = await fixture.app.request(reportPath, {
      method: "POST",
      headers: baseHeaders(
        fixture,
        `r10c-report-${randomUUID()}`,
        fixture.run.leaseToken,
      ),
      body: JSON.stringify({
        leaseEpoch: fixture.run.leaseEpoch,
        state: "in_review",
      }),
    });
    expect(report.status).toBe(200);
    const [runAfterReport] = await db
      .select()
      .from(schema.taskRunTable)
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    expect(runAfterReport?.state).toBe("in_review");
    expect(runAfterReport?.commitSha).toBe(sha40("c3"));
    expect(runAfterReport?.lastCommitSha).toBe(sha40("c3"));
  });

  it("r10c: a generic report cannot promote its commitSha into checkpoint provenance", async () => {
    const fixture = await buildFullRunFixture();
    const begin = await postPhaseProgress(
      fixture,
      { phaseId: "P1", action: "begin" },
      "r10c-trust-begin:p1",
    );
    expect(begin.status).toBe(200);
    const checkpoint = await createPhaseCheckpointApi(
      fixture,
      "P1",
      sha40("d"),
      SHA_A,
      "r10c-trust-checkpoint:p1",
    );
    expect(checkpoint.status).toBe(200);

    const report = await fixture.app.request(
      `/api/execution/task/${fixture.receipt.fullTaskId}/runs/${fixture.run.id}/report`,
      {
        method: "POST",
        headers: baseHeaders(
          fixture,
          "r10c-trust-report",
          fixture.run.leaseToken,
        ),
        body: JSON.stringify({
          leaseEpoch: fixture.run.leaseEpoch,
          state: "in_progress",
          commitSha: sha40("e"),
        }),
      },
    );
    expect(report.status).toBe(200);
    const [run] = await db
      .select()
      .from(schema.taskRunTable)
      .where(eq(schema.taskRunTable.id, fixture.run.id));
    expect(run?.commitSha).toBe(sha40("e"));
    expect(run?.lastCommitSha).toBe(sha40("d"));
  });

  it("ranks inline enqueue rows together with the preexisting projection backlog", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    const oldRows = Array.from({ length: 49 }, (_, index) => {
      const id = `v34-inline-rank-${String(index).padStart(3, "0")}`;
      return {
        id,
        fullTaskId,
        phaseId: id,
        projectionKind: "kanban_column",
        ledgerVersion: 100,
        childTaskId,
        desiredColumnSlug: "to-do",
        markerPayload: {},
        markerHash: id,
      };
    });
    await db.insert(schema.executionPhaseProjectionTable).values(oldRows);

    const response = await postPhaseProgress(
      fixture,
      { phaseId: "P1", action: "begin" },
      `v34-inline-rank-${randomUUID()}`,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      phaseId: "P1",
      state: "in_progress",
      displayPending: true,
    });
    const persistedOldRows = await db
      .select({
        id: schema.executionPhaseProjectionTable.id,
        state: schema.executionPhaseProjectionTable.state,
      })
      .from(schema.executionPhaseProjectionTable)
      .where(
        inArray(
          schema.executionPhaseProjectionTable.id,
          oldRows.map((row) => row.id),
        ),
      );
    expect(
      persistedOldRows.filter((row) => row.state === "applied"),
    ).toHaveLength(48);
    expect(persistedOldRows.filter((row) => row.state === "pending")).toEqual([
      { id: oldRows[48]?.id, state: "pending" },
    ]);
    const newRows = await db
      .select({
        projectionKind: schema.executionPhaseProjectionTable.projectionKind,
        state: schema.executionPhaseProjectionTable.state,
      })
      .from(schema.executionPhaseProjectionTable)
      .where(
        and(
          eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId),
          eq(schema.executionPhaseProjectionTable.phaseId, "P1"),
          eq(schema.executionPhaseProjectionTable.ledgerVersion, 2),
        ),
      );
    expect(newRows).toEqual(
      expect.arrayContaining([
        { projectionKind: "kanban_column", state: "applied" },
        { projectionKind: "phase_marker", state: "applied" },
      ]),
    );
    expect(
      persistedOldRows.filter((row) => row.state === "applied").length +
        newRows.length,
    ).toBe(50);
  });

  it("retries a real HTTP projection reconcile after external insertion between discovery and validation", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    const base = await insertPendingProjection({
      fullTaskId,
      phaseId: "v34-external-insert-base",
      childTaskId,
      ledgerVersion: 950,
    });
    let late: { id: string } | undefined;
    const injector = injectExternalWritesBeforeTransactions(1, async () => {
      late = await insertPendingProjection({
        fullTaskId,
        phaseId: "v34-external-insert-late",
        childTaskId,
        ledgerVersion: 951,
      });
    });
    try {
      const response = await fixture.app.request(
        `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
          },
          body: JSON.stringify({ resetFailed: false, excludeReset: [] }),
        },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        displayPending: false,
        eligible: 0,
        drifted: 0,
        applied: 2,
        claimed: 2,
        failed: 0,
      });
      expect(injector.transactionCalls()).toBe(2);
    } finally {
      injector.spy.mockRestore();
    }
    expect(late).toBeDefined();
    const persisted = await db
      .select({
        id: schema.executionPhaseProjectionTable.id,
        state: schema.executionPhaseProjectionTable.state,
        attempts: schema.executionPhaseProjectionTable.attempts,
      })
      .from(schema.executionPhaseProjectionTable)
      .where(
        inArray(schema.executionPhaseProjectionTable.id, [
          base.id,
          late?.id ?? "",
        ]),
      );
    expect(persisted).toHaveLength(2);
    expect(
      persisted.every((row) => row.state === "applied" && row.attempts === 1),
    ).toBe(true);
  });

  it("retries after a discovered projection is externally deleted before validation", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    const base = await insertPendingProjection({
      fullTaskId,
      phaseId: "v34-external-delete-base",
      childTaskId,
      ledgerVersion: 960,
    });
    const injector = injectExternalWritesBeforeTransactions(1, async () => {
      await db
        .delete(schema.executionPhaseProjectionTable)
        .where(eq(schema.executionPhaseProjectionTable.id, base.id));
    });
    try {
      const response = await fixture.app.request(
        `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
          },
          body: JSON.stringify({ resetFailed: false, excludeReset: [] }),
        },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        displayPending: false,
        eligible: 0,
        drifted: 0,
        applied: 0,
        claimed: 0,
        failed: 0,
      });
      expect(injector.transactionCalls()).toBe(2);
    } finally {
      injector.spy.mockRestore();
    }
    const [deleted] = await db
      .select({ id: schema.executionPhaseProjectionTable.id })
      .from(schema.executionPhaseProjectionTable)
      .where(eq(schema.executionPhaseProjectionTable.id, base.id));
    expect(deleted).toBeUndefined();
  });

  it("retries a real HTTP projection reconcile after same-key external replacement", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    const original = await insertPendingProjection({
      id: "v34-external-replacement-original",
      fullTaskId,
      phaseId: "v34-external-replacement",
      childTaskId,
      ledgerVersion: 965,
    });
    let replacement: { id: string } | undefined;
    const injector = injectExternalWritesBeforeTransactions(1, async () => {
      await db
        .delete(schema.executionPhaseProjectionTable)
        .where(eq(schema.executionPhaseProjectionTable.id, original.id));
      replacement = await insertPendingProjection({
        id: "v34-external-replacement-new",
        fullTaskId,
        phaseId: "v34-external-replacement",
        childTaskId,
        ledgerVersion: 965,
      });
    });
    try {
      const response = await fixture.app.request(
        `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
          },
          body: JSON.stringify({ resetFailed: false, excludeReset: [] }),
        },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        displayPending: false,
        eligible: 0,
        drifted: 0,
        applied: 1,
        claimed: 1,
        failed: 0,
      });
      expect(injector.transactionCalls()).toBe(2);
    } finally {
      injector.spy.mockRestore();
    }
    expect(replacement).toBeDefined();
    const [oldRow] = await db
      .select({ id: schema.executionPhaseProjectionTable.id })
      .from(schema.executionPhaseProjectionTable)
      .where(eq(schema.executionPhaseProjectionTable.id, original.id));
    const [newRow] = await db
      .select({
        state: schema.executionPhaseProjectionTable.state,
        attempts: schema.executionPhaseProjectionTable.attempts,
      })
      .from(schema.executionPhaseProjectionTable)
      .where(
        eq(schema.executionPhaseProjectionTable.id, replacement?.id ?? ""),
      );
    expect(oldRow).toBeUndefined();
    expect(newRow).toEqual({ state: "applied", attempts: 1 });
  });

  it("stops after three external discovery drifts without incrementing attempts", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    const base = await insertPendingProjection({
      fullTaskId,
      phaseId: "v34-exhaustion-base",
      childTaskId,
      ledgerVersion: 970,
    });
    const injector = injectExternalWritesBeforeTransactions(
      3,
      async (attempt) => {
        await insertPendingProjection({
          fullTaskId,
          phaseId: `v34-exhaustion-${attempt}`,
          childTaskId,
          ledgerVersion: 971 + attempt,
        });
      },
    );
    try {
      const response = await fixture.app.request(
        `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
          },
          body: JSON.stringify({ resetFailed: false, excludeReset: [] }),
        },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        displayPending: true,
        eligible: 4,
        drifted: 1,
        applied: 0,
        claimed: 0,
        failed: 0,
        rows: [],
      });
      expect(injector.transactionCalls()).toBe(3);
    } finally {
      injector.spy.mockRestore();
    }
    const rows = await db
      .select({
        id: schema.executionPhaseProjectionTable.id,
        state: schema.executionPhaseProjectionTable.state,
        attempts: schema.executionPhaseProjectionTable.attempts,
      })
      .from(schema.executionPhaseProjectionTable)
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    const pendingRaceRows = rows.filter((row) => row.state === "pending");
    expect(pendingRaceRows).toHaveLength(4);
    expect(pendingRaceRows.map((row) => row.id)).toContain(base.id);
    expect(pendingRaceRows.every((row) => row.attempts === 0)).toBe(true);
  });

  it("re-ranks a tie-version batch after an external insert splits the boundary", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    await db.insert(schema.executionPhaseProjectionTable).values(
      Array.from({ length: 49 }, (_, index) => {
        const id = `v34-rank-a-before-${String(index).padStart(3, "0")}`;
        return {
          id,
          fullTaskId,
          phaseId: id,
          projectionKind: "kanban_column",
          ledgerVersion: 980,
          childTaskId,
          desiredColumnSlug: "to-do",
          markerPayload: {},
          markerHash: id,
        };
      }),
    );
    const newA = await insertPendingProjection({
      id: "v34-rank-m-new-a",
      fullTaskId,
      phaseId: "v34-rank-m-new-a",
      childTaskId,
      ledgerVersion: 980,
    });
    const newC = await insertPendingProjection({
      id: "v34-rank-m-new-c",
      fullTaskId,
      phaseId: "v34-rank-m-new-c",
      childTaskId,
      ledgerVersion: 980,
    });
    let interleaved: { id: string } | undefined;
    const injector = injectExternalWritesBeforeTransactions(1, async () => {
      interleaved = await insertPendingProjection({
        id: "v34-rank-m-new-b",
        fullTaskId,
        phaseId: "v34-rank-m-new-b",
        childTaskId,
        ledgerVersion: 980,
      });
    });
    try {
      const response = await fixture.app.request(
        `/api/execution/task/${fullTaskId}/phase-projections/reconcile`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            Authorization: "Bearer parent-token",
          },
          body: JSON.stringify({ resetFailed: false, excludeReset: [] }),
        },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        eligible: 2,
        applied: 50,
        claimed: 50,
        failed: 0,
      });
      expect(injector.transactionCalls()).toBe(2);
    } finally {
      injector.spy.mockRestore();
    }
    expect(interleaved).toBeDefined();
    const ranked = await db
      .select({
        id: schema.executionPhaseProjectionTable.id,
        state: schema.executionPhaseProjectionTable.state,
      })
      .from(schema.executionPhaseProjectionTable)
      .where(
        inArray(schema.executionPhaseProjectionTable.id, [
          newA.id,
          newC.id,
          interleaved?.id ?? "",
        ]),
      );
    const stateById = new Map(ranked.map((row) => [row.id, row.state]));
    expect(stateById.get(newA.id)).toBe("applied");
    expect(stateById.get(interleaved.id)).toBe("pending");
    expect(stateById.get(newC.id)).toBe("pending");
  });

  it("counts one projection replacement as one discovery drift", async () => {
    const fixture = await buildFullRunFixture();
    const discovery = await discoverPhaseProjectionSet(
      fixture.receipt.fullTaskId,
      true,
    );
    const original = discovery.projectionRows.find(
      (row) => row.projectionKind === "kanban_column",
    );
    if (!original) throw new Error("pending projection fixture missing");
    await db
      .delete(schema.executionPhaseProjectionTable)
      .where(eq(schema.executionPhaseProjectionTable.id, original.id));
    await db.insert(schema.executionPhaseProjectionTable).values({
      fullTaskId: original.fullTaskId,
      phaseId: original.phaseId,
      projectionKind: original.projectionKind,
      ledgerVersion: original.ledgerVersion,
      childTaskId: original.childTaskId,
      desiredColumnSlug: original.desiredColumnSlug,
      markerPayload: original.markerPayload,
      markerHash: original.markerHash,
    });

    const preparation = await db.transaction((tx) =>
      lockProjectionProjectsAndTasks(tx, discovery),
    );
    expect(preparation.drifted).toBe(1);
  });

  it("counts a projection replacement plus child change as two discovery drifts", async () => {
    const fixture = await buildFullRunFixture();
    const discovery = await discoverPhaseProjectionSet(
      fixture.receipt.fullTaskId,
      true,
    );
    const original = discovery.projectionRows.find(
      (row) => row.projectionKind === "kanban_column",
    );
    if (!original) throw new Error("pending projection fixture missing");
    await db
      .delete(schema.executionPhaseProjectionTable)
      .where(eq(schema.executionPhaseProjectionTable.id, original.id));
    await db.insert(schema.executionPhaseProjectionTable).values({
      fullTaskId: original.fullTaskId,
      phaseId: original.phaseId,
      projectionKind: original.projectionKind,
      ledgerVersion: original.ledgerVersion,
      childTaskId: original.childTaskId,
      desiredColumnSlug: original.desiredColumnSlug,
      markerPayload: original.markerPayload,
      markerHash: original.markerHash,
    });
    const child = discovery.taskRows.find(
      (row) => row.id === original.childTaskId,
    );
    if (!child) throw new Error("projection child fixture missing");
    await db
      .update(schema.taskTable)
      .set({
        position: (child.position ?? 0) + 1,
        contentRevision: child.contentRevision + 1,
      })
      .where(eq(schema.taskTable.id, child.id));

    const preparation = await db.transaction((tx) =>
      lockProjectionProjectsAndTasks(tx, discovery),
    );
    expect(preparation.drifted).toBe(2);
  });

  it("counts a newly mapped child plus its two projection rows as four drifts", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const discovery = await discoverPhaseProjectionSet(fullTaskId, true);
    const sourceMapping = discovery.mappingRows[0];
    if (!sourceMapping) throw new Error("phase mapping fixture missing");
    const [child] = await db
      .insert(schema.taskTable)
      .values({
        projectId: fixture.project.id,
        title: "P4 child",
        status: "to-do",
        columnId: fixture.columns.todo.id,
        priority: "medium",
        number: 999,
        position: 99,
      })
      .returning();
    if (!child) throw new Error("P4 child fixture missing");
    await db.insert(schema.executionPhaseCardTable).values({
      projectId: sourceMapping.projectId,
      fullTaskId,
      childTaskId: child.id,
      phaseId: "P4",
      parserTaskId: "T4",
      ordinal: 4,
      required: true,
      graphId: sourceMapping.graphId,
      specSha256: sourceMapping.specSha256,
      sourcePhaseMapSha256: sourceMapping.sourcePhaseMapSha256,
      graphMapSha256: sourceMapping.graphMapSha256,
      planHash: sourceMapping.planHash,
      changeSetId: sourceMapping.changeSetId,
    });
    await db.insert(schema.executionPhaseProjectionTable).values([
      {
        fullTaskId,
        phaseId: "P4",
        projectionKind: "kanban_column",
        ledgerVersion: 4,
        childTaskId: child.id,
        desiredColumnSlug: "to-do",
        markerPayload: {},
        markerHash: "p4-kanban",
      },
      {
        fullTaskId,
        phaseId: "P4",
        projectionKind: "phase_marker",
        ledgerVersion: 4,
        childTaskId: child.id,
        desiredColumnSlug: null,
        markerPayload: { marker: "⭕", title: "Phase 4" },
        markerHash: "p4-marker",
      },
    ]);

    const preparation = await db.transaction((tx) =>
      lockProjectionProjectsAndTasks(tx, discovery),
    );
    expect(preparation.drifted).toBe(4);
  });

  it("detects marker payload drift even when markerHash is unchanged", async () => {
    const fixture = await buildFullRunFixture();
    const discovery = await discoverPhaseProjectionSet(
      fixture.receipt.fullTaskId,
      true,
    );
    const marker = discovery.projectionRows.find(
      (row) => row.projectionKind === "phase_marker",
    );
    if (!marker) throw new Error("marker projection fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({
        markerPayload: { ...marker.markerPayload, title: "Changed payload" },
      })
      .where(eq(schema.executionPhaseProjectionTable.id, marker.id));

    const preparation = await db.transaction((tx) =>
      lockProjectionProjectsAndTasks(tx, discovery),
    );
    expect(preparation.drifted).toBe(1);
  });

  it("preserves projection error code when the post-rollback snapshot query fails", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    await completeFullRunAndReportInReview(fixture, "v34-null-snapshot");
    const childTaskId = fixture.receipt.phaseCards[0]?.childTaskId;
    if (!childTaskId) throw new Error("phase child fixture missing");
    await db
      .update(schema.executionPhaseProjectionTable)
      .set({ state: "applied", appliedAt: new Date() })
      .where(eq(schema.executionPhaseProjectionTable.fullTaskId, fullTaskId));
    await db.insert(schema.executionPhaseProjectionTable).values({
      fullTaskId,
      phaseId: "v34-terminal-with-query-failure",
      projectionKind: "kanban_column",
      ledgerVersion: 9999,
      childTaskId,
      desiredColumnSlug: "to-do",
      markerPayload: {},
      markerHash: "v34-terminal-with-query-failure",
      state: "failed",
      attempts: 5,
      lastError: "fixture terminal failure",
    });
    const database = getDatabase();
    const realSelect = database.select.bind(database) as (
      ...args: unknown[]
    ) => unknown;
    vi.spyOn(database, "select").mockImplementation(((fields?: unknown) => {
      if (
        fields &&
        typeof fields === "object" &&
        Object.hasOwn(fields, "count")
      ) {
        throw new Error(
          "injected post-rollback projection snapshot query failure",
        );
      }
      return realSelect(fields);
    }) as typeof database.select);

    const response = await fixture.app.request(
      `/api/execution/task/${fullTaskId}/runs/${fixture.run.id}/review`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer parent-token",
          "Idempotency-Key": "v34-null-snapshot-review",
        },
        body: JSON.stringify({
          decision: "approve",
          action: "merge",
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
            prState: "merged",
            mergeCommitSha: sha40("c9"),
          },
        }),
      },
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      code: "projection_terminal_failed",
      message: expect.any(String),
      snapshot: { eligible: null, terminalFailed: null },
    });
  });

  it("barriers a phase-progress idempotency reservation against full-task deletion", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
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
      const phaseProgress = postPhaseProgress(
        fixture,
        { phaseId: "P1", action: "begin" },
        `phase-delete-barrier-${randomUUID()}`,
      );
      pending.push(phaseProgress);
      await waitForProjectLockWaiters(blockerPid, 1);
      const deleteTask = fixture.app.request(`/api/task/${fullTaskId}`, {
        method: "DELETE",
        headers: { Authorization: "Bearer parent-token" },
      });
      pending.push(deleteTask);
      await waitForProjectLockWaiters(blockerPid, 2);
      releaseProject.resolve(undefined);
      const [progressResponse, deleteResponse] = await Promise.all(pending);
      expect(progressResponse.status).toBe(200);
      expect(deleteResponse.status).toBe(409);
    } finally {
      releaseProject.resolve(undefined);
      await blocker;
      await Promise.allSettled(pending);
    }

    const [ledger] = await db
      .select({ state: schema.executionPhaseProgressTable.state })
      .from(schema.executionPhaseProgressTable)
      .where(
        and(
          eq(schema.executionPhaseProgressTable.fullTaskId, fullTaskId),
          eq(schema.executionPhaseProgressTable.phaseId, "P1"),
        ),
      );
    expect(ledger?.state).toBe("in_progress");
    const [task] = await db
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, fullTaskId));
    expect(task?.id).toBe(fullTaskId);
  });

  it("serializes concurrent phase-progress same-key replay and blocks a body mismatch", async () => {
    const fixture = await buildFullRunFixture();
    const fullTaskId = fixture.receipt.fullTaskId;
    const [before] = await db
      .select({
        ledgerVersion: schema.executionPhaseProgressTable.ledgerVersion,
      })
      .from(schema.executionPhaseProgressTable)
      .where(
        and(
          eq(schema.executionPhaseProgressTable.fullTaskId, fullTaskId),
          eq(schema.executionPhaseProgressTable.phaseId, "P1"),
        ),
      );
    if (!before) throw new Error("phase ledger fixture missing");

    const key = `phase-begin-concurrent-v34-${randomUUID()}`;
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
    let sameResponses: [Response, Response] | null = null;
    try {
      const responses = Promise.all([
        postPhaseProgress(fixture, { phaseId: "P1", action: "begin" }, key),
        postPhaseProgress(fixture, { phaseId: "P1", action: "begin" }, key),
      ]);
      await waitForProjectLockWaiters(blockerPid, 2);
      releaseProject.resolve(undefined);
      sameResponses = await responses;
    } finally {
      releaseProject.resolve(undefined);
      await blocker;
    }
    if (!sameResponses)
      throw new Error("phase-progress barrier did not settle");
    const [first, second] = sameResponses;
    expect([first.status, second.status]).toEqual([200, 200]);
    expect(await first.json()).toEqual(await second.json());

    const [afterReplay] = await db
      .select({
        state: schema.executionPhaseProgressTable.state,
        ledgerVersion: schema.executionPhaseProgressTable.ledgerVersion,
      })
      .from(schema.executionPhaseProgressTable)
      .where(
        and(
          eq(schema.executionPhaseProgressTable.fullTaskId, fullTaskId),
          eq(schema.executionPhaseProgressTable.phaseId, "P1"),
        ),
      );
    expect(afterReplay).toEqual({
      state: "in_progress",
      ledgerVersion: before.ledgerVersion + 1,
    });

    const mismatchedBody = await postPhaseProgress(
      fixture,
      {
        phaseId: "P1",
        action: "block",
        failureKind: "malformed_phase_map",
        reason: "different body under the same key",
      },
      key,
    );
    expect(mismatchedBody.status).toBe(409);
    const [afterMismatch] = await db
      .select({
        state: schema.executionPhaseProgressTable.state,
        ledgerVersion: schema.executionPhaseProgressTable.ledgerVersion,
      })
      .from(schema.executionPhaseProgressTable)
      .where(
        and(
          eq(schema.executionPhaseProgressTable.fullTaskId, fullTaskId),
          eq(schema.executionPhaseProgressTable.phaseId, "P1"),
        ),
      );
    expect(afterMismatch).toEqual(afterReplay);
  });
});
