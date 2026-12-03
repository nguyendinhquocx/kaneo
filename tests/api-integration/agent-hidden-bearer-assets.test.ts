// SPEC-2026-12-02-kaneo-agent-hidden-context-items: bearer (share-link)
// projection matrix for hidden task descriptions/comments plus the agent
// card-asset delivery lease matrix. Storage is mocked so 200 reads exercise
// real authorization paths; every 404/409 below comes from the actual
// visibility and lease predicates, not from missing fixtures.
import { randomUUID } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const storageMocks = vi.hoisted(() => ({
  getPrivateObject: vi.fn().mockResolvedValue({
    body: "fake-object-bytes",
    contentType: "image/png",
    contentLength: 100,
    etag: "etag-1",
    lastModified: new Date(0),
  }),
}));

vi.mock("../../apps/api/src/storage/s3", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../apps/api/src/storage/s3")>();
  return {
    ...actual,
    getPrivateObject: storageMocks.getPrivateObject,
  };
});

import { createHash } from "node:crypto";
import { createShareAssetTicket } from "../../apps/api/src/share/asset-ticket";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  seedSessionPresence,
} from "./helpers/fixtures";

type TaskRow = typeof schema.taskTable.$inferSelect;
type BindingRef = {
  bindingId: string;
  sessionId: string;
  generation: number;
};

const nextNumbers = new Map<string, number>();

function assetRef(assetId: string) {
  return `<kaneo-attachment url="/api/asset/${assetId}" filename="proof.png" mime-type="image/png" size="10" />`;
}

async function seedTask(
  projectId: string,
  title: string,
  overrides: Partial<typeof schema.taskTable.$inferInsert> = {},
): Promise<TaskRow> {
  const number = (nextNumbers.get(projectId) ?? 100) + 1;
  nextNumbers.set(projectId, number);
  const [task] = await db
    .insert(schema.taskTable)
    .values({
      projectId,
      title,
      status: "to-do",
      priority: "medium",
      number,
      ...overrides,
    })
    .returning();
  if (!task) throw new Error("Task fixture failed to create");
  return task;
}

async function seedComment(
  taskId: string,
  userId: string | null,
  content: string,
  overrides: Partial<typeof schema.activityTable.$inferInsert> = {},
) {
  const [comment] = await db
    .insert(schema.activityTable)
    .values({ taskId, type: "comment", userId, content, ...overrides })
    .returning();
  if (!comment) throw new Error("Comment fixture failed to create");
  return comment;
}

async function seedAsset(input: {
  workspaceId: string;
  projectId: string;
  taskId?: string | null;
  activityId?: string | null;
  surface?: string;
}) {
  const [asset] = await db
    .insert(schema.assetTable)
    .values({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      taskId: input.taskId ?? null,
      activityId: input.activityId ?? null,
      objectKey: `workspace/${input.workspaceId}/content/test/${randomUUID()}/proof.png`,
      filename: "proof.png",
      mimeType: "image/png",
      size: 10,
      kind: "image",
      surface: input.surface ?? "description",
    })
    .returning();
  if (!asset) throw new Error("Asset fixture failed to create");
  return asset;
}

