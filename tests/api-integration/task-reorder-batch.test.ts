import { and, eq, inArray, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import db, { getDatabasePool, schema } from "../../apps/api/src/database";
import * as apiEvents from "../../apps/api/src/events";
import { createApp } from "../../apps/api/src/index";
import { lockProjectTaskLanes } from "../../apps/api/src/task/lock-project-task-lanes";
import {
  mockAuthenticatedSession,
  mockAuthenticatedSessions,
} from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

type TaskRow = typeof schema.taskTable.$inferSelect;
type LaneSnapshot = {
  slug: string;
  isFinal: boolean;
  cards: Array<{
    id: string;
    position: number | null;
    expectedContentRevision: number;
  }>;
};
type ReorderDelta = {
  id: string;
  status: string;
  position: number;
  expectedContentRevision: number;
  expectedSourceStatus: string;
};

type Fixture = {
  app: ReturnType<typeof createApp>["app"];
  member: Awaited<ReturnType<typeof createWorkspaceMember>>;
  project: typeof schema.projectTable.$inferSelect;
  columns: Awaited<ReturnType<typeof createProjectFixture>>["columns"];
};

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function transactionBackendPid(
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
) {
  const result = await tx.execute(sql`select pg_backend_pid()::int as pid`);
  const rows = (result as { rows?: Array<{ pid: number }> }).rows ?? [];
  if (!rows[0]) throw new Error("Could not read transaction PID");
  return Number(rows[0].pid);
}

async function waitForDirectLockWaiters(blockerPid: number, expected: number) {
  const pool = getDatabasePool();
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const result = await pool.query<{ direct: number }>(
      `SELECT count(*)::int AS direct
       FROM pg_stat_activity AS waiter
       WHERE waiter.wait_event_type = 'Lock'
         AND waiter.pid <> $1::int
         AND $1::int = ANY(pg_blocking_pids(waiter.pid))`,
      [blockerPid],
    );
    if (Number(result.rows[0]?.direct ?? 0) >= expected) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Postgres did not report ${expected} lock waiters`);
}

let nextTaskNumber = 1;

async function createFixture(): Promise<Fixture> {
  const member = await createWorkspaceMember({ role: "admin" });
  const { project, columns } = await createProjectFixture({
    workspaceId: member.workspace.id,
  });
  mockAuthenticatedSession(member.user);
  const { app } = createApp();
  return { app, member, project, columns };
}

async function insertTask(
  projectId: string,
  columnId: string | null,
  title: string,
  position: number | null,
  status = "to-do",
) {
  const [task] = await db
    .insert(schema.taskTable)
    .values({
      projectId,
      title,
      number: nextTaskNumber++,
      status,
      columnId,
      priority: "no-priority",
      position,
    })
    .returning();
  if (!task) throw new Error(`Failed to create task ${title}`);
  return task;
}

async function insertTaskBatch(
  projectId: string,
  columnId: string,
  status: string,
  count: number,
  positionOffset = 0,
) {
  const inserted: TaskRow[] = [];
  const chunkSize = 500;
  for (let offset = 0; offset < count; offset += chunkSize) {
    const size = Math.min(chunkSize, count - offset);
    const rows = Array.from({ length: size }, (_, index) => {
      const position = positionOffset + offset + index;
      return {
        projectId,
        title: `Batch task ${nextTaskNumber}`,
        number: nextTaskNumber++,
        status,
        columnId,
        priority: "no-priority",
        position,
      };
    });
    inserted.push(
      ...(await db.insert(schema.taskTable).values(rows).returning()),
    );
  }
  return inserted;
}

async function loadTask(taskId: string) {
  const [task] = await db
    .select()
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, taskId))
    .limit(1);
  if (!task) throw new Error(`Task ${taskId} missing`);
  return task;
}

async function captureSnapshot(
  projectId: string,
  slugs: string[],
): Promise<LaneSnapshot[]> {
  const columns = await db
    .select({
      slug: schema.columnTable.slug,
      isFinal: schema.columnTable.isFinal,
    })
    .from(schema.columnTable)
    .where(
      and(
        eq(schema.columnTable.projectId, projectId),
        inArray(schema.columnTable.slug, slugs),
      ),
    );
  const columnBySlug = new Map(columns.map((column) => [column.slug, column]));
  const tasks = await db
    .select({
      id: schema.taskTable.id,
      status: schema.taskTable.status,
      position: schema.taskTable.position,
      contentRevision: schema.taskTable.contentRevision,
    })
    .from(schema.taskTable)
    .where(
      and(
        eq(schema.taskTable.projectId, projectId),
        inArray(schema.taskTable.status, slugs),
      ),
    );

  return slugs.map((slug) => ({
    slug,
    isFinal: columnBySlug.get(slug)?.isFinal ?? false,
    cards: tasks
      .filter((task) => task.status === slug)
      .map((task) => ({
        id: task.id,
        position: task.position,
        expectedContentRevision: task.contentRevision,
      })),
  }));
}

function delta(
  task: Pick<TaskRow, "id" | "status" | "position" | "contentRevision">,
  status = task.status,
  position = task.position ?? 0,
): ReorderDelta {
  return {
    id: task.id,
    status,
    position,
    expectedContentRevision: task.contentRevision,
    expectedSourceStatus: task.status,
  };
}

function postReorder(fixture: Fixture, snapshot: unknown, tasks: unknown) {
  return fixture.app.request(`/api/task/reorder/${fixture.project.id}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ snapshot, tasks }),
  });
}

