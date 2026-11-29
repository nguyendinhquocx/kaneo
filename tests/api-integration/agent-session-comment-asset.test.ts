import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({
  assertKeyMatches: vi.fn(() => true),
  deleteObject: vi.fn(async (_key: string) => {}),
  getMeta: vi.fn(),
  getPrefix: vi.fn(),
  validateUpload: vi.fn(),
  presign: vi.fn(),
}));

vi.mock("../../apps/api/src/storage/s3", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../apps/api/src/storage/s3")>();
  return {
    ...actual,
    assertContentAssetKeyMatchesContext: storage.assertKeyMatches,
    deleteS3Object: storage.deleteObject,
    getPrivateObjectMeta: storage.getMeta,
    getPrivateObjectPrefix: storage.getPrefix,
    validateFullLinkUploadInput: storage.validateUpload,
    createContentAssetUploadUrl: storage.presign,
  };
});

import { eq, sql } from "drizzle-orm";
import db, { getDatabasePool, schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { createExternalCommentActivity } from "../../apps/api/src/activity/controllers/create-activity";
import { deleteOrphanedAssets } from "../../apps/api/src/storage/cleanup-assets";
import { lockBindingProjectScope } from "../../apps/api/src/task/lock-binding-project-scope";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  seedSessionPresence,
} from "./helpers/fixtures";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type CommentAssetTransaction = Parameters<
  Parameters<typeof db.transaction>[0]
>[0];

async function transactionBackendPid(
  tx: CommentAssetTransaction,
): Promise<number> {
  const result = await tx.execute(sql`select pg_backend_pid()::int as pid`);
  const rows = (result as { rows?: Array<{ pid: number }> }).rows ?? [];
  if (!rows[0]) throw new Error("Could not read transaction PID");
  return Number(rows[0].pid);
}

async function waitForSqlLockWaiter(
  queryFragment: string,
  blockerPid: number,
  excludePid?: number,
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
         AND ($3::int IS NULL OR waiter.pid <> $3::int)
       ORDER BY waiter.query_start
       LIMIT 1`,
      [`%${queryFragment}%`, blockerPid, excludePid ?? null],
    );
    if (result.rows[0]) return Number(result.rows[0].pid);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(
    `No query containing ${queryFragment} blocked by ${blockerPid}`,
  );
}

async function waitForDeletedObjectKey(objectKey: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    if (
      storage.deleteObject.mock.calls.some(
        ([deletedKey]) => deletedKey === objectKey,
      )
    ) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Cleanup did not delete ${objectKey}`);
}

// SPEC-2026-11-10 UAT bug B (iss_20261116113109): uploading an asset bound to
// a specific comment (ownerType=task_comment + ownerId=commentId) previously
// 404ed because the owner resolver only looked the id up in the task table.

const pngSignature = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);