async function seedApiKey(
  userId: string,
  permissions: Record<string, string[]> = { task: ["read", "update", "delete"] },
) {
  const rawKey = `hidden-bearer-${randomUUID()}`;
  const key = createHash("sha256")
    .update(rawKey)
    .digest("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
  const now = new Date();
  await db.insert(schema.apikeyTable).values({
    referenceId: userId,
    userId,
    key,
    name: "Hidden bearer assets test",
    start: rawKey.slice(0, 12),
    prefix: "kaneo",
    createdAt: now,
    updatedAt: now,
    permissions: JSON.stringify(permissions),
  });
  return rawKey;
}

type Fixture = Awaited<ReturnType<typeof setupFixture>>;

async function setupFixture() {
  const admin = await createWorkspaceMember({ role: "admin" });
  const { project } = await createProjectFixture({
    workspaceId: admin.workspace.id,
  });
  mockAuthenticatedSession(admin.user);
  const { app } = createApp();
  const root = await seedTask(project.id, "Root card");
  const principalRuntimeId = `pi-hidden-bearer-${randomUUID()}`;
  const [principal] = await db
    .insert(schema.agentPrincipalTable)
    .values({
      userId: admin.user.id,
      runtimeId: principalRuntimeId,
      hostId: "test-host",
      scopes: ["run:claim"],
      isActive: true,
    })
    .returning();
  if (!principal) throw new Error("Principal fixture failed to create");
  const sessionId = `pi-hidden-bearer-session-${randomUUID()}`;
  await seedSessionPresence({
    userId: admin.user.id,
    sessionId,
    agentPrincipalId: principal.id,
  });
  const bind = await app.request("/api/agent-session/bindings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      taskId: root.id,
      agentPrincipalId: principal.id,
      sessionId,
    }),
  });
  expect(bind.status).toBe(200);
  const binding = (await bind.json()) as {
    bindingId: string;
    bindingGeneration: number;
  };
  const agentKey = await seedApiKey(admin.user.id);
  return {
    app,
    admin,
    project,
    root,
    principalId: principal.id,
    binding: {
      bindingId: binding.bindingId,
      sessionId,
      generation: binding.bindingGeneration,
    } satisfies BindingRef,
    agentHeaders: { authorization: `Bearer ${agentKey}` },
  };
}

async function createShareLink(
  fixture: Fixture,
  resourceType: string,
  resourceId: string,
  permission: string,
) {
  const response = await fixture.app.request("/api/share-manage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ resourceType, resourceId, permission }),
  });
  return response;
}

async function seedHiddenCommentWithAsset(
  fixture: Fixture,
  contentSuffix = "Secret image",
) {
  const comment = await seedComment(
    fixture.root.id,
    fixture.admin.user.id,
    "placeholder",
    { agentHidden: true },
  );
  const asset = await seedAsset({
    workspaceId: fixture.admin.workspace.id,
    projectId: fixture.project.id,
    taskId: fixture.root.id,
    activityId: comment.id,
    surface: "comment",
  });
  await db
    .update(schema.activityTable)
    .set({ content: `${contentSuffix} ${assetRef(asset.id)}` })
    .where(eq(schema.activityTable.id, comment.id));
  return { comment, asset };
}

async function queueHiddenCommentDelivery(
  fixture: Fixture,
  binding: BindingRef,
  commentId: string,
  clientActionKey = randomUUID(),
) {
  return fixture.app.request(
    `/api/agent-session/bindings/${binding.bindingId}/deliveries`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId: binding.sessionId,
        generation: binding.generation,
        commentId,
        clientActionKey,
      }),
    },
  );
}

async function claimDelivery(fixture: Fixture, binding: BindingRef) {
  return fixture.app.request(
    `/api/agent-session/bindings/${binding.bindingId}/deliveries/claim` +
      `?sessionId=${encodeURIComponent(binding.sessionId)}` +
      `&generation=${binding.generation}&waitMs=0`,
    { headers: fixture.agentHeaders },
  );
}

async function readBindingAsset(
  fixture: Fixture,
  binding: BindingRef,
  assetId: string,
) {
  return fixture.app.request(
    `/api/agent-session/bindings/${binding.bindingId}/card/assets/${assetId}` +
      `?sessionId=${encodeURIComponent(binding.sessionId)}` +
      `&generation=${binding.generation}`,
    { headers: fixture.agentHeaders },
  );
}