async function createClaimContext() {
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
    installationId: 1,
    isActive: true,
  });
  const worker = await createWorkspaceMember({ role: "admin" });
  await db
    .update(schema.userTable)
    .set({ role: "admin" })
    .where(eq(schema.userTable.id, worker.user.id));
  await db.insert(schema.workspaceUserTable).values({
    workspaceId: member.workspace.id,
    userId: worker.user.id,
    role: "admin",
    joinedAt: new Date(),
  });
  mockAuthenticatedSessions(member.user, {
    "reorder-claim-worker": worker.user,
  });
  const { app } = createApp();

  const agentResponse = await app.request(
    `/api/execution/project/${project.id}/agents`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        Authorization: "Bearer reorder-claim-worker",
      },
      body: JSON.stringify({ runtimeId: "pi-laptop", hostId: "pi-laptop" }),
    },
  );
  if (agentResponse.status !== 201) {
    throw new Error(
      `Failed to create claim principal: ${agentResponse.status}`,
    );
  }
  const agent = (await agentResponse.json()) as { id: string };

  const manifestResponse = await app.request(
    `/api/execution/project/${project.id}/manifest`,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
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
      `Failed to create claim manifest: ${manifestResponse.status}`,
    );
  }

  return {
    app,
    member,
    project,
    columns,
    agentId: agent.id,
    workerAuthorization: "Bearer reorder-claim-worker",
  };
}

async function claimTask(
  fixture: Awaited<ReturnType<typeof createClaimContext>>,
  taskId: string,
  key: string,
) {
  return fixture.app.request(`/api/execution/task/${taskId}/runs/claim`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      Authorization: fixture.workerAuthorization,
      "Idempotency-Key": key,
    },
    body: JSON.stringify({
      agentPrincipalId: fixture.agentId,
      scope: ["apps/api/src"],
    }),
  });
}

async function seedDoneRun(taskId: string) {
  await db.insert(schema.taskRunTable).values({
    taskId,
    manifestVersion: 1,
    protocolVersion: 1,
    repositoryOwner: "owner",
    repositoryName: "repository",
    baseBranch: "main",
    hostId: "test-host",
    branchName: `test/done/${taskId}`,
    scope: [],
    state: "done",
    requestKey: `reorder-done-run-${taskId}`,
    requestHash: "c".repeat(64),
    leaseTokenHash: "d".repeat(64),
    leaseExpiresAt: new Date(Date.now() + 60_000),
    leaseActive: false,
  });
}

async function seedActiveRun(taskId: string) {
  await db.insert(schema.taskRunTable).values({
    taskId,
    manifestVersion: 1,
    protocolVersion: 1,
    repositoryOwner: "owner",
    repositoryName: "repository",
    baseBranch: "main",
    hostId: "test-host",
    branchName: `test/${taskId}`,
    scope: [],
    state: "in_progress",
    requestKey: `reorder-active-run-${taskId}`,
    requestHash: "a".repeat(64),
    leaseTokenHash: "b".repeat(64),
    leaseExpiresAt: new Date(Date.now() + 60_000),
    leaseActive: true,
  });
}

