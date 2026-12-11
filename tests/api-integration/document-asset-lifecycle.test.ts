import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// SPEC-2026-12-06 T4: pending document-comment asset claims (atomic,
// claim-once, idempotent replay via clientActionKey), cross-surface
// grandfathering, pending-asset expiry sweep, durable upload-cleanup
// intents, and finalize metadata mismatch fail-closed. S3 is staged in an
// in-memory map mirroring ticket -> PUT -> HEAD -> conditional copy.
const storageMocks = vi.hoisted(() => ({
  deleteS3Object: vi.fn(async () => {}),
  staged: new Map<
    string,
    { contentType: string; contentLength: number; etag: string }
  >(),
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

import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { sweepExpiredPendingDocumentAssets } from "../../apps/api/src/storage/cleanup-assets";
import { sweepPendingUploadCleanup } from "../../apps/api/src/storage/document-asset-lifecycle";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

const s3Env = {
  S3_ENDPOINT: "https://storage.example.test",
  S3_BUCKET: "test-bucket",
  S3_ACCESS_KEY_ID: "test-access-key",
  S3_SECRET_ACCESS_KEY: "test-secret-key",
  S3_MAX_IMAGE_UPLOAD_BYTES: String(10 * 1024 * 1024),
};

afterEach(() => {
  storageMocks.staged.clear();
  storageMocks.deleteS3Object.mockClear();
  for (const key of Object.keys(s3Env)) delete process.env[key];
  delete process.env.S3_KEY_PREFIX;
});

async function seedDoc() {
  const admin = await createWorkspaceMember({ role: "admin" });
  const { project } = await createProjectFixture({
    workspaceId: admin.workspace.id,
  });
  const [doc] = await db
    .insert(schema.documentTable)
    .values({ projectId: project.id, title: "Lifecycle", content: "" })
    .returning();
  if (!doc) throw new Error("fixture failed");
  mockAuthenticatedSession(admin.user);
  return { admin, project, doc, app: createApp().app };
}

async function insertAsset(input: {
  workspaceId: string;
  projectId: string;
  documentId: string;
  surface: string;
  documentCommentId?: string | null;
  pendingUntil?: Date | null;
  objectKey?: string;
}) {
  const [asset] = await db
    .insert(schema.assetTable)
    .values({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      documentId: input.documentId,
      documentCommentId: input.documentCommentId ?? null,
      objectKey:
        input.objectKey ??
        `workspace/${input.workspaceId}/finalized/${input.surface}/${input.documentId}/asset-${Math.random().toString(36).slice(2, 12)}`,
      filename: "file.png",
      mimeType: "image/png",
      size: 100,
      kind: "image",
      surface: input.surface,
      pendingUntil: input.pendingUntil ?? null,
      createdBy: null,
    })
    .returning();
  if (!asset) throw new Error("asset fixture failed");
  return asset;
}

describe("document asset lifecycle", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  it("claims each pending comment attachment once; same-key replay returns the same comment", async () => {
    const { admin, project, doc, app } = await seedDoc();
    const asset = await insertAsset({
      workspaceId: admin.workspace.id,
      projectId: project.id,
      documentId: doc.id,
      surface: "document_comment",
      pendingUntil: new Date(Date.now() + 86_400_000),
    });
    const content = `see ![x](/api/asset/${asset.id})`;
    const body = JSON.stringify({ content, clientActionKey: "submit-1" });

    const first = await app.request(`/api/document/${doc.id}/comment`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(first.status).toBe(200);
    const firstComment = (await first.json()) as { id: string };

    const replay = await app.request(`/api/document/${doc.id}/comment`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
    });
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as { id: string }).id).toBe(firstComment.id);

    const changedPayload = await app.request(
      `/api/document/${doc.id}/comment`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          content: `${content} edited`,
          clientActionKey: "submit-1",
        }),
      },
    );
    expect(changedPayload.status).toBe(409);

    const secondSubmit = await app.request(`/api/document/${doc.id}/comment`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content, clientActionKey: "submit-2" }),
    });
    expect(secondSubmit.status).toBe(409);

    const comments = await db
      .select()
      .from(schema.documentCommentTable)
      .where(eq(schema.documentCommentTable.documentId, doc.id));
    expect(comments).toHaveLength(1);
    const [storedAsset] = await db
      .select()
      .from(schema.assetTable)
      .where(eq(schema.assetTable.id, asset.id));
    expect(storedAsset?.documentCommentId).toBe(firstComment.id);
    expect(storedAsset?.pendingUntil).toBeNull();
  });

  it("rejects new cross-surface references but grandfathers preserved ones", async () => {
    const { admin, project, doc, app } = await seedDoc();
    const commentAsset = await insertAsset({
      workspaceId: admin.workspace.id,
      projectId: project.id,
      documentId: doc.id,
      surface: "document_comment",
    });
    const legacyContent = `legacy ![x](/api/asset/${commentAsset.id})`;
    await db
      .update(schema.documentTable)
      .set({ content: legacyContent, revision: 5 })
      .where(eq(schema.documentTable.id, doc.id));

    // Preserving the pre-existing cross-surface reference stays legal.
    const preserved = await app.request(`/api/document/${doc.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Lifecycle",
        content: legacyContent,
        revision: 5,
      }),
    });
    expect(preserved.status).toBe(200);

    // Introducing a NEW cross-surface reference is rejected.
    const otherCommentAsset = await insertAsset({
      workspaceId: admin.workspace.id,
      projectId: project.id,
      documentId: doc.id,
      surface: "document_comment",
    });
    const introduced = await app.request(`/api/document/${doc.id}`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        title: "Lifecycle",
        content: `${legacyContent} ![y](/api/asset/${otherCommentAsset.id})`,
        revision: 6,
      }),
    });
    expect(introduced.status).toBe(409);

    // A document-surface asset referenced from a NEW comment is rejected too.
    const docAsset = await insertAsset({
      workspaceId: admin.workspace.id,
      projectId: project.id,
      documentId: doc.id,
      surface: "document",
    });
    const comment = await app.request(`/api/document/${doc.id}/comment`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        content: `![x](/api/asset/${docAsset.id})`,
        clientActionKey: "cross-1",
      }),
    });
    expect(comment.status).toBe(409);
  });

  it("sweeps only expired, unreferenced pending assets; legacy assets are never swept", async () => {
    const { admin, project, doc } = await seedDoc();
    const past = new Date(Date.now() - 1000);
    const expired = await insertAsset({
      workspaceId: admin.workspace.id,
      projectId: project.id,
      documentId: doc.id,
      surface: "document",
      pendingUntil: past,
    });
    const legacy = await insertAsset({
      workspaceId: admin.workspace.id,
      projectId: project.id,
      documentId: doc.id,
      surface: "document",
      pendingUntil: null,
    });
    const referenced = await insertAsset({
      workspaceId: admin.workspace.id,
      projectId: project.id,
      documentId: doc.id,
      surface: "document_comment",
      pendingUntil: past,
    });
    await db
      .update(schema.documentTable)
      .set({ content: `![x](/api/asset/${referenced.id})` })
      .where(eq(schema.documentTable.id, doc.id));

    const result = await sweepExpiredPendingDocumentAssets(20, new Date());
    expect(result.deleted).toBe(1);

    const remaining = await db
      .select({ id: schema.assetTable.id })
      .from(schema.assetTable)
      .where(eq(schema.assetTable.documentId, doc.id));
    const remainingIds = remaining.map((row) => row.id);
    expect(remainingIds).not.toContain(expired.id);
    expect(remainingIds).toContain(legacy.id);
    expect(remainingIds).toContain(referenced.id);
  });

  it("sweeps aged cleanup intents with a durable fence; fresh intents stay pending", async () => {
    const { admin, doc } = await seedDoc();
    const agedKey = `workspace/${admin.workspace.id}/finalized/document/${doc.id}/orphan.png`;
    const freshKey = `workspace/${admin.workspace.id}/finalized/document/${doc.id}/fresh.png`;
    await db.insert(schema.assetUploadCleanupIntentTable).values([
      {
        objectKey: agedKey,
        ownerType: "document",
        ownerId: doc.id,
        workspaceId: admin.workspace.id,
        kind: "candidate",
        state: "pending",
        createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000),
      },
      {
        objectKey: freshKey,
        ownerType: "document",
        ownerId: doc.id,
        workspaceId: admin.workspace.id,
        kind: "candidate",
        state: "pending",
      },
    ]);

    const result = await sweepPendingUploadCleanup(20, new Date());
    expect(result.deleted).toBe(1);

    const [aged] = await db
      .select()
      .from(schema.assetUploadCleanupIntentTable)
      .where(eq(schema.assetUploadCleanupIntentTable.objectKey, agedKey));
    expect(aged?.state).toBe("done");
    const [fresh] = await db
      .select()
      .from(schema.assetUploadCleanupIntentTable)
      .where(eq(schema.assetUploadCleanupIntentTable.objectKey, freshKey));
    expect(fresh?.state).toBe("pending");
    const fences = await db
      .select()
      .from(schema.shareUploadCleanupTable)
      .where(eq(schema.shareUploadCleanupTable.objectKey, agedKey));
    expect(fences).toHaveLength(1);
  });

  it("fails closed on finalize when staged size/type differ, creating no asset row", async () => {
    Object.assign(process.env, s3Env);
    const { doc, app } = await seedDoc();

    const upload = await app.request("/api/content-asset/upload", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerType: "document",
        ownerId: doc.id,
        filename: "photo.png",
        contentType: "image/png",
        size: 100,
      }),
    });
    expect(upload.status).toBe(200);
    const plan = (await upload.json()) as { key: string };

    // Staged object disagrees with the declared metadata.
    storageMocks.staged.set(plan.key, {
      contentType: "image/png",
      contentLength: 999,
      etag: '"v1"',
    });
    const finalize = await app.request("/api/content-asset/finalize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerType: "document",
        ownerId: doc.id,
        key: plan.key,
        filename: "photo.png",
        contentType: "image/png",
        size: 100,
      }),
    });
    expect(finalize.status).toBe(400);

    const assets = await db
      .select()
      .from(schema.assetTable)
      .where(
        and(
          eq(schema.assetTable.documentId, doc.id),
          eq(schema.assetTable.sourceObjectKey, plan.key),
        ),
      );
    expect(assets).toHaveLength(0);
  });

  it("binds finalize to the ticket-issued size and expiry, not caller-declared metadata (F1)", async () => {
    Object.assign(process.env, s3Env);
    const { doc, app } = await seedDoc();

    const upload = await app.request("/api/content-asset/upload", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerType: "document",
        ownerId: doc.id,
        filename: "photo.png",
        contentType: "image/png",
        size: 100,
      }),
    });
    expect(upload.status).toBe(200);
    const plan = (await upload.json()) as { key: string };

    // Declared finalize size matches the staged object (999) but NOT the
    // size bound at ticket issuance (100): must fail closed.
    storageMocks.staged.set(plan.key, {
      contentType: "image/png",
      contentLength: 999,
      etag: '"v1"',
    });
    const mismatched = await app.request("/api/content-asset/finalize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerType: "document",
        ownerId: doc.id,
        key: plan.key,
        filename: "photo.png",
        contentType: "image/png",
        size: 999,
      }),
    });
    expect(mismatched.status).toBe(400);

    // Expired ticket intent: finalize is refused even with matching size.
    storageMocks.staged.set(plan.key, {
      contentType: "image/png",
      contentLength: 100,
      etag: '"v1"',
    });
    await db
      .update(schema.assetUploadCleanupIntentTable)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.assetUploadCleanupIntentTable.objectKey, plan.key));
    const expired = await app.request("/api/content-asset/finalize", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        ownerType: "document",
        ownerId: doc.id,
        key: plan.key,
        filename: "photo.png",
        contentType: "image/png",
        size: 100,
      }),
    });
    expect(expired.status).toBe(409);

    const assets = await db
      .select()
      .from(schema.assetTable)
      .where(eq(schema.assetTable.sourceObjectKey, plan.key));
    expect(assets).toHaveLength(0);
  });
});