async function claimAndEnqueue(
  fixture: Fixture,
  binding: BindingRef,
  commentId: string,
) {
  const queued = await queueHiddenCommentDelivery(
    fixture,
    binding,
    commentId,
  );
  expect(queued.status).toBe(200);
  const claim = await claimDelivery(fixture, binding);
  expect(claim.status).toBe(200);
  const claimed = (await claim.json()) as {
    delivery: { deliveryId: string; attachmentAssetIds: string[] };
  };
  const ack = await fixture.app.request(
    `/api/agent-session/bindings/${binding.bindingId}/deliveries/${claimed.delivery.deliveryId}/ack`,
    {
      method: "POST",
      headers: {
        authorization: fixture.agentHeaders.authorization,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        sessionId: binding.sessionId,
        generation: binding.generation,
        outcome: "enqueued",
      }),
    },
  );
  expect(ack.status).toBe(200);
  expect(await ack.json()).toMatchObject({
    receipt: { state: "enqueued", deliveryId: claimed.delivery.deliveryId },
  });
  return { deliveryId: claimed.delivery.deliveryId };
}

describe("API integration: hidden bearer projections (project full + per-resource)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    nextNumbers.clear();
  });

  it("keeps hidden task and comment assets out of full-link tickets, direct reads, and task detail", async () => {
    const fx = await setupFixture();
    const visibleDescAsset = await seedAsset({
      workspaceId: fx.admin.workspace.id,
      projectId: fx.project.id,
      taskId: fx.root.id,
      surface: "description",
    });
    await db
      .update(schema.taskTable)
      .set({ description: `Root body ${assetRef(visibleDescAsset.id)}` })
      .where(eq(schema.taskTable.id, fx.root.id));
    const visibleComment = await seedComment(
      fx.root.id,
      fx.admin.user.id,
      "placeholder",
    );
    const visibleCommentAsset = await seedAsset({
      workspaceId: fx.admin.workspace.id,
      projectId: fx.project.id,
      taskId: fx.root.id,
      activityId: visibleComment.id,
      surface: "comment",
    });
    await db
      .update(schema.activityTable)
      .set({ content: `Visible note ${assetRef(visibleCommentAsset.id)}` })
      .where(eq(schema.activityTable.id, visibleComment.id));

    const hiddenTask = await seedTask(fx.project.id, "Hidden card", {
      agentHidden: true,
    });
    const hiddenDescAsset = await seedAsset({
      workspaceId: fx.admin.workspace.id,
      projectId: fx.project.id,
      taskId: hiddenTask.id,
      surface: "description",
    });
    const { asset: hiddenCommentAsset } = await seedHiddenCommentWithAsset(fx);

    const linkResponse = await createShareLink(
      fx,
      "project",
      fx.project.id,
      "full",
    );
    expect(linkResponse.status).toBe(200);
    const { token } = (await linkResponse.json()) as { token: string };

    const detail = await fx.app.request(
      `/api/share/project/${token}/task/${fx.root.id}`,
    );
    expect(detail.status).toBe(200);
    const payload = (await detail.json()) as {
      description: string | null;
      comments: Array<{ content: string }>;
    };
    expect(payload.comments.map((row) => row.content)).toEqual([
      expect.stringContaining("Visible note"),
    ]);
    const ticketUrl = payload.description?.match(
      /\/api\/share\/asset-ticket\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/,
    );
    expect(ticketUrl?.[0]).toBeTruthy();
    const ticketRead = await fx.app.request(ticketUrl?.[0] ?? "/");
    expect(ticketRead.status).toBe(200);
    expect(await ticketRead.text()).toBe("fake-object-bytes");
    expect(ticketRead.headers.get("content-type")).toBe("image/png");
    expect(ticketRead.headers.get("cache-control")).toContain("no-store");

    const [link] = await db
      .select()
      .from(schema.shareLinkTable)
      .where(
        and(
          eq(schema.shareLinkTable.resourceType, "project"),
          eq(schema.shareLinkTable.resourceId, fx.project.id),
          eq(schema.shareLinkTable.permission, "full"),
          isNull(schema.shareLinkTable.revokedAt),
        ),
      )
      .limit(1);
    expect(link).toBeTruthy();
    for (const hiddenAsset of [hiddenDescAsset, hiddenCommentAsset]) {
      const forgedTicket = createShareAssetTicket(link!.id, hiddenAsset.id);
      const forgedRead = await fx.app.request(
        `/api/share/asset-ticket/${forgedTicket}`,
      );
      expect(forgedRead.status).toBe(404);
      const directRead = await fx.app.request(
        `/api/share/project/${token}/asset/${hiddenAsset.id}`,
      );
      expect(directRead.status).toBe(404);
    }

    const visibleDirect = await fx.app.request(
      `/api/share/project/${token}/asset/${visibleCommentAsset.id}`,
    );
    expect(visibleDirect.status).toBe(200);

    const hiddenDetail = await fx.app.request(
      `/api/share/project/${token}/task/${hiddenTask.id}`,
    );
    expect(hiddenDetail.status).toBe(404);
  });

  it("serves visible description/comment bearer reads and fail-closes hidden ones including pre-minted tokens", async () => {
    const fx = await setupFixture();
    const descAsset = await seedAsset({
      workspaceId: fx.admin.workspace.id,
      projectId: fx.project.id,
      taskId: fx.root.id,
      surface: "description",
    });
    await db
      .update(schema.taskTable)
      .set({ description: `Root body ${assetRef(descAsset.id)}` })
      .where(eq(schema.taskTable.id, fx.root.id));
    const visibleComment = await seedComment(
      fx.root.id,
      fx.admin.user.id,
      "placeholder",
    );
    const commentAsset = await seedAsset({
      workspaceId: fx.admin.workspace.id,
      projectId: fx.project.id,
      taskId: fx.root.id,
      activityId: visibleComment.id,
      surface: "comment",
    });
    await db
      .update(schema.activityTable)
      .set({ content: `Visible note ${assetRef(commentAsset.id)}` })
      .where(eq(schema.activityTable.id, visibleComment.id));

    const descLink = await createShareLink(
      fx,
      "task_description",
      fx.root.id,
      "view",
    );
    expect(descLink.status).toBe(200);
    const descToken = ((await descLink.json()) as { token: string }).token;
    const normal = await fx.app.request(`/api/share/task_description/${descToken}`);
    expect(normal.status).toBe(200);
    const normalPayload = (await normal.json()) as { title: string; content: string };
    expect(normalPayload.title).toBe("Root card");
    expect(normalPayload.content).toContain(
      `/api/share/task_description/${descToken}/asset/${descAsset.id}`,
    );
    const raw = await fx.app.request(`/api/share/task_description/${descToken}/raw`);
    expect(raw.status).toBe(200);
    expect(raw.headers.get("content-type")).toBe(
      "text/markdown; charset=utf-8",
    );
    const rawText = await raw.text();
    expect(rawText).toContain("# Root card");
    expect(rawText).toContain(
      `/api/share/task_description/${descToken}/asset/${descAsset.id}`,
    );
    const descAssetRead = await fx.app.request(
      `/api/share/task_description/${descToken}/asset/${descAsset.id}`,
    );
    expect(descAssetRead.status).toBe(200);

    const commentLink = await createShareLink(
      fx,
      "activity_comment",
      visibleComment.id,
      "view",
    );
    expect(commentLink.status).toBe(200);
    const commentToken = ((await commentLink.json()) as { token: string }).token;
    const commentView = await fx.app.request(
      `/api/share/activity_comment/${commentToken}`,
    );
    expect(commentView.status).toBe(200);
    expect(((await commentView.json()) as { content: string }).content).toContain(
      `/api/share/activity_comment/${commentToken}/asset/${commentAsset.id}`,
    );
    const commentRaw = await fx.app.request(
      `/api/share/activity_comment/${commentToken}/raw`,
    );
    expect(commentRaw.status).toBe(200);
    const commentAssetRead = await fx.app.request(
      `/api/share/activity_comment/${commentToken}/asset/${commentAsset.id}`,
    );
    expect(commentAssetRead.status).toBe(200);

    // A token minted before an item becomes hidden must fail closed at read
    // time, and a fresh link for the now-hidden item must be unreachable.
    const laterTask = await seedTask(fx.project.id, "Later hidden card");
    const staleDesc = await createShareLink(
      fx,
      "task_description",
      laterTask.id,
      "view",
    );
    expect(staleDesc.status).toBe(200);
    const staleDescToken = ((await staleDesc.json()) as { token: string }).token;
    const laterComment = await seedComment(
      fx.root.id,
      fx.admin.user.id,
      "later hidden note",
    );
    const staleComment = await createShareLink(
      fx,
      "activity_comment",
      laterComment.id,
      "view",
    );
    expect(staleComment.status).toBe(200);
    const staleCommentToken = ((await staleComment.json()) as {
      token: string;
    }).token;

    await db
      .update(schema.taskTable)
      .set({ agentHidden: true })
      .where(eq(schema.taskTable.id, laterTask.id));
    await db
      .update(schema.activityTable)
      .set({ agentHidden: true })
      .where(eq(schema.activityTable.id, laterComment.id));

    expect(
      (await fx.app.request(`/api/share/task_description/${staleDescToken}`))
        .status,
    ).toBe(404);
    expect(
      (await fx.app.request(`/api/share/task_description/${staleDescToken}/raw`))
        .status,
    ).toBe(404);
    expect(
      (
        await fx.app.request(`/api/share/activity_comment/${staleCommentToken}`)
      ).status,
    ).toBe(404);
    expect(
      (await fx.app.request(`/api/share/activity_comment/${staleCommentToken}/raw`))
        .status,
    ).toBe(404);
    expect(
      (
        await createShareLink(fx, "task_description", laterTask.id, "view")
      ).status,
    ).toBe(404);
    expect(
      (
        await createShareLink(fx, "activity_comment", laterComment.id, "view")
      ).status,
    ).toBe(404);
  });
});

