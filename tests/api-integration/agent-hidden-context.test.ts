// SPEC-2026-12-02-kaneo-agent-hidden-context-items: bounded integration
// coverage for audience filtering, owner-create receipts, hidden branch
// placement/deletion, bearer projections, comment context, and explicit
// delivery of a hidden comment.
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";

import db, { schema } from "../../apps/api/src/database";
import { isTaskEffectivelyAgentHidden } from "../../apps/api/src/task/agent-hidden-visibility";
import {
  hashClientActionKey,
  OWNER_OPERATION_COMMENT_CREATE,
  sweepExpiredOwnerMutationReceipts,
} from "../../apps/api/src/task/owner-mutation-receipt";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  getTaskContentRevision,
  seedSessionPresence,
} from "./helpers/fixtures";

type TaskRow = typeof schema.taskTable.$inferSelect;
const nextNumbers = new Map<string, number>();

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

async function seedRelation(sourceTaskId: string, targetTaskId: string) {
  const [relation] = await db
    .insert(schema.taskRelationTable)
    .values({
      sourceTaskId,
      targetTaskId,
      relationType: "subtask",
      position: 0,
    })
    .returning();
  if (!relation) throw new Error("Relation fixture failed to create");
  return relation;
}

async function seedPhaseChild(
  projectId: string,
  fullTaskId: string,
  childTaskId: string,
) {
  const suffix = randomUUID();
  const [phaseCard] = await db
    .insert(schema.executionPhaseCardTable)
    .values({
      projectId,
      fullTaskId,
      childTaskId,
      phaseId: `phase-${suffix}`,
      parserTaskId: `parser-${suffix}`,
      ordinal: 0,
      graphId: `graph-${suffix}`,
      specSha256: `spec-${suffix}`,
      sourcePhaseMapSha256: `source-${suffix}`,
      graphMapSha256: `graph-map-${suffix}`,
      planHash: `plan-${suffix}`,
      changeSetId: `changes-${suffix}`,
    })
    .returning();
  if (!phaseCard) throw new Error("Phase-card fixture failed to create");
  return phaseCard;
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

async function seedApiKey(
  userId: string,
  permissions: Record<string, string[]> = { task: ["read", "update", "delete"] },
) {
  const rawKey = `hidden-context-${randomUUID()}`;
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
    name: "Hidden context test",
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
  const principalRuntimeId = `pi-hidden-context-${randomUUID()}`;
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
  const sessionId = `pi-hidden-context-session-${randomUUID()}`;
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
    binding: {
      bindingId: binding.bindingId,
      sessionId,
      generation: binding.bindingGeneration,
    },
    agentKey,
    agentHeaders: { authorization: `Bearer ${agentKey}` },
  };
}

