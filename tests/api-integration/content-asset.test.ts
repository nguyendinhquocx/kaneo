import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";

// SPEC-2026-12-06 T4: document finalize now HEADs the staged object and
// conditionally copies it to an immutable finalized key, so the fixture
// stages objects in an in-memory map mirroring ticket -> PUT -> HEAD ->
// conditional copy -> destination HEAD.
const storageMocks = vi.hoisted(() => ({
  deleteS3Object: vi.fn(async () => {}),
  staged: new Map<
    string,
    { contentType: string; contentLength: number; etag: string }
  >(),
  copies: [] as Array<{ sourceKey: string; destKey: string; etag: string }>,
  getPrivateObjectMeta: vi.fn(async (key: string) => {
    const object = storageMocks.staged.get(key);
    if (!object) throw new Error("NotFound");
    return object;
  }),
  copyPrivateObjectConditional: vi.fn(
    async (sourceKey: string, destKey: string, etag: string) => {
      const object = storageMocks.staged.get(sourceKey);
      if (!object || object.etag !== etag)
        throw new Error("PreconditionFailed");
      storageMocks.copies.push({ sourceKey, destKey, etag });
      storageMocks.staged.set(destKey, { ...object });
    },
  ),
  getPrivateObjectPrefix: vi.fn(
    async () => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
  ),
}));

vi.mock("../../apps/api/src/storage/s3", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../apps/api/src/storage/s3")>();
  return {
    ...actual,
    deleteS3Object: storageMocks.deleteS3Object,
    getPrivateObjectMeta: storageMocks.getPrivateObjectMeta,
    copyPrivateObjectConditional: storageMocks.copyPrivateObjectConditional,
    getPrivateObjectPrefix: storageMocks.getPrivateObjectPrefix,
  };
});