beforeEach(async () => {
  nextTaskNumber = 1;
  await resetTestDatabase();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("API integration: batch task reorder v34", () => {
  it("applies v34 snapshot + delta payload and bumps revisions only for deltas", async () => {
    const fixture = await createFixture();
    const first = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "First",
      0,
    );
    const second = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Second",
      1,
    );
    const third = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Third",
      2,
    );
    const snapshot = await captureSnapshot(fixture.project.id, [
      "to-do",
      "in-progress",
    ]);

    const response = await postReorder(fixture, snapshot, [
      delta(first, "in-progress", 0),
      delta(second, "to-do", 0),
      delta(third, "to-do", 1),
    ]);

    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      updated: Array<{
        id: string;
        status: string;
        position: number;
        contentRevision: number;
      }>;
    };
    expect(payload.updated).toHaveLength(3);
    expect(payload.updated).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: first.id,
          status: "in-progress",
          position: 0,
        }),
        expect.objectContaining({
          id: second.id,
          status: "to-do",
          position: 0,
        }),
        expect.objectContaining({ id: third.id, status: "to-do", position: 1 }),
      ]),
    );
    expect((await loadTask(first.id)).contentRevision).toBe(
      first.contentRevision + 1,
    );
    expect((await loadTask(second.id)).contentRevision).toBe(
      second.contentRevision + 1,
    );
    expect((await loadTask(third.id)).contentRevision).toBe(
      third.contentRevision + 1,
    );
  });

  it("rejects a project-foreign delta with 409 and writes no local rows", async () => {
    const fixture = await createFixture();
    const local = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Local",
      0,
    );
    const { project: otherProject, columns: otherColumns } =
      await createProjectFixture({
        workspaceId: fixture.member.workspace.id,
      });
    const foreign = await insertTask(
      otherProject.id,
      otherColumns.todo.id,
      "Foreign",
      0,
    );
    const snapshot = await captureSnapshot(fixture.project.id, ["to-do"]);

    const response = await postReorder(fixture, snapshot, [
      delta(local, "to-do", 1),
      delta(foreign, "to-do", 5),
    ]);

    expect(response.status).toBe(409);
    expect((await loadTask(local.id)).position).toBe(local.position);
    expect((await loadTask(local.id)).contentRevision).toBe(
      local.contentRevision,
    );
  });

  it("rejects a project move that happened after snapshot capture", async () => {
    const fixture = await createFixture();
    const task = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Moved",
      0,
    );
    const snapshot = await captureSnapshot(fixture.project.id, ["to-do"]);
    const { project: otherProject, columns: otherColumns } =
      await createProjectFixture({
        workspaceId: fixture.member.workspace.id,
      });
    await db
      .update(schema.taskTable)
      .set({ projectId: otherProject.id, columnId: otherColumns.todo.id })
      .where(eq(schema.taskTable.id, task.id));

    const response = await postReorder(fixture, snapshot, [
      delta(task, "to-do", 1),
    ]);
    expect(response.status).toBe(409);
    expect((await loadTask(task.id)).projectId).toBe(otherProject.id);
  });

  it("rolls back earlier deltas when a later final-lane gate fails", async () => {
    const fixture = await createFixture();
    const first = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "First",
      0,
    );
    const blocked = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Blocked",
      1,
    );
    await seedActiveRun(blocked.id);
    const snapshot = await captureSnapshot(fixture.project.id, [
      "to-do",
      "in-progress",
      "done",
    ]);

    const response = await postReorder(fixture, snapshot, [
      delta(first, "in-progress", 0),
      delta(blocked, "done", 0),
    ]);

    expect(response.status).toBe(409);
    const storedFirst = await loadTask(first.id);
    const storedBlocked = await loadTask(blocked.id);
    expect(storedFirst).toMatchObject({
      status: "to-do",
      position: 0,
      contentRevision: first.contentRevision,
    });
    expect(storedBlocked).toMatchObject({
      status: "to-do",
      position: 1,
      contentRevision: blocked.contentRevision,
    });
  });

  it("serializes concurrent requests from the same lane snapshot to one 200 and one 409", async () => {
    const fixture = await createFixture();
    const first = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "First",
      0,
    );
    const second = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Second",
      1,
    );
    const snapshot = await captureSnapshot(fixture.project.id, ["to-do"]);
    const blockerReady = deferred<number>();
    const releaseProject = deferred<void>();
    const blocker = db.transaction(async (tx) => {
      await lockProjectTaskLanes(tx, [fixture.project.id]);
      blockerReady.resolve(await transactionBackendPid(tx));
      await releaseProject.promise;
    });
    let requests: Promise<Response>[] = [];
    try {
      const blockerPid = await blockerReady.promise;
      requests = [postReorder(fixture, snapshot, [delta(first, "to-do", 10)])];
      await waitForDirectLockWaiters(blockerPid, 1);
      requests.push(
        postReorder(fixture, snapshot, [delta(second, "to-do", 11)]),
      );
      await waitForDirectLockWaiters(blockerPid, 2);
      releaseProject.resolve();
      await blocker;

      const responses = await Promise.all(requests);
      expect(responses.map((response) => response.status).sort()).toEqual([
        200, 409,
      ]);
      const [storedFirst, storedSecond] = await Promise.all([
        loadTask(first.id),
        loadTask(second.id),
      ]);
      expect(storedFirst).toMatchObject(
        responses[0]?.status === 200
          ? { position: 10, contentRevision: first.contentRevision + 1 }
          : {
              position: first.position,
              contentRevision: first.contentRevision,
            },
      );
      expect(storedSecond).toMatchObject(
        responses[1]?.status === 200
          ? { position: 11, contentRevision: second.contentRevision + 1 }
          : {
              position: second.position,
              contentRevision: second.contentRevision,
            },
      );
    } finally {
      releaseProject.resolve();
      await blocker;
      await Promise.all(requests.map((request) => request.catch(() => {})));
    }
  });

  it("allows concurrent reorders in fully independent lanes", async () => {
    const fixture = await createFixture();
    const todo = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Todo",
      0,
    );
    const doing = await insertTask(
      fixture.project.id,
      fixture.columns.inProgress.id,
      "Doing",
      0,
      "in-progress",
    );
    const [todoSnapshot, doingSnapshot] = await Promise.all([
      captureSnapshot(fixture.project.id, ["to-do"]),
      captureSnapshot(fixture.project.id, ["in-progress"]),
    ]);
    const blockerReady = deferred<number>();
    const releaseProject = deferred<void>();
    const blocker = db.transaction(async (tx) => {
      await lockProjectTaskLanes(tx, [fixture.project.id]);
      blockerReady.resolve(await transactionBackendPid(tx));
      await releaseProject.promise;
    });
    let requests: Promise<Response>[] = [];
    try {
      const blockerPid = await blockerReady.promise;
      requests = [
        postReorder(fixture, todoSnapshot, [delta(todo, "to-do", 5)]),
      ];
      await waitForDirectLockWaiters(blockerPid, 1);
      requests.push(
        postReorder(fixture, doingSnapshot, [delta(doing, "in-progress", 6)]),
      );
      await waitForDirectLockWaiters(blockerPid, 2);
      releaseProject.resolve();
      await blocker;

      const responses = await Promise.all(requests);
      expect(responses.map((response) => response.status)).toEqual([200, 200]);
      const [storedTodo, storedDoing] = await Promise.all([
        loadTask(todo.id),
        loadTask(doing.id),
      ]);
      expect(storedTodo).toMatchObject({
        position: 5,
        contentRevision: todo.contentRevision + 1,
      });
      expect(storedDoing).toMatchObject({
        position: 6,
        contentRevision: doing.contentRevision + 1,
      });
    } finally {
      releaseProject.resolve();
      await blocker;
      await Promise.all(requests.map((request) => request.catch(() => {})));
    }
  });

  it.each(["add", "delete", "move"] as const)(
    "rejects lane membership %s after snapshot capture",
    async (change) => {
      const fixture = await createFixture();
      const first = await insertTask(
        fixture.project.id,
        fixture.columns.todo.id,
        "First",
        0,
      );
      const second = await insertTask(
        fixture.project.id,
        fixture.columns.todo.id,
        "Second",
        1,
      );
      const snapshot = await captureSnapshot(fixture.project.id, [
        "to-do",
        "in-progress",
      ]);

      if (change === "add") {
        await insertTask(
          fixture.project.id,
          fixture.columns.todo.id,
          "Late card",
          2,
        );
      } else if (change === "delete") {
        await db
          .delete(schema.taskTable)
          .where(eq(schema.taskTable.id, second.id));
      } else {
        await db
          .update(schema.taskTable)
          .set({
            status: "in-progress",
            columnId: fixture.columns.inProgress.id,
          })
          .where(eq(schema.taskTable.id, second.id));
      }

      const response = await postReorder(fixture, snapshot, [
        delta(first, "to-do", 7),
      ]);
      expect(response.status).toBe(409);
      expect((await loadTask(first.id)).position).toBe(first.position);
    },
  );

  it("rejects a delta task deleted after the snapshot", async () => {
    const fixture = await createFixture();
    const task = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Deleted",
      0,
    );
    const snapshot = await captureSnapshot(fixture.project.id, ["to-do"]);
    await db.delete(schema.taskTable).where(eq(schema.taskTable.id, task.id));

    const response = await postReorder(fixture, snapshot, [
      delta(task, "to-do", 1),
    ]);
    expect(response.status).toBe(409);
  });

  it("rejects a snapshot whose column was deleted", async () => {
    const fixture = await createFixture();
    const task = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Todo",
      0,
    );
    const snapshot = await captureSnapshot(fixture.project.id, [
      "to-do",
      "done",
    ]);
    await db
      .delete(schema.columnTable)
      .where(eq(schema.columnTable.id, fixture.columns.done.id));

    const response = await postReorder(fixture, snapshot, [
      delta(task, "to-do", 1),
    ]);
    expect(response.status).toBe(409);
  });

  it("rejects actual and expected virtual lane states with 409", async () => {
    const fixture = await createFixture();
    const task = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Virtual",
      0,
    );
    const snapshot = await captureSnapshot(fixture.project.id, ["to-do"]);
    await db
      .update(schema.taskTable)
      .set({ status: "archived", columnId: null })
      .where(eq(schema.taskTable.id, task.id));

    const actualVirtual = await postReorder(fixture, snapshot, [
      delta(task, "to-do", 2),
    ]);
    expect(actualVirtual.status).toBe(409);

    const expectedVirtual = await postReorder(
      fixture,
      [
        ...snapshot,
        {
          slug: "archived",
          isFinal: false,
          cards: [
            {
              id: task.id,
              position: 0,
              expectedContentRevision: task.contentRevision,
            },
          ],
        },
      ],
      [{ ...delta(task, "to-do", 2), expectedSourceStatus: "archived" }],
    );
    expect(expectedVirtual.status).toBe(409);
  });

  it("rejects revision drift on a snapshot card not present in the delta", async () => {
    const fixture = await createFixture();
    const first = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "First",
      0,
    );
    const bystander = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Bystander",
      1,
    );
    const snapshot = await captureSnapshot(fixture.project.id, ["to-do"]);
    await db
      .update(schema.taskTable)
      .set({
        title: "Edited elsewhere",
        contentRevision: bystander.contentRevision + 1,
      })
      .where(eq(schema.taskTable.id, bystander.id));

    const response = await postReorder(fixture, snapshot, [
      delta(first, "to-do", 4),
    ]);
    expect(response.status).toBe(409);
  });

  it("rejects isFinal drift after snapshot capture", async () => {
    const fixture = await createFixture();
    const task = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Todo",
      0,
    );
    const snapshot = await captureSnapshot(fixture.project.id, [
      "to-do",
      "done",
    ]);
    await db
      .update(schema.columnTable)
      .set({ isFinal: false })
      .where(eq(schema.columnTable.id, fixture.columns.done.id));

    const response = await postReorder(fixture, snapshot, [
      delta(task, "to-do", 1),
    ]);
    expect(response.status).toBe(409);
  });

  it("rejects duplicate deltas and incomplete lane coverage as malformed 400", async () => {
    const fixture = await createFixture();
    const task = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Todo",
      0,
    );
    const snapshot = await captureSnapshot(fixture.project.id, ["to-do"]);

    const duplicate = await postReorder(fixture, snapshot, [
      delta(task, "to-do", 1),
      delta(task, "to-do", 2),
    ]);
    expect(duplicate.status).toBe(400);

    const missingDestination = await postReorder(fixture, snapshot, [
      delta(task, "in-progress", 0),
    ]);
    expect(missingDestination.status).toBe(400);
  });

  it("keeps the legacy invalid-status case as a v34 400", async () => {
    const fixture = await createFixture();
    const task = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Legacy invalid status",
      0,
    );
    const snapshot = await captureSnapshot(fixture.project.id, ["to-do"]);
    const response = await postReorder(fixture, snapshot, [
      delta(task, "not-a-column", 0),
    ]);
    expect(response.status).toBe(400);
  });

  it("treats null-to-number position drift as stale even if revision did not change", async () => {
    const fixture = await createFixture();
    const task = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Null position",
      null,
    );
    const snapshot = await captureSnapshot(fixture.project.id, ["to-do"]);
    await db
      .update(schema.taskTable)
      .set({ position: 0 })
      .where(eq(schema.taskTable.id, task.id));

    const response = await postReorder(fixture, snapshot, [
      delta(task, "to-do", 1),
    ]);
    expect(response.status).toBe(409);
  });

  it("accepts up to eight matching existing snapshot lanes and rejects mismatched extras", async () => {
    const fixture = await createFixture();
    const task = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Todo",
      0,
    );
    const extraColumns = Array.from({ length: 4 }, (_, index) => ({
      projectId: fixture.project.id,
      name: `Matching extra ${index}`,
      slug: `matching-extra-${index}`,
      position: index + 10,
      isFinal: false,
    }));
    await db.insert(schema.columnTable).values(extraColumns);
    const matching = await captureSnapshot(fixture.project.id, [
      "to-do",
      "in-progress",
      "in-review",
      "done",
      ...extraColumns.map((column) => column.slug),
    ]);
    const response = await postReorder(fixture, matching, [
      delta(task, "to-do", 1),
    ]);
    expect(response.status).toBe(200);

    const freshTask = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Todo 2",
      2,
    );
    const staleExtra = await captureSnapshot(fixture.project.id, [
      "to-do",
      "done",
    ]);
    await insertTask(
      fixture.project.id,
      fixture.columns.done.id,
      "Late final card",
      0,
      "done",
    );
    const mismatch = await postReorder(fixture, staleExtra, [
      delta(freshTask, "to-do", 3),
    ]);
    expect(mismatch.status).toBe(409);
  });

  it("rejects snapshots with more than eight lanes", async () => {
    const fixture = await createFixture();
    const extras = Array.from({ length: 5 }, (_, index) => ({
      projectId: fixture.project.id,
      name: `Extra ${index}`,
      slug: `extra-${index}`,
      position: index + 10,
    }));
    await db.insert(schema.columnTable).values(extras);
    const slugs = [
      "to-do",
      "in-progress",
      "in-review",
      "done",
      ...extras.map((column) => column.slug),
    ];
    const snapshot = await captureSnapshot(fixture.project.id, slugs);
    const task = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Todo",
      0,
    );

    const response = await postReorder(fixture, snapshot, [
      delta(task, "to-do", 1),
    ]);
    expect(response.status).toBe(400);
  });

  it("allows an empty destination lane and a single-card source lane", async () => {
    const fixture = await createFixture();
    const task = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Solo",
      0,
    );
    const snapshot = await captureSnapshot(fixture.project.id, [
      "to-do",
      "in-progress",
    ]);

    const response = await postReorder(fixture, snapshot, [
      delta(task, "in-progress", 0),
    ]);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      updated: [
        expect.objectContaining({
          id: task.id,
          status: "in-progress",
          position: 0,
        }),
      ],
    });
  });

  it.each([199, 200, 201])(
    "accepts a %i-card delta boundary",
    async (count) => {
      vi.spyOn(apiEvents, "publishEvent").mockResolvedValue();
      const fixture = await createFixture();
      const tasks = await insertTaskBatch(
        fixture.project.id,
        fixture.columns.todo.id,
        "to-do",
        count,
      );
      const snapshot = await captureSnapshot(fixture.project.id, ["to-do"]);

      const response = await postReorder(
        fixture,
        snapshot,
        tasks.map((task) => delta(task, "to-do", task.position ?? 0)),
      );
      expect(response.status).toBe(200);
    },
  );

  it("accepts 4999 deltas with a 5000-card snapshot", async () => {
    vi.spyOn(apiEvents, "publishEvent").mockResolvedValue();
    const fixture = await createFixture();
    const tasks = await insertTaskBatch(
      fixture.project.id,
      fixture.columns.todo.id,
      "to-do",
      5000,
    );
    const snapshot = await captureSnapshot(fixture.project.id, ["to-do"]);

    const response = await postReorder(
      fixture,
      snapshot,
      tasks
        .slice(0, 4999)
        .map((task) => delta(task, "to-do", task.position ?? 0)),
    );
    expect(response.status).toBe(200);
  });

  it("accepts 5000 deltas when the full snapshot contains more than 5000 cards", async () => {
    vi.spyOn(apiEvents, "publishEvent").mockResolvedValue();
    const fixture = await createFixture();
    const todoTasks = await insertTaskBatch(
      fixture.project.id,
      fixture.columns.todo.id,
      "to-do",
      5000,
    );
    await insertTask(
      fixture.project.id,
      fixture.columns.done.id,
      "Extra snapshot card",
      0,
      "done",
    );
    const snapshot = await captureSnapshot(fixture.project.id, [
      "to-do",
      "done",
    ]);

    const response = await postReorder(
      fixture,
      snapshot,
      todoTasks.map((task) => delta(task, "to-do", task.position ?? 0)),
    );
    expect(response.status).toBe(200);
  });

  it("rejects 5001 fully covered deltas and a 5001-card lane at the exact caps", async () => {
    const fixture = await createFixture();
    const todoTasks = await insertTaskBatch(
      fixture.project.id,
      fixture.columns.todo.id,
      "to-do",
      2500,
    );
    const inProgressTasks = await insertTaskBatch(
      fixture.project.id,
      fixture.columns.inProgress.id,
      "in-progress",
      2501,
    );
    const snapshot = await captureSnapshot(fixture.project.id, [
      "to-do",
      "in-progress",
    ]);
    const tooManyDeltas = await postReorder(
      fixture,
      snapshot,
      [todoTasks, inProgressTasks].flatMap((tasks) =>
        tasks.map((task) => delta(task, task.status, task.position ?? 0)),
      ),
    );
    expect(tooManyDeltas.status).toBe(400);
    const firstTodo = todoTasks[0];
    if (!firstTodo) throw new Error("todo cap fixture missing");
    expect(await loadTask(firstTodo.id)).toMatchObject({
      contentRevision: firstTodo.contentRevision,
    });

    const reviewTasks = await insertTaskBatch(
      fixture.project.id,
      fixture.columns.inReview.id,
      "in-review",
      5001,
    );
    const laneSnapshot = await captureSnapshot(fixture.project.id, [
      "in-review",
    ]);
    expect(laneSnapshot[0]?.cards).toHaveLength(5001);
    const tooManyCards = await postReorder(fixture, laneSnapshot, []);
    expect(tooManyCards.status).toBe(400);
    const firstReview = reviewTasks[0];
    if (!firstReview) throw new Error("review cap fixture missing");
    expect(await loadTask(firstReview.id)).toMatchObject({
      contentRevision: firstReview.contentRevision,
    });
  });

  it("serializes isFinal updates against lane reorder without entering a stale final lane", async () => {
    const fixture = await createFixture();
    const task = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Final race",
      0,
    );
    const [candidate] = await db
      .insert(schema.columnTable)
      .values({
        projectId: fixture.project.id,
        name: "Final candidate",
        slug: "final-candidate",
        position: 8,
        isFinal: false,
      })
      .returning();
    if (!candidate) throw new Error("final-candidate column fixture missing");
    const snapshot = await captureSnapshot(fixture.project.id, [
      "to-do",
      "final-candidate",
    ]);

    const [columnUpdate, reorder] = await Promise.all([
      fixture.app.request(`/api/column/${candidate.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ isFinal: true }),
      }),
      postReorder(fixture, snapshot, [delta(task, "final-candidate", 0)]),
    ]);
    expect(columnUpdate.status).toBe(200);
    expect([200, 409]).toContain(reorder.status);
    const storedTask = await loadTask(task.id);
    const [storedColumn] = await db
      .select({ isFinal: schema.columnTable.isFinal })
      .from(schema.columnTable)
      .where(eq(schema.columnTable.id, candidate.id));
    expect(storedColumn?.isFinal).toBe(true);
    if (reorder.status === 200) {
      expect(storedTask).toMatchObject({
        status: "final-candidate",
        columnId: candidate.id,
        contentRevision: task.contentRevision + 1,
      });
    } else {
      expect(storedTask).toMatchObject({
        status: "to-do",
        columnId: fixture.columns.todo.id,
        contentRevision: task.contentRevision,
      });
    }
  });

  it("blocks deleting a column while its lane still contains tasks", async () => {
    const fixture = await createFixture();
    const task = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Protected lane card",
      0,
    );
    const response = await fixture.app.request(
      `/api/column/${fixture.columns.todo.id}`,
      { method: "DELETE" },
    );
    expect(response.status).toBe(409);
    expect(await loadTask(task.id)).toMatchObject({
      projectId: fixture.project.id,
      status: "to-do",
      columnId: fixture.columns.todo.id,
    });
  });

  it("does not lose a task when deleting its source column races a project move", async () => {
    const fixture = await createFixture();
    const task = await insertTask(
      fixture.project.id,
      fixture.columns.todo.id,
      "Move/delete race",
      0,
    );
    const { project: destination, columns: destinationColumns } =
      await createProjectFixture({
        workspaceId: fixture.member.workspace.id,
      });

    const [deleteColumn, moveTask] = await Promise.all([
      fixture.app.request(`/api/column/${fixture.columns.todo.id}`, {
        method: "DELETE",
      }),
      fixture.app.request(`/api/task/move/${task.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          destinationProjectId: destination.id,
          destinationStatus: "to-do",
          expectedContentRevision: task.contentRevision,
        }),
      }),
    ]);
    expect([200, 409]).toContain(deleteColumn.status);
    expect([200, 409]).toContain(moveTask.status);
    const stored = await loadTask(task.id);
    expect([fixture.project.id, destination.id]).toContain(stored.projectId);
    if (stored.projectId === fixture.project.id) {
      expect(deleteColumn.status).toBe(409);
      expect(moveTask.status).toBe(409);
      expect(stored).toMatchObject({
        status: "to-do",
        columnId: fixture.columns.todo.id,
      });
    } else {
      expect(moveTask.status).toBe(200);
      expect(stored).toMatchObject({
        status: "to-do",
        columnId: destinationColumns.todo.id,
      });
    }
  });

  it("blocks claims in a final lane with no run or a latest done run", async () => {
    const fixture = await createClaimContext();
    const noRun = await insertTask(
      fixture.project.id,
      fixture.columns.done.id,
      "Final without run",
      0,
      "done",
    );
    const doneRun = await insertTask(
      fixture.project.id,
      fixture.columns.done.id,
      "Final with done run",
      1,
      "done",
    );
    await seedDoneRun(doneRun.id);

    const [noRunClaim, doneRunClaim] = await Promise.all([
      claimTask(fixture, noRun.id, "final-no-run-claim-v34"),
      claimTask(fixture, doneRun.id, "final-done-run-claim-v34"),
    ]);
    expect(noRunClaim.status).toBe(409);
    expect(doneRunClaim.status).toBe(409);
    const persistedRuns = await db
      .select({
        id: schema.taskRunTable.id,
        taskId: schema.taskRunTable.taskId,
      })
      .from(schema.taskRunTable)
      .where(inArray(schema.taskRunTable.taskId, [noRun.id, doneRun.id]));
    expect(persistedRuns).toHaveLength(1);
    expect(persistedRuns[0]?.taskId).toBe(doneRun.id);
  });

  it("uses a PostgreSQL barrier to serialize claim against false-to-true finalization", async () => {
    const fixture = await createClaimContext();
    const [column] = await db
      .insert(schema.columnTable)
      .values({
        projectId: fixture.project.id,
        name: "Claim/final barrier",
        slug: "claim-final-barrier",
        position: 20,
        isFinal: false,
      })
      .returning();
    if (!column) throw new Error("claim-final barrier column missing");
    const task = await insertTask(
      fixture.project.id,
      column.id,
      "Claim/final barrier task",
      0,
      column.slug,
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
    const pending: Promise<Response>[] = [];
    try {
      const claim = claimTask(fixture, task.id, "claim-final-barrier-v34");
      pending.push(claim);
      await waitForDirectLockWaiters(blockerPid, 1);
      const update = fixture.app.request(`/api/column/${column.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ isFinal: true }),
      });
      pending.push(update);
      await waitForDirectLockWaiters(blockerPid, 2);
      releaseProject.resolve(undefined);
      const [claimResponse, updateResponse] = await Promise.all(pending);
      expect([
        [201, 409],
        [409, 200],
      ]).toContainEqual([claimResponse.status, updateResponse.status]);
      if (claimResponse.status === 201) {
        expect(updateResponse.status).toBe(409);
      } else {
        expect(claimResponse.status).toBe(409);
        expect(updateResponse.status).toBe(200);
      }
    } finally {
      releaseProject.resolve(undefined);
      await blocker;
      await Promise.allSettled(pending);
    }

    const storedTask = await loadTask(task.id);
    const [storedColumn] = await db
      .select({ isFinal: schema.columnTable.isFinal })
      .from(schema.columnTable)
      .where(eq(schema.columnTable.id, column.id));
    const storedRuns = await db
      .select({
        state: schema.taskRunTable.state,
        leaseActive: schema.taskRunTable.leaseActive,
      })
      .from(schema.taskRunTable)
      .where(eq(schema.taskRunTable.taskId, task.id));
    expect(storedTask.status).toBe(column.slug);
    expect(storedTask.contentRevision).toBe(task.contentRevision);
    if (storedColumn?.isFinal) {
      expect(storedRuns).toHaveLength(0);
    } else {
      expect(storedRuns).toEqual([{ state: "in_progress", leaseActive: true }]);
    }
  });

  it("serializes claim-before-finalize and finalize-before-claim schedules", async () => {
    const fixture = await createClaimContext();
    const [claimFirstColumn, finalizeFirstColumn] = await db
      .insert(schema.columnTable)
      .values([
        {
          projectId: fixture.project.id,
          name: "Claim first",
          slug: "claim-first",
          position: 10,
          isFinal: false,
        },
        {
          projectId: fixture.project.id,
          name: "Finalize first",
          slug: "finalize-first",
          position: 11,
          isFinal: false,
        },
      ])
      .returning();
    if (!claimFirstColumn || !finalizeFirstColumn) {
      throw new Error("claim/final columns missing");
    }
    const claimFirstTask = await insertTask(
      fixture.project.id,
      claimFirstColumn.id,
      "Claim wins first",
      0,
      claimFirstColumn.slug,
    );
    const finalizeFirstTask = await insertTask(
      fixture.project.id,
      finalizeFirstColumn.id,
      "Finalization wins first",
      1,
      finalizeFirstColumn.slug,
    );

    const claimFirst = await claimTask(
      fixture,
      claimFirstTask.id,
      "claim-before-final-v34",
    );
    expect(claimFirst.status).toBe(201);
    const rejectedFinalization = await fixture.app.request(
      `/api/column/${claimFirstColumn.id}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ isFinal: true }),
      },
    );
    expect(rejectedFinalization.status).toBe(409);

    const acceptedFinalization = await fixture.app.request(
      `/api/column/${finalizeFirstColumn.id}`,
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ isFinal: true }),
      },
    );
    expect(acceptedFinalization.status).toBe(200);
    const blockedClaim = await claimTask(
      fixture,
      finalizeFirstTask.id,
      "final-before-claim-v34",
    );
    expect(blockedClaim.status).toBe(409);
  });
});
