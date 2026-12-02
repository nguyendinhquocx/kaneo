// SPEC-2026-12-02 T1: selective agent-comment notifications. DB-backed
// coverage of the owner-approved recipient matrix: mention (incl.
// self-mention) -> task_mention; different-account assignee -> task_comment
// unless mentioned; same-account silent; per-recipient membership row
// BEFORE task:read (global admin without membership skipped); preference
// suppression; target-task metadata on cross-card comments; at-most-once
// idempotent retries; failure isolation at the notification boundary.
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

const notificationInjector = vi.hoisted(() => ({
  failTypes: null as null | string[],
  failUserIds: null as null | string[],
}));

vi.mock(
  "../../apps/api/src/notification/controllers/create-notification",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("../../apps/api/src/notification/controllers/create-notification")
      >();
    return {
      default: async (
        ...args: Parameters<typeof actual.default>
      ): Promise<Awaited<ReturnType<typeof actual.default>>> => {
        if (
          (notificationInjector.failTypes !== null &&
            args[0].type !== undefined &&
            notificationInjector.failTypes.includes(args[0].type as string)) ||
          notificationInjector.failUserIds?.includes(args[0].userId)
        ) {
          throw new Error(
            `injected notification failure for ${args[0].userId} (${args[0].type})`,
          );
        }
        return actual.default(...args);
      },
    };
  },
);

import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
  seedSessionPresence,
} from "./helpers/fixtures";

const HOST_ID = "notify-host";

async function seedPrincipal(userId: string, _title = "") {
  const [principal] = await db
    .insert(schema.agentPrincipalTable)
    .values({
      userId,
      runtimeId: `notify-agent-${randomUUID()}`,
      hostId: HOST_ID,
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
}) {
  await seedSessionPresence({
    userId: input.userId,
    sessionId: input.sessionId,
    agentPrincipalId: input.agentPrincipalId,
    title: input.title,
  });
  await db
    .update(schema.agentSessionPresenceTable)
    .set({ lastSeenAt: new Date() })
    .where(eq(schema.agentSessionPresenceTable.sessionId, input.sessionId));
}

async function createTask(
  projectId: string,
  title: string,
  number: number,
  assigneeId?: string | null,
) {
  const [task] = await db
    .insert(schema.taskTable)
    .values({
      projectId,
      title,
      status: "to-do",
      number,
      ...(assigneeId ? { userId: assigneeId } : {}),
    })
    .returning();
  return task;
}

async function createBareUser(role?: string, name = "Notify Recipient") {
  const userId = `user-${randomUUID()}`;
  const [user] = await db
    .insert(schema.userTable)
    .values({
      id: userId,
      email: `${userId}@example.com`,
      emailVerified: true,
      name,
      ...(role ? { role } : {}),
    })
    .returning();
  return user;
}

async function addMembership(
  workspaceId: string,
  userId: string,
  role = "member",
) {
  await db.insert(schema.workspaceUserTable).values({
    workspaceId,
    userId,
    role,
    joinedAt: new Date(),
  });
}

function mention(userId: string) {
  return `<kaneo-mention id="${userId}"></kaneo-mention>`;
}

async function postAgentComment(
  app: ReturnType<typeof createApp>["app"],
  taskId: string,
  sessionId: string,
  content: string,
  idempotencyKey?: string,
  route: "generic" | "collaboration" = "generic",
) {
  return app.request(
    route === "generic"
      ? "/api/agent-session/comments"
      : "/api/agent-session/collaboration-comments",
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId,
        content,
        sessionId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      }),
    },
  );
}

async function notificationsFor(userId: string) {
  return db
    .select()
    .from(schema.notificationTable)
    .where(eq(schema.notificationTable.userId, userId));
}

