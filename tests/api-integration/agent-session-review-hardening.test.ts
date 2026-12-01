// SPEC-2026-11-30 post-handoff review hardening (R1). Targeted regression
// coverage for the five review findings:
// F1 — reduced task-share comment pages apply the server-derived
//      shareVisibilityAtCreation filter with correct cursor filling; full
//      share keeps its inclusion behavior.
// F2 — delivery claim returns bindingAtCreation only after CURRENT
//      source-task read authorization for BOTH API-key and cookie callers,
//      never suppressing body/author when only source access is absent.
// F3 — execution_run markers are fenced by the run's current lease
//      (token/epoch/principal/lifecycle); an idempotent claim with a null
//      lease creates no marker.
// F4 — bound root/subtask comment create and comment update responses
//      carry the typed actor projection, never raw eventData.agentActor.

import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import db, { getDatabasePool, schema } from "../../apps/api/src/database";
import { insertExecutionRunMarkerBestEffort } from "../../apps/api/src/execution/service";
import {
  createLeaseToken,
  hashLeaseToken,
  validateLeaseEpoch,
} from "../../apps/api/src/execution/validation";
import { createApp } from "../../apps/api/src/index";
import {
  mockAnonymousSession,
  mockAuthenticatedSession,
  mockAuthenticatedSessions,
} from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  seedSessionPresence,
} from "./helpers/fixtures";

async function hashApiKeyForTest(key: string) {
  return createHash("sha256")
    .update(key)
    .digest()
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=/g, "");
}

async function seedPrincipal(userId: string, suffix: string) {
  const [principal] = await db
    .insert(schema.agentPrincipalTable)
    .values({
      userId,
      runtimeId: `pi-runtime-${suffix}-${randomUUID()}`,
      hostId: "test-host",
      scopes: ["run:claim"],
      isActive: true,
    })
    .returning();
  return principal;
}

async function seedFreshPresence(input: {
  userId: string;
  sessionId: string;
  agentPrincipalId: string;
  title?: string;
  commentDeliveryVersion?: number;
}) {
  await seedSessionPresence({
    userId: input.userId,
    sessionId: input.sessionId,
    agentPrincipalId: input.agentPrincipalId,
    title: input.title,
  });
  if (input.commentDeliveryVersion !== undefined) {
    await db
      .update(schema.agentSessionPresenceTable)
      .set({
        commentDeliveryVersion: input.commentDeliveryVersion,
        lastSeenAt: new Date(),
      })
      .where(eq(schema.agentSessionPresenceTable.sessionId, input.sessionId));
  }
}

async function bindCard(
  app: ReturnType<typeof createApp>["app"],
  taskId: string,
  _userId: string,
  sessionId: string,
  agentPrincipalId: string,
  headers?: Record<string, string>,
) {
  const response = await app.request("/api/agent-session/bindings", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ taskId, agentPrincipalId, sessionId }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { bindingId: string };
}

async function createTask(projectId: string, title: string, number: number) {
  const [task] = await db
    .insert(schema.taskTable)
    .values({ projectId, title, status: "to-do", number })
    .returning();
  return task;
}

async function createLink(
  app: ReturnType<typeof createApp>["app"],
  resourceType: string,
  resourceId: string,
  permission: string,
) {
  const response = await app.request("/api/share-manage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ resourceType, resourceId, permission }),
  });
  expect(response.status).toBe(200);
  return (await response.json()) as { token: string; id: string };
}

function agentActorFixture(input: {
  sessionId: string;
  shareVisibilityAtCreation: "member" | "bound_agent";
  malformed?: boolean;
}) {
  if (input.malformed) {
    return { version: 1, junk: true };
  }
  return {
    version: 1,
    actorType: "agent_session",
    agentPrincipalId: `principal-${input.sessionId}`,
    hostId: "test-host",
    sessionId: input.sessionId,
    sessionTitle: input.sessionId,
    executionContext: null,
    bindingAtCreation: null,
    shareVisibilityAtCreation: input.shareVisibilityAtCreation,
  };
}

async function seedComment(input: {
  id?: string;
  taskId: string;
  content: string;
  createdAt: Date;
  userId?: string | null;
  externalSource?: string | null;
  externalUserName?: string | null;
  eventData?: Record<string, unknown> | null;
}) {
  await db.insert(schema.activityTable).values({
    ...(input.id ? { id: input.id } : {}),
    taskId: input.taskId,
    type: "comment",
    userId: input.userId ?? null,
    content: input.content,
    createdAt: input.createdAt,
    updatedAt: input.createdAt,
    externalSource: input.externalSource ?? null,
    externalUserName: input.externalUserName ?? null,
    eventData: input.eventData ?? null,
  });
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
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
    `Postgres did not report a waiting query blocked by PID ${blockerPid}`,
  );
}

async function seedApiKey(
  userId: string,
  permissions: Record<string, string[]>,
) {
  const rawKey = `hardening_${randomUUID()}`;
  const now = new Date();
  await db.insert(schema.apikeyTable).values({
    referenceId: userId,
    userId,
    key: await hashApiKeyForTest(rawKey),
    name: "review hardening key",
    start: rawKey.slice(0, 12),
    prefix: "kaneo",
    createdAt: now,
    updatedAt: now,
    permissions: JSON.stringify(permissions),
  });
  return rawKey;
}

async function claimDelivery(
  app: ReturnType<typeof createApp>["app"],
  bindingId: string,
  sessionId: string,
  authorization?: { apiKey?: string; bearer?: string },
) {
  const claimed = await app.request(
    `/api/agent-session/bindings/${bindingId}/deliveries/claim?sessionId=${sessionId}&generation=1&waitMs=0`,
    {
      headers: authorization?.apiKey
        ? { "x-api-key": authorization.apiKey }
        : authorization?.bearer
          ? { Authorization: `Bearer ${authorization.bearer}` }
          : undefined,
    },
  );
  expect(claimed.status).toBe(200);
  return (await claimed.json()) as {
    delivery: {
      content: string;
      commentAuthor?: {
        type: string;
        sessionId?: string;
        sessionTitle?: string;
        hostId?: string;
        bindingAtCreation?: unknown;
      };
    } | null;
  };
}

