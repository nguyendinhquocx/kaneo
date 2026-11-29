// SPEC-2026-11-28 deadlock investigation: PostgreSQL logged 13 deadlocks in
// 48h; the subtree FOR UPDATE query participates, but the competing lock path
// is not yet conclusively identified. Bound-card, delivery, binding and tree
// relation writers now share a project-scope lock before task-row locks.
// SCOPE NOTE (review 2026-11-28): the burst is a smoke guard (all requests
// succeed and writes persist), not a deterministic reproduction of production
// deadlock. Production logs remain the evidence for incident existence.

import { and, eq, inArray, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { queueCommentDelivery } from "../../apps/api/src/agent-session/delivery-service";
import db, { getDatabasePool, schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { resolveTaskSubtreeScope } from "../../apps/api/src/share/task-share-access";
import { lockBindingProjectScope } from "../../apps/api/src/task/lock-binding-project-scope";
import { lockProjectTaskLanes } from "../../apps/api/src/task/lock-project-task-lanes";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  seedSessionPresence,
} from "./helpers/fixtures";

const SESSION_ID = "pi-scope-lock-session";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitForLockWaiter(applicationName: string) {
  const pool = getDatabasePool();
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const result = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM pg_stat_activity
       WHERE application_name = $1 AND wait_event_type = 'Lock'`,
      [applicationName],
    );
    if (Number(result.rows[0]?.count ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Postgres did not report lock wait for ${applicationName}`);
}

type ScopeLockTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function transactionBackendPid(
  tx: ScopeLockTransaction,
): Promise<number> {
  const result = await tx.execute(sql`select pg_backend_pid()::int as pid`);
  const rows = (result as { rows?: Array<{ pid: number }> }).rows ?? [];
  if (!rows[0]) throw new Error("Could not read blocker transaction PID");
  return Number(rows[0].pid);
}

