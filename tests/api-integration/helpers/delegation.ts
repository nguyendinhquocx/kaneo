import { eq } from "drizzle-orm";
import db, { schema } from "../../../apps/api/src/database";
import { mockAuthenticatedSession } from "./auth";
import {
  createProjectFixture,
  createWorkspaceMember,
  getTaskContentRevision,
  seedSessionPresence,
} from "./fixtures";

export type DelegationWorld = {
  user: typeof schema.userTable.$inferSelect;
  workspace: typeof schema.workspaceTable.$inferSelect;
  project: typeof schema.projectTable.$inferSelect;
  columns: Awaited<ReturnType<typeof createProjectFixture>>["columns"];
};

export async function seedDelegationWorld(): Promise<DelegationWorld> {
  const member = await createWorkspaceMember({ role: "admin" });
  const { project, columns } = await createProjectFixture({
    workspaceId: member.workspace.id,
  });
  return { user: member.user, workspace: member.workspace, project, columns };
}

export async function seedDelegationPrincipal(userId: string, hostId = "test-host") {
  const [principal] = await db
    .insert(schema.agentPrincipalTable)
    .values({
      userId,
      runtimeId: `pi-${hostId}-${Math.random().toString(36).slice(2, 8)}`,
      hostId,
      scopes: ["run:claim"],
      isActive: true,
    })
    .returning();
  if (!principal) throw new Error("principal seed failed");
  return principal;
}

export async function seedDelegationPresence(input: {
  sessionId: string;
  agentPrincipalId: string;
  title?: string;
  host?: string;
  commentDeliveryVersion?: number;
}) {
  await db
    .insert(schema.agentSessionPresenceTable)
    .values({
      sessionId: input.sessionId,
      agentPrincipalId: input.agentPrincipalId,
      host: input.host ?? "test-host",
      title: input.title ?? "",
      commentDeliveryVersion: input.commentDeliveryVersion ?? 0,
      lastSeenAt: new Date(),
    })
    .onConflictDoUpdate({
      target: schema.agentSessionPresenceTable.sessionId,
      set: {
        agentPrincipalId: input.agentPrincipalId,
        host: input.host ?? "test-host",
        title: input.title ?? "",
        commentDeliveryVersion: input.commentDeliveryVersion ?? 0,
        lastSeenAt: new Date(),
      },
    });
}

export async function createDelegationTask(input: {
  projectId: string;
  title: string;
  parentTaskId?: string;
  status?: string;
  columnId?: string;
}) {
  const [task] = await db
    .insert(schema.taskTable)
    .values({
      projectId: input.projectId,
      title: input.title,
      status: input.status ?? "to-do",
      columnId: input.columnId ?? null,
      number: null,
    })
    .returning();
  if (!task) throw new Error("task seed failed");
  if (input.parentTaskId) {
    await db.insert(schema.taskRelationTable).values({
      sourceTaskId: input.parentTaskId,
      targetTaskId: task.id,
      relationType: "subtask",
      position: 0,
    });
  }
  return task;
}

export type BoundParent = {
  bindingId: string;
  bindingGeneration: number;
  sessionId: string;
  agentPrincipalId: string;
};

export async function bindDelegationParent(input: {
  app: { request: (path: string, init?: RequestInit) => Promise<Response> };
  world: DelegationWorld;
  taskId: string;
  sessionId?: string;
}): Promise<BoundParent> {
  const sessionId = input.sessionId ?? "parent-session";
  const principal = await seedDelegationPrincipal(input.world.user.id);
  await seedSessionPresence({
    userId: input.world.user.id,
    sessionId,
    agentPrincipalId: principal.id,
  });
  mockAuthenticatedSession(input.world.user);
  const response = await input.app.request("/api/agent-session/bindings", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      taskId: input.taskId,
      agentPrincipalId: principal.id,
      sessionId,
    }),
  });
  if (response.status !== 200) {
    throw new Error(`parent bind failed ${response.status}: ${await response.text()}`);
  }
  const binding = (await response.json()) as {
    bindingId: string;
    bindingGeneration: number;
  };
  return {
    bindingId: binding.bindingId,
    bindingGeneration: binding.bindingGeneration,
    sessionId,
    agentPrincipalId: principal.id,
  };
}

export async function prepareDelegationGrant(input: {
  app: { request: (path: string, init?: RequestInit) => Promise<Response> };
  world: DelegationWorld;
  parent: BoundParent;
  rootTaskId: string;
  targetSessionId?: string;
  targetPrincipalId?: string;
}) {
  mockAuthenticatedSession(input.world.user);
  return input.app.request("/api/agent-session/delegations/prepare", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Kaneo-Pi-Session-Id": input.parent.sessionId,
    },
    body: JSON.stringify({
      rootTaskId: input.rootTaskId,
      parentBindingId: input.parent.bindingId,
      parentSessionId: input.parent.sessionId,
      parentGeneration: input.parent.bindingGeneration,
      targetSessionId: input.targetSessionId,
      targetPrincipalId: input.targetPrincipalId,
    }),
  });
}

export async function claimDelegationGrant(input: {
  app: { request: (path: string, init?: RequestInit) => Promise<Response> };
  world: DelegationWorld;
  inviteToken: string;
  sessionId: string;
}) {
  mockAuthenticatedSession(input.world.user);
  return input.app.request("/api/agent-session/delegations/claim", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Kaneo-Pi-Session-Id": input.sessionId,
    },
    body: JSON.stringify({ inviteToken: input.inviteToken }),
  });
}

export async function parentDelegationAction(input: {
  app: { request: (path: string, init?: RequestInit) => Promise<Response> };
  world: DelegationWorld;
  parent: BoundParent;
  path: string;
  grantId: string;
}) {
  mockAuthenticatedSession(input.world.user);
  return input.app.request(input.path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Kaneo-Pi-Session-Id": input.parent.sessionId,
    },
    body: JSON.stringify({
      grantId: input.grantId,
      parentBindingId: input.parent.bindingId,
      parentSessionId: input.parent.sessionId,
      parentGeneration: input.parent.bindingGeneration,
    }),
  });
}

export async function delegatedRequest(input: {
  app: { request: (path: string, init?: RequestInit) => Promise<Response> };
  world: DelegationWorld;
  path: string;
  token: string;
  sessionId: string;
  method?: string;
  body?: unknown;
}) {
  mockAuthenticatedSession(input.world.user);
  return input.app.request(input.path, {
    method: input.method ?? "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${input.token}`,
      "X-Kaneo-Pi-Session-Id": input.sessionId,
    },
    body: input.body === undefined ? undefined : JSON.stringify(input.body),
  });
}

export { getTaskContentRevision };

export async function getGrantRow(grantId: string) {
  const [row] = await db
    .select()
    .from(schema.agentDelegationGrantTable)
    .where(eq(schema.agentDelegationGrantTable.id, grantId))
    .limit(1);
  return row;
}