async function createOwnerSubtask(
  fixture: Fixture,
  parentTaskId: string,
  body: Record<string, unknown>,
) {
  return fixture.app.request(`/api/task/${parentTaskId}/subtasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function createAgentSubtask(
  fixture: Fixture,
  apiKey: string,
  parentTaskId: string,
  body: Record<string, unknown>,
) {
  return fixture.app.request(`/api/task/${parentTaskId}/subtasks`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${apiKey}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

describe("API integration: hidden-agent audience projection", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    nextNumbers.clear();
  });

  it("shows hidden items to workspace humans but filters agent list/get/comment/relation reads", async () => {
    const fx = await setupFixture();
    const shared = await seedTask(fx.project.id, "Shared child");
    await seedRelation(fx.root.id, shared.id);
    const hidden = await seedTask(fx.project.id, "Hidden child", {
      agentHidden: true,
    });
    await seedRelation(fx.root.id, hidden.id);
    await seedComment(fx.root.id, fx.admin.user.id, "Shared note");
    const hiddenComment = await seedComment(
      fx.root.id,
      fx.admin.user.id,
      "Hidden note",
      { agentHidden: true },
    );

    const humanList = await fx.app.request(`/api/task/tasks/${fx.project.id}`);
    expect(humanList.status).toBe(200);
    const human = (await humanList.json()) as {
      data: { columns: Array<{ tasks: Array<Record<string, unknown>> }> };
    };
    const humanRows = human.data.columns.flatMap((column) => column.tasks);
    const hiddenHumanRow = humanRows.find((row) => row.id === hidden.id);
    expect(hiddenHumanRow?.agentHidden).toBe(true);
    expect(hiddenHumanRow?.effectiveAgentHidden).toBe(true);

    const agentList = await fx.app.request(`/api/task/tasks/${fx.project.id}`, {
      headers: fx.agentHeaders,
    });
    expect(agentList.status).toBe(200);
    const agent = (await agentList.json()) as {
      data: { columns: Array<{ tasks: Array<Record<string, unknown>> }> };
      pagination: { total: number };
    };
    const agentRows = agent.data.columns.flatMap((column) => column.tasks);
    expect(agentRows.some((row) => row.id === hidden.id)).toBe(false);
    expect(agentRows.some((row) => row.id === shared.id)).toBe(true);
    expect(agentRows.find((row) => row.id === shared.id)).not.toHaveProperty(
      "agentHidden",
    );
    expect(agent.pagination.total).toBe(2); // root + shared, not hidden

    expect(
      (await fx.app.request(`/api/task/${hidden.id}`, { headers: fx.agentHeaders }))
        .status,
    ).toBe(404);
    expect((await fx.app.request(`/api/task/${hidden.id}`)).status).toBe(200);

    const agentComments = await fx.app.request(`/api/comment/${fx.root.id}`, {
      headers: fx.agentHeaders,
    });
    const comments = (await agentComments.json()) as Array<{ content: string }>;
    expect(comments.map((comment) => comment.content)).toContain("Shared note");
    expect(comments.map((comment) => comment.content)).not.toContain("Hidden note");
    const humanComments = await fx.app.request(`/api/comment/${fx.root.id}`);
    const humanCommentRows = (await humanComments.json()) as Array<
      Record<string, unknown>
    >;
    expect(
      humanCommentRows.find((comment) => comment.id === hiddenComment.id)
        ?.effectiveAgentHidden,
    ).toBe(true);

    const search = await fx.app.request(
      `/api/search?q=Hidden%20child&workspaceId=${fx.project.workspaceId}&type=tasks`,
      { headers: fx.agentHeaders },
    );
    expect(search.status).toBe(200);
    const searchResults = (await search.json()) as {
      results: Array<{ id: string }>;
    };
    expect(searchResults.results.some((result) => result.id === hidden.id)).toBe(false);

    const agentRelations = await fx.app.request(
      `/api/task-relation/${fx.root.id}`,
      { headers: fx.agentHeaders },
    );
    const relations = (await agentRelations.json()) as Array<{
      targetTaskId: string;
    }>;
    expect(relations.some((relation) => relation.targetTaskId === hidden.id)).toBe(false);
  });

  it("blocks agent time-entry reads anchored to hidden tasks via the entry id", async () => {
    const fx = await setupFixture();
    const hidden = await seedTask(fx.project.id, "Hidden timed task", {
      agentHidden: true,
    });
    const [entry] = await db
      .insert(schema.timeEntryTable)
      .values({
        taskId: hidden.id,
        userId: fx.admin.user.id,
        startTime: new Date("2026-12-03T10:00:00Z"),
        description: "hidden work",
      })
      .returning();
    const shared = await seedTask(fx.project.id, "Shared timed task");
    const [sharedEntry] = await db
      .insert(schema.timeEntryTable)
      .values({
        taskId: shared.id,
        userId: fx.admin.user.id,
        startTime: new Date("2026-12-03T11:00:00Z"),
        description: "shared work",
      })
      .returning();

    // The anchor must resolve the real task id, so the agent audience gets
    // the generic 404 instead of bypassing the hidden check via entry id.
    const hiddenRead = await fx.app.request(`/api/time-entry/${entry!.id}`, {
      headers: fx.agentHeaders,
    });
    expect(hiddenRead.status).toBe(404);
    const hiddenWrite = await fx.app.request(`/api/time-entry/${entry!.id}`, {
      method: "PUT",
      headers: {
        authorization: fx.agentHeaders.authorization,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        startTime: "2026-12-03T12:00:00.000Z",
        description: "agent edit",
      }),
    });
    expect(hiddenWrite.status).toBe(404);

    const sharedRead = await fx.app.request(`/api/time-entry/${sharedEntry!.id}`, {
      headers: fx.agentHeaders,
    });
    expect(sharedRead.status).toBe(200);
    const humanRead = await fx.app.request(`/api/time-entry/${entry!.id}`);
    expect(humanRead.status).toBe(200);
  });

  it("treats cross-project ancestry as a boundary but preserves same-project hidden inheritance", async () => {
    const fx = await setupFixture();
    const { project: childProject } = await createProjectFixture({
      workspaceId: fx.admin.workspace.id,
      name: "Cross-project visibility boundary",
    });
    const crossProjectHiddenParent = await seedTask(
      fx.project.id,
      "Hidden parent in another project",
      { agentHidden: true },
    );
    const visibleCrossProjectChild = await seedTask(
      childProject.id,
      "Visible child across project boundary",
    );
    await seedRelation(crossProjectHiddenParent.id, visibleCrossProjectChild.id);

    const sameProjectHiddenParent = await seedTask(
      childProject.id,
      "Hidden parent in same project",
      { agentHidden: true },
    );
    const hiddenSameProjectChild = await seedTask(
      childProject.id,
      "Hidden descendant in same project",
    );
    await seedRelation(sameProjectHiddenParent.id, hiddenSameProjectChild.id);

    expect(await isTaskEffectivelyAgentHidden(visibleCrossProjectChild.id)).toBe(
      false,
    );
    expect(await isTaskEffectivelyAgentHidden(hiddenSameProjectChild.id)).toBe(
      true,
    );

    const projectLink = await fx.app.request("/api/share-manage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        resourceType: "project",
        resourceId: childProject.id,
        permission: "edit",
      }),
    });
    expect(projectLink.status).toBe(200);
    const { token } = (await projectLink.json()) as { token: string };
    const moveVisibleChild = await fx.app.request(
      `/api/share/project/${token}/task/${visibleCrossProjectChild.id}/move`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          status: "in-progress",
          position: 0,
          expectedContentRevision: await getTaskContentRevision(
            visibleCrossProjectChild.id,
          ),
        }),
      },
    );
    expect(moveVisibleChild.status).toBe(200);

    const moveHiddenDescendant = await fx.app.request(
      `/api/share/project/${token}/task/${hiddenSameProjectChild.id}/move`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          status: "in-progress",
          position: 0,
          expectedContentRevision: await getTaskContentRevision(
            hiddenSameProjectChild.id,
          ),
        }),
      },
    );
    expect(moveHiddenDescendant.status).toBe(404);
  });

  it("filters hidden branches and comments from bearer task links and denies direct hidden links", async () => {
    const fx = await setupFixture();
    const shared = await seedTask(fx.project.id, "Share child");
    await seedRelation(fx.root.id, shared.id);
    // Mint the bearer link BEFORE creating hidden descendants/comments;
    // the current DB visibility is re-resolved for old tokens too.
    const linkResponse = await fx.app.request("/api/share-manage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        resourceType: "task",
        resourceId: fx.root.id,
        permission: "edit",
      }),
    });
    expect(linkResponse.status).toBe(200);
    const { token } = (await linkResponse.json()) as { token: string };
    const hidden = await seedTask(fx.project.id, "Share secret", {
      agentHidden: true,
    });
    await seedRelation(fx.root.id, hidden.id);
    const hiddenComment = await seedComment(
      fx.root.id,
      fx.admin.user.id,
      "secret comment",
      { agentHidden: true },
    );
    const view = await fx.app.request(`/api/share/task/${token}`);
    expect(view.status).toBe(200);
    const payload = (await view.json()) as {
      subtasks: Array<{ title: string }>;
      commentsPage: { items: Array<{ content: string }> };
    };
    expect(payload.subtasks.map((task) => task.title)).toEqual(["Share child"]);
    expect(payload.commentsPage.items.map((item) => item.content)).not.toContain(
      "secret comment",
    );

    const directLink = await fx.app.request("/api/share-manage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        resourceType: "task",
        resourceId: hidden.id,
        permission: "edit",
      }),
    });
    expect(directLink.status).toBe(404);

    const directCommentLink = await fx.app.request("/api/share-manage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        resourceType: "activity_comment",
        resourceId: hiddenComment.id,
        permission: "view",
      }),
    });
    expect(directCommentLink.status).toBe(404);

    const projectViewLink = await fx.app.request("/api/share-manage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        resourceType: "project",
        resourceId: fx.project.id,
        permission: "view",
      }),
    });
    expect(projectViewLink.status).toBe(200);
    const projectToken = (await projectViewLink.json()) as { token: string };
    const projectView = await fx.app.request(`/api/share/project/${projectToken.token}`);
    expect(projectView.status).toBe(200);
    const projectPayload = (await projectView.json()) as {
      columns: Array<{ tasks: Array<{ id: string }> }>;
    };
    expect(
      projectPayload.columns.flatMap((column) => column.tasks).some((task) => task.id === hidden.id),
    ).toBe(false);
  });

  it("denies comment-context windows from hidden comment/source and omits hidden children", async () => {
    const fx = await setupFixture();
    const agentCommentResponse = await fx.app.request(
      "/api/agent-session/collaboration-comments",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          taskId: fx.root.id,
          content: "visible context anchor",
          sessionId: fx.binding.sessionId,
        }),
      },
    );
    expect(agentCommentResponse.status).toBe(200);
    const agentComment = (await agentCommentResponse.json()) as { id: string };
    const hiddenChild = await seedTask(fx.project.id, "Hidden context child", {
      agentHidden: true,
    });
    await seedRelation(fx.root.id, hiddenChild.id);

    const contextResponse = await fx.app.request(
      `/api/agent-session/comments/${agentComment.id}/context`,
      { headers: fx.agentHeaders },
    );
    expect(contextResponse.status).toBe(200);
    const context = (await contextResponse.json()) as {
      children: { items: Array<{ id: string }> };
    };
    expect(context.children.items.some((item) => item.id === hiddenChild.id)).toBe(false);

    const hiddenAnchor = await seedComment(fx.root.id, fx.admin.user.id, "hidden anchor", {
      agentHidden: true,
      externalSource: "agent-session",
      eventData: {
        agentActor: {
          version: 2,
          actorType: "agent_session",
          agentPrincipalId: "principal-x",
          hostId: "test-host",
          sessionId: fx.binding.sessionId,
          bindingAtCreation: {
            taskId: fx.root.id,
            taskNumber: fx.root.number,
            taskTitle: fx.root.title,
          },
          shareVisibilityAtCreation: "bound_agent",
        },
      },
    });
    const hiddenContext = await fx.app.request(
      `/api/agent-session/comments/${hiddenAnchor.id}/context`,
      { headers: fx.agentHeaders },
    );
    expect(hiddenContext.status).toBe(404);
  });
});

describe("API integration: hidden owner creation, deletion and delivery", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    nextNumbers.clear();
  });

  it("sweeps expired receipts in bounded, multi-instance-safe batches", async () => {
    const fx = await setupFixture();
    const now = new Date();
    const expiredKeys = ["expired-a", "expired-b", "expired-c"];
    await db.insert(schema.ownerMutationReceiptTable).values([
      ...expiredKeys.map((key) => ({
        actorUserId: fx.admin.user.id,
        operation: OWNER_OPERATION_COMMENT_CREATE,
        clientActionKeyHash: hashClientActionKey(key),
        requestFingerprint: `fingerprint-${key}`,
        resultTaskId: `task-${key}`,
        resultActivityId: `activity-${key}`,
        state: "committed",
        expiresAt: new Date(now.getTime() - 1_000),
      })),
      {
        actorUserId: fx.admin.user.id,
        operation: OWNER_OPERATION_COMMENT_CREATE,
        clientActionKeyHash: hashClientActionKey("fresh"),
        requestFingerprint: "fresh-fingerprint",
        resultTaskId: "fresh-task",
        resultActivityId: "fresh-activity",
        state: "committed",
        expiresAt: new Date(now.getTime() + 24 * 60 * 60 * 1_000),
      },
    ]);

    const concurrentSweeps = await Promise.all([
      sweepExpiredOwnerMutationReceipts({ now, batchSize: 1 }),
      sweepExpiredOwnerMutationReceipts({ now, batchSize: 1 }),
    ]);
    expect(concurrentSweeps.reduce((sum, count) => sum + count, 0)).toBe(2);

    let receipts = await db
      .select()
      .from(schema.ownerMutationReceiptTable)
      .where(eq(schema.ownerMutationReceiptTable.actorUserId, fx.admin.user.id));
    const compacted = receipts.filter((receipt) => receipt.state === "expired");
    expect(compacted).toHaveLength(2);
    expect(
      compacted.every(
        (receipt) =>
          receipt.requestFingerprint === null &&
          receipt.resultTaskId === null &&
          receipt.resultActivityId === null,
      ),
    ).toBe(true);
    expect(
      receipts.filter(
        (receipt) =>
          receipt.state === "committed" && receipt.expiresAt <= now,
      ),
    ).toHaveLength(1);
    expect(
      receipts.find(
        (receipt) => receipt.clientActionKeyHash === hashClientActionKey("fresh"),
      )?.requestFingerprint,
    ).toBe("fresh-fingerprint");

    expect(
      await sweepExpiredOwnerMutationReceipts({ now, batchSize: 1 }),
    ).toBe(1);
    receipts = await db
      .select()
      .from(schema.ownerMutationReceiptTable)
      .where(eq(schema.ownerMutationReceiptTable.actorUserId, fx.admin.user.id));
    expect(receipts.filter((receipt) => receipt.state === "expired")).toHaveLength(3);
    expect(
      receipts.find(
        (receipt) => receipt.clientActionKeyHash === hashClientActionKey("fresh"),
      )?.state,
    ).toBe("committed");
    expect(
      await sweepExpiredOwnerMutationReceipts({ now, batchSize: 1 }),
    ).toBe(0);
  });

  it("creates a shared child transactionally and replays one receipt", async () => {
    const fx = await setupFixture();
    const revision = await getTaskContentRevision(fx.root.id);
    const key = randomUUID();
    const body = {
      title: "Idempotent shared child",
      expectedParentContentRevision: revision,
      clientActionKey: key,
    };
    const first = await createOwnerSubtask(fx, fx.root.id, body);
    expect(first.status).toBe(200);
    const firstPayload = (await first.json()) as {
      task: { id: string; agentHidden: boolean };
      replayed: boolean;
      parentContentRevision: number;
    };
    expect(firstPayload.task.agentHidden).toBe(false);
    expect(firstPayload.replayed).toBe(false);
    expect(firstPayload.parentContentRevision).toBe(revision + 1);

    const replay = await createOwnerSubtask(fx, fx.root.id, body);
    expect(replay.status).toBe(200);
    const replayPayload = (await replay.json()) as {
      task: { id: string };
      replayed: boolean;
    };
    expect(replayPayload.task.id).toBe(firstPayload.task.id);
    expect(replayPayload.replayed).toBe(true);

    const conflict = await createOwnerSubtask(fx, fx.root.id, {
      ...body,
      title: "Different payload",
    });
    expect(conflict.status).toBe(409);
  });

  it("replays a committed subtask after the owner refetches a newer parent revision", async () => {
    const fx = await setupFixture();
    const originalRevision = await getTaskContentRevision(fx.root.id);
    const clientActionKey = randomUUID();
    const firstResponse = await createOwnerSubtask(fx, fx.root.id, {
      title: "Retry after lost response",
      agentHidden: false,
      expectedParentContentRevision: originalRevision,
      clientActionKey,
    });
    // Simulate the client losing the response body after the transaction
    // commits; the test reads storage only to identify the original result.
    await firstResponse.body?.cancel();
    const [original] = await db
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(
        and(
          eq(schema.taskTable.projectId, fx.project.id),
          eq(schema.taskTable.title, "Retry after lost response"),
        ),
      )
      .limit(1);
    expect(original).toBeDefined();
    const refetchedRevision = await getTaskContentRevision(fx.root.id);
    expect(refetchedRevision).toBe(originalRevision + 1);

    const retry = await createOwnerSubtask(fx, fx.root.id, {
      title: "Retry after lost response",
      agentHidden: false,
      expectedParentContentRevision: refetchedRevision,
      clientActionKey,
    });
    expect(retry.status).toBe(200);
    const payload = (await retry.json()) as {
      task: { id: string };
      replayed: boolean;
    };
    expect(payload.replayed).toBe(true);
    expect(payload.task.id).toBe(original?.id);
    const relations = await db
      .select({ id: schema.taskRelationTable.id })
      .from(schema.taskRelationTable)
      .where(
        and(
          eq(schema.taskRelationTable.sourceTaskId, fx.root.id),
          eq(schema.taskRelationTable.targetTaskId, original?.id ?? ""),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      );
    expect(relations).toHaveLength(1);
  });

  it("replays a committed child after the client refetches a newer parent revision", async () => {
    const fx = await setupFixture();
    const originalRevision = await getTaskContentRevision(fx.root.id);
    const clientActionKey = randomUUID();
    const firstResponse = await createOwnerSubtask(fx, fx.root.id, {
      title: "Retry after lost response",
      agentHidden: false,
      expectedParentContentRevision: originalRevision,
      clientActionKey,
    });
    expect(firstResponse.status).toBe(200);
    // Discard the response body to model a committed request whose response
    // was lost; only test-side storage inspection recovers the original ID.
    await firstResponse.body?.cancel();
    const [original] = await db
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(
        and(
          eq(schema.taskTable.projectId, fx.project.id),
          eq(schema.taskTable.title, "Retry after lost response"),
        ),
      )
      .limit(1);
    expect(original).toBeDefined();

    const refetchedRevision = await getTaskContentRevision(fx.root.id);
    expect(refetchedRevision).toBe(originalRevision + 1);
    const replay = await createOwnerSubtask(fx, fx.root.id, {
      title: "Retry after lost response",
      agentHidden: false,
      expectedParentContentRevision: refetchedRevision,
      clientActionKey,
    });
    expect(replay.status).toBe(200);
    const replayPayload = (await replay.json()) as {
      task: { id: string };
      replayed: boolean;
    };
    expect(replayPayload.replayed).toBe(true);
    expect(replayPayload.task.id).toBe(original?.id);
    const relations = await db
      .select({ id: schema.taskRelationTable.id })
      .from(schema.taskRelationTable)
      .where(
        and(
          eq(schema.taskRelationTable.sourceTaskId, fx.root.id),
          eq(schema.taskRelationTable.targetTaskId, original?.id ?? ""),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      );
    expect(relations).toHaveLength(1);
  });

  it("guards agent subtask create on phase cards/full graphs and strips visibility flags", async () => {
    const fx = await setupFixture();
    const createKey = await seedApiKey(fx.admin.user.id, {
      task: ["read", "create", "update", "delete"],
    });
    const agentCreated = await createAgentSubtask(
      fx,
      createKey,
      fx.root.id,
      {
        title: "Agent-created shared child",
        agentHidden: true,
        expectedParentContentRevision: await getTaskContentRevision(fx.root.id),
        clientActionKey: randomUUID(),
      },
    );
    expect(agentCreated.status).toBe(200);
    const agentPayload = (await agentCreated.json()) as {
      task: Record<string, unknown>;
    };
    expect(agentPayload.task).not.toHaveProperty("agentHidden");
    expect(agentPayload.task).not.toHaveProperty("effectiveAgentHidden");
    const [agentChild] = await db
      .select({ agentHidden: schema.taskTable.agentHidden })
      .from(schema.taskTable)
      .where(
        and(
          eq(schema.taskTable.projectId, fx.project.id),
          eq(schema.taskTable.title, "Agent-created shared child"),
        ),
      )
      .limit(1);
    expect(agentChild?.agentHidden).toBe(false);

    const phaseChild = await seedTask(fx.project.id, "Projected phase child");
    await seedPhaseChild(fx.project.id, fx.root.id, phaseChild.id);
    const fullGraphParent = await seedTask(
      fx.project.id,
      "Other task in active FULL project",
    );
    const beforeGuardedWrites = await db
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.projectId, fx.project.id));

    const phaseChildCreate = await createAgentSubtask(
      fx,
      createKey,
      phaseChild.id,
      {
        title: "Must not attach to phase child",
        expectedParentContentRevision: await getTaskContentRevision(phaseChild.id),
      },
    );
    expect(phaseChildCreate.status).toBe(409);

    const fullGraphCreate = await createAgentSubtask(
      fx,
      createKey,
      fullGraphParent.id,
      {
        title: "Must not bypass FULL graph creation guard",
        expectedParentContentRevision: await getTaskContentRevision(fullGraphParent.id),
      },
    );
    expect(fullGraphCreate.status).toBe(409);

    const afterGuardedWrites = await db
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.projectId, fx.project.id));
    expect(afterGuardedWrites).toHaveLength(beforeGuardedWrites.length);
  });

  it("enforces hidden placement, inheritance, and owner delete tombstones", async () => {
    const fx = await setupFixture();
    const rootRevision = await getTaskContentRevision(fx.root.id);
    const hiddenActionKey = randomUUID();
    const hiddenCreate = await createOwnerSubtask(fx, fx.root.id, {
      title: "Hidden branch",
      agentHidden: true,
      expectedParentContentRevision: rootRevision,
      clientActionKey: hiddenActionKey,
    });
    expect(hiddenCreate.status).toBe(200);
    const hiddenPayload = (await hiddenCreate.json()) as {
      task: { id: string; agentHidden: boolean; effectiveAgentHidden: boolean };
      parentContentRevision: number;
    };
    expect(hiddenPayload.task.agentHidden).toBe(true);
    expect(hiddenPayload.task.effectiveAgentHidden).toBe(true);
    expect(hiddenPayload.parentContentRevision).toBe(rootRevision);

    const nestedShared = await seedTask(fx.project.id, "Nested shared");
    await seedRelation(fx.root.id, nestedShared.id);
    const nestedRevision = await getTaskContentRevision(nestedShared.id);
    const invalid = await createOwnerSubtask(fx, nestedShared.id, {
      title: "Should not exist",
      agentHidden: true,
      expectedParentContentRevision: nestedRevision,
      clientActionKey: randomUUID(),
    });
    expect(invalid.status).toBe(422);
    const [notCreated] = await db
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.title, "Should not exist"));
    expect(notCreated).toBeUndefined();

    const childUnderHidden = await createOwnerSubtask(fx, hiddenPayload.task.id, {
      title: "Inherited hidden child",
      agentHidden: false,
      expectedParentContentRevision: await getTaskContentRevision(hiddenPayload.task.id),
      clientActionKey: randomUUID(),
    });
    expect(childUnderHidden.status).toBe(200);
    const inherited = (await childUnderHidden.json()) as {
      task: { agentHidden: boolean; effectiveAgentHidden: boolean };
    };
    expect(inherited.task.agentHidden).toBe(true);
    expect(inherited.task.effectiveAgentHidden).toBe(true);

    const deleteHidden = await fx.app.request(
      `/api/task/${hiddenPayload.task.id}`,
      { method: "DELETE" },
    );
    expect(deleteHidden.status).toBe(200);
    const retry = await createOwnerSubtask(fx, fx.root.id, {
      title: "Hidden branch",
      agentHidden: true,
      expectedParentContentRevision: rootRevision,
      clientActionKey: hiddenActionKey,
    });
    expect(retry.status).toBe(410);
  });

  it("tombstones comment receipts when deleting a parent task cascades the comment", async () => {
    const fx = await setupFixture();
    const hiddenParent = await createOwnerSubtask(fx, fx.root.id, {
      title: "Private comment parent",
      agentHidden: true,
      expectedParentContentRevision: await getTaskContentRevision(fx.root.id),
      clientActionKey: randomUUID(),
    });
    expect(hiddenParent.status).toBe(200);
    const hiddenTaskId = ((await hiddenParent.json()) as { task: { id: string } })
      .task.id;
    const clientActionKey = randomUUID();
    const created = await fx.app.request("/api/activity/comment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: hiddenTaskId,
        comment: "Comment in deleted private parent",
        agentHidden: true,
        clientActionKey,
      }),
    });
    expect(created.status).toBe(200);
    const comment = (await created.json()) as { id: string };

    const deleted = await fx.app.request(`/api/task/${hiddenTaskId}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);

    const retry = await fx.app.request("/api/activity/comment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: hiddenTaskId,
        comment: "Different payload after cascade delete",
        agentHidden: true,
        clientActionKey,
      }),
    });
    expect(retry.status).toBe(410);
    const [deletedComment] = await db
      .select({ id: schema.activityTable.id })
      .from(schema.activityTable)
      .where(eq(schema.activityTable.id, comment.id))
      .limit(1);
    expect(deletedComment).toBeUndefined();
  });

  it("tombstones comment receipts when deleting a parent task cascades comments", async () => {
    const fx = await setupFixture();
    const hiddenParent = await createOwnerSubtask(fx, fx.root.id, {
      title: "Private comment parent",
      agentHidden: true,
      expectedParentContentRevision: await getTaskContentRevision(fx.root.id),
      clientActionKey: randomUUID(),
    });
    expect(hiddenParent.status).toBe(200);
    const hiddenTaskId = ((await hiddenParent.json()) as { task: { id: string } })
      .task.id;
    const clientActionKey = randomUUID();
    const created = await fx.app.request("/api/activity/comment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: hiddenTaskId,
        comment: "Comment in deleted private parent",
        clientActionKey,
      }),
    });
    expect(created.status).toBe(200);
    const comment = (await created.json()) as { id: string };

    const deleted = await fx.app.request(`/api/task/${hiddenTaskId}`, {
      method: "DELETE",
    });
    expect(deleted.status).toBe(200);

    const retry = await fx.app.request("/api/activity/comment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: hiddenTaskId,
        comment: "Different payload after cascade delete",
        agentHidden: true,
        clientActionKey,
      }),
    });
    expect(retry.status).toBe(410);
    const [deletedComment] = await db
      .select({ id: schema.activityTable.id })
      .from(schema.activityTable)
      .where(eq(schema.activityTable.id, comment.id))
      .limit(1);
    expect(deletedComment).toBeUndefined();
  });

  it("keeps hidden comments out of agent reads, allows explicit delivery, and tombstones retries", async () => {
    const fx = await setupFixture();
    const revision = await getTaskContentRevision(fx.root.id);
    const key = randomUUID();
    const body = {
      taskId: fx.root.id,
      comment: "Send this hidden note only when explicitly requested",
      agentHidden: true,
      clientActionKey: key,
    };
    const created = await fx.app.request("/api/activity/comment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(created.status).toBe(200);
    const comment = (await created.json()) as {
      id: string;
      agentHidden: boolean;
      effectiveAgentHidden?: boolean;
    };
    expect(comment.agentHidden).toBe(true);

    const replay = await fx.app.request("/api/activity/comment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(replay.status).toBe(200);
    expect(((await replay.json()) as { id: string }).id).toBe(comment.id);

    const agentList = await fx.app.request(`/api/comment/${fx.root.id}`, {
      headers: fx.agentHeaders,
    });
    expect(
      ((await agentList.json()) as Array<{ id: string }>).some(
        (row) => row.id === comment.id,
      ),
    ).toBe(false);

    const queue = await fx.app.request(
      `/api/agent-session/bindings/${fx.binding.bindingId}/deliveries`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...fx.binding,
          commentId: comment.id,
          clientActionKey: randomUUID(),
        }),
      },
    );
    expect(queue.status).toBe(200);
    const claim = await fx.app.request(
      `/api/agent-session/bindings/${fx.binding.bindingId}/deliveries/claim` +
        `?sessionId=${encodeURIComponent(fx.binding.sessionId)}` +
        `&generation=${fx.binding.generation}&waitMs=0`,
      { headers: fx.agentHeaders },
    );
    expect(claim.status).toBe(200);
    const claimed = (await claim.json()) as {
      delivery: { commentId: string; content: string } | null;
    };
    expect(claimed.delivery?.commentId).toBe(comment.id);
    expect(claimed.delivery?.content).toContain("explicitly requested");

    const del = await fx.app.request(`/api/comment/${comment.id}`, {
      method: "DELETE",
    });
    expect(del.status).toBe(200);
    const retry = await fx.app.request("/api/activity/comment", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(retry.status).toBe(410);
    expect(await getTaskContentRevision(fx.root.id)).toBe(revision);
  });
});