describe("API integration: agent card asset lease matrix for delivered hidden comments", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    nextNumbers.clear();
  });

  it("authorizes a delivered hidden-comment asset only inside the live claim lease", async () => {
    const fx = await setupFixture();
    const { comment, asset } = await seedHiddenCommentWithAsset(fx);
    const unreferenced = await seedAsset({
      workspaceId: fx.admin.workspace.id,
      projectId: fx.project.id,
      taskId: fx.root.id,
      activityId: comment.id,
      surface: "comment",
    });

    const queued = await queueHiddenCommentDelivery(
      fx,
      fx.binding,
      comment.id,
    );
    expect(queued.status).toBe(200);
    expect(((await queued.json()) as { receipt: { state: string } }).receipt.state).toBe(
      "queued",
    );
    // Queued alone never opens asset access.
    expect((await readBindingAsset(fx, fx.binding, asset.id)).status).toBe(404);

    const claim = await claimDelivery(fx, fx.binding);
    expect(claim.status).toBe(200);
    const claimed = (await claim.json()) as {
      delivery: { deliveryId: string; attachmentAssetIds: string[] };
    };
    expect(claimed.delivery.attachmentAssetIds).toContain(asset.id);

    const liveRead = await readBindingAsset(fx, fx.binding, asset.id);
    expect(liveRead.status).toBe(200);
    expect(await liveRead.text()).toBe("fake-object-bytes");
    expect(liveRead.headers.get("content-type")).toBe("image/png");
    // Sibling assets the pinned comment never referenced stay denied.
    expect((await readBindingAsset(fx, fx.binding, unreferenced.id)).status).toBe(
      404,
    );

    await db
      .update(schema.agentSessionDeliveryTable)
      .set({ claimedLeaseExpiresAt: new Date(Date.now() - 1_000) })
      .where(
        eq(
          schema.agentSessionDeliveryTable.id,
          claimed.delivery.deliveryId,
        ),
      );
    expect((await readBindingAsset(fx, fx.binding, asset.id)).status).toBe(404);
  });

  it("authorizes an enqueued hidden-comment asset for one hour and stops after", async () => {
    const fx = await setupFixture();
    const { comment, asset } = await seedHiddenCommentWithAsset(fx);
    const { deliveryId } = await claimAndEnqueue(fx, fx.binding, comment.id);

    expect((await readBindingAsset(fx, fx.binding, asset.id)).status).toBe(200);

    await db
      .update(schema.agentSessionDeliveryTable)
      .set({ enqueuedAt: new Date(Date.now() - 59 * 60 * 1000) })
      .where(eq(schema.agentSessionDeliveryTable.id, deliveryId));
    expect((await readBindingAsset(fx, fx.binding, asset.id)).status).toBe(200);

    await db
      .update(schema.agentSessionDeliveryTable)
      .set({ enqueuedAt: new Date(Date.now() - 61 * 60 * 1000) })
      .where(eq(schema.agentSessionDeliveryTable.id, deliveryId));
    expect((await readBindingAsset(fx, fx.binding, asset.id)).status).toBe(404);
  });

  it("stops authorizing delivered hidden-comment assets after rebind and unbind", async () => {
    const fx = await setupFixture();
    const { comment, asset } = await seedHiddenCommentWithAsset(fx);
    const queued = await queueHiddenCommentDelivery(
      fx,
      fx.binding,
      comment.id,
    );
    expect(queued.status).toBe(200);
    const claim = await claimDelivery(fx, fx.binding);
    expect(claim.status).toBe(200);
    expect((await readBindingAsset(fx, fx.binding, asset.id)).status).toBe(200);

    const rebind = await fx.app.request("/api/agent-session/bindings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: fx.root.id,
        agentPrincipalId: fx.principalId,
        sessionId: fx.binding.sessionId,
      }),
    });
    expect(rebind.status).toBe(200);
    const nextBinding = (await rebind.json()) as {
      bindingId: string;
      bindingGeneration: number;
    };
    expect(nextBinding.bindingGeneration).toBe(fx.binding.generation + 1);
    const rebound: BindingRef = {
      bindingId: nextBinding.bindingId,
      sessionId: fx.binding.sessionId,
      generation: nextBinding.bindingGeneration,
    };

    // The revoked generation no longer resolves at all (stale binding), and
    // the replacement binding has no delivery yet, so the asset stays closed.
    const revokedRead = await readBindingAsset(fx, fx.binding, asset.id);
    expect(revokedRead.status).toBe(409);
    expect(await revokedRead.json()).toMatchObject({ error: "stale_binding" });
    expect((await readBindingAsset(fx, rebound, asset.id)).status).toBe(404);

    // Re-delivering under the new generation reopens access deliberately.
    const redelivered = await claimAndEnqueue(fx, rebound, comment.id);
    expect((await readBindingAsset(fx, rebound, asset.id)).status).toBe(200);

    const unbind = await fx.app.request(
      `/api/agent-session/bindings/${rebound.bindingId}` +
        `?sessionId=${encodeURIComponent(rebound.sessionId)}` +
        `&generation=${rebound.generation}`,
      { method: "DELETE" },
    );
    expect(unbind.status).toBe(200);
    expect((await readBindingAsset(fx, rebound, asset.id)).status).toBe(409);
    void redelivered;
  });

  it("stops authorizing a delivered hidden-comment asset once its comment is deleted", async () => {
    const fx = await setupFixture();
    const { comment, asset } = await seedHiddenCommentWithAsset(fx);
    const queued = await queueHiddenCommentDelivery(
      fx,
      fx.binding,
      comment.id,
    );
    expect(queued.status).toBe(200);
    const claim = await claimDelivery(fx, fx.binding);
    expect(claim.status).toBe(200);
    expect((await readBindingAsset(fx, fx.binding, asset.id)).status).toBe(200);

    const del = await fx.app.request(`/api/comment/${comment.id}`, {
      method: "DELETE",
    });
    expect(del.status).toBe(200);
    expect((await readBindingAsset(fx, fx.binding, asset.id)).status).toBe(404);
  });
});
