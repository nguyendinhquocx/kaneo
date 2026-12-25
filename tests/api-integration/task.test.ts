import { randomUUID } from "node:crypto";
import { and, eq, or, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { getDatabasePool, schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { lockProjectTaskLanes } from "../../apps/api/src/task/lock-project-task-lanes";
import { mockAnonymousSession, mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type TaskTestTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function transactionBackendPid(tx: TaskTestTransaction) {
  const result = await tx.execute(sql`select pg_backend_pid()::int as pid`);
  const rows = (result as { rows?: Array<{ pid: number }> }).rows ?? [];
  if (!rows[0]) throw new Error("Could not read transaction PID");
  return Number(rows[0].pid);
}

async function waitForSqlLockWaiter(
  blockerPid?: number,
  excludePid?: number,
): Promise<number> {
  const pool = getDatabasePool();
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const result = await pool.query<{ pid: number }>(
      `SELECT waiter.pid
       FROM pg_stat_activity AS waiter
       WHERE wait_event_type = 'Lock'
         AND query ILIKE '%FOR UPDATE%'
         AND ($1::int IS NULL OR $1::int = ANY(pg_blocking_pids(waiter.pid)))
         AND ($2::int IS NULL OR waiter.pid <> $2::int)
       ORDER BY waiter.query_start
       LIMIT 1`,
      [blockerPid ?? null, excludePid ?? null],
    );
    if (result.rows[0]) return Number(result.rows[0].pid);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `Postgres did not report a FOR UPDATE waiter${blockerPid ? ` for PID ${blockerPid}` : ""}`,
  );
}

async function waitForDirectSqlLockWaiters(
  blockerPid: number,
  expected: number,
) {
  const pool = getDatabasePool();
  const deadline = Date.now() + 3_000;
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
  throw new Error(`Postgres did not report ${expected} direct lock waiters`);
}

describe("API integration: task creation", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("rejects unauthenticated task creation requests", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });

    mockAnonymousSession();
    const { app } = createApp();

    const response = await app.request(`/api/task/${project.id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Unauthorized task",
        description: "Should not be created",
        priority: "low",
        status: "to-do",
      }),
    });

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe("Unauthorized");
  });

  it("rejects imported task descriptions that reference an unattached asset", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const response = await app.request(`/api/task/import/${project.id}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tasks: [
          {
            title: "Imported task with stale asset",
            description: '<img src="/api/asset/notattached123" />',
            status: "to-do",
          },
        ],
      }),
    });
    expect(response.status).toBe(409);
    const tasks = await db
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.projectId, project.id));
    expect(tasks).toHaveLength(0);
  });

  it("creates a task with the matching column, assignee, and next number", async () => {
    const member = await createWorkspaceMember();
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Delivery",
      slug: "delivery",
    });

    await db.insert(schema.taskTable).values({
      projectId: project.id,
      userId: member.user.id,
      title: "Existing task",
      description: "Already there",
      status: "to-do",
      columnId: columns.todo.id,
      priority: "medium",
      number: 1,
      position: 1,
    });
    await db
      .update(schema.projectTable)
      .set({ lastTaskNumber: 1 })
      .where(eq(schema.projectTable.id, project.id));

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const response = await app.request(`/api/task/${project.id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Ship integration flow",
        description: "Cover the first create-task path",
        priority: "high",
        status: "to-do",
        userId: member.user.id,
      }),
    });

    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      id: string;
      projectId: string;
      title: string;
      description: string;
      priority: string;
      status: string;
      userId: string | null;
      number: number | null;
      position: number | null;
      assigneeName?: string;
    };

    expect(payload).toMatchObject({
      projectId: project.id,
      title: "Ship integration flow",
      description: "Cover the first create-task path",
      priority: "high",
      status: "to-do",
      userId: member.user.id,
      number: 2,
      position: 2,
      assigneeName: member.user.name,
    });

    const persistedTask = await db.query.taskTable.findFirst({
      where: eq(schema.taskTable.id, payload.id),
    });

    expect(persistedTask).toMatchObject({
      id: payload.id,
      projectId: project.id,
      columnId: columns.todo.id,
      userId: member.user.id,
      title: "Ship integration flow",
      priority: "high",
      status: "to-do",
      number: 2,
      position: 2,
    });
  });

  it("serializes non-subtask relation creation against deletion with reversed endpoint order", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const inserted = await db
      .insert(schema.taskTable)
      .values([
        {
          projectId: project.id,
          title: "Relation endpoint A",
          number: 1,
          status: "to-do",
          columnId: columns.todo.id,
          priority: "no-priority",
          position: 0,
        },
        {
          projectId: project.id,
          title: "Relation endpoint B",
          number: 2,
          status: "to-do",
          columnId: columns.todo.id,
          priority: "no-priority",
          position: 1,
        },
      ])
      .returning();
    const [first, second] = inserted;
    if (!first || !second) throw new Error("relation task fixtures missing");
    const [lowerId, higherId] = [first, second].sort((a, b) =>
      a.id.localeCompare(b.id),
    );
    if (!lowerId || !higherId)
      throw new Error("relation endpoint order missing");

    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const blockerReady = deferred<number>();
    const releaseBlocker = deferred();
    const blocker = db.transaction(async (tx) => {
      await tx
        .select({ id: schema.projectTable.id })
        .from(schema.projectTable)
        .where(eq(schema.projectTable.id, project.id))
        .for("update");
      blockerReady.resolve(await transactionBackendPid(tx));
      await releaseBlocker.promise;
    });
    let createRequest: Promise<Response> | undefined;
    let deleteRequest: Promise<Response> | undefined;
    try {
      const blockerPid = await blockerReady.promise;
      createRequest = app.request("/api/task-relation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sourceTaskId: higherId.id,
          targetTaskId: lowerId.id,
          relationType: "related",
        }),
      });
      await waitForSqlLockWaiter(blockerPid);
      deleteRequest = app.request(`/api/task/${lowerId.id}`, {
        method: "DELETE",
      });
      await waitForDirectSqlLockWaiters(blockerPid, 2);
      releaseBlocker.resolve();
      await blocker;

      const [created, deleted] = await Promise.all([
        createRequest,
        deleteRequest,
      ]);
      expect(deleted.status).toBe(200);
      expect([200, 409]).toContain(created.status);
      await expect(
        db.query.taskTable.findFirst({
          where: eq(schema.taskTable.id, lowerId.id),
        }),
      ).resolves.toBeUndefined();
      await expect(
        db
          .select({ id: schema.taskRelationTable.id })
          .from(schema.taskRelationTable)
          .where(
            or(
              eq(schema.taskRelationTable.sourceTaskId, lowerId.id),
              eq(schema.taskRelationTable.targetTaskId, lowerId.id),
            ),
          ),
      ).resolves.toEqual([]);
    } finally {
      releaseBlocker.resolve();
      await blocker;
      await createRequest?.catch(() => {});
      await deleteRequest?.catch(() => {});
    }
  });

  it("revalidates the owner-subtask default lane before claiming a task number", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const [parent] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Owner subtask parent",
        number: 1,
        status: "in-progress",
        columnId: columns.inProgress.id,
        priority: "no-priority",
        position: 0,
      })
      .returning();
    if (!parent) throw new Error("owner subtask parent fixture missing");
    await db
      .update(schema.projectTable)
      .set({ lastTaskNumber: 1 })
      .where(eq(schema.projectTable.id, project.id));
    const [before] = await db
      .select({ lastTaskNumber: schema.projectTable.lastTaskNumber })
      .from(schema.projectTable)
      .where(eq(schema.projectTable.id, project.id));

    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const blockerReady = deferred<number>();
    const releaseBlocker = deferred();
    const blocker = db.transaction(async (tx) => {
      await lockProjectTaskLanes(tx, [project.id]);
      blockerReady.resolve(await transactionBackendPid(tx));
      await releaseBlocker.promise;
    });
    let createRequest: Promise<Response> | undefined;
    try {
      const blockerPid = await blockerReady.promise;
      createRequest = app.request(`/api/task/${parent.id}/subtasks`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Should not claim a number",
          expectedParentContentRevision: parent.contentRevision,
        }),
      });
      await waitForSqlLockWaiter(blockerPid);
      await db
        .delete(schema.columnTable)
        .where(eq(schema.columnTable.id, columns.todo.id));
      releaseBlocker.resolve();
      await blocker;

      const response = await createRequest;
      expect(response.status).toBe(409);
      expect(await response.text()).toContain(
        "Task status column changed while acquiring project lock",
      );
      const [after] = await db
        .select({ lastTaskNumber: schema.projectTable.lastTaskNumber })
        .from(schema.projectTable)
        .where(eq(schema.projectTable.id, project.id));
      expect(after?.lastTaskNumber).toBe(before?.lastTaskNumber);
      await expect(
        db.query.taskTable.findFirst({
          where: and(
            eq(schema.taskTable.projectId, project.id),
            eq(schema.taskTable.title, "Should not claim a number"),
          ),
        }),
      ).resolves.toBeUndefined();
    } finally {
      releaseBlocker.resolve();
      await blocker;
      await createRequest?.catch(() => {});
    }
  });

  it("revalidates a task status after a queued column deletion", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const blockerReady = deferred<number>();
    const releaseBlocker = deferred();
    const blocker = db.transaction(async (tx) => {
      await lockProjectTaskLanes(tx, [project.id]);
      blockerReady.resolve(await transactionBackendPid(tx));
      await releaseBlocker.promise;
    });
    let deleteRequest: Promise<Response> | undefined;
    let createRequest: Promise<Response> | undefined;
    try {
      const blockerPid = await blockerReady.promise;
      deleteRequest = app.request(`/api/column/${columns.todo.id}`, {
        method: "DELETE",
      });
      const deletePid = await waitForSqlLockWaiter(blockerPid);
      createRequest = app.request(`/api/task/${project.id}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: "Must not use deleted lane",
          description: "Column disappears before project lock is acquired",
          priority: "low",
          status: "to-do",
        }),
      });
      await waitForSqlLockWaiter(undefined, deletePid);
      releaseBlocker.resolve();
      await blocker;
      const [deleted, created] = await Promise.all([
        deleteRequest,
        createRequest,
      ]);
      expect(deleted.status).toBe(200);
      expect(created.status).toBe(409);
      await expect(
        db.query.taskTable.findFirst({
          where: and(
            eq(schema.taskTable.projectId, project.id),
            eq(schema.taskTable.title, "Must not use deleted lane"),
          ),
        }),
      ).resolves.toBeUndefined();
    } finally {
      releaseBlocker.resolve();
      await blocker;
      await deleteRequest?.catch(() => {});
      await createRequest?.catch(() => {});
    }
  });

  it("rejects task creation for users outside the project workspace", async () => {
    const member = await createWorkspaceMember();
    const outsiderId = `user-${randomUUID()}`;
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });

    const [outsider] = await db
      .insert(schema.userTable)
      .values({
        id: outsiderId,
        email: `${outsiderId}@example.com`,
        emailVerified: true,
        name: "Task Outsider",
      })
      .returning();

    mockAuthenticatedSession(outsider);
    const { app } = createApp();

    const response = await app.request(`/api/task/${project.id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Forbidden task",
        description: "Should not be created",
        priority: "low",
        status: "to-do",
      }),
    });

    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toBe(
      "You don't have access to this workspace",
    );

    const persistedTask = await db.query.taskTable.findFirst({
      where: and(
        eq(schema.taskTable.projectId, project.id),
        eq(schema.taskTable.title, "Forbidden task"),
      ),
    });

    expect(persistedTask).toBeUndefined();
  });

  it("creates an unassigned task with parsed dates when optional fields are provided", async () => {
    const member = await createWorkspaceMember();
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const response = await app.request(`/api/task/${project.id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Plan release cut",
        description: "Track optional fields too",
        priority: "medium",
        status: "in-progress",
        startDate: "2026-04-01T09:00:00.000Z",
        dueDate: "2026-04-05T17:00:00.000Z",
      }),
    });

    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      id: string;
      userId: string | null;
      columnId: string | null;
      startDate: string | null;
      dueDate: string | null;
      assigneeName?: string;
    };

    expect(payload).toMatchObject({
      userId: null,
      columnId: columns.inProgress.id,
      startDate: "2026-04-01T09:00:00.000Z",
      dueDate: "2026-04-05T17:00:00.000Z",
    });
    expect(payload.assigneeName).toBeUndefined();

    const persistedTask = await db.query.taskTable.findFirst({
      where: eq(schema.taskTable.id, payload.id),
    });

    expect(persistedTask).toMatchObject({
      id: payload.id,
      userId: null,
      columnId: columns.inProgress.id,
      status: "in-progress",
    });
    expect(persistedTask?.startDate?.toISOString()).toBe(
      "2026-04-01T09:00:00.000Z",
    );
    expect(persistedTask?.dueDate?.toISOString()).toBe(
      "2026-04-05T17:00:00.000Z",
    );
  });

  it("creates tasks without a column when the status has no matching project column", async () => {
    const member = await createWorkspaceMember();
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const response = await app.request(`/api/task/${project.id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
      },
      body: JSON.stringify({
        title: "Future status task",
        description: "Status does not map to a seeded column",
        priority: "low",
        status: "planned",
      }),
    });

    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      id: string;
      status: string;
      columnId: string | null;
      position: number | null;
    };

    expect(payload).toMatchObject({
      status: "planned",
      columnId: null,
      position: 1,
    });

    const persistedTask = await db.query.taskTable.findFirst({
      where: eq(schema.taskTable.id, payload.id),
    });

    expect(persistedTask).toMatchObject({
      id: payload.id,
      status: "planned",
      columnId: null,
      position: 1,
    });
  });
});

describe("API integration: task deletion", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  async function insertTask(
    projectId: string,
    columnId: string,
    title: string,
    number: number,
  ) {
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId,
        title,
        number,
        status: "to-do",
        columnId,
        priority: "no-priority",
        position: number,
      })
      .returning();
    if (!task) throw new Error(`Failed to create task ${title}`);
    return task;
  }

  async function linkSubtask(sourceTaskId: string, targetTaskId: string) {
    await db.insert(schema.taskRelationTable).values({
      sourceTaskId,
      targetTaskId,
      relationType: "subtask",
      position: 0,
    });
  }

  async function deleteTaskRequest(
    taskId: string,
    user: typeof schema.userTable.$inferSelect,
  ) {
    mockAuthenticatedSession(user);
    const { app } = createApp();
    return app.request(`/api/task/${taskId}`, { method: "DELETE" });
  }

  it("refuses to delete a column while a same-slug task has a null columnId", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const task = await insertTask(
      project.id,
      columns.todo.id,
      "Stale lane task",
      1,
    );
    await db
      .update(schema.taskTable)
      .set({ columnId: null })
      .where(eq(schema.taskTable.id, task.id));

    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const response = await app.request(`/api/column/${columns.todo.id}`, {
      method: "DELETE",
    });

    expect(response.status).toBe(409);
    await expect(
      db.query.taskTable.findFirst({ where: eq(schema.taskTable.id, task.id) }),
    ).resolves.toMatchObject({ id: task.id, status: "to-do", columnId: null });
  });

  it("deletes exclusive same-project subtasks recursively with the parent", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const parent = await insertTask(project.id, columns.todo.id, "Parent", 1);
    const child = await insertTask(project.id, columns.todo.id, "Child", 2);
    const grandchild = await insertTask(
      project.id,
      columns.todo.id,
      "Grandchild",
      3,
    );
    const unrelated = await insertTask(
      project.id,
      columns.todo.id,
      "Unrelated task",
      4,
    );
    await linkSubtask(parent.id, child.id);
    await linkSubtask(child.id, grandchild.id);

    const response = await deleteTaskRequest(parent.id, member.user);

    expect(response.status).toBe(200);
    for (const id of [parent.id, child.id, grandchild.id]) {
      await expect(
        db.query.taskTable.findFirst({ where: eq(schema.taskTable.id, id) }),
      ).resolves.toBeUndefined();
    }
    await expect(
      db.query.taskTable.findFirst({
        where: eq(schema.taskTable.id, unrelated.id),
      }),
    ).resolves.toMatchObject({ id: unrelated.id });
  });

  it("refuses the whole cascade when a child is shared by another parent", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const parent = await insertTask(project.id, columns.todo.id, "Parent", 1);
    const otherParent = await insertTask(
      project.id,
      columns.todo.id,
      "Other parent",
      2,
    );
    const child = await insertTask(project.id, columns.todo.id, "Child", 3);
    await linkSubtask(parent.id, child.id);
    await linkSubtask(otherParent.id, child.id);

    const response = await deleteTaskRequest(parent.id, member.user);

    expect(response.status).toBe(409);
    for (const id of [parent.id, otherParent.id, child.id]) {
      await expect(
        db.query.taskTable.findFirst({ where: eq(schema.taskTable.id, id) }),
      ).resolves.toMatchObject({ id });
    }
  });

  it("refuses to cascade into another project", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const otherProject = await createProjectFixture({
      workspaceId: member.workspace.id,
      name: "Another project",
    });
    const parent = await insertTask(project.id, columns.todo.id, "Parent", 1);
    const child = await insertTask(
      otherProject.project.id,
      otherProject.columns.todo.id,
      "Cross-project child",
      1,
    );
    await linkSubtask(parent.id, child.id);

    const response = await deleteTaskRequest(parent.id, member.user);

    expect(response.status).toBe(409);
    await expect(
      db.query.taskTable.findFirst({
        where: eq(schema.taskTable.id, parent.id),
      }),
    ).resolves.toMatchObject({ id: parent.id });
    await expect(
      db.query.taskTable.findFirst({
        where: eq(schema.taskTable.id, child.id),
      }),
    ).resolves.toMatchObject({ id: child.id });
  });

  it("refuses to delete a leaf with execution history", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const leaf = await insertTask(
      project.id,
      columns.todo.id,
      "Execution leaf",
      1,
    );
    await db.insert(schema.taskRunTable).values({
      taskId: leaf.id,
      manifestVersion: 1,
      protocolVersion: 1,
      repositoryOwner: "owner",
      repositoryName: "repo",
      baseBranch: "main",
      hostId: "pi-prodesk",
      branchName: "test-leaf",
      scope: ["apps/web/**"],
      requestKey: `request-${randomUUID()}`,
      requestHash: "a".repeat(64),
      leaseTokenHash: "b".repeat(64),
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });

    const response = await deleteTaskRequest(leaf.id, member.user);

    expect(response.status).toBe(409);
    await expect(
      db.query.taskTable.findFirst({ where: eq(schema.taskTable.id, leaf.id) }),
    ).resolves.toMatchObject({ id: leaf.id });
    await expect(
      db
        .select()
        .from(schema.taskRunTable)
        .where(eq(schema.taskRunTable.taskId, leaf.id)),
    ).resolves.toHaveLength(1);
  });

  it("refuses to delete a leaf with an execution schedule", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const leaf = await insertTask(
      project.id,
      columns.todo.id,
      "Scheduled leaf",
      1,
    );
    await db.insert(schema.executionScheduleTable).values({
      taskId: leaf.id,
      projectId: project.id,
      createdByUserId: member.user.id,
      requestKey: `schedule-${randomUUID()}`,
      notBefore: new Date(Date.now() + 60_000),
      maxRuntimeSeconds: 900,
      concurrencyKey: `schedule-${randomUUID()}`,
    });

    const response = await deleteTaskRequest(leaf.id, member.user);

    expect(response.status).toBe(409);
    await expect(
      db.query.taskTable.findFirst({ where: eq(schema.taskTable.id, leaf.id) }),
    ).resolves.toMatchObject({ id: leaf.id });
    await expect(
      db
        .select()
        .from(schema.executionScheduleTable)
        .where(eq(schema.executionScheduleTable.taskId, leaf.id)),
    ).resolves.toHaveLength(1);
  });

  it("refuses bulk delete when an execution run would cascade", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const task = await insertTask(
      project.id,
      columns.todo.id,
      "Bulk execution task",
      1,
    );
    await db.insert(schema.taskRunTable).values({
      taskId: task.id,
      manifestVersion: 1,
      protocolVersion: 1,
      repositoryOwner: "owner",
      repositoryName: "repo",
      baseBranch: "main",
      hostId: "pi-prodesk",
      branchName: "test-bulk-delete",
      scope: ["apps/web/**"],
      requestKey: `request-${randomUUID()}`,
      requestHash: "c".repeat(64),
      leaseTokenHash: "d".repeat(64),
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const response = await app.request("/api/task/bulk", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskIds: [task.id], operation: "delete" }),
    });

    expect(response.status).toBe(409);
    await expect(
      db.query.taskTable.findFirst({ where: eq(schema.taskTable.id, task.id) }),
    ).resolves.toMatchObject({ id: task.id });
    await expect(
      db
        .select()
        .from(schema.taskRunTable)
        .where(eq(schema.taskRunTable.taskId, task.id)),
    ).resolves.toHaveLength(1);
  });

  it("refuses bulk delete when an execution schedule would cascade", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const task = await insertTask(
      project.id,
      columns.todo.id,
      "Bulk schedule task",
      1,
    );
    await db.insert(schema.executionScheduleTable).values({
      taskId: task.id,
      projectId: project.id,
      createdByUserId: member.user.id,
      requestKey: `bulk-schedule-${randomUUID()}`,
      notBefore: new Date(Date.now() + 60_000),
      maxRuntimeSeconds: 900,
      concurrencyKey: `bulk-schedule-${randomUUID()}`,
    });
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const response = await app.request("/api/task/bulk", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskIds: [task.id], operation: "delete" }),
    });

    expect(response.status).toBe(409);
    await expect(
      db.query.taskTable.findFirst({ where: eq(schema.taskTable.id, task.id) }),
    ).resolves.toMatchObject({ id: task.id });
    await expect(
      db
        .select()
        .from(schema.executionScheduleTable)
        .where(eq(schema.executionScheduleTable.taskId, task.id)),
    ).resolves.toHaveLength(1);
  });

  it("bumps a surviving parent revision when deleting one child", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const parent = await insertTask(project.id, columns.todo.id, "Parent", 1);
    const child = await insertTask(project.id, columns.todo.id, "Child", 2);
    await linkSubtask(parent.id, child.id);
    const [before] = await db
      .select({ contentRevision: schema.taskTable.contentRevision })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, parent.id));

    const response = await deleteTaskRequest(child.id, member.user);

    expect(response.status).toBe(200);
    const [after] = await db
      .select({ contentRevision: schema.taskTable.contentRevision })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, parent.id));
    expect(after?.contentRevision).toBe((before?.contentRevision ?? 0) + 1);
  });

  it("bumps a surviving parent revision when bulk-deleting a child", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const parent = await insertTask(
      project.id,
      columns.todo.id,
      "Bulk parent",
      1,
    );
    const child = await insertTask(
      project.id,
      columns.todo.id,
      "Bulk child",
      2,
    );
    await linkSubtask(parent.id, child.id);
    const [before] = await db
      .select({ contentRevision: schema.taskTable.contentRevision })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, parent.id));
    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const response = await app.request("/api/task/bulk", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskIds: [child.id], operation: "delete" }),
    });

    expect(response.status).toBe(200);
    const [after] = await db
      .select({ contentRevision: schema.taskTable.contentRevision })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, parent.id));
    expect(after?.contentRevision).toBe((before?.contentRevision ?? 0) + 1);
  });

  it("refuses to delete a tree with execution history", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const parent = await insertTask(project.id, columns.todo.id, "Parent", 1);
    const child = await insertTask(project.id, columns.todo.id, "Child", 2);
    await linkSubtask(parent.id, child.id);
    await db.insert(schema.taskRunTable).values({
      taskId: child.id,
      manifestVersion: 1,
      protocolVersion: 1,
      repositoryOwner: "owner",
      repositoryName: "repo",
      baseBranch: "main",
      hostId: "pi-prodesk",
      branchName: "test-child",
      scope: ["apps/web/**"],
      requestKey: `request-${randomUUID()}`,
      requestHash: "a".repeat(64),
      leaseTokenHash: "b".repeat(64),
      leaseExpiresAt: new Date(Date.now() + 60_000),
    });

    const response = await deleteTaskRequest(parent.id, member.user);

    expect(response.status).toBe(409);
    await expect(
      db.query.taskTable.findFirst({
        where: eq(schema.taskTable.id, parent.id),
      }),
    ).resolves.toMatchObject({ id: parent.id });
    await expect(
      db.query.taskTable.findFirst({
        where: eq(schema.taskTable.id, child.id),
      }),
    ).resolves.toMatchObject({ id: child.id });
  });

  it("refuses to delete a cyclic subtask relation graph", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const { project, columns } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const parent = await insertTask(project.id, columns.todo.id, "Parent", 1);
    const child = await insertTask(project.id, columns.todo.id, "Child", 2);
    await linkSubtask(parent.id, child.id);
    await linkSubtask(child.id, parent.id);

    const response = await deleteTaskRequest(parent.id, member.user);

    expect(response.status).toBe(409);
    await expect(
      db.query.taskTable.findFirst({
        where: eq(schema.taskTable.id, parent.id),
      }),
    ).resolves.toMatchObject({ id: parent.id });
    await expect(
      db.query.taskTable.findFirst({
        where: eq(schema.taskTable.id, child.id),
      }),
    ).resolves.toMatchObject({ id: child.id });
  });
});