async function waitForSqlLockWaiter(queryFragment: string, blockerPid: number) {
  const pool = getDatabasePool();
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const result = await pool.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM pg_stat_activity AS waiter
       WHERE wait_event_type = 'Lock'
         AND query ILIKE $1
         AND $2::int = ANY(pg_blocking_pids(waiter.pid))`,
      [`%${queryFragment}%`, blockerPid],
    );
    if (Number(result.rows[0]?.count ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `Postgres did not report a query blocked by PID ${blockerPid} containing ${queryFragment}`,
  );
}

async function bindCard(
  app: ReturnType<typeof createApp>["app"],
  taskId: string,
  userId: string,
  sessionId = SESSION_ID,
) {
  const [principal] = await db
    .insert(schema.agentPrincipalTable)
    .values({
      userId,
      runtimeId: `pi-scope-lock-${Math.random().toString(36).slice(2, 8)}`,
      hostId: "test-host",
      scopes: ["run:claim"],
      isActive: true,
    })
    .returning();
  if (!principal) throw new Error("Principal fixture failed to create");
  await seedSessionPresence({
    userId,
    sessionId,
    agentPrincipalId: principal.id,
  });
  const response = await app.request("/api/agent-session/bindings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      taskId,
      agentPrincipalId: principal.id,
      sessionId,
    }),
  });
  if (response.status !== 200) {
    throw new Error(
      `bind failed ${response.status}: '${await response.text()}'`,
    );
  }
  return (await response.json()) as {
    bindingId: string;
    bindingGeneration: number;
  };
}

async function createTaskEditLink(
  app: ReturnType<typeof createApp>["app"],
  taskId: string,
) {
  const response = await app.request("/api/share-manage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      resourceType: "task",
      resourceId: taskId,
      permission: "edit",
    }),
  });
  if (response.status !== 200) {
    throw new Error(
      `task edit link failed ${response.status}: ${await response.text()}`,
    );
  }
  return (await response.json()) as { token: string };
}

async function beginHeldSubtaskDetach(
  projectId: string,
  parentTaskId: string,
  childTaskId: string,
) {
  const ready = deferred();
  const release = deferred();
  const blockerPid = deferred<number>();
  const transaction = db.transaction(async (tx) => {
    await lockBindingProjectScope(tx, [projectId]);
    blockerPid.resolve(await transactionBackendPid(tx));
    const [parent] = await tx
      .select({ contentRevision: schema.taskTable.contentRevision })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, parentTaskId))
      .for("update")
      .limit(1);
    const [edge] = await tx
      .select({ id: schema.taskRelationTable.id })
      .from(schema.taskRelationTable)
      .where(
        and(
          eq(schema.taskRelationTable.sourceTaskId, parentTaskId),
          eq(schema.taskRelationTable.targetTaskId, childTaskId),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      )
      .for("update")
      .limit(1);
    if (!parent || !edge) throw new Error("Subtask detach fixture missing");
    await tx
      .delete(schema.taskRelationTable)
      .where(eq(schema.taskRelationTable.id, edge.id));
    await tx
      .update(schema.taskTable)
      .set({ contentRevision: parent.contentRevision + 1 })
      .where(eq(schema.taskTable.id, parentTaskId));
    ready.resolve();
    await release.promise;
  });
  return {
    ready: ready.promise,
    blockerPid: blockerPid.promise,
    release: () => release.resolve(),
    transaction,
  };
}

async function seedSubtree(projectId: string) {
  const [root] = await db
    .insert(schema.taskTable)
    .values({
      projectId,
      title: "Scope lock root",
      status: "to-do",
      number: null,
    })
    .returning();
  if (!root) throw new Error("Root fixture failed to create");
  const children = await db
    .insert(schema.taskTable)
    .values(
      Array.from({ length: 5 }, (_, index) => ({
        projectId,
        title: `Scope lock child ${index}`,
        status: "to-do",
        number: null,
      })),
    )
    .returning();
  await db.insert(schema.taskRelationTable).values(
    children.map((child) => ({
      sourceTaskId: root.id,
      targetTaskId: child.id,
      relationType: "subtask",
    })),
  );
  return { root, children };
}

describe("API integration: binding-scope lock under concurrent writes", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("uses its transaction connection when the rest of the pool is checked out", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const { root } = await seedSubtree(project.id);
    const pool = getDatabasePool();
    const heldClients = [];
    const maxConnections = pool.options.max ?? 20;

    try {
      // Leave exactly one pool connection for the transaction. Any hidden
      // global-db query from inside resolveTaskSubtreeScope will wait for a
      // 21st connection and hit connectionTimeoutMillis; tx-bound checks must
      // continue on the transaction's already-checked-out client.
      for (let index = 0; index < maxConnections - 1; index++) {
        heldClients.push(await pool.connect());
      }
      const scope = await db.transaction((tx) =>
        resolveTaskSubtreeScope(root.id, project.id, tx),
      );
      expect(scope.tasks.map((task) => task.id)).toContain(root.id);
      expect(scope.manifestProject).toBe(false);
    } finally {
      for (const client of heldClients) client.release();
    }
  }, 15_000);

  it("keeps delivery permission checks on the transaction client at pool capacity", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const { root } = await seedSubtree(project.id);
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const binding = await bindCard(app, root.id, admin.user.id);
    const [comment] = await db
      .insert(schema.activityTable)
      .values({
        taskId: root.id,
        type: "comment",
        userId: admin.user.id,
        content: "Delivery pool-capacity regression",
      })
      .returning({ id: schema.activityTable.id });
    if (!comment) throw new Error("Comment fixture failed");

    const pool = getDatabasePool();
    const heldClients = [];
    const maxConnections = pool.options.max ?? 20;
    try {
      for (let index = 0; index < maxConnections - 1; index += 1) {
        heldClients.push(await pool.connect());
      }
      const queued = await queueCommentDelivery({
        userId: admin.user.id,
        bindingId: binding.bindingId,
        sessionId: SESSION_ID,
        generation: binding.bindingGeneration,
        commentId: comment.id,
        clientActionKey: "delivery-pool-capacity-regression",
      });
      expect(queued.duplicate).toBe(false);
      expect(queued.receipt.state).toBe("queued");
    } finally {
      for (const client of heldClients) client.release();
    }
  }, 15_000);

  it("waits for the project row before taking the shared advisory lock", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const blockerReady = deferred();
    const releaseBlocker = deferred();
    const waiterStarted = deferred();
    const waiterAcquired = deferred();
    const applicationName = "scope-project-order-waiter";

    const blocker = db.transaction(async (tx) => {
      await lockProjectTaskLanes(tx, [project.id]);
      blockerReady.resolve();
      await releaseBlocker.promise;
    });
    let waiter: Promise<void> | undefined;
    try {
      await blockerReady.promise;
      waiter = db.transaction(async (tx) => {
        await tx.execute(
          sql`select set_config('application_name', ${applicationName}, true)`,
        );
        waiterStarted.resolve();
        await lockBindingProjectScope(tx, [project.id]);
        waiterAcquired.resolve();
      });
      await waiterStarted.promise;
      await waitForLockWaiter(applicationName);
      const advisory = await getDatabasePool().query<{ granted: boolean }>(
        `SELECT COALESCE(bool_or(l.granted), false) AS granted
         FROM pg_locks l JOIN pg_stat_activity a USING (pid)
         WHERE a.application_name = $1 AND l.locktype = 'advisory'`,
        [applicationName],
      );
      expect(advisory.rows[0]?.granted).toBe(false);
      releaseBlocker.resolve();
      await blocker;
      await waiter;
      await waiterAcquired.promise;
    } finally {
      releaseBlocker.resolve();
      await blocker;
      await waiter?.catch(() => {});
    }
  }, 15_000);

  it.each(["commit", "rollback"] as const)(
    "releases the project advisory lock after %s",
    async (finish) => {
      const admin = await createWorkspaceMember({ role: "admin" });
      const { project } = await createProjectFixture({
        workspaceId: admin.workspace.id,
      });
      const holderReady = deferred();
      const releaseHolder = deferred();
      const waiterStarted = deferred();
      const waiterAcquired = deferred();
      const applicationName = `scope-release-${finish}`;

      const holder = db.transaction(async (tx) => {
        await lockBindingProjectScope(tx, [project.id]);
        holderReady.resolve();
        await releaseHolder.promise;
        if (finish === "rollback") throw new Error("intentional rollback");
      });
      const holderResult = holder.then(
        () => null,
        (error) => error,
      );
      let waiter: Promise<void> | undefined;
      try {
        await holderReady.promise;
        waiter = db.transaction(async (tx) => {
          await tx.execute(
            sql`select set_config('application_name', ${applicationName}, true)`,
          );
          waiterStarted.resolve();
          await lockBindingProjectScope(tx, [project.id]);
          waiterAcquired.resolve();
        });
        await waiterStarted.promise;
        await waitForLockWaiter(applicationName);
        releaseHolder.resolve();
        const holderError = await holderResult;
        if (finish === "rollback") {
          expect(holderError).toBeInstanceOf(Error);
        } else {
          expect(holderError).toBeNull();
        }
        await waiter;
        await waiterAcquired.promise;
      } finally {
        releaseHolder.resolve();
        await holderResult;
        await waiter?.catch(() => {});
      }
    },
  );

  it("handles concurrent writes from distinct bindings in one project", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const { root } = await seedSubtree(project.id);
    const [otherRoot] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Independent scope-lock root",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!otherRoot) throw new Error("Independent root fixture failed");
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const parentBinding = await bindCard(app, root.id, admin.user.id);
    const childBinding = await bindCard(
      app,
      otherRoot.id,
      admin.user.id,
      "pi-scope-lock-independent-session",
    );
    const requests = [
      ...Array.from({ length: 8 }, (_, index) =>
        app.request("/api/agent-session/card/comments/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            bindingId: parentBinding.bindingId,
            sessionId: SESSION_ID,
            generation: parentBinding.bindingGeneration,
            content: `parent-binding-${index}`,
          }),
        }),
      ),
      ...Array.from({ length: 8 }, (_, index) =>
        app.request("/api/agent-session/card/comments/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            bindingId: childBinding.bindingId,
            sessionId: "pi-scope-lock-independent-session",
            generation: childBinding.bindingGeneration,
            content: `independent-binding-${index}`,
          }),
        }),
      ),
    ];
    const statuses = await Promise.all(
      requests.map(async (request) => (await request).status),
    );
    expect(statuses).toEqual(Array(16).fill(200));

    const persisted = await db
      .select({ id: schema.activityTable.id })
      .from(schema.activityTable)
      .where(inArray(schema.activityTable.taskId, [root.id, otherRoot.id]));
    expect(persisted.length).toBe(16);
  }, 20_000);

  it("rejects a relation when an endpoint moves after the preflight snapshot", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const sourceProjectFixture = await createProjectFixture({
      workspaceId: admin.workspace.id,
      name: "Relation source project",
    });
    const targetProjectFixture = await createProjectFixture({
      workspaceId: admin.workspace.id,
      name: "Relation target project",
    });
    const [source] = await db
      .insert(schema.taskTable)
      .values({
        projectId: sourceProjectFixture.project.id,
        title: "Task about to move",
        status: "to-do",
        number: null,
      })
      .returning();
    const [target] = await db
      .insert(schema.taskTable)
      .values({
        projectId: sourceProjectFixture.project.id,
        title: "Relation target",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!source || !target) throw new Error("Task fixture failed to create");

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const moverReady = deferred();
    const moverPid = deferred<number>();
    const releaseMover = deferred();
    const mover = db.transaction(async (tx) => {
      await lockProjectTaskLanes(tx, [
        sourceProjectFixture.project.id,
        targetProjectFixture.project.id,
      ]);
      moverPid.resolve(await transactionBackendPid(tx));
      await tx
        .update(schema.taskTable)
        .set({
          projectId: targetProjectFixture.project.id,
          columnId: null,
          position: 0,
        })
        .where(eq(schema.taskTable.id, source.id));
      moverReady.resolve();
      await releaseMover.promise;
    });
    let relationRequest: Promise<Response> | undefined;
    try {
      await moverReady.promise;
      // The route's non-transactional preflight still sees the committed source
      // project. Its transactional KEY SHARE then waits behind this move.
      relationRequest = app.request("/api/task-relation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sourceTaskId: source.id,
          targetTaskId: target.id,
          relationType: "subtask",
          expectedParentContentRevision: 1,
        }),
      });
      await waitForSqlLockWaiter("FOR KEY SHARE", await moverPid.promise);
      releaseMover.resolve();
      await mover;
      const response = await relationRequest;
      expect(response.status).toBe(409);
      const [relation] = await db
        .select({ id: schema.taskRelationTable.id })
        .from(schema.taskRelationTable)
        .where(
          and(
            eq(schema.taskRelationTable.sourceTaskId, source.id),
            eq(schema.taskRelationTable.targetTaskId, target.id),
          ),
        );
      expect(relation).toBeUndefined();
    } finally {
      releaseMover.resolve();
      await mover;
      await relationRequest?.catch(() => {});
    }
  }, 20_000);

  it("rejects binding roots whose existing multi-parent scopes intersect", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const tasks = await db
      .insert(schema.taskTable)
      .values([
        {
          projectId: project.id,
          title: "Root A",
          status: "to-do",
          number: null,
        },
        {
          projectId: project.id,
          title: "Root B",
          status: "to-do",
          number: null,
        },
        {
          projectId: project.id,
          title: "Shared descendant C",
          status: "to-do",
          number: null,
        },
      ])
      .returning();
    const [rootA, rootB, shared] = tasks;
    if (!rootA || !rootB || !shared) throw new Error("Task fixture failed");
    await db.insert(schema.taskRelationTable).values([
      {
        sourceTaskId: rootA.id,
        targetTaskId: shared.id,
        relationType: "subtask",
        position: 0,
      },
      {
        sourceTaskId: rootB.id,
        targetTaskId: shared.id,
        relationType: "subtask",
        position: 0,
      },
    ]);
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    await bindCard(app, rootA.id, admin.user.id);
    await expect(
      bindCard(app, rootB.id, admin.user.id, "pi-scope-lock-overlap-session"),
    ).rejects.toThrow("bind failed 409");
    const activeBindings = await db
      .select({ id: schema.agentSessionBindingTable.id })
      .from(schema.agentSessionBindingTable)
      .where(eq(schema.agentSessionBindingTable.status, "active"));
    expect(activeBindings).toHaveLength(1);
  }, 20_000);

  it("prevents moving a bound root or descendant out of its tree", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project: sourceProject } = await createProjectFixture({
      workspaceId: admin.workspace.id,
      name: "Active binding source",
    });
    const { project: destinationProject } = await createProjectFixture({
      workspaceId: admin.workspace.id,
      name: "Active binding destination",
    });
    const { root, children } = await seedSubtree(sourceProject.id);
    const child = children[0];
    if (!child) throw new Error("Child fixture failed to create");
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    await bindCard(app, root.id, admin.user.id);

    for (const task of [root, child]) {
      const response = await app.request(`/api/task/move/${task.id}`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          destinationProjectId: destinationProject.id,
          expectedContentRevision: task.contentRevision,
        }),
      });
      expect(response.status).toBe(409);
    }
    const rows = await db
      .select({
        id: schema.taskTable.id,
        projectId: schema.taskTable.projectId,
      })
      .from(schema.taskTable)
      .where(inArray(schema.taskTable.id, [root.id, child.id]));
    expect(rows).toHaveLength(2);
    expect(rows.every((task) => task.projectId === sourceProject.id)).toBe(
      true,
    );
  }, 20_000);

  it("blocks single, bulk, and full-share deletes inside an active binding tree", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const { root, children } = await seedSubtree(project.id);
    const child = children[0];
    if (!child) throw new Error("Child fixture failed to create");
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    await bindCard(app, root.id, admin.user.id);

    const singleDelete = await app.request(`/api/task/${child.id}`, {
      method: "DELETE",
    });
    expect(singleDelete.status).toBe(409);
    const bulkDelete = await app.request("/api/task/bulk", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskIds: [child.id], operation: "delete" }),
    });
    expect(bulkDelete.status).toBe(409);

    const fullLinkResponse = await app.request("/api/share-manage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        resourceType: "project",
        resourceId: project.id,
        permission: "full",
      }),
    });
    expect(fullLinkResponse.status).toBe(200);
    const fullLink = (await fullLinkResponse.json()) as { token: string };
    const fullShareDelete = await app.request(
      `/api/share/project/${fullLink.token}/task/${child.id}`,
      { method: "DELETE" },
    );
    expect(fullShareDelete.status).toBe(409);

    const [stillThere] = await db
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, child.id));
    expect(stillThere).toBeDefined();
  }, 20_000);

  it("rejects task-share subtask creation inside an active binding tree", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const { root, children } = await seedSubtree(project.id);
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    await bindCard(app, root.id, admin.user.id);
    const linkResponse = await app.request("/api/share-manage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        resourceType: "task",
        resourceId: root.id,
        permission: "edit",
      }),
    });
    expect(linkResponse.status).toBe(200);
    const link = (await linkResponse.json()) as { token: string };

    const response = await app.request(
      `/api/share/task/${link.token}/task/${root.id}/subtasks`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedParentContentRevision: 1,
          title: "Must be rejected while bound",
        }),
      },
    );
    expect(response.status).toBe(409);
    const relations = await db
      .select({ id: schema.taskRelationTable.id })
      .from(schema.taskRelationTable)
      .where(eq(schema.taskRelationTable.sourceTaskId, root.id));
    expect(relations).toHaveLength(children.length);
  }, 20_000);

  it("re-resolves scope after a detached parent loses its share edge", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const { root, children } = await seedSubtree(project.id);
    const child = children[0];
    if (!child) throw new Error("Child fixture failed to create");
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const link = await createTaskEditLink(app, root.id);
    const detach = await beginHeldSubtaskDetach(project.id, root.id, child.id);
    let request: Promise<Response> | undefined;
    try {
      await detach.ready;
      request = app.request(
        `/api/share/task/${link.token}/task/${child.id}/subtasks`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            expectedParentContentRevision: child.contentRevision,
            title: "Detached parent must not be writable",
          }),
        },
      );
      await waitForSqlLockWaiter("FOR UPDATE", await detach.blockerPid);
      detach.release();
      await detach.transaction;
      const response = await request;
      expect(response.status).toBe(404);
      const [created] = await db
        .select({ id: schema.taskTable.id })
        .from(schema.taskTable)
        .where(
          eq(schema.taskTable.title, "Detached parent must not be writable"),
        );
      expect(created).toBeUndefined();
    } finally {
      detach.release();
      await detach.transaction;
      await request?.catch(() => {});
    }
  }, 20_000);

  it("rejects reordering an in-tree edge after an ancestor is detached", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const { root, children } = await seedSubtree(project.id);
    const child = children[0];
    if (!child) throw new Error("Child fixture failed to create");
    const [grandchild] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Nested scope lock grandchild",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!grandchild) throw new Error("Grandchild fixture failed to create");
    const [nestedEdge] = await db
      .insert(schema.taskRelationTable)
      .values({
        sourceTaskId: child.id,
        targetTaskId: grandchild.id,
        relationType: "subtask",
        position: 5,
      })
      .returning({ id: schema.taskRelationTable.id });
    if (!nestedEdge) throw new Error("Nested edge fixture failed");
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const link = await createTaskEditLink(app, root.id);
    const detach = await beginHeldSubtaskDetach(project.id, root.id, child.id);
    let request: Promise<Response> | undefined;
    try {
      await detach.ready;
      request = app.request(
        `/api/share/task/${link.token}/subtask-relations/${nestedEdge.id}/position`,
        {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            position: 0,
            expectedParentContentRevision: child.contentRevision,
          }),
        },
      );
      await waitForSqlLockWaiter(
        "pg_advisory_xact_lock",
        await detach.blockerPid,
      );
      detach.release();
      await detach.transaction;
      const response = await request;
      expect(response.status).toBe(404);
      const [remaining] = await db
        .select({
          id: schema.taskRelationTable.id,
          position: schema.taskRelationTable.position,
        })
        .from(schema.taskRelationTable)
        .where(eq(schema.taskRelationTable.id, nestedEdge.id));
      expect(remaining).toEqual({ id: nestedEdge.id, position: 5 });
      const [freshChild] = await db
        .select({ contentRevision: schema.taskTable.contentRevision })
        .from(schema.taskTable)
        .where(eq(schema.taskTable.id, child.id));
      expect(freshChild?.contentRevision).toBe(child.contentRevision);
    } finally {
      detach.release();
      await detach.transaction;
      await request?.catch(() => {});
    }
  }, 20_000);

  it("rejects joining two task trees already bound to separate sessions", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const { root: firstRoot } = await seedSubtree(project.id);
    const [secondRoot] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Second active binding root",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!secondRoot) throw new Error("Second root fixture failed");
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    await bindCard(app, firstRoot.id, admin.user.id);
    await bindCard(
      app,
      secondRoot.id,
      admin.user.id,
      "pi-scope-lock-second-root-session",
    );

    const response = await app.request("/api/task-relation", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sourceTaskId: firstRoot.id,
        targetTaskId: secondRoot.id,
        relationType: "subtask",
        expectedParentContentRevision: 1,
      }),
    });
    expect(response.status).toBe(409);
    const relations = await db
      .select({ id: schema.taskRelationTable.id })
      .from(schema.taskRelationTable)
      .where(
        and(
          eq(schema.taskRelationTable.sourceTaskId, firstRoot.id),
          eq(schema.taskRelationTable.targetTaskId, secondRoot.id),
        ),
      );
    expect(relations).toHaveLength(0);
  }, 20_000);

  it("survives a parallel comment burst on one subtree", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const { root, children } = await seedSubtree(project.id);
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const binding = await bindCard(app, root.id, admin.user.id);
    const body = {
      bindingId: binding.bindingId,
      sessionId: SESSION_ID,
      generation: binding.bindingGeneration,
    };

    // 12 concurrent root comments + 5 concurrent subtask comments, all on the
    // same subtree. This is a stress smoke test, not the proven production shape.
    const requests = [
      ...Array.from({ length: 12 }, (_, index) =>
        app.request("/api/agent-session/card/comments/create", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ...body, content: `burst root ${index}` }),
        }),
      ),
      ...children.map((child, index) =>
        app.request(
          `/api/agent-session/card/subtasks/${child.id}/comments/create`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              bindingId: binding.bindingId,
              sessionId: SESSION_ID,
              generation: binding.bindingGeneration,
              content: `burst child ${index}`,
            }),
          },
        ),
      ),
    ];
    const settled = await Promise.all(
      requests.map((r) => r.then((res) => res.status)),
    );
    const failures = settled.filter((status) => status !== 200);
    expect(failures).toEqual([]);

    const persistedRoot = await db
      .select({ id: schema.activityTable.id })
      .from(schema.activityTable)
      .where(eq(schema.activityTable.taskId, root.id));
    expect(persistedRoot.length).toBe(12);
    // Every child comment must persist too — the burst covers both entry
    // points (root card + subtask comments) sharing one scope lock.
    const persistedChildren = await db
      .select({ id: schema.activityTable.id })
      .from(schema.activityTable)
      .where(
        inArray(
          schema.activityTable.taskId,
          children.map((c) => c.id),
        ),
      );
    expect(persistedChildren.length).toBe(children.length);
  }, 20_000);
});