describe("SPEC-2026-12-02 T1: agent comment notifications", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    notificationInjector.failTypes = null;
    notificationInjector.failUserIds = null;
  });

  it("notifies a different-account assignee with membership + read with exactly one task_comment", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const assignee = await createWorkspaceMember({
      workspaceName: "unused",
    });
    // Assignee must belong to the TARGET workspace, not a second one.
    await db
      .delete(schema.workspaceUserTable)
      .where(eq(schema.workspaceUserTable.workspaceId, assignee.workspace.id));
    await db
      .delete(schema.workspaceTable)
      .where(eq(schema.workspaceTable.id, assignee.workspace.id));
    await addMembership(owner.workspace.id, assignee.user.id, "member");
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const task = await createTask(
      project.id,
      "Assignee bell task",
      1,
      assignee.user.id,
    );

    const principal = await seedPrincipal(owner.user.id, "Session title");
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-1",
      agentPrincipalId: principal.id,
      title: "Session title",
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const response = await postAgentComment(
      app,
      task.id,
      "notify-session-1",
      "Work done, please review.",
    );
    expect(response.status).toBe(200);

    const assigneeNotifications = await notificationsFor(assignee.user.id);
    expect(assigneeNotifications).toHaveLength(1);
    expect(assigneeNotifications[0]?.type).toBe("task_comment");
    expect(assigneeNotifications[0]?.resourceId).toBe(task.id);
    expect(assigneeNotifications[0]?.resourceType).toBe("task");
    const eventData = assigneeNotifications[0]?.eventData as Record<
      string,
      unknown
    >;
    expect(eventData.taskTitle).toBe("Assignee bell task");
    expect(eventData.projectId).toBe(project.id);
    expect(eventData.workspaceId).toBe(owner.workspace.id);
    expect(eventData.commentPreview).toBe("Work done, please review.");
    expect(eventData.commenterName).toBe(`Session title · ${HOST_ID}`);

    // Same-account silent without a mention.
    expect(await notificationsFor(owner.user.id)).toHaveLength(0);

    // No raw session/actor metadata in the payload.
    const serialized = JSON.stringify(assigneeNotifications[0]);
    expect(serialized).not.toContain("notify-session-1");
    expect(serialized).not.toContain("agentActor");
    expect(serialized).not.toContain(principal.id);
  });

  it("creates one task_mention for a valid mention including self-mention, deduping the assignee", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const assignee = await createWorkspaceMember();
    await addMembership(owner.workspace.id, assignee.user.id, "member");
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const task = await createTask(
      project.id,
      "Mention dedupe task",
      1,
      assignee.user.id,
    );

    const principal = await seedPrincipal(owner.user.id);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-2",
      agentPrincipalId: principal.id,
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    // Assignee is also mentioned -> exactly one task_mention, no
    // task_comment.
    const bothResponse = await postAgentComment(
      app,
      task.id,
      "notify-session-2",
      `Pinging ${mention(assignee.user.id)} about progress`,
    );
    expect(bothResponse.status).toBe(200);
    const assigneeNotifications = await notificationsFor(assignee.user.id);
    expect(assigneeNotifications).toHaveLength(1);
    expect(assigneeNotifications[0]?.type).toBe("task_mention");

    // Repeated mentions of the same id dedupe to one notification.
    const repeatedResponse = await postAgentComment(
      app,
      task.id,
      "notify-session-2",
      `${mention(assignee.user.id)} and again ${mention(assignee.user.id)}`,
    );
    expect(repeatedResponse.status).toBe(200);
    const afterRepeat = await notificationsFor(assignee.user.id);
    expect(afterRepeat).toHaveLength(2);
    expect(afterRepeat.every((row) => row.type === "task_mention")).toBe(true);

    // Self-mention of the agent's own account is a valid task_mention.
    const selfResponse = await postAgentComment(
      app,
      task.id,
      "notify-session-2",
      `Note to self ${mention(owner.user.id)}`,
    );
    expect(selfResponse.status).toBe(200);
    const ownerNotifications = await notificationsFor(owner.user.id);
    expect(ownerNotifications).toHaveLength(1);
    expect(ownerNotifications[0]?.type).toBe("task_mention");
    expect(ownerNotifications[0]?.resourceId).toBe(task.id);
  });

  it("silences same-account comments without a mention", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const task = await createTask(
      project.id,
      "Same account silent",
      1,
      owner.user.id,
    );

    const principal = await seedPrincipal(owner.user.id);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-3",
      agentPrincipalId: principal.id,
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const response = await postAgentComment(
      app,
      task.id,
      "notify-session-3",
      "Plain same-account update",
    );
    expect(response.status).toBe(200);
    expect(await notificationsFor(owner.user.id)).toHaveLength(0);
  });

  it("notifies only the mention when the task has no assignee", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const mentioned = await createWorkspaceMember();
    await addMembership(owner.workspace.id, mentioned.user.id, "member");
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const task = await createTask(project.id, "Unassigned mention", 1);

    const principal = await seedPrincipal(owner.user.id);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-4",
      agentPrincipalId: principal.id,
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const response = await postAgentComment(
      app,
      task.id,
      "notify-session-4",
      `Heads up ${mention(mentioned.user.id)}`,
    );
    expect(response.status).toBe(200);

    const mentionedNotifications = await notificationsFor(mentioned.user.id);
    expect(mentionedNotifications).toHaveLength(1);
    expect(mentionedNotifications[0]?.type).toBe("task_mention");
    expect(await notificationsFor(owner.user.id)).toHaveLength(0);
  });

  it("skips invalid mention ids without blocking other recipients", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const valid = await createWorkspaceMember();
    await addMembership(owner.workspace.id, valid.user.id, "member");
    const ghost = `user-${randomUUID()}`;
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const task = await createTask(project.id, "Ghost mention", 1);

    const principal = await seedPrincipal(owner.user.id);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-5",
      agentPrincipalId: principal.id,
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const response = await postAgentComment(
      app,
      task.id,
      "notify-session-5",
      `${mention(ghost)} and ${mention(valid.user.id)}`,
    );
    expect(response.status).toBe(200);

    expect(await notificationsFor(valid.user.id)).toHaveLength(1);
    const ghostRows = await db
      .select()
      .from(schema.notificationTable)
      .where(eq(schema.notificationTable.resourceId, task.id));
    expect(ghostRows).toHaveLength(1);
    expect(ghostRows[0]?.userId).toBe(valid.user.id);
  });

  it("requires a current membership row before task:read, including for global admins", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    // Global admin WITHOUT a membership row in the target workspace.
    const adminNoMembership = await createBareUser("admin", "Global Admin");
    // Global admin WITH a membership row.
    const adminWithMembership = await createBareUser("admin", "Global Member");
    await addMembership(owner.workspace.id, adminWithMembership.id, "member");
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const task = await createTask(project.id, "Admin membership guard", 1);

    const principal = await seedPrincipal(owner.user.id);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-6",
      agentPrincipalId: principal.id,
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const response = await postAgentComment(
      app,
      task.id,
      "notify-session-6",
      `${mention(adminNoMembership.id)} ${mention(adminWithMembership.id)}`,
    );
    expect(response.status).toBe(200);

    expect(await notificationsFor(adminNoMembership.id)).toHaveLength(0);
    const memberNotifications = await notificationsFor(adminWithMembership.id);
    expect(memberNotifications).toHaveLength(1);
    expect(memberNotifications[0]?.type).toBe("task_mention");
  });

  it("skips a recipient whose workspace membership was removed before comment time", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const removed = await createWorkspaceMember();
    await addMembership(owner.workspace.id, removed.user.id, "member");
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const task = await createTask(project.id, "Removed membership", 1);

    const principal = await seedPrincipal(owner.user.id);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-removed-member",
      agentPrincipalId: principal.id,
    });
    // Recipient was a workspace member, then left/was removed before this
    // comment. Mention IDs themselves do not preserve old access.
    await db
      .delete(schema.workspaceUserTable)
      .where(
        and(
          eq(schema.workspaceUserTable.workspaceId, owner.workspace.id),
          eq(schema.workspaceUserTable.userId, removed.user.id),
        ),
      );
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const response = await postAgentComment(
      app,
      task.id,
      "notify-session-removed-member",
      `${mention(removed.user.id)} removed recipient`,
    );
    expect(response.status).toBe(200);
    expect(await notificationsFor(removed.user.id)).toHaveLength(0);
  });

  it("skips members whose custom role lacks effective task:read", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const restricted = await createWorkspaceMember();
    await db
      .delete(schema.workspaceUserTable)
      .where(eq(schema.workspaceUserTable.userId, restricted.user.id));
    await addMembership(owner.workspace.id, restricted.user.id, "no-read-role");
    await db.insert(schema.workspaceRoleTable).values({
      workspaceId: owner.workspace.id,
      role: "no-read-role",
      permission: JSON.stringify({ task: ["update"] }),
    });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const task = await createTask(project.id, "No read role", 1);

    const principal = await seedPrincipal(owner.user.id);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-7",
      agentPrincipalId: principal.id,
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const response = await postAgentComment(
      app,
      task.id,
      "notify-session-7",
      `${mention(restricted.user.id)} secret context`,
    );
    expect(response.status).toBe(200);
    expect(await notificationsFor(restricted.user.id)).toHaveLength(0);
  });

  it("suppresses both types when taskCommentEnabled preference is false", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const assignee = await createWorkspaceMember();
    await addMembership(owner.workspace.id, assignee.user.id, "member");
    await db.insert(schema.userNotificationPreferenceTable).values({
      userId: assignee.user.id,
      taskCommentEnabled: false,
    });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const task = await createTask(
      project.id,
      "Preference off",
      1,
      assignee.user.id,
    );

    const principal = await seedPrincipal(owner.user.id);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-8",
      agentPrincipalId: principal.id,
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    // Different-account assignee path -> task_comment is suppressed.
    const assigneeResponse = await postAgentComment(
      app,
      task.id,
      "notify-session-8",
      "Assignee comment with preference off",
    );
    expect(assigneeResponse.status).toBe(200);
    expect(await notificationsFor(assignee.user.id)).toHaveLength(0);

    // Mention path -> task_mention uses the SAME taskCommentEnabled switch.
    const mentionResponse = await postAgentComment(
      app,
      task.id,
      "notify-session-8",
      `Mention with preference off ${mention(assignee.user.id)}`,
    );
    expect(mentionResponse.status).toBe(200);
    expect(await notificationsFor(assignee.user.id)).toHaveLength(0);
  });

  it("uses target-task metadata for cross-card comments and never leaks source/session data", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const assignee = await createWorkspaceMember();
    await addMembership(owner.workspace.id, assignee.user.id, "member");
    const sourceProject = await createProjectFixture({
      workspaceId: owner.workspace.id,
      name: "Source project",
    });
    const targetProject = await createProjectFixture({
      workspaceId: owner.workspace.id,
      name: "Target project",
    });
    const sourceTask = await createTask(
      sourceProject.project.id,
      "Source card secret title",
      1,
    );
    const targetTask = await createTask(
      targetProject.project.id,
      "Target card title",
      2,
      assignee.user.id,
    );

    const principal = await seedPrincipal(owner.user.id, "Cross card agent");
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-9",
      agentPrincipalId: principal.id,
      title: "Cross card agent",
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const bindResponse = await app.request("/api/agent-session/bindings", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        taskId: sourceTask.id,
        agentPrincipalId: principal.id,
        sessionId: "notify-session-9",
      }),
    });
    expect(bindResponse.status).toBe(200);

    const response = await postAgentComment(
      app,
      targetTask.id,
      "notify-session-9",
      "Cross-card update",
      undefined,
      "collaboration",
    );
    expect(response.status).toBe(200);

    const assigneeNotifications = await notificationsFor(assignee.user.id);
    expect(assigneeNotifications).toHaveLength(1);
    expect(assigneeNotifications[0]?.type).toBe("task_comment");
    expect(assigneeNotifications[0]?.resourceId).toBe(targetTask.id);
    const eventData = assigneeNotifications[0]?.eventData as Record<
      string,
      unknown
    >;
    expect(eventData.taskTitle).toBe("Target card title");
    expect(eventData.projectId).toBe(targetProject.project.id);
    expect(eventData.workspaceId).toBe(owner.workspace.id);
    const serialized = JSON.stringify(assigneeNotifications[0]);
    expect(serialized).not.toContain("Source card secret title");
    expect(serialized).not.toContain("notify-session-9");
  });

  it("keeps one comment and one notification attempt per recipient across sequential and concurrent idempotent retries", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const assignee = await createWorkspaceMember();
    await addMembership(owner.workspace.id, assignee.user.id, "member");
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const task = await createTask(
      project.id,
      "Idempotent retry",
      1,
      assignee.user.id,
    );

    const principal = await seedPrincipal(owner.user.id);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-10",
      agentPrincipalId: principal.id,
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const first = await postAgentComment(
      app,
      task.id,
      "notify-session-10",
      "Retry once",
      "notify-idem-key-1",
    );
    expect(first.status).toBe(200);
    const firstBody = (await first.json()) as { id: string };

    const sequentialRetry = await postAgentComment(
      app,
      task.id,
      "notify-session-10",
      "Retry once",
      "notify-idem-key-1",
    );
    expect(sequentialRetry.status).toBe(200);
    expect(((await sequentialRetry.json()) as { id: string }).id).toBe(
      firstBody.id,
    );

    const [concurrentA, concurrentB] = await Promise.all([
      postAgentComment(
        app,
        task.id,
        "notify-session-10",
        "Retry once",
        "notify-idem-key-2",
      ),
      postAgentComment(
        app,
        task.id,
        "notify-session-10",
        "Retry once",
        "notify-idem-key-2",
      ),
    ]);
    expect(concurrentA.status).toBe(200);
    expect(concurrentB.status).toBe(200);

    const comments = await db
      .select()
      .from(schema.activityTable)
      .where(
        and(
          eq(schema.activityTable.taskId, task.id),
          eq(schema.activityTable.type, "comment"),
        ),
      );
    // One comment per idempotency key, never more.
    expect(comments).toHaveLength(2);

    const assigneeNotifications = await notificationsFor(assignee.user.id);
    // Two independent keys -> two comments -> two notifications, one each.
    expect(assigneeNotifications).toHaveLength(2);
    expect(
      assigneeNotifications.every((row) => row.type === "task_comment"),
    ).toBe(true);
    expect(new Set(assigneeNotifications.map((row) => row.id)).size).toBe(2);
  });

  it("keeps notifications for independent comments independent", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const assignee = await createWorkspaceMember();
    await addMembership(owner.workspace.id, assignee.user.id, "member");
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const task = await createTask(
      project.id,
      "Independent comments",
      1,
      assignee.user.id,
    );

    const principal = await seedPrincipal(owner.user.id);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-11",
      agentPrincipalId: principal.id,
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    for (const suffix of ["first", "second"]) {
      const response = await postAgentComment(
        app,
        task.id,
        "notify-session-11",
        `Independent ${suffix}`,
      );
      expect(response.status).toBe(200);
    }

    const assigneeNotifications = await notificationsFor(assignee.user.id);
    expect(assigneeNotifications).toHaveLength(2);
    const previews = assigneeNotifications.map(
      (row) => (row.eventData as Record<string, unknown>).commentPreview,
    );
    expect(previews).toContain("Independent first");
    expect(previews).toContain("Independent second");
  });

  it("normalizes empty, control-character and newline titles into a bounded one-line name", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const task = await createTask(project.id, "Display name", 1);

    const principal = await seedPrincipal(owner.user.id);
    // Whitespace/control-char-only title -> fixed fallback, then host.
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-12",
      agentPrincipalId: principal.id,
      title: "  \n\t\u0001\u0002 ",
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    const emptyResponse = await postAgentComment(
      app,
      task.id,
      "notify-session-12",
      "Empty title check",
    );
    expect(emptyResponse.status).toBe(200);

    const newlineResponse = await postAgentComment(
      app,
      task.id,
      "notify-session-12",
      "Newline title check",
    );
    expect(newlineResponse.status).toBe(200);

    // Second session with a newline-bearing title.
    const principal2 = await seedPrincipal(owner.user.id);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-13",
      agentPrincipalId: principal2.id,
      title: "Line one\nLine two\twith tabs",
    });
    const newlineOnly = await postAgentComment(
      app,
      task.id,
      "notify-session-13",
      "Second session newline",
    );
    expect(newlineOnly.status).toBe(200);

    const ownerNotifications = await db
      .select()
      .from(schema.notificationTable)
      .where(and(eq(schema.notificationTable.userId, owner.user.id)));
    expect(ownerNotifications).toHaveLength(0);

    // Also cover a truly empty title, not only a non-empty title that
    // normalizes to empty, plus a title longer than the 120-character clamp.
    const emptyPrincipal = await seedPrincipal(owner.user.id);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-16",
      agentPrincipalId: emptyPrincipal.id,
      title: "",
    });
    const longPrincipal = await seedPrincipal(owner.user.id);
    const longTitle = "Long title ".repeat(20);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-17",
      agentPrincipalId: longPrincipal.id,
      title: longTitle,
    });

    // The owner account IS the agent account here, so route the check
    // through an assignee instead: rebuild expectations via a fresh
    // assignee notification.
    const assignee = await createWorkspaceMember();
    await addMembership(owner.workspace.id, assignee.user.id, "member");
    await db
      .update(schema.taskTable)
      .set({ userId: assignee.user.id })
      .where(eq(schema.taskTable.id, task.id));
    const fallbackResponse = await postAgentComment(
      app,
      task.id,
      "notify-session-12",
      "Assignee fallback name",
    );
    expect(fallbackResponse.status).toBe(200);
    const newlineAssignee = await postAgentComment(
      app,
      task.id,
      "notify-session-13",
      "Assignee newline name",
    );
    expect(newlineAssignee.status).toBe(200);
    const emptyTitleAssignee = await postAgentComment(
      app,
      task.id,
      "notify-session-16",
      "Assignee truly empty title",
    );
    expect(emptyTitleAssignee.status).toBe(200);
    const longTitleAssignee = await postAgentComment(
      app,
      task.id,
      "notify-session-17",
      "Assignee clamped title",
    );
    expect(longTitleAssignee.status).toBe(200);

    const assigneeNotifications = await notificationsFor(assignee.user.id);
    expect(assigneeNotifications).toHaveLength(4);
    const names = assigneeNotifications.map(
      (row) => (row.eventData as Record<string, unknown>).commenterName,
    );
    expect(
      names.filter((name) => name === `Pi agent · ${HOST_ID}`),
    ).toHaveLength(2);
    expect(names).toContain(`Line one Line two with tabs · ${HOST_ID}`);
    expect(names).toContain(`${longTitle.slice(0, 120)} · ${HOST_ID}`);
    const serialized = JSON.stringify(assigneeNotifications);
    expect(serialized).not.toContain("notify-session-12");
    expect(serialized).not.toContain("notify-session-13");
    expect(serialized).not.toContain("notify-session-16");
    expect(serialized).not.toContain("notify-session-17");
  });

  it("never fails the committed comment when notification creation throws", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const assignee = await createWorkspaceMember();
    await addMembership(owner.workspace.id, assignee.user.id, "member");
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const task = await createTask(
      project.id,
      "Failure injection",
      1,
      assignee.user.id,
    );

    const principal = await seedPrincipal(owner.user.id);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-14",
      agentPrincipalId: principal.id,
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    notificationInjector.failTypes = ["task_comment", "task_mention"];
    const response = await postAgentComment(
      app,
      task.id,
      "notify-session-14",
      "Comment survives notification failure",
    );
    expect(response.status).toBe(200);

    const comments = await db
      .select()
      .from(schema.activityTable)
      .where(eq(schema.activityTable.taskId, task.id));
    expect(comments).toHaveLength(1);
    expect(await notificationsFor(assignee.user.id)).toHaveLength(0);
  });

  it("isolates a failing mention recipient so a later valid recipient still gets notified", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const failingRecipient = await createWorkspaceMember();
    const validRecipient = await createWorkspaceMember();
    await addMembership(owner.workspace.id, failingRecipient.user.id, "member");
    await addMembership(owner.workspace.id, validRecipient.user.id, "member");
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const task = await createTask(project.id, "Per-recipient isolation", 1);

    const principal = await seedPrincipal(owner.user.id);
    await seedFreshPresence({
      userId: owner.user.id,
      sessionId: "notify-session-15",
      agentPrincipalId: principal.id,
    });
    mockAuthenticatedSession(owner.user);
    const { app } = createApp();

    // The first mention recipient fails inside createNotification. The
    // following distinct recipient must still be processed and notified.
    notificationInjector.failUserIds = [failingRecipient.user.id];
    const response = await postAgentComment(
      app,
      task.id,
      "notify-session-15",
      `${mention(failingRecipient.user.id)} then ${mention(validRecipient.user.id)} independent fan-out`,
    );
    expect(response.status).toBe(200);
    expect(await notificationsFor(failingRecipient.user.id)).toHaveLength(0);
    const validNotifications = await notificationsFor(validRecipient.user.id);
    expect(validNotifications).toHaveLength(1);
    expect(validNotifications[0]?.type).toBe("task_mention");
  });
});
