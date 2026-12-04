import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { sweepStalePresence } from "../../apps/api/src/agent-session/presence-service";
import db, { schema } from "../../apps/api/src/database";
import { createApp } from "../../apps/api/src/index";
import { mockAuthenticatedSession } from "./helpers/auth";
import { resetTestDatabase } from "./helpers/database";
import {
  createProjectFixture,
  createWorkspaceMember,
} from "./helpers/fixtures";

// SPEC-2026-12-04 T5: per-card agent assignment projection on the task
// list API. One batch query for the whole page, human audience only, no
// agent identifiers in the DTO, and presence rows backing active bindings
// survive the sweep.

function hashApiKey(key: string) {
  return createHash("sha256")
    .update(key)
    .digest()
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function createApiKeyForUser(userId: string, key: string) {
  await db.insert(schema.apikeyTable).values({
    referenceId: userId,
    userId,
    key: hashApiKey(key),
    start: key.slice(0, 4),
    createdAt: new Date(),
    updatedAt: new Date(),
    permissions: JSON.stringify({ task: ["update"] }),
  });
}

async function seedHumanWorkspaceMember(workspaceId: string, role: string) {
  const userId = `user-${randomUUID()}`;
  const [user] = await db
    .insert(schema.userTable)
    .values({
      id: userId,
      email: `${userId}@example.com`,
      emailVerified: true,
      name: "Additional workspace member",
    })
    .returning();
  await db.insert(schema.workspaceUserTable).values({
    workspaceId,
    userId: user.id,
    role,
    joinedAt: new Date(),
  });
  return user;
}

async function seedPrincipal(userId: string, runtimeId: string) {
  const [principal] = await db
    .insert(schema.agentPrincipalTable)
    .values({
      userId,
      runtimeId,
      hostId: "test-host",
      scopes: ["run:claim"],
      isActive: true,
    })
    .returning();
  return principal;
}

let taskNumberSeq = 0;

async function seedTask(projectId: string, title: string, status = "to-do") {
  const [task] = await db
    .insert(schema.taskTable)
    .values({ projectId, title, status, number: ++taskNumberSeq })
    .returning();
  return task;
}

async function seedSubtaskRelation(parentId: string, childId: string) {
  await db.insert(schema.taskRelationTable).values({
    sourceTaskId: parentId,
    targetTaskId: childId,
    relationType: "subtask",
    position: 0,
  });
}

type SeededSession = {
  sessionId: string;
  principalId: string;
};

async function seedBoundSession(input: {
  userId: string;
  runtimeId: string;
  projectId: string;
  taskId: string;
  sessionId: string;
  title: string;
  host?: string;
  heartbeatAt?: Date | null;
}): Promise<SeededSession> {
  const principal = await seedPrincipal(input.userId, input.runtimeId);
  await db.insert(schema.agentSessionPresenceTable).values({
    sessionId: input.sessionId,
    agentPrincipalId: principal.id,
    host: input.host ?? "pi-laptop",
    title: input.title,
  });
  await db.insert(schema.agentSessionBindingTable).values({
    taskId: input.taskId,
    projectId: input.projectId,
    agentPrincipalId: principal.id,
    hostId: input.host ?? "pi-laptop",
    sessionId: input.sessionId,
    status: "active",
    lastHeartbeatAt:
      input.heartbeatAt === undefined ? new Date() : input.heartbeatAt,
  });
  return { sessionId: input.sessionId, principalId: principal.id };
}

type TaskRow = Record<string, unknown> & { id: string };

async function listTasks(
  app: ReturnType<typeof createApp>["app"],
  projectId: string,
  query = "",
  headers?: Record<string, string>,
) {
  const response = await app.request(`/api/task/tasks/${projectId}${query}`, {
    headers,
  });
  expect(response.status).toBe(200);
  const payload = (await response.json()) as {
    data: { columns: Array<{ tasks: TaskRow[] }> };
  };
  return payload.data.columns.flatMap((column) => column.tasks);
}

describe("API integration: board agent assignment projection (SPEC-2026-12-04 T5)", () => {
  beforeEach(async () => {
    await resetTestDatabase();
    taskNumberSeq = 0;
  });

  it("projects a session only on the directly bound task, never leaking identifiers", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const bound = await seedTask(project.id, "Bound card");
    const child = await seedTask(project.id, "Child of bound");
    const grandchild = await seedTask(project.id, "Grandchild");
    const unbound = await seedTask(project.id, "Unbound card");
    await seedSubtaskRelation(bound.id, child.id);
    await seedSubtaskRelation(child.id, grandchild.id);
    await seedBoundSession({
      userId: admin.user.id,
      runtimeId: "pi-board-1",
      projectId: project.id,
      taskId: bound.id,
      sessionId: "pi-session-online",
      title: "Fix build",
    });

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const rows = await listTasks(
      app,
      project.id,
      "?includeAgentAssignments=true",
    );

    const boundRow = rows.find((row) => row.id === bound.id);
    const childRow = rows.find((row) => row.id === child.id);
    const grandchildRow = rows.find((row) => row.id === grandchild.id);
    const unboundRow = rows.find((row) => row.id === unbound.id);

    expect(boundRow?.agentAssignment).toEqual({
      title: "Fix build",
      host: "pi-laptop",
      online: true,
    });
    // A subtask without its own active binding remains unassigned.
    expect(childRow?.agentAssignment).toBeNull();
    expect(grandchildRow?.agentAssignment).toBeNull();
    expect(unboundRow?.agentAssignment).toBeNull();

    // No agent identifiers ever reach the DTO.
    const assignment = boundRow?.agentAssignment as Record<string, unknown>;
    expect(Object.keys(assignment).sort()).toEqual(["host", "online", "title"]);
  });

  it("keeps the session title but reports online:false after the 90s threshold", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const bound = await seedTask(project.id, "Stale heartbeat card");
    await seedBoundSession({
      userId: admin.user.id,
      runtimeId: "pi-board-2",
      projectId: project.id,
      taskId: bound.id,
      sessionId: "pi-session-stale",
      title: "Refactor widget",
    });
    await db
      .update(schema.agentSessionBindingTable)
      .set({ lastHeartbeatAt: new Date(Date.now() - 10 * 60_000) })
      .where(eq(schema.agentSessionBindingTable.sessionId, "pi-session-stale"));

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const rows = await listTasks(
      app,
      project.id,
      "?includeAgentAssignments=true",
    );
    expect(rows.find((row) => row.id === bound.id)?.agentAssignment).toEqual({
      title: "Refactor widget",
      host: "pi-laptop",
      online: false,
    });
  });

  it("reports offline when presence is recent but the binding has no heartbeat", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const bound = await seedTask(project.id, "No-heartbeat card");
    await seedBoundSession({
      userId: admin.user.id,
      runtimeId: "pi-board-no-heartbeat",
      projectId: project.id,
      taskId: bound.id,
      sessionId: "pi-session-no-heartbeat",
      title: "Never checked in",
      heartbeatAt: null,
    });

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const rows = await listTasks(
      app,
      project.id,
      "?includeAgentAssignments=true",
    );
    expect(rows.find((row) => row.id === bound.id)?.agentAssignment).toEqual({
      title: "Never checked in",
      host: "pi-laptop",
      online: false,
    });
  });

  it("omits the projection entirely when the flag is absent", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const bound = await seedTask(project.id, "Flagless card");
    await seedBoundSession({
      userId: admin.user.id,
      runtimeId: "pi-board-3",
      projectId: project.id,
      taskId: bound.id,
      sessionId: "pi-session-flagless",
      title: "Write docs",
    });

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const rowsWithoutFlag = await listTasks(app, project.id);
    const rowsWithExplicitFalse = await listTasks(
      app,
      project.id,
      "?includeAgentAssignments=false",
    );
    const boundWithoutFlag = rowsWithoutFlag.find((row) => row.id === bound.id);
    const boundWithExplicitFalse = rowsWithExplicitFalse.find(
      (row) => row.id === bound.id,
    );
    expect(boundWithoutFlag).not.toHaveProperty("agentAssignment");
    expect(boundWithExplicitFalse).not.toHaveProperty("agentAssignment");
  });

  it("never sends the projection to API-key agent callers, even when asked", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const bound = await seedTask(project.id, "Agent-audience card");
    await seedBoundSession({
      userId: admin.user.id,
      runtimeId: "pi-board-4",
      projectId: project.id,
      taskId: bound.id,
      sessionId: "pi-session-agent",
      title: "Ship feature",
    });

    const apiKey = "test-api-key-board-projection";
    await createApiKeyForUser(admin.user.id, apiKey);
    const { app } = createApp();
    const rows = await listTasks(
      app,
      project.id,
      "?includeAgentAssignments=true",
      { "x-api-key": apiKey },
    );
    const boundRow = rows.find((row) => row.id === bound.id);
    expect(boundRow).not.toHaveProperty("agentAssignment");
  });

  it("shows a binding to any other human member with project access", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const bound = await seedTask(project.id, "Cross-member card");
    await seedBoundSession({
      userId: owner.user.id,
      runtimeId: "pi-board-cross-member",
      projectId: project.id,
      taskId: bound.id,
      sessionId: "pi-session-owned-by-admin",
      title: "Owner session",
    });

    const reader = await seedHumanWorkspaceMember(owner.workspace.id, "member");

    mockAuthenticatedSession(reader);
    const { app } = createApp();
    const rows = await listTasks(
      app,
      project.id,
      "?includeAgentAssignments=true",
    );
    expect(rows.find((row) => row.id === bound.id)?.agentAssignment).toEqual({
      title: "Owner session",
      host: "pi-laptop",
      online: true,
    });
  });

  it("omits the summary for a workspace member without task:read", async () => {
    const owner = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: owner.workspace.id,
    });
    const bound = await seedTask(project.id, "Restricted-reader card");
    await seedBoundSession({
      userId: owner.user.id,
      runtimeId: "pi-board-restricted-reader",
      projectId: project.id,
      taskId: bound.id,
      sessionId: "pi-session-restricted-reader",
      title: "Private agent title",
    });
    const role = "task-without-read";
    await db.insert(schema.workspaceRoleTable).values({
      workspaceId: owner.workspace.id,
      role,
      permission: JSON.stringify({ task: ["update"] }),
    });
    const reader = await seedHumanWorkspaceMember(owner.workspace.id, role);

    mockAuthenticatedSession(reader);
    const { app } = createApp();
    const rows = await listTasks(
      app,
      project.id,
      "?includeAgentAssignments=true",
    );
    const row = rows.find((candidate) => candidate.id === bound.id);
    expect(row).toBeDefined();
    expect(row).not.toHaveProperty("agentAssignment");
  });

  it("falls back to the host when a bound session never announced a title", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const bound = await seedTask(project.id, "No-title binding card");
    await seedBoundSession({
      userId: admin.user.id,
      runtimeId: "pi-board-9",
      projectId: project.id,
      taskId: bound.id,
      sessionId: "pi-session-notitle",
      title: "",
      host: "pi-laptop-2",
    });

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const rows = await listTasks(
      app,
      project.id,
      "?includeAgentAssignments=true",
    );
    expect(rows.find((row) => row.id === bound.id)?.agentAssignment).toEqual({
      title: "pi-laptop-2",
      host: "pi-laptop-2",
      online: true,
    });
  });

  it("falls back to binding host when the presence row is missing", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const bound = await seedTask(project.id, "Missing-presence card");
    await seedBoundSession({
      userId: admin.user.id,
      runtimeId: "pi-board-missing-presence",
      projectId: project.id,
      taskId: bound.id,
      sessionId: "pi-session-missing-presence",
      title: "Will be removed",
      host: "pi-prodesk",
    });
    await db
      .delete(schema.agentSessionPresenceTable)
      .where(
        eq(
          schema.agentSessionPresenceTable.sessionId,
          "pi-session-missing-presence",
        ),
      );

    mockAuthenticatedSession(admin.user);
    const { app } = createApp();
    const rows = await listTasks(
      app,
      project.id,
      "?includeAgentAssignments=true",
    );
    expect(rows.find((row) => row.id === bound.id)?.agentAssignment).toEqual({
      title: "pi-prodesk",
      host: "pi-prodesk",
      online: true,
    });
  });

  it("sweep keeps presence rows backing active bindings but drops unbound stale rows", async () => {
    const admin = await createWorkspaceMember({ role: "admin" });
    const { project } = await createProjectFixture({
      workspaceId: admin.workspace.id,
    });
    const bound = await seedTask(project.id, "Sweep-protected card");
    await seedBoundSession({
      userId: admin.user.id,
      runtimeId: "pi-board-7",
      projectId: project.id,
      taskId: bound.id,
      sessionId: "pi-session-protected",
      title: "Long-lived session",
    });
    // Unbound stale row.
    const principal = await seedPrincipal(admin.user.id, "pi-board-8");
    await db.insert(schema.agentSessionPresenceTable).values({
      sessionId: "pi-session-abandoned",
      agentPrincipalId: principal.id,
      host: "pi-laptop",
      title: "Abandoned session",
    });
    const ancient = new Date(Date.now() - 30 * 24 * 60 * 60_000);
    await db
      .update(schema.agentSessionPresenceTable)
      .set({ lastSeenAt: ancient });

    await sweepStalePresence();

    const remaining = await db
      .select({ sessionId: schema.agentSessionPresenceTable.sessionId })
      .from(schema.agentSessionPresenceTable);
    const sessionIds = remaining.map((row) => row.sessionId).sort();
    expect(sessionIds).toEqual(["pi-session-protected"]);
  });
});