async function queueDelivery(
  app: ReturnType<typeof createApp>["app"],
  bindingId: string,
  sessionId: string,
  commentId: string,
  clientActionKey: string,
  headers?: Record<string, string>,
) {
  const queued = await app.request(
    `/api/agent-session/bindings/${bindingId}/deliveries`,
    {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({
        sessionId,
        generation: 1,
        commentId,
        clientActionKey,
      }),
    },
  );
  if (queued.status !== 200) {
    console.error(
      "queueDelivery status",
      queued.status,
      ":",
      await queued.text(),
    );
  }
  expect(queued.status).toBe(200);
}

async function createAgentComment(
  app: ReturnType<typeof createApp>["app"],
  taskId: string,
  sessionId: string,
  content: string,
) {
  const created = await app.request(
    "/api/agent-session/collaboration-comments",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ taskId, content, sessionId }),
    },
  );
  if (created.status !== 200) {
    console.error(
      "createAgentComment status",
      created.status,
      ":",
      await created.text(),
    );
  }
  expect(created.status).toBe(200);
  return (await created.json()) as { id: string };
}

describe("SPEC-2026-11-30 review hardening (R1)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
  });

  // --- F1: reduced task-share comments -------------------------------------
  it("F1: reduced task-share hides bound_agent and malformed sentinel comments while member/legacy/guest comments stay visible", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const root = await createTask(project.id, "Shared root", 1);

    // Oldest → newest so desc(createdAt) reads newest first.
    await seedComment({
      taskId: root.id,
      content: "legacy human",
      createdAt: new Date("2026-11-30T10:00:00Z"),
      userId: admin.user.id,
    });
    await seedComment({
      taskId: root.id,
      content: "member agent visible",
      createdAt: new Date("2026-11-30T10:01:00Z"),
      userId: admin.user.id,
      externalSource: "agent-session",
      externalUserName: "member session · test-host",
      eventData: {
        agentActor: agentActorFixture({
          sessionId: "session-member",
          shareVisibilityAtCreation: "member",
        }),
      },
    });
    await seedComment({
      taskId: root.id,
      content: "malformed hidden",
      createdAt: new Date("2026-11-30T10:02:00Z"),
      userId: admin.user.id,
      externalSource: "agent-session",
      eventData: {
        agentActor: agentActorFixture({
          sessionId: "session-malformed",
          shareVisibilityAtCreation: "member",
          malformed: true,
        }),
      },
    });
    await seedComment({
      taskId: root.id,
      content: "bound hidden",
      createdAt: new Date("2026-11-30T10:03:00Z"),
      userId: admin.user.id,
      externalSource: "agent-session",
      externalUserName: "bound session · test-host",
      eventData: {
        agentActor: agentActorFixture({
          sessionId: "session-bound",
          shareVisibilityAtCreation: "bound_agent",
        }),
      },
    });
    await seedComment({
      taskId: root.id,
      content: "guest visible",
      createdAt: new Date("2026-11-30T10:04:00Z"),
      userId: null,
      externalSource: "share-link",
      externalUserName: "Share link holder",
    });

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const link = await createLink(app, "task", root.id, "view");
    // Create per-comment capability links while still authenticated; the
    // anonymous read app comes last.
    const rows = await db
      .select({
        id: schema.activityTable.id,
        content: schema.activityTable.content,
      })
      .from(schema.activityTable)
      .where(eq(schema.activityTable.taskId, root.id));
    const boundRow = rows.find((row) => row.content === "bound hidden");
    const memberRow = rows.find(
      (row) => row.content === "member agent visible",
    );
    if (!boundRow || !memberRow) throw new Error("expected seeded rows");
    const guestLink = await createLink(
      app,
      "activity_comment",
      memberRow.id,
      "view",
    );
    const hiddenLink = await createLink(
      app,
      "activity_comment",
      boundRow.id,
      "view",
    );
    mockAnonymousSession();
    const { app: publicApp } = createApp();

    const reduced = await publicApp.request(`/api/share/task/${link.token}`);
    expect(reduced.status).toBe(200);
    const payload = (await reduced.json()) as {
      commentsPage: { items: Array<{ content: string }>; nextCursor: unknown };
    };
    const contents = payload.commentsPage.items.map((item) => item.content);
    expect(contents).toContain("legacy human");
    expect(contents).toContain("member agent visible");
    expect(contents).toContain("guest visible");
    expect(contents).not.toContain("bound hidden");
    expect(contents).not.toContain("malformed hidden");

    // Single-comment reduced view stays fail-closed for excluded rows.
    const memberView = await publicApp.request(
      `/api/share/activity_comment/${guestLink.token}`,
    );
    expect(memberView.status).toBe(200);
    const hiddenView = await publicApp.request(
      `/api/share/activity_comment/${hiddenLink.token}`,
    );
    expect(hiddenView.status).toBe(404);
  });

  it("F1: reduced share keeps scanning past an excluded tail so older visible comments are never stranded", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const root = await createTask(project.id, "Share tail root", 1);

    // Default page limit is 10: 11 newest bound_agent rows would strand a
    // single-window fetch at an all-excluded page and hide the older
    // legacy comment entirely.
    for (let index = 0; index < 11; index += 1) {
      await seedComment({
        taskId: root.id,
        content: `bound hidden ${index}`,
        createdAt: new Date(Date.parse("2026-11-30T10:00:00Z") + index * 1000),
        userId: admin.user.id,
        externalSource: "agent-session",
        eventData: {
          agentActor: agentActorFixture({
            sessionId: `session-bound-${index}`,
            shareVisibilityAtCreation: "bound_agent",
          }),
        },
      });
    }
    await seedComment({
      taskId: root.id,
      content: "oldest legacy visible",
      createdAt: new Date("2026-11-30T09:00:00Z"),
      userId: admin.user.id,
    });

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const link = await createLink(app, "task", root.id, "view");
    mockAnonymousSession();
    const { app: publicApp } = createApp();

    const reduced = await publicApp.request(`/api/share/task/${link.token}`);
    expect(reduced.status).toBe(200);
    const payload = (await reduced.json()) as {
      commentsPage: { items: Array<{ content: string }>; nextCursor: unknown };
    };
    expect(payload.commentsPage.items.map((item) => item.content)).toEqual([
      "oldest legacy visible",
    ]);
    expect(payload.commentsPage.nextCursor).toBeNull();
  });

  it("F1: full-share task detail keeps its inclusion behavior for bound_agent and malformed sentinel comments", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const root = await createTask(project.id, "Full share root", 1);
    await seedComment({
      taskId: root.id,
      content: "full legacy visible",
      createdAt: new Date("2026-11-30T10:00:00Z"),
      userId: admin.user.id,
    });
    await seedComment({
      taskId: root.id,
      content: "full bound included",
      createdAt: new Date("2026-11-30T10:01:00Z"),
      userId: admin.user.id,
      externalSource: "agent-session",
      eventData: {
        agentActor: agentActorFixture({
          sessionId: "session-full-bound",
          shareVisibilityAtCreation: "bound_agent",
        }),
      },
    });

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const full = await createLink(app, "project", project.id, "full");
    const detail = await app.request(
      `/api/share/project/${full.token}/task/${root.id}`,
    );
    expect(detail.status).toBe(200);
    const payload = (await detail.json()) as {
      comments: Array<{ content: string }>;
    };
    const contents = payload.comments.map((comment) => comment.content);
    expect(contents).toContain("full legacy visible");
    // Full share keeps the inclusion behavior unchanged: bound_agent rows
    // stay in the payload (metadata stripped by the DTO shape).
    expect(contents).toContain("full bound included");
  });

  it("F1 residual: a composite timestamp/id cursor returns same-timestamp comments without skips or duplicates", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const root = await createTask(project.id, "Same timestamp cursor", 1);
    const createdAt = new Date("2026-11-30T10:10:00.000Z");
    const expectedIds = Array.from({ length: 11 }, (_, index) =>
      `same-time-${index.toString().padStart(2, "0")}`,
    );
    await db.insert(schema.activityTable).values(
      expectedIds.map((id) => ({
        id,
        taskId: root.id,
        type: "comment" as const,
        userId: admin.user.id,
        content: id,
        createdAt,
        updatedAt: createdAt,
      })),
    );
    // Postgres timestamps keep microseconds while Node Date keeps milliseconds.
    // Force sub-millisecond precision so a cursor serialized from Date alone
    // would skip the remaining rows on the next page.
    for (const id of expectedIds) {
      await db.execute(
        sql`UPDATE activity SET created_at = '2026-11-30 10:10:00.123456'::timestamp WHERE id = ${id}`,
      );
    }

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const link = await createLink(app, "task", root.id, "view");
    mockAnonymousSession();
    const { app: publicApp } = createApp();

    const first = await publicApp.request(`/api/share/task/${link.token}`);
    expect(first.status).toBe(200);
    const firstPayload = (await first.json()) as {
      commentsPage: {
        items: Array<{ id: string; content: string }>;
        nextCursor: string | null;
      };
    };
    expect(firstPayload.commentsPage.items).toHaveLength(10);
    expect(firstPayload.commentsPage.nextCursor).toContain("share-comment-v1:");

    const second = await publicApp.request(
      `/api/share/task/${link.token}?commentsCursor=${encodeURIComponent(firstPayload.commentsPage.nextCursor ?? "")}`,
    );
    expect(second.status).toBe(200);
    const secondPayload = (await second.json()) as typeof firstPayload;
    expect(secondPayload.commentsPage.items).toHaveLength(1);
    const returnedIds = [
      ...firstPayload.commentsPage.items,
      ...secondPayload.commentsPage.items,
    ].map((comment) => comment.id);
    expect(new Set(returnedIds).size).toBe(11);
    expect(new Set(returnedIds)).toEqual(new Set(expectedIds));
  });

  it("F1 residual: legacy ISO commentsCursor still starts after the timestamp boundary", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const root = await createTask(project.id, "Legacy cursor compatibility", 1);
    await seedComment({
      id: "legacy-cursor-old",
      taskId: root.id,
      content: "legacy cursor older comment",
      createdAt: new Date("2026-11-30T10:01:00.000Z"),
      userId: admin.user.id,
    });
    await seedComment({
      id: "legacy-cursor-boundary",
      taskId: root.id,
      content: "legacy cursor boundary comment",
      createdAt: new Date("2026-11-30T10:02:00.000Z"),
      userId: admin.user.id,
    });

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const link = await createLink(app, "task", root.id, "view");
    mockAnonymousSession();
    const { app: publicApp } = createApp();
    const legacyCursor = encodeURIComponent(
      new Date("2026-11-30T10:02:00.000Z").toISOString(),
    );
    const response = await publicApp.request(
      `/api/share/task/${link.token}?commentsCursor=${legacyCursor}`,
    );
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      commentsPage: { items: Array<{ id: string; content: string }> };
    };
    expect(payload.commentsPage.items).toEqual([
      expect.objectContaining({
        id: "legacy-cursor-old",
        content: "legacy cursor older comment",
      }),
    ]);
  });

  it("F1 residual: the filtered multi-window scan advances across same-timestamp excluded rows", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const root = await createTask(project.id, "Filtered tie cursor", 1);
    const createdAt = new Date("2026-11-30T10:11:00.000Z");
    await db.insert(schema.activityTable).values([
      ...Array.from({ length: 11 }, (_, index) => ({
        id: `z-bound-${index.toString().padStart(2, "0")}`,
        taskId: root.id,
        type: "comment" as const,
        userId: admin.user.id,
        content: `bound hidden ${index}`,
        createdAt,
        updatedAt: createdAt,
        externalSource: "agent-session",
        eventData: {
          agentActor: agentActorFixture({
            sessionId: `same-time-bound-${index}`,
            shareVisibilityAtCreation: "bound_agent" as const,
          }),
        },
      })),
      {
        id: "a-visible-member",
        taskId: root.id,
        type: "comment" as const,
        userId: admin.user.id,
        content: "same timestamp visible member",
        createdAt,
        updatedAt: createdAt,
      },
    ]);

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const link = await createLink(app, "task", root.id, "view");
    mockAnonymousSession();
    const { app: publicApp } = createApp();

    const response = await publicApp.request(`/api/share/task/${link.token}`);
    expect(response.status).toBe(200);
    const payload = (await response.json()) as {
      commentsPage: { items: Array<{ id: string; content: string }> };
    };
    expect(payload.commentsPage.items).toEqual([
      expect.objectContaining({
        id: "a-visible-member",
        content: "same timestamp visible member",
      }),
    ]);
  });

  it("F1 residual: the bounded scan exposes a truncation notice and a usable continuation cursor", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const root = await createTask(project.id, "Bounded scan cursor", 1);
    const createdAt = new Date("2026-11-30T10:12:00.000Z");
    await db.insert(schema.activityTable).values(
      Array.from({ length: 221 }, (_, index) => ({
        id: `z-cap-${index.toString().padStart(3, "0")}`,
        taskId: root.id,
        type: "comment" as const,
        userId: admin.user.id,
        content: `bound cap hidden ${index}`,
        createdAt,
        updatedAt: createdAt,
        externalSource: "agent-session",
        eventData: {
          agentActor: agentActorFixture({
            sessionId: `cap-bound-${index}`,
            shareVisibilityAtCreation: "bound_agent" as const,
          }),
        },
      })),
    );
    await seedComment({
      id: "a-cap-visible-member",
      taskId: root.id,
      content: "visible after the bounded scan",
      createdAt: new Date(createdAt.getTime() - 1000),
      userId: admin.user.id,
    });

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const link = await createLink(app, "task", root.id, "view");
    mockAnonymousSession();
    const { app: publicApp } = createApp();

    const first = await publicApp.request(`/api/share/task/${link.token}`);
    expect(first.status).toBe(200);
    const firstPayload = (await first.json()) as {
      commentsPage: {
        items: Array<{ id: string; content: string }>;
        nextCursor: string | null;
        scanTruncated: boolean;
      };
    };
    expect(firstPayload.commentsPage.items).toEqual([]);
    expect(firstPayload.commentsPage.scanTruncated).toBe(true);
    expect(firstPayload.commentsPage.nextCursor).toBeTruthy();

    const second = await publicApp.request(
      `/api/share/task/${link.token}?commentsCursor=${encodeURIComponent(firstPayload.commentsPage.nextCursor ?? "")}`,
    );
    expect(second.status).toBe(200);
    const secondPayload = (await second.json()) as typeof firstPayload;
    expect(secondPayload.commentsPage.items).toEqual([
      expect.objectContaining({
        id: "a-cap-visible-member",
        content: "visible after the bounded scan",
      }),
    ]);
    expect(secondPayload.commentsPage.scanTruncated).toBe(false);
    expect(secondPayload.commentsPage.nextCursor).toBeNull();
  });

  // --- F2: delivery claim source-snapshot gating ----------------------------
  it("F2: claim returns bindingAtCreation for cookie and API-key callers with current source-task read", async () => {
    const owner = await createWorkspaceMember();
    mockAuthenticatedSession(owner.user);
    const firstProject = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const secondProject = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const sourceRoot = await createTask(
      firstProject.project.id,
      "Source root",
      1,
    );
    const targetRoot = await createTask(
      secondProject.project.id,
      "Target root",
      1,
    );

    const authorPrincipal = await seedPrincipal(owner.user.id, "author");
    const recipientPrincipal = await seedPrincipal(owner.user.id, "recipient");
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "session-author",
      agentPrincipalId: authorPrincipal.id,
      title: "author session",
    });
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "session-recipient",
      agentPrincipalId: recipientPrincipal.id,
      title: "recipient session",
      commentDeliveryVersion: 1,
    });
    const { app } = createApp();
    const sourceBinding = await bindCard(
      app,
      sourceRoot.id,
      owner.user.id,
      "session-author",
      authorPrincipal.id,
    );
    void sourceBinding;
    const recipientBinding = await bindCard(
      app,
      targetRoot.id,
      owner.user.id,
      "session-recipient",
      recipientPrincipal.id,
    );

    // Author is bound to the source card, so the comment stores a
    // bindingAtCreation snapshot of that source root.
    const comment = await createAgentComment(
      app,
      targetRoot.id,
      "session-author",
      "look at my source card",
    );
    await queueDelivery(
      app,
      recipientBinding.bindingId,
      "session-recipient",
      comment.id,
      "cookie-key-1",
    );

    const cookieClaim = await claimDelivery(
      app,
      recipientBinding.bindingId,
      "session-recipient",
    );
    expect(cookieClaim.delivery?.content).toBe("look at my source card");
    expect(cookieClaim.delivery?.commentAuthor?.type).toBe("agent_session");
    expect(cookieClaim.delivery?.commentAuthor?.sessionId).toBe(
      "session-author",
    );
    expect(
      cookieClaim.delivery?.commentAuthor?.bindingAtCreation,
    ).toMatchObject({
      taskId: sourceRoot.id,
    });

    // API-key caller with task read keeps the snapshot too.
    const second = await createAgentComment(
      app,
      targetRoot.id,
      "session-author",
      "second look",
    );
    await queueDelivery(
      app,
      recipientBinding.bindingId,
      "session-recipient",
      second.id,
      "key-read-1",
    );
    const readKey = await seedApiKey(owner.user.id, {
      task: ["read", "update"],
    });
    const keyClaim = await claimDelivery(
      app,
      recipientBinding.bindingId,
      "session-recipient",
      { apiKey: readKey },
    );
    expect(keyClaim.delivery?.content).toBe("second look");
    expect(keyClaim.delivery?.commentAuthor?.bindingAtCreation).toMatchObject({
      taskId: sourceRoot.id,
    });
  });

  it("F2: claim strips only bindingAtCreation when the caller lacks current source-task read — cookie and API-key alike", async () => {
    const author = await createWorkspaceMember({ role: "admin" });
    const recipient = await createWorkspaceMember({ role: "admin" });
    const sourceProject = await createProjectFixture({
      workspaceId: author.workspace.id,
    });
    const targetProject = await createProjectFixture({
      workspaceId: recipient.workspace.id,
    });
    // The author must hold task:update on the recipient's workspace to
    // cross-card comment into it.
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: recipient.workspace.id,
      userId: author.user.id,
      role: "admin",
      joinedAt: new Date(),
    });
    const sourceRoot = await createTask(
      sourceProject.project.id,
      "Foreign source root",
      1,
    );
    const targetRoot = await createTask(
      targetProject.project.id,
      "Local target root",
      1,
    );

    const authorPrincipal = await seedPrincipal(author.user.id, "author");
    const recipientPrincipal = await seedPrincipal(
      recipient.user.id,
      "recipient",
    );
    await seedFreshPresence({
      userId: author.user.id,
      sessionId: "session-foreign-author",
      agentPrincipalId: authorPrincipal.id,
      title: "foreign author",
    });
    await seedFreshPresence({
      userId: recipient.user.id,
      sessionId: "session-local-recipient",
      agentPrincipalId: recipientPrincipal.id,
      title: "local recipient",
      commentDeliveryVersion: 1,
    });

    // One auth spy for both apps: requests without a bearer header act as
    // the author; the recipient's requests ride Bearer recipient-cookie.
    mockAuthenticatedSessions(author.user, {
      "recipient-cookie": recipient.user,
    });
    const authorApp = createApp().app;
    const recipientApp = createApp().app;
    await bindCard(
      authorApp,
      sourceRoot.id,
      author.user.id,
      "session-foreign-author",
      authorPrincipal.id,
    );
    const comment = await createAgentComment(
      authorApp,
      targetRoot.id,
      "session-foreign-author",
      "cross-workspace hello",
    );

    const recipientBinding = await bindCard(
      recipientApp,
      targetRoot.id,
      recipient.user.id,
      "session-local-recipient",
      recipientPrincipal.id,
      { Authorization: "Bearer recipient-cookie" },
    );
    await queueDelivery(
      recipientApp,
      recipientBinding.bindingId,
      "session-local-recipient",
      comment.id,
      "denied-cookie-1",
      { Authorization: "Bearer recipient-cookie" },
    );

    // Cookie caller without source-workspace read: snapshot stripped, but
    // the body and the original author STILL deliver.
    const cookieClaim = await claimDelivery(
      recipientApp,
      recipientBinding.bindingId,
      "session-local-recipient",
      { bearer: "recipient-cookie" },
    );
    expect(cookieClaim.delivery?.content).toBe("cross-workspace hello");
    expect(cookieClaim.delivery?.commentAuthor?.type).toBe("agent_session");
    expect(cookieClaim.delivery?.commentAuthor?.sessionId).toBe(
      "session-foreign-author",
    );
    expect(
      cookieClaim.delivery?.commentAuthor?.bindingAtCreation,
    ).toBeUndefined();

    // API-key caller in the same position: same strip, body + author intact.
    const second = await createAgentComment(
      authorApp,
      targetRoot.id,
      "session-foreign-author",
      "cross-workspace again",
    );
    await queueDelivery(
      recipientApp,
      recipientBinding.bindingId,
      "session-local-recipient",
      second.id,
      "denied-key-1",
      { Authorization: "Bearer recipient-cookie" },
    );
    const recipientKey = await seedApiKey(recipient.user.id, {
      task: ["read", "update"],
    });
    const keyClaim = await claimDelivery(
      recipientApp,
      recipientBinding.bindingId,
      "session-local-recipient",
      { apiKey: recipientKey },
    );
    expect(keyClaim.delivery?.content).toBe("cross-workspace again");
    expect(keyClaim.delivery?.commentAuthor?.sessionId).toBe(
      "session-foreign-author",
    );
    expect(keyClaim.delivery?.commentAuthor?.bindingAtCreation).toBeUndefined();
  });

  it("F2 residual: target-scope revocation and capability downgrade fail before sending any delivery payload", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    mockAuthenticatedSession(owner.user);
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const sourceRoot = await createTask(project.id, "Delivery source", 1);
    const targetRoot = await createTask(project.id, "Delivery target", 2);
    const authorPrincipal = await seedPrincipal(owner.user.id, "target-revoke-author");
    const recipientPrincipal = await seedPrincipal(owner.user.id, "target-revoke-recipient");
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "target-revoke-author-session",
      agentPrincipalId: authorPrincipal.id,
      title: "author",
    });
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "target-revoke-recipient-session",
      agentPrincipalId: recipientPrincipal.id,
      title: "recipient",
      commentDeliveryVersion: 1,
    });
    const { app } = createApp();
    await bindCard(
      app,
      sourceRoot.id,
      owner.user.id,
      "target-revoke-author-session",
      authorPrincipal.id,
    );
    const recipientBinding = await bindCard(
      app,
      targetRoot.id,
      owner.user.id,
      "target-revoke-recipient-session",
      recipientPrincipal.id,
    );
    const recipientKey = await seedApiKey(owner.user.id, {
      task: ["read", "update"],
    });

    const revokedComment = await createAgentComment(
      app,
      targetRoot.id,
      "target-revoke-author-session",
      "must not leave the server after target scope is revoked",
    );
    await queueDelivery(
      app,
      recipientBinding.bindingId,
      "target-revoke-recipient-session",
      revokedComment.id,
      "target-revoked-before-claim",
    );
    await db
      .update(schema.apikeyTable)
      .set({ permissions: JSON.stringify({ task: ["update"] }) })
      .where(eq(schema.apikeyTable.key, await hashApiKeyForTest(recipientKey)));

    const revokedClaim = await claimDelivery(
      app,
      recipientBinding.bindingId,
      "target-revoke-recipient-session",
      { apiKey: recipientKey },
    );
    expect(revokedClaim.delivery).toBeNull();
    const revokedReceipt = await app.request(
      `/api/agent-session/bindings/${recipientBinding.bindingId}/deliveries/by-comment/${revokedComment.id}`,
    );
    expect(revokedReceipt.status).toBe(200);
    expect(await revokedReceipt.json()).toMatchObject({
      delivery: { state: "failed_before_send" },
    });

    const downgradeComment = await createAgentComment(
      app,
      targetRoot.id,
      "target-revoke-author-session",
      "must not target a poller after its protocol is downgraded",
    );
    await queueDelivery(
      app,
      recipientBinding.bindingId,
      "target-revoke-recipient-session",
      downgradeComment.id,
      "version-downgrade-before-claim",
    );
    await db
      .update(schema.agentSessionPresenceTable)
      .set({ commentDeliveryVersion: 0 })
      .where(
        eq(
          schema.agentSessionPresenceTable.sessionId,
          "target-revoke-recipient-session",
        ),
      );
    const downgradedClaim = await claimDelivery(
      app,
      recipientBinding.bindingId,
      "target-revoke-recipient-session",
      { apiKey: await seedApiKey(owner.user.id, { task: ["read", "update"] }) },
    );
    expect(downgradedClaim.delivery).toBeNull();
    const downgradedReceipt = await app.request(
      `/api/agent-session/bindings/${recipientBinding.bindingId}/deliveries/by-comment/${downgradeComment.id}`,
    );
    expect(downgradedReceipt.status).toBe(200);
    expect(await downgradedReceipt.json()).toMatchObject({
      delivery: { state: "failed_before_send" },
    });
  });

  // --- F3: execution marker lease fence -------------------------------------
  it("F3: marker fence requires matching token/epoch/principal and the right lease lifecycle", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const task = await createTask(project.id, "Marker fence task", 1);
    const principal = await seedPrincipal(admin.user.id, "marker");
    const { raw: rawToken } = createLeaseToken();
    const leaseExpiresAt = new Date(Date.now() + 10 * 60_000);

    const [run] = await db
      .insert(schema.taskRunTable)
      .values({
        taskId: task.id,
        manifestVersion: 1,
        protocolVersion: 1,
        repositoryOwner: "owner",
        repositoryName: "repository",
        baseBranch: "main",
        state: "in_progress",
        role: "worker",
        agentPrincipalId: principal.id,
        hostId: "test-host",
        branchName: "pi-laptop/run",
        scope: [],
        requestKey: `marker-fence-${randomUUID()}`,
        requestHash: `hash-${randomUUID()}`,
        leaseEpoch: 1,
        leaseTokenHash: hashLeaseToken(rawToken),
        leaseActive: true,
        leaseExpiresAt,
      })
      .returning();
    if (!run) throw new Error("expected seeded run");

    const marker = (leasePhase: "held" | "released", leaseToken: string) =>
      insertExecutionRunMarkerBestEffort({
        taskId: task.id,
        userId: admin.user.id,
        runId: run.id,
        leaseEpoch: 1,
        leaseToken,
        leasePhase,
        agentPrincipalId: principal.id,
        content: "[⭕ DOING] fence probe",
        idempotencyKey: `probe:${randomUUID()}`,
      });

    // Matching active lease → marker created.
    await marker("held", rawToken);
    expect(await countMarkerRows(task.id)).toBe(1);

    // Wrong token → rejected.
    await marker("held", "not-the-lease-token");
    expect(await countMarkerRows(task.id)).toBe(1);

    // Wrong epoch → rejected.
    await insertExecutionRunMarkerBestEffort({
      taskId: task.id,
      userId: admin.user.id,
      runId: run.id,
      leaseEpoch: validateLeaseEpoch(2),
      leaseToken: rawToken,
      leasePhase: "held",
      agentPrincipalId: principal.id,
      content: "[⭕ DOING] wrong epoch",
      idempotencyKey: `probe:${randomUUID()}`,
    });
    expect(await countMarkerRows(task.id)).toBe(1);

    // Wrong principal → rejected.
    await insertExecutionRunMarkerBestEffort({
      taskId: task.id,
      userId: admin.user.id,
      runId: run.id,
      leaseEpoch: 1,
      leaseToken: rawToken,
      leasePhase: "held",
      agentPrincipalId: "some-other-principal",
      content: "[⭕ DOING] wrong principal",
      idempotencyKey: `probe:${randomUUID()}`,
    });
    expect(await countMarkerRows(task.id)).toBe(1);

    // Expired lease with held phase → rejected.
    await db
      .update(schema.taskRunTable)
      .set({ leaseExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.taskRunTable.id, run.id));
    await marker("held", rawToken);
    expect(await countMarkerRows(task.id)).toBe(1);

    // Released phase with a still-active lease → rejected (the report's
    // own release must be the last word).
    await db
      .update(schema.taskRunTable)
      .set({ leaseExpiresAt: new Date(Date.now() + 10 * 60_000) })
      .where(eq(schema.taskRunTable.id, run.id));
    await marker("released", rawToken);
    expect(await countMarkerRows(task.id)).toBe(1);

    // Released phase after the report cleared leaseActive → accepted.
    await db
      .update(schema.taskRunTable)
      .set({ leaseActive: false, state: "in_review" })
      .where(eq(schema.taskRunTable.id, run.id));
    await marker("released", rawToken);
    expect(await countMarkerRows(task.id)).toBe(2);
  });

  it("F3 residual: marker insertion rechecks the lease after a concurrent takeover commits", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const task = await createTask(project.id, "Marker takeover race", 1);
    const principal = await seedPrincipal(admin.user.id, "marker-takeover");
    const oldToken = createLeaseToken().raw;
    const newToken = createLeaseToken().raw;
    const markerKey = `marker-takeover:${randomUUID()}`;
    const [run] = await db
      .insert(schema.taskRunTable)
      .values({
        taskId: task.id,
        manifestVersion: 1,
        protocolVersion: 1,
        repositoryOwner: "owner",
        repositoryName: "repository",
        baseBranch: "main",
        state: "in_progress",
        role: "worker",
        agentPrincipalId: principal.id,
        hostId: "test-host",
        branchName: "pi-laptop/run",
        scope: [],
        requestKey: `marker-takeover-${randomUUID()}`,
        requestHash: `hash-${randomUUID()}`,
        leaseEpoch: 1,
        leaseTokenHash: hashLeaseToken(oldToken),
        leaseActive: true,
        leaseExpiresAt: new Date(Date.now() + 10 * 60_000),
      })
      .returning();
    if (!run) throw new Error("expected seeded run");

    const rowLocked = deferred<number>();
    const releaseTakeover = deferred();
    const takeover = db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtext(${`agent-marker:${markerKey}`}))`,
      );
      const pidResult = await tx.execute(
        sql`select pg_backend_pid()::int as pid`,
      );
      const pidRows =
        (pidResult as { rows?: Array<{ pid: number }> }).rows ?? [];
      const blockerPid = Number(pidRows[0]?.pid);
      if (!blockerPid) throw new Error("Could not read takeover transaction PID");
      await tx
        .select({ id: schema.taskRunTable.id })
        .from(schema.taskRunTable)
        .where(eq(schema.taskRunTable.id, run.id))
        .for("update");
      rowLocked.resolve(blockerPid);
      await releaseTakeover.promise;
      await tx
        .update(schema.taskRunTable)
        .set({
          leaseEpoch: 2,
          leaseTokenHash: hashLeaseToken(newToken),
          leaseActive: true,
          leaseExpiresAt: new Date(Date.now() + 10 * 60_000),
        })
        .where(eq(schema.taskRunTable.id, run.id));
    });

    const blockerPid = await rowLocked.promise;
    const marker = insertExecutionRunMarkerBestEffort({
      taskId: task.id,
      userId: admin.user.id,
      runId: run.id,
      leaseEpoch: 1,
      leaseToken: oldToken,
      leasePhase: "held",
      agentPrincipalId: principal.id,
      content: "[⭕ DOING] stale lease must not be recorded",
      idempotencyKey: markerKey,
    });
    try {
      // The marker attempt must wait on the same idempotency lock before it
      // reads the run row. Once takeover commits, it sees epoch 2 and rejects.
      await waitForSqlLockWaiter("pg_advisory_xact_lock", blockerPid);
      releaseTakeover.resolve();
      await takeover;
      await marker;
      expect(await countMarkerRows(task.id)).toBe(0);
    } finally {
      releaseTakeover.resolve();
      await takeover.catch(() => {});
      await marker.catch(() => {});
    }
  }, 10_000);

  it("F3: idempotent claim replay with a null lease token creates no marker", async () => {
    const member = await createWorkspaceMember({ role: "admin" });
    const worker = await createWorkspaceMember({ role: "admin" });
    await db.insert(schema.workspaceUserTable).values({
      workspaceId: member.workspace.id,
      userId: worker.user.id,
      role: "admin",
      joinedAt: new Date(),
    });
    const { project } = await createProjectFixture({
      workspaceId: member.workspace.id,
    });
    const [task] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        userId: member.user.id,
        title: "Idempotent claim marker task",
        status: "to-do",
        number: 1,
        position: 1,
      })
      .returning();
    await db.insert(schema.githubIntegrationTable).values({
      projectId: project.id,
      repositoryOwner: "owner",
      repositoryName: "repository",
      isActive: true,
    });

    mockAuthenticatedSessions(member.user, {
      "worker-token": worker.user,
    });
    const { app } = createApp();
    const agentResponse = await app.request(
      `/api/execution/project/${project.id}/agents`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer worker-token",
        },
        body: JSON.stringify({ runtimeId: "pi-worker", hostId: "worker-host" }),
      },
    );
    expect(agentResponse.status).toBe(201);
    const agent = (await agentResponse.json()) as { id: string };

    const manifestResponse = await app.request(
      `/api/execution/project/${project.id}/manifest`,
      {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          Authorization: "Bearer worker-token",
        },
        body: JSON.stringify({
          baseBranch: "main",
          docs: ["README.md"],
          verificationProfile: "kaneo-api-test",
          allowedAgentIds: [agent.id],
          policy: { merge: "parent", allowMerge: true },
        }),
      },
    );
    expect(manifestResponse.status).toBe(200);
    if (!task) throw new Error("expected seeded task");

    const claim = () =>
      app.request(`/api/execution/task/${task.id}/runs/claim`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "marker-idempotent-claim-1",
          Authorization: "Bearer worker-token",
        },
        body: JSON.stringify({
          agentPrincipalId: agent.id,
          scope: ["apps/api/src"],
        }),
      });

    const first = await claim();
    expect(first.status).toBe(201);
    const firstRun = (await first.json()) as {
      id: string;
      leaseToken: string;
      leaseEpoch: number;
    };
    expect(firstRun.leaseToken).toBeTruthy();
    expect(await countMarkerRows(task.id)).toBe(1);

    // Drop the DOING marker so a replay cannot hide behind idempotency.
    await db
      .delete(schema.activityTable)
      .where(
        and(
          eq(schema.activityTable.taskId, task.id),
          eq(schema.activityTable.externalSource, "agent-session"),
        ),
      );
    expect(await countMarkerRows(task.id)).toBe(0);

    const replay = await claim();
    expect(replay.status).toBe(200);
    const replayRun = (await replay.json()) as {
      id: string;
      leaseToken?: string;
    };
    expect(replayRun.id).toBe(firstRun.id);
    expect(replayRun.leaseToken).toBeUndefined();
    // The null-lease replay holds no lease, so the fence must NOT create
    // (or re-create) the DOING marker.
    expect(await countMarkerRows(task.id)).toBe(0);
  });

  // --- F4: typed actor projection on create/update responses ----------------
  it("F4: bound root/subtask comment create responses carry the typed actor projection", async () => {
    const owner = await createWorkspaceMember();
    mockAuthenticatedSession(owner.user);
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const root = await createTask(project.id, "Bound root", 1);
    const [subtask] = await db
      .insert(schema.taskTable)
      .values({
        projectId: project.id,
        title: "Bound subtask",
        status: "to-do",
        number: 2,
      })
      .returning();
    if (!subtask) throw new Error("expected seeded subtask");
    await db.insert(schema.taskRelationTable).values({
      sourceTaskId: root.id,
      targetTaskId: subtask.id,
      relationType: "subtask",
      position: 0,
    });
    const principal = await seedPrincipal(owner.user.id, "bound");
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "session-bound",
      agentPrincipalId: principal.id,
      title: "bound session",
    });
    const { app } = createApp();
    const binding = await bindCard(
      app,
      root.id,
      owner.user.id,
      "session-bound",
      principal.id,
    );

    const rootCreated = await app.request(
      "/api/agent-session/card/comments/create",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bindingId: binding.bindingId,
          sessionId: "session-bound",
          generation: 1,
          content: "bound root hello",
        }),
      },
    );
    expect(rootCreated.status).toBe(200);
    const rootPayload = (await rootCreated.json()) as {
      id: string;
      content: string;
      agentActor: {
        actorType: string;
        sessionId?: string;
        hostId?: string;
        bindingAtCreation?: { taskId?: string };
      } | null;
      eventData?: unknown;
    };
    expect(rootPayload.content).toBe("bound root hello");
    expect(rootPayload.agentActor).toMatchObject({
      actorType: "agent_session",
      sessionId: "session-bound",
      hostId: "test-host",
    });
    expect(rootPayload.agentActor?.bindingAtCreation).toMatchObject({
      taskId: root.id,
    });
    // Raw eventData (and the raw actor JSON inside it) never leaks.
    expect(rootPayload).not.toHaveProperty("eventData");
    expect(JSON.stringify(rootPayload)).not.toContain(
      "shareVisibilityAtCreation",
    );

    const subtaskCreated = await app.request(
      `/api/agent-session/card/subtasks/${subtask.id}/comments/create`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          bindingId: binding.bindingId,
          sessionId: "session-bound",
          generation: 1,
          content: "bound subtask hello",
        }),
      },
    );
    expect(subtaskCreated.status).toBe(200);
    const subtaskPayload = (await subtaskCreated.json()) as {
      content: string;
      agentActor: { actorType: string; sessionId?: string } | null;
    };
    expect(subtaskPayload.content).toBe("bound subtask hello");
    expect(subtaskPayload.agentActor).toMatchObject({
      actorType: "agent_session",
      sessionId: "session-bound",
    });
  });

  it("F4: comment update responses carry the typed actor projection without raw eventData", async () => {
    const owner = await createWorkspaceMember();
    mockAuthenticatedSession(owner.user);
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const root = await createTask(project.id, "Update projection root", 1);
    const principal = await seedPrincipal(owner.user.id, "updater");
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "session-updater",
      agentPrincipalId: principal.id,
      title: "updater session",
    });
    const { app } = createApp();
    const created = await app.request("/api/agent-session/comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: root.id,
        content: "original agent content",
        sessionId: "session-updater",
      }),
    });
    expect(created.status).toBe(200);
    const comment = (await created.json()) as { id: string };

    // Cookie caller: activity route.
    const updated = await app.request("/api/activity/comment", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        activityId: comment.id,
        comment: "updated agent content",
      }),
    });
    expect(updated.status).toBe(200);
    const payload = (await updated.json()) as {
      content: string;
      agentActor: {
        actorType: string;
        sessionId?: string;
        hostId?: string;
      } | null;
      eventData?: unknown;
    };
    expect(payload.content).toBe("updated agent content");
    expect(payload.agentActor).toMatchObject({
      actorType: "agent_session",
      sessionId: "session-updater",
      hostId: "test-host",
    });
    expect(JSON.stringify(payload)).not.toContain("shareVisibilityAtCreation");

    // API-key caller: comment route projection follows the same viewer rules.
    const second = await app.request("/api/agent-session/comments", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: root.id,
        content: "second agent content",
        sessionId: "session-updater",
      }),
    });
    const secondComment = (await second.json()) as { id: string };
    const updateKey = await seedApiKey(owner.user.id, {
      task: ["read", "update"],
    });
    const updatedByKey = await app.request(`/api/comment/${secondComment.id}`, {
      method: "PUT",
      headers: {
        "content-type": "application/json",
        "x-api-key": updateKey,
      },
      body: JSON.stringify({ content: "updated by key" }),
    });
    expect(updatedByKey.status).toBe(200);
    const keyPayload = (await updatedByKey.json()) as {
      agentActor: { sessionId?: string } | null;
    };
    expect(keyPayload.agentActor).toMatchObject({
      actorType: "agent_session",
      sessionId: "session-updater",
    });
  });
});

async function countMarkerRows(taskId: string) {
  const rows = await db
    .select({ id: schema.activityTable.id })
    .from(schema.activityTable)
    .where(
      and(
        eq(schema.activityTable.taskId, taskId),
        eq(schema.activityTable.type, "comment"),
        eq(schema.activityTable.externalSource, "agent-session"),
      ),
    );
  return rows.length;
}