async function bindCard(
  app: ReturnType<typeof createApp>["app"],
  taskId: string,
  userId: string,
) {
  const [principal] = await db
    .insert(schema.agentPrincipalTable)
    .values({
      userId,
      runtimeId: `pi-comment-${Math.random().toString(36).slice(2, 8)}`,
      hostId: "test-host",
      scopes: ["run:claim"],
      isActive: true,
    })
    .returning();
  if (!principal) throw new Error("Principal fixture failed to create");
  // SPEC-2026-11-25 D3: presence required before a web bind.
  await seedSessionPresence({
    userId,
    sessionId: "pi-comment-session",
    agentPrincipalId: principal.id,
  });
  const response = await app.request("/api/agent-session/bindings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      taskId,
      agentPrincipalId: principal.id,
      sessionId: "pi-comment-session",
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

describe("API integration: comment-bound card asset upload (UAT bug B)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    storage.assertKeyMatches.mockReturnValue(true);
    storage.deleteObject.mockClear();
    storage.deleteObject.mockResolvedValue(undefined);
    storage.getMeta.mockResolvedValue({
      contentType: "image/png",
      contentLength: pngSignature.length,
    });
    storage.getPrefix.mockResolvedValue(pngSignature);
    storage.validateUpload.mockImplementation(() => {});
    storage.presign.mockImplementation(async (ctx) => ({
      key: `workspace/${ctx.workspaceId}/content/${ctx.ownerType}/${ctx.ownerId}/image.png`,
      uploadUrl: "https://presigned.example/upload",
      headers: {},
    }));
  });

  it("accepts a comment-scoped upload ticket with ownerId=commentId", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Comment asset root",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!task) throw new Error("Task fixture failed to create");
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const binding = await bindCard(app, task.id, admin.user.id);

    const comment = await app.request(
      "/api/agent-session/card/comments/create",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bindingId: binding.bindingId,
          sessionId: "pi-comment-session",
          generation: binding.bindingGeneration,
          content: "Comment that will own the asset",
        }),
      },
    );
    expect(comment.status).toBe(200);
    const { id: commentId } = (await comment.json()) as { id: string };

    const ticket = await app.request(
      "/api/agent-session/card/assets/upload-ticket",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bindingId: binding.bindingId,
          sessionId: "pi-comment-session",
          generation: binding.bindingGeneration,
          ownerType: "task_comment",
          ownerId: commentId,
          filename: "screenshot.png",
          contentType: "image/png",
          size: pngSignature.length,
        }),
      },
    );
    expect(ticket.status).toBe(200);
    const ticketBody = (await ticket.json()) as { key: string };
    expect(ticketBody.key).toContain(`content/task_comment/${commentId}`);
  });

  it("finalizes a comment-scoped asset onto the owning task", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Comment asset finalize root",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!task) throw new Error("Task fixture failed to create");
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const binding = await bindCard(app, task.id, admin.user.id);

    const comment = await app.request(
      "/api/agent-session/card/comments/create",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bindingId: binding.bindingId,
          sessionId: "pi-comment-session",
          generation: binding.bindingGeneration,
          content: "Comment for finalize",
        }),
      },
    );
    expect(comment.status).toBe(200);
    const { id: commentId } = (await comment.json()) as { id: string };

    const finalize = await app.request(
      "/api/agent-session/card/assets/finalize",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bindingId: binding.bindingId,
          sessionId: "pi-comment-session",
          generation: binding.bindingGeneration,
          ownerType: "task_comment",
          ownerId: commentId,
          key: `workspace/${project.workspaceId}/content/task_comment/${commentId}/image.png`,
          filename: "screenshot.png",
          contentType: "image/png",
          size: pngSignature.length,
        }),
      },
    );
    expect(finalize.status).toBe(200);
    const receipt = (await finalize.json()) as { id: string };

    const [asset] = await db
      .select()
      .from(schema.assetTable)
      .where(eq(schema.assetTable.id, receipt.id))
      .limit(1);
    expect(asset?.taskId).toBe(task.id);
    expect(asset?.surface).toBe("comment");
    expect(asset?.objectKey).toContain(commentId);
  });

  it("keeps the established task-level comment-surface form working", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Task-level comment asset root",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!task) throw new Error("Task fixture failed to create");
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const binding = await bindCard(app, task.id, admin.user.id);

    const finalize = await app.request(
      "/api/agent-session/card/assets/finalize",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bindingId: binding.bindingId,
          sessionId: "pi-comment-session",
          generation: binding.bindingGeneration,
          ownerType: "task_comment",
          ownerId: task.id,
          key: "unit-test-object-key",
          filename: "image.png",
          contentType: "image/png",
          size: pngSignature.length,
        }),
      },
    );
    expect(finalize.status).toBe(200);
  });

  it("404s with a clear message when ownerId matches no comment or task", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Missing owner root",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!task) throw new Error("Task fixture failed to create");
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const binding = await bindCard(app, task.id, admin.user.id);

    const ticket = await app.request(
      "/api/agent-session/card/assets/upload-ticket",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bindingId: binding.bindingId,
          sessionId: "pi-comment-session",
          generation: binding.bindingGeneration,
          ownerType: "task_comment",
          ownerId: "does-not-exist-anywhere",
          filename: "screenshot.png",
          contentType: "image/png",
          size: pngSignature.length,
        }),
      },
    );
    expect(ticket.status).toBe(404);
    expect(await ticket.text()).toContain("No comment or task matches");
  });

  it("preserves an asset referenced through a case-variant API path", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Case-insensitive asset reference",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!task) throw new Error("Task fixture failed to create");
    const objectKey = `workspace/${project.workspaceId}/content/task_comment/${task.id}/case-variant.png`;
    const [asset] = await db
      .insert(schema.assetTable)
      .values({
        workspaceId: project.workspaceId,
        projectId: project.id,
        taskId: task.id,
        documentId: null,
        goalCheckinId: null,
        objectKey,
        filename: "case-variant.png",
        mimeType: "image/png",
        size: pngSignature.length,
        kind: "image",
        surface: "comment",
        createdBy: admin.user.id,
      })
      .returning();
    if (!asset) throw new Error("Asset fixture failed to create");
    const remainingContent = `<img src="/API/ASSET/${asset.id}" />`;
    const oldContent = `<img src="/api/asset/${asset.id}" />`;
    await db.insert(schema.activityTable).values({
      taskId: task.id,
      type: "comment",
      userId: admin.user.id,
      content: remainingContent,
    });

    await deleteOrphanedAssets(oldContent, null, { taskId: task.id });

    const [remainingAsset] = await db
      .select({ id: schema.assetTable.id })
      .from(schema.assetTable)
      .where(eq(schema.assetTable.id, asset.id));
    expect(remainingAsset).toBeDefined();
    expect(storage.deleteObject).not.toHaveBeenCalledWith(objectKey);
  });

  it("fences external comments and preserves their idempotency and task ownership", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [task, otherTask] = await db
      .insert(schema.taskTable)
      .values([
        {
          projectId: project.id,
          title: "External comment asset owner",
          status: "to-do",
          number: null,
        },
        {
          projectId: project.id,
          title: "Different asset owner",
          status: "to-do",
          number: null,
        },
      ])
      .returning();
    if (!task || !otherTask) throw new Error("Task fixture failed to create");
    const objectKey = `workspace/${project.workspaceId}/content/task_comment/${task.id}/external.png`;
    const [asset] = await db
      .insert(schema.assetTable)
      .values({
        workspaceId: project.workspaceId,
        projectId: project.id,
        taskId: task.id,
        documentId: null,
        goalCheckinId: null,
        objectKey,
        filename: "external.png",
        mimeType: "image/png",
        size: pngSignature.length,
        kind: "image",
        surface: "comment",
        createdBy: admin.user.id,
      })
      .returning();
    if (!asset) throw new Error("Asset fixture failed to create");
    const content = `<img src="/api/asset/${asset.id}" />`;
    const externalUrl = "https://github.com/acme/repo/issues/1#issuecomment-1";
    const input = {
      taskId: task.id,
      content,
      externalUserName: "external-author",
      externalSource: "github",
      externalUrl,
    };
    await db.insert(schema.shareUploadCleanupTable).values({ objectKey });

    await expect(createExternalCommentActivity(input)).rejects.toMatchObject({
      status: 409,
    });
    await db
      .delete(schema.shareUploadCleanupTable)
      .where(eq(schema.shareUploadCleanupTable.objectKey, objectKey));

    const created = await createExternalCommentActivity(input);
    expect(created).toBeDefined();
    const duplicate = await createExternalCommentActivity(input);
    expect(duplicate).toBeUndefined();
    await expect(
      createExternalCommentActivity({
        ...input,
        taskId: otherTask.id,
        externalUrl: "https://github.com/acme/repo/issues/2#issuecomment-2",
      }),
    ).rejects.toMatchObject({ status: 409 });

    const rows = await db
      .select({ id: schema.activityTable.id })
      .from(schema.activityTable)
      .where(eq(schema.activityTable.externalUrl, externalUrl));
    expect(rows).toHaveLength(1);
  });

  it("rejects generic activity content that references an asset behind a cleanup fence", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Fenced activity reference",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!task) throw new Error("Task fixture failed to create");
    const objectKey = `workspace/${project.workspaceId}/content/task_comment/${task.id}/fenced-activity.png`;
    const [asset] = await db
      .insert(schema.assetTable)
      .values({
        workspaceId: project.workspaceId,
        projectId: project.id,
        taskId: task.id,
        documentId: null,
        goalCheckinId: null,
        objectKey,
        filename: "fenced-activity.png",
        mimeType: "image/png",
        size: pngSignature.length,
        kind: "image",
        surface: "comment",
        createdBy: admin.user.id,
      })
      .returning();
    if (!asset) throw new Error("Asset fixture failed to create");
    await db.insert(schema.shareUploadCleanupTable).values({ objectKey });

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const message = `<img src="/api/asset/${asset.id}" />`;
    const response = await app.request("/api/activity/create", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: task.id,
        userId: admin.user.id,
        message,
        type: "system",
      }),
    });
    expect(response.status).toBe(409);
    const [activity] = await db
      .select({ id: schema.activityTable.id })
      .from(schema.activityTable)
      .where(eq(schema.activityTable.content, message));
    expect(activity).toBeUndefined();
  });

  it("validates external comment asset refs and preserves webhook idempotency", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [task, otherTask] = await db
      .insert(schema.taskTable)
      .values([
        {
          projectId: project.id,
          title: "External asset owner",
          status: "to-do",
          number: null,
        },
        {
          projectId: project.id,
          title: "Different external asset owner",
          status: "to-do",
          number: null,
        },
      ])
      .returning();
    if (!task || !otherTask) throw new Error("Task fixture failed to create");
    const objectKey = `workspace/${project.workspaceId}/content/task_comment/${task.id}/external-comment.png`;
    const [asset] = await db
      .insert(schema.assetTable)
      .values({
        workspaceId: project.workspaceId,
        projectId: project.id,
        taskId: task.id,
        documentId: null,
        goalCheckinId: null,
        objectKey,
        filename: "external-comment.png",
        mimeType: "image/png",
        size: pngSignature.length,
        kind: "image",
        surface: "comment",
        createdBy: admin.user.id,
      })
      .returning();
    if (!asset) throw new Error("Asset fixture failed to create");
    const input = {
      taskId: task.id,
      content: `<img src="/api/asset/${asset.id}" />`,
      externalUserName: "external-author",
      externalSource: "github",
      externalUrl: "https://github.com/acme/repo/issues/1#issuecomment-asset",
    };
    await db.insert(schema.shareUploadCleanupTable).values({ objectKey });

    await expect(createExternalCommentActivity(input)).rejects.toMatchObject({
      status: 409,
    });
    await db
      .delete(schema.shareUploadCleanupTable)
      .where(eq(schema.shareUploadCleanupTable.objectKey, objectKey));
    const created = await createExternalCommentActivity(input);
    expect(created).toBeDefined();
    expect(await createExternalCommentActivity(input)).toBeUndefined();
    await expect(
      createExternalCommentActivity({
        ...input,
        taskId: otherTask.id,
        externalUrl: "https://github.com/acme/repo/issues/2#issuecomment-asset",
      }),
    ).rejects.toMatchObject({ status: 409 });
    const [activity] = await db
      .select({ id: schema.activityTable.id })
      .from(schema.activityTable)
      .where(eq(schema.activityTable.externalUrl, input.externalUrl));
    expect(activity).toBeDefined();
  });

  it("serializes generic activity asset references with orphan cleanup", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Activity cleanup race",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!task) throw new Error("Task fixture failed to create");
    const objectKey = `workspace/${project.workspaceId}/content/task_comment/${task.id}/activity-race.png`;
    const [asset] = await db
      .insert(schema.assetTable)
      .values({
        workspaceId: project.workspaceId,
        projectId: project.id,
        taskId: task.id,
        documentId: null,
        goalCheckinId: null,
        objectKey,
        filename: "activity-race.png",
        mimeType: "image/png",
        size: pngSignature.length,
        kind: "image",
        surface: "comment",
        createdBy: admin.user.id,
      })
      .returning();
    if (!asset) throw new Error("Asset fixture failed to create");
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const message = `<img src="/api/asset/${asset.id}" />`;

    const blockerPid = deferred<number>();
    const blockerReady = deferred();
    const releaseScope = deferred();
    const blocker = db.transaction(async (tx) => {
      await lockBindingProjectScope(tx, [project.id]);
      blockerPid.resolve(await transactionBackendPid(tx));
      blockerReady.resolve();
      await releaseScope.promise;
    });
    let createRequest: Promise<Response> | undefined;
    let cleanupRequest: Promise<void> | undefined;
    try {
      await blockerReady.promise;
      createRequest = app.request("/api/activity/create", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          taskId: task.id,
          userId: admin.user.id,
          message,
          type: "system",
        }),
      });
      const createPid = await waitForSqlLockWaiter(
        "pg_advisory_xact_lock",
        await blockerPid.promise,
      );
      cleanupRequest = deleteOrphanedAssets(message, null, { taskId: task.id });
      await waitForSqlLockWaiter(
        "pg_advisory_xact_lock",
        await blockerPid.promise,
        createPid,
      );
      releaseScope.resolve();
      await blocker;
      await cleanupRequest;
      const response = await createRequest;
      const [activity] = await db
        .select({ id: schema.activityTable.id })
        .from(schema.activityTable)
        .where(eq(schema.activityTable.content, message));
      const [remainingAsset] = await db
        .select({ id: schema.assetTable.id })
        .from(schema.assetTable)
        .where(eq(schema.assetTable.id, asset.id));

      if (response.status === 200) {
        expect(activity).toBeDefined();
        expect(remainingAsset).toBeDefined();
        expect(storage.deleteObject).not.toHaveBeenCalledWith(objectKey);
      } else {
        expect(response.status).toBe(409);
        expect(activity).toBeUndefined();
        expect(remainingAsset).toBeUndefined();
        expect(storage.deleteObject).toHaveBeenCalledWith(objectKey);
      }
    } finally {
      releaseScope.resolve();
      await blocker;
      await cleanupRequest?.catch(() => {});
      await createRequest?.catch(() => {});
    }
  }, 20_000);

  it("still accepts description-surface uploads keyed by the task id", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Description asset root",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!task) throw new Error("Task fixture failed to create");
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const binding = await bindCard(app, task.id, admin.user.id);

    const ticket = await app.request(
      "/api/agent-session/card/assets/upload-ticket",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bindingId: binding.bindingId,
          sessionId: "pi-comment-session",
          generation: binding.bindingGeneration,
          ownerType: "task_description",
          ownerId: task.id,
          filename: "notes.png",
          contentType: "image/png",
          size: pngSignature.length,
        }),
      },
    );
    expect(ticket.status).toBe(200);
    const ticketBody = (await ticket.json()) as { key: string };
    expect(ticketBody.key).toContain(`content/task_description/${task.id}`);
  });

  it("rejects a bound finalizer when the shared cleanup fence is pending", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Fenced agent asset root",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!task) throw new Error("Task fixture failed to create");
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const binding = await bindCard(app, task.id, admin.user.id);
    const key = `workspace/${project.workspaceId}/content/task_description/${task.id}/fenced.png`;
    await db.insert(schema.shareUploadCleanupTable).values({ objectKey: key });
    storage.deleteObject.mockClear();

    const response = await app.request(
      "/api/agent-session/card/assets/finalize",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bindingId: binding.bindingId,
          sessionId: "pi-comment-session",
          generation: binding.bindingGeneration,
          ownerType: "task_description",
          ownerId: task.id,
          key,
          filename: "fenced.png",
          contentType: "image/png",
          size: pngSignature.length,
        }),
      },
    );
    expect(response.status).toBe(409);
    expect(storage.deleteObject).toHaveBeenCalledWith(key);
    const [asset] = await db
      .select({ id: schema.assetTable.id })
      .from(schema.assetTable)
      .where(eq(schema.assetTable.objectKey, key));
    expect(asset).toBeUndefined();
  });

  it("does not delete a committed asset during validation cleanup", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Committed agent asset root",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!task) throw new Error("Task fixture failed to create");
    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const binding = await bindCard(app, task.id, admin.user.id);
    const key = `workspace/${project.workspaceId}/content/task_comment/${task.id}/committed.png`;
    await db.insert(schema.assetTable).values({
      workspaceId: project.workspaceId,
      projectId: project.id,
      taskId: task.id,
      documentId: null,
      goalCheckinId: null,
      filename: "committed.png",
      mimeType: "image/png",
      size: pngSignature.length,
      kind: "image",
      surface: "comment",
      createdBy: null,
      objectKey: key,
    });
    storage.getMeta.mockResolvedValueOnce({
      contentType: "image/png",
      contentLength: pngSignature.length + 1,
    });
    storage.deleteObject.mockClear();

    const response = await app.request(
      "/api/agent-session/card/assets/finalize",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bindingId: binding.bindingId,
          sessionId: "pi-comment-session",
          generation: binding.bindingGeneration,
          ownerType: "task_comment",
          ownerId: task.id,
          key,
          filename: "committed.png",
          contentType: "image/png",
          size: pngSignature.length,
        }),
      },
    );
    expect(response.status).toBe(400);
    expect(storage.deleteObject).not.toHaveBeenCalled();
    const [asset] = await db
      .select({ id: schema.assetTable.id })
      .from(schema.assetTable)
      .where(eq(schema.assetTable.objectKey, key));
    expect(asset).toBeDefined();
  });

  it("cleans the immediately replaced comment content, not a stale preflight snapshot", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Concurrent comment cleanup",
        status: "to-do",
        number: null,
      })
      .returning();
    if (!task) throw new Error("Task fixture failed to create");

    const assets = await db
      .insert(schema.assetTable)
      .values(
        ["old.png", "first.png", "second.png"].map((filename) => ({
          workspaceId: project.workspaceId,
          projectId: project.id,
          taskId: task.id,
          documentId: null,
          goalCheckinId: null,
          objectKey: `workspace/${project.workspaceId}/content/task_comment/${task.id}/${filename}`,
          filename,
          mimeType: "image/png",
          size: pngSignature.length,
          kind: "image",
          surface: "comment",
          createdBy: admin.user.id,
        })),
      )
      .returning({
        id: schema.assetTable.id,
        objectKey: schema.assetTable.objectKey,
      });
    if (assets.length !== 3) throw new Error("Asset fixtures failed to create");
    const [oldAsset, firstAsset, secondAsset] = assets;
    if (!oldAsset || !firstAsset || !secondAsset) {
      throw new Error("Asset fixture rows are incomplete");
    }
    const oldContent = `<img src="/api/asset/${oldAsset.id}" />`;
    const firstContent = `<img src="/api/asset/${firstAsset.id}" />`;
    const secondContent = `<img src="/api/asset/${secondAsset.id}" />`;

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const createResponse = await app.request("/api/activity/comment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId: task.id, comment: oldContent }),
    });
    expect(createResponse.status).toBe(200);
    const created = (await createResponse.json()) as { id: string };

    const activityPid = deferred<number>();
    const activityLocked = deferred();
    const releaseActivity = deferred();
    const activityBlocker = db.transaction(async (tx) => {
      await tx
        .select({ id: schema.activityTable.id })
        .from(schema.activityTable)
        .where(eq(schema.activityTable.id, created.id))
        .for("update")
        .limit(1);
      activityPid.resolve(await transactionBackendPid(tx));
      activityLocked.resolve();
      await releaseActivity.promise;
    });
    let firstUpdate: Promise<Response> | undefined;
    let secondUpdate: Promise<Response> | undefined;
    try {
      await activityLocked.promise;
      firstUpdate = app.request("/api/activity/comment", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ activityId: created.id, comment: firstContent }),
      });
      const firstUpdatePid = await waitForSqlLockWaiter(
        "activity",
        await activityPid.promise,
      );
      secondUpdate = app.request("/api/activity/comment", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          activityId: created.id,
          comment: secondContent,
        }),
      });
      await waitForSqlLockWaiter("pg_advisory_xact_lock", firstUpdatePid);
      releaseActivity.resolve();
      await activityBlocker;
      const [firstResponse, secondResponse] = await Promise.all([
        firstUpdate,
        secondUpdate,
      ]);
      expect(firstResponse.status).toBe(200);
      expect(secondResponse.status).toBe(200);
      const [finalComment] = await db
        .select({ content: schema.activityTable.content })
        .from(schema.activityTable)
        .where(eq(schema.activityTable.id, created.id));
      expect(finalComment).toBeDefined();
      const intermediateAsset =
        finalComment?.content === firstContent ? secondAsset : firstAsset;
      await waitForDeletedObjectKey(intermediateAsset.objectKey);
      const [orphanedAsset] = await db
        .select({ id: schema.assetTable.id })
        .from(schema.assetTable)
        .where(eq(schema.assetTable.id, intermediateAsset.id));
      expect(orphanedAsset).toBeUndefined();
    } finally {
      releaseActivity.resolve();
      await activityBlocker;
      await firstUpdate?.catch(() => {});
      await secondUpdate?.catch(() => {});
    }
  }, 20_000);
});