import db, { getDatabasePool, schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import {
  buildContentAssetObjectKey,
  buildObjectKey,
} from "../../apps/api/src/storage/s3";
import { lockBindingProjectScope } from "../../apps/api/src/task/lock-binding-project-scope";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

async function hashApiKeyForTest(key: string): Promise<string> {
  const hash = createHash("sha256").update(key).digest();
  return hash
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

async function seedApiKey(
  userId: string,
  permissions: Record<string, string[]>,
) {
  const rawKey = `content_asset_${randomUUID()}`;
  const now = new Date();
  const [apiKey] = await db
    .insert(schema.apikeyTable)
    .values({
      referenceId: userId,
      userId,
      key: await hashApiKeyForTest(rawKey),
      name: "Content asset race key",
      start: rawKey.slice(0, 12),
      prefix: "kaneo",
      enabled: true,
      expiresAt: new Date(now.getTime() + 60 * 60 * 1000),
      createdAt: now,
      updatedAt: now,
      permissions: JSON.stringify(permissions),
    })
    .returning({ id: schema.apikeyTable.id });
  if (!apiKey) throw new Error("API key fixture failed to create");
  return { rawKey, apiKeyId: apiKey.id };
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type ContentAssetTransaction = Parameters<
  Parameters<typeof db.transaction>[0]
>[0];

async function transactionBackendPid(
  tx: ContentAssetTransaction,
): Promise<number> {
  const result = await tx.execute(sql`select pg_backend_pid()::int as pid`);
  const rows = (result as { rows?: Array<{ pid: number }> }).rows ?? [];
  if (!rows[0]) throw new Error("Could not read blocker transaction PID");
  return Number(rows[0].pid);
}

async function waitForSqlLockWaiter(
  queryFragment: string,
  blockerPid: number,
): Promise<number> {
  const pool = getDatabasePool();
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const result = await pool.query<{ pid: number }>(
      `SELECT waiter.pid
       FROM pg_stat_activity AS waiter
       WHERE wait_event_type = 'Lock'
         AND query ILIKE $1
         AND $2::int = ANY(pg_blocking_pids(waiter.pid))
       ORDER BY waiter.query_start
       LIMIT 1`,
      [`%${queryFragment}%`, blockerPid],
    );
    if (result.rows[0]) return Number(result.rows[0].pid);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `Postgres did not report a query blocked by PID ${blockerPid}`,
  );
}

const s3Env = {
  S3_ENDPOINT: "https://storage.example.test",
  S3_BUCKET: "test-bucket",
  S3_ACCESS_KEY_ID: "test-access-key",
  S3_SECRET_ACCESS_KEY: "test-secret-key",
  S3_MAX_IMAGE_UPLOAD_BYTES: String(10 * 1024 * 1024),
};

afterEach(() => {
  storageMocks.staged.clear();
  storageMocks.copies.length = 0;
  for (const key of Object.keys(s3Env)) delete process.env[key];
  delete process.env.S3_KEY_PREFIX;
});

describe("API integration: resource-scoped content assets", () => {
  it("presigns and finalizes document and project-less goal-note files", async () => {
    await resetTestDatabase();
    Object.assign(process.env, s3Env);
    delete process.env.S3_KEY_PREFIX;

    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const [document] = await db
      .insert(schema.documentTable)
      .values({ projectId: project.id, title: "Doc", content: "" })
      .returning();
    const [goal] = await db
      .insert(schema.goalTable)
      .values({
        workspaceId: member.workspace.id,
        ownerUserId: member.user.id,
        name: "Personal goal",
        visibility: "private",
        projectId: null,
      })
      .returning();
    const [checkin] = await db
      .insert(schema.goalCheckinTable)
      .values({
        goalId: goal.id,
        checkInDate: "2026-10-20",
        completed: false,
        note: "",
      })
      .returning();
    if (!document || !goal || !checkin) {
      throw new Error("Failed to create content asset fixtures");
    }

    mockAuthenticatedSession(member.user);
    const { app } = createApp();

    const documentContext = {
      ownerType: "document",
      ownerId: document.id,
      filename: "notes.pdf",
      contentType: "application/pdf",
      size: 1024,
    };
    const documentUpload = await app.request("/api/content-asset/upload", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(documentContext),
    });
    expect(documentUpload.status).toBe(200);
    const documentPlan = (await documentUpload.json()) as {
      key: string;
      uploadUrl: string;
      headers: Record<string, string>;
    };
    expect(documentPlan.key).toContain(
      `workspace/${member.workspace.id}/content/document/${document.id}/`,
    );

    // Simulate the client PUT into the staged (temporary) object.
    storageMocks.staged.set(documentPlan.key, {
      contentType: "application/pdf",
      contentLength: documentContext.size,
      etag: '"staged-v1"',
    });
    const documentFinalize = await app.request("/api/content-asset/finalize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...documentContext, key: documentPlan.key }),
    });
    expect(documentFinalize.status).toBe(200);
    const documentAsset = (await documentFinalize.json()) as {
      id: string;
      kind: string;
      url: string;
    };
    expect(documentAsset.kind).toBe("attachment");
    expect(documentAsset.url).toContain(`/asset/${documentAsset.id}`);
    // SPEC-2026-12-06 T4: published row points at the immutable finalized
    // key (never the presigned temporary key), with a pending deadline.
    expect(storageMocks.copies).toHaveLength(1);
    const [storedDocumentAsset] = await db
      .select()
      .from(schema.assetTable)
      .where(eq(schema.assetTable.id, documentAsset.id))
      .limit(1);
    expect(storageMocks.copies[0]?.destKey).toBe(
      storedDocumentAsset?.objectKey,
    );
    expect(storedDocumentAsset?.objectKey).toContain(
      `/finalized/document/${document.id}/`,
    );
    expect(storedDocumentAsset?.sourceObjectKey).toBe(documentPlan.key);
    expect(storedDocumentAsset?.pendingUntil).not.toBeNull();

    const goalContext = {
      ownerType: "goal_checkin",
      ownerId: checkin.id,
      filename: "practice.png",
      contentType: "image/png",
      size: 2048,
    };
    const goalKey = buildContentAssetObjectKey({
      workspaceId: member.workspace.id,
      ownerType: "goal_checkin",
      ownerId: checkin.id,
      filename: goalContext.filename,
      contentType: goalContext.contentType,
    });
    const goalFinalize = await app.request("/api/content-asset/finalize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...goalContext, key: goalKey }),
    });
    expect(goalFinalize.status).toBe(200);
    const goalAsset = (await goalFinalize.json()) as {
      id: string;
      kind: string;
    };
    expect(goalAsset.kind).toBe("image");

    const [storedGoalAsset] = await db
      .select()
      .from(schema.assetTable)
      .where(eq(schema.assetTable.id, goalAsset.id))
      .limit(1);
    expect(storedGoalAsset?.workspaceId).toBe(member.workspace.id);
    expect(storedGoalAsset?.projectId).toBeNull();
    expect(storedGoalAsset?.goalCheckinId).toBe(checkin.id);
    expect(storedGoalAsset?.taskId).toBeNull();
  });

  it("rejects an upload key from another resource and validates its size", async () => {
    await resetTestDatabase();
    Object.assign(process.env, s3Env);

    const member = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const [document] = await db
      .insert(schema.documentTable)
      .values({ projectId: project.id, title: "Doc", content: "" })
      .returning();
    if (!document) throw new Error("Failed to create document fixture");

    mockAuthenticatedSession(member.user);
    const { app } = createApp();
    const wrongKey = buildContentAssetObjectKey({
      workspaceId: member.workspace.id,
      ownerType: "document",
      ownerId: "different-document",
      filename: "notes.txt",
      contentType: "text/plain",
    });
    const wrongOwner = await app.request("/api/content-asset/finalize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerType: "document",
        ownerId: document.id,
        key: wrongKey,
        filename: "notes.txt",
        contentType: "text/plain",
        size: 100,
      }),
    });
    expect(wrongOwner.status).toBe(400);

    const tooLarge = await app.request("/api/content-asset/upload", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerType: "document",
        ownerId: document.id,
        filename: "notes.pdf",
        contentType: "application/pdf",
        size: 50 * 1024 * 1024,
      }),
    });
    expect(tooLarge.status).toBe(400);
  });

  it("finalizes a goal check-in before concurrent goal deletion without a lock cycle", async () => {
    await resetTestDatabase();
    Object.assign(process.env, s3Env);
    delete process.env.S3_KEY_PREFIX;

    const owner = await createWorkspaceMember({ role: "admin" });
    const collaborator = await createWorkspaceMember({ role: "member" });
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: owner.workspace.id,
      userId: collaborator.user.id,
      role: "member",
      joinedAt: new Date(),
    });
    const [goal] = await db
      .insert(schema.goalTable)
      .values({
        workspaceId: owner.workspace.id,
        ownerUserId: owner.user.id,
        name: "Goal delete/finalize race",
        visibility: "workspace",
        projectId: null,
      })
      .returning();
    if (!goal) throw new Error("Goal fixture failed to create");
    const [checkin] = await db
      .insert(schema.goalCheckinTable)
      .values({
        goalId: goal.id,
        checkInDate: "2026-10-20",
        completed: false,
        note: "",
      })
      .returning();
    if (!checkin) throw new Error("Check-in fixture failed to create");

    mockAuthenticatedSession(collaborator.user);
    const { app } = createApp();
    const filename = "goal-race.pdf";
    const key = buildContentAssetObjectKey({
      workspaceId: owner.workspace.id,
      ownerType: "goal_checkin",
      ownerId: checkin.id,
      filename,
      contentType: "application/pdf",
    });
    const s3DeleteKey = deferred<string>();
    storageMocks.deleteS3Object.mockClear();
    storageMocks.deleteS3Object.mockImplementation(async (objectKey) => {
      s3DeleteKey.resolve(objectKey);
    });
    const blockerPid = deferred<number>();
    const blockerReady = deferred();
    const releaseCheckin = deferred();
    const blocker = db.transaction(async (tx) => {
      await tx
        .select({ id: schema.goalCheckinTable.id })
        .from(schema.goalCheckinTable)
        .where(eq(schema.goalCheckinTable.id, checkin.id))
        .for("update")
        .limit(1);
      blockerPid.resolve(await transactionBackendPid(tx));
      blockerReady.resolve();
      await releaseCheckin.promise;
    });
    let finalizeRequest: Promise<Response> | undefined;
    let deleteRequest: Promise<Response> | undefined;
    try {
      await blockerReady.promise;
      finalizeRequest = app.request("/api/content-asset/finalize", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ownerType: "goal_checkin",
          ownerId: checkin.id,
          key,
          filename,
          contentType: "application/pdf",
          size: 100,
        }),
      });
      const finalizerPid = await waitForSqlLockWaiter(
        "FOR UPDATE",
        await blockerPid.promise,
      );
      mockAuthenticatedSession(owner.user);
      const { app: ownerApp } = createApp();
      deleteRequest = ownerApp.request(`/api/goal/${goal.id}`, {
        method: "DELETE",
      });
      await waitForSqlLockWaiter("FOR UPDATE", finalizerPid);
      releaseCheckin.resolve();
      await blocker;
      const [finalized, deleted] = await Promise.all([
        finalizeRequest,
        deleteRequest,
      ]);
      expect(finalized.status).toBe(200);
      expect(deleted.status).toBe(200);
      expect(await s3DeleteKey.promise).toBe(key);
    } finally {
      releaseCheckin.resolve();
      await blocker;
      await finalizeRequest?.catch(() => {});
      await deleteRequest?.catch(() => {});
    }
  }, 20_000);

  it("rechecks workspace membership after waiting for project scope", async () => {
    await resetTestDatabase();
    Object.assign(process.env, s3Env);
    delete process.env.S3_KEY_PREFIX;

    const owner = await createWorkspaceMember({ role: "admin" });
    const collaborator = await createWorkspaceMember({ role: "member" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: owner.workspace.id,
      userId: collaborator.user.id,
      role: "member",
      joinedAt: new Date(),
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Permission recheck task",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!task) throw new Error("Task fixture failed to create");

    mockAuthenticatedSession(collaborator.user);
    const { app } = createApp();
    const filename = "membership-race.pdf";
    const key = buildContentAssetObjectKey({
      workspaceId: owner.workspace.id,
      ownerType: "task_description",
      ownerId: task.id,
      filename,
      contentType: "application/pdf",
    });
    const blockerPid = deferred<number>();
    const blockerReady = deferred();
    const releaseScope = deferred();
    const blocker = db.transaction(async (tx) => {
      await lockBindingProjectScope(tx, [project.id]);
      blockerPid.resolve(await transactionBackendPid(tx));
      blockerReady.resolve();
      await releaseScope.promise;
    });
    let finalizeRequest: Promise<Response> | undefined;
    try {
      await blockerReady.promise;
      finalizeRequest = app.request("/api/content-asset/finalize", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ownerType: "task_description",
          ownerId: task.id,
          key,
          filename,
          contentType: "application/pdf",
          size: 100,
        }),
      });
      await waitForSqlLockWaiter(
        "pg_advisory_xact_lock",
        await blockerPid.promise,
      );
      await db
        .delete(schema.workspaceUserTable)
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, owner.workspace.id),
            eq(schema.workspaceUserTable.userId, collaborator.user.id),
          ),
        );
      releaseScope.resolve();
      await blocker;
      const response = await finalizeRequest;
      expect(response.status).toBe(403);
      const [asset] = await db
        .select({ id: schema.assetTable.id })
        .from(schema.assetTable)
        .where(eq(schema.assetTable.objectKey, key));
      expect(asset).toBeUndefined();
    } finally {
      releaseScope.resolve();
      await blocker;
      await finalizeRequest?.catch(() => {});
    }
  }, 20_000);

  it("rechecks task-image workspace permission after the project lock", async () => {
    await resetTestDatabase();
    Object.assign(process.env, s3Env);
    delete process.env.S3_KEY_PREFIX;

    const owner = await createWorkspaceMember({ role: "admin" });
    const collaborator = await createWorkspaceMember({ role: "member" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: owner.workspace.id,
      userId: collaborator.user.id,
      role: "member",
      joinedAt: new Date(),
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Task-image permission race",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!task) throw new Error("Task fixture failed to create");

    mockAuthenticatedSession(collaborator.user);
    const { app } = createApp();
    const filename = "permission-race.png";
    const key = buildObjectKey({
      workspaceId: owner.workspace.id,
      projectId: project.id,
      taskId: task.id,
      surface: "description",
      filename,
      contentType: "image/png",
    });
    const blockerPid = deferred<number>();
    const blockerReady = deferred();
    const releaseScope = deferred();
    const blocker = db.transaction(async (tx) => {
      await lockBindingProjectScope(tx, [project.id]);
      blockerPid.resolve(await transactionBackendPid(tx));
      blockerReady.resolve();
      await releaseScope.promise;
    });
    let finalizeRequest: Promise<Response> | undefined;
    try {
      await blockerReady.promise;
      finalizeRequest = app.request(
        `/api/task/image-upload/${task.id}/finalize`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            key,
            filename,
            contentType: "image/png",
            size: 100,
            surface: "description",
          }),
        },
      );
      await waitForSqlLockWaiter(
        "pg_advisory_xact_lock",
        await blockerPid.promise,
      );
      await db
        .delete(schema.workspaceUserTable)
        .where(
          and(
            eq(schema.workspaceUserTable.workspaceId, owner.workspace.id),
            eq(schema.workspaceUserTable.userId, collaborator.user.id),
          ),
        );
      releaseScope.resolve();
      await blocker;
      const response = await finalizeRequest;
      expect(response.status).toBe(403);
      const [asset] = await db
        .select({ id: schema.assetTable.id })
        .from(schema.assetTable)
        .where(eq(schema.assetTable.objectKey, key));
      expect(asset).toBeUndefined();
    } finally {
      releaseScope.resolve();
      await blocker;
      await finalizeRequest?.catch(() => {});
    }
  }, 20_000);

  it.each(["content", "task-image"] as const)(
    "%s finalization rechecks API-key validity and scope after waiting for the project lock",
    async (finalizer) => {
      for (const changedState of ["disabled", "expired", "scope"] as const) {
        await resetTestDatabase();
        Object.assign(process.env, s3Env);
        delete process.env.S3_KEY_PREFIX;

        const member = await createWorkspaceMember({ role: "admin" });
        const { project } = await createProjectFixture({
          workspaceId: member.workspace.id,
        });
        const [task] = await db
          .insert(schema.taskTable)
          .values({
            projectId: project.id,
            title: `API-key ${finalizer} finalize ${changedState}`,
            status: "to-do",
            number: null,
          })
          .returning();
        if (!task) throw new Error("Task fixture failed to create");
        const { rawKey, apiKeyId } = await seedApiKey(member.user.id, {
          task: ["update"],
        });
        const filename = `api-key-${finalizer}-${changedState}.${finalizer === "task-image" ? "png" : "pdf"}`;
        const contentType =
          finalizer === "task-image" ? "image/png" : "application/pdf";
        const key =
          finalizer === "task-image"
            ? buildObjectKey({
                workspaceId: member.workspace.id,
                projectId: project.id,
                taskId: task.id,
                surface: "description",
                filename,
                contentType,
              })
            : buildContentAssetObjectKey({
                workspaceId: member.workspace.id,
                ownerType: "task_description",
                ownerId: task.id,
                filename,
                contentType,
              });
        const requestPath =
          finalizer === "task-image"
            ? `/api/task/image-upload/${task.id}/finalize`
            : "/api/content-asset/finalize";
        const requestBody =
          finalizer === "task-image"
            ? { key, filename, contentType, size: 100, surface: "description" }
            : {
                ownerType: "task_description",
                ownerId: task.id,
                key,
                filename,
                contentType,
                size: 100,
              };
        const blockerPid = deferred<number>();
        const blockerReady = deferred();
        const releaseScope = deferred();
        const blocker = db.transaction(async (tx) => {
          await lockBindingProjectScope(tx, [project.id]);
          blockerPid.resolve(await transactionBackendPid(tx));
          blockerReady.resolve();
          await releaseScope.promise;
        });
        let finalizeRequest: Promise<Response> | undefined;
        try {
          await blockerReady.promise;
          const { app } = createApp();
          finalizeRequest = app.request(requestPath, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-api-key": rawKey,
            },
            body: JSON.stringify(requestBody),
          });
          await waitForSqlLockWaiter(
            "pg_advisory_xact_lock",
            await blockerPid.promise,
          );
          if (changedState === "disabled") {
            await db
              .update(schema.apikeyTable)
              .set({ enabled: false })
              .where(eq(schema.apikeyTable.id, apiKeyId));
          } else if (changedState === "expired") {
            await db
              .update(schema.apikeyTable)
              .set({ expiresAt: new Date(Date.now() - 1) })
              .where(eq(schema.apikeyTable.id, apiKeyId));
          } else {
            await db
              .update(schema.apikeyTable)
              .set({ permissions: JSON.stringify({ task: ["read"] }) })
              .where(eq(schema.apikeyTable.id, apiKeyId));
          }
          releaseScope.resolve();
          await blocker;
          const response = await finalizeRequest;
          expect(response.status).toBe(403);
          const [asset] = await db
            .select({ id: schema.assetTable.id })
            .from(schema.assetTable)
            .where(eq(schema.assetTable.objectKey, key));
          expect(asset).toBeUndefined();
        } finally {
          releaseScope.resolve();
          await blocker;
          await finalizeRequest?.catch(() => {});
        }
      }
    },
    60_000,
  );

  it("rechecks workspace-goal write permission after the goal lock", async () => {
    await resetTestDatabase();
    Object.assign(process.env, s3Env);
    delete process.env.S3_KEY_PREFIX;

    const owner = await createWorkspaceMember({ role: "admin" });
    const collaborator = await createWorkspaceMember({ role: "member" });
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: owner.workspace.id,
      userId: collaborator.user.id,
      role: "member",
      joinedAt: new Date(),
    });
    const [goal] = await db
      .insert(schema.goalTable)
      .values({
        workspaceId: owner.workspace.id,
        ownerUserId: owner.user.id,
        name: "Visibility race goal",
        visibility: "workspace",
        projectId: null,
      })
      .returning();
    if (!goal) throw new Error("Goal fixture failed to create");
    const [checkin] = await db
      .insert(schema.goalCheckinTable)
      .values({
        goalId: goal.id,
        checkInDate: "2026-10-20",
        completed: false,
        note: "",
      })
      .returning();
    if (!checkin) throw new Error("Check-in fixture failed to create");

    mockAuthenticatedSession(collaborator.user);
    const { app } = createApp();
    const filename = "visibility-race.pdf";
    const key = buildContentAssetObjectKey({
      workspaceId: owner.workspace.id,
      ownerType: "goal_checkin",
      ownerId: checkin.id,
      filename,
      contentType: "application/pdf",
    });

    const blockerPid = deferred<number>();
    const blockerReady = deferred();
    const releaseGoal = deferred();
    const blocker = db.transaction(async (tx) => {
      await tx
        .select({ id: schema.goalTable.id })
        .from(schema.goalTable)
        .where(eq(schema.goalTable.id, goal.id))
        .for("update")
        .limit(1);
      await tx
        .update(schema.goalTable)
        .set({ visibility: "private" })
        .where(eq(schema.goalTable.id, goal.id));
      blockerPid.resolve(await transactionBackendPid(tx));
      blockerReady.resolve();
      await releaseGoal.promise;
    });
    let finalizeRequest: Promise<Response> | undefined;
    try {
      await blockerReady.promise;
      finalizeRequest = app.request("/api/content-asset/finalize", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ownerType: "goal_checkin",
          ownerId: checkin.id,
          key,
          filename,
          contentType: "application/pdf",
          size: 100,
        }),
      });
      const lockState = await Promise.race([
        waitForSqlLockWaiter("FOR UPDATE", await blockerPid.promise).then(
          (pid) => ({ kind: "blocked" as const, pid }),
          (error) => ({ kind: "timeout" as const, error }),
        ),
        finalizeRequest.then(async (response) => ({
          kind: "response" as const,
          status: response.status,
          body: await response.text(),
        })),
      ]);
      if (lockState.kind !== "blocked") {
        throw new Error(
          `Expected goal lock wait; got ${JSON.stringify(lockState)}`,
        );
      }
      releaseGoal.resolve();
      await blocker;
      const response = await finalizeRequest;
      expect(response.status).toBe(403);
      const [asset] = await db
        .select({ id: schema.assetTable.id })
        .from(schema.assetTable)
        .where(eq(schema.assetTable.objectKey, key));
      expect(asset).toBeUndefined();
    } finally {
      releaseGoal.resolve();
      await blocker;
      await finalizeRequest?.catch(() => {});
    }
  }, 20_000);
});
