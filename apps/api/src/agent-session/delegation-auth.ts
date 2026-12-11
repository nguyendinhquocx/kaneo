// SPEC-2026-12-06-kaneo-scoped-agent-delegation T2: delegated capability
// authentication + central REST scope guard. The capability is bound
// server-side to (account, principal, Pi session, grant, generation); the
// Pi session id arrives via X-Kaneo-Pi-Session-Id from the extension's
// runtime session context — never from model arguments. This is not
// process attestation inside the same account/OS-user trust domain.
import { and, eq } from "drizzle-orm";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";
import { isTaskEffectivelyAgentHidden } from "../task/agent-hidden-visibility";
import {
  DELEGATED_TOKEN_PREFIX,
  findUnreleasedDelegationForSession,
  hashDelegationSecret,
  parseGrantIdList,
  STALE_DELEGATION_CODE,
  subtreeTaskIds,
  type DelegationCapabilityContext,
} from "./delegation-service";

// Re-exported so MCP auth can resolve capabilities without a second import lane.
export { DELEGATED_TOKEN_PREFIX };

const stale = (message = STALE_DELEGATION_CODE) =>
  new HTTPException(409, { message });
const forbidden = (message = "delegated scope forbids this operation") =>
  new HTTPException(403, { message });

export type { DelegationCapabilityContext } from "./delegation-service";

export function isDelegatedToken(raw: string | null | undefined): boolean {
  return Boolean(raw && raw.startsWith(DELEGATED_TOKEN_PREFIX));
}

export async function resolveDelegatedCapability(
  rawToken: string,
  piSessionId: string | null | undefined,
): Promise<DelegationCapabilityContext> {
  if (!isDelegatedToken(rawToken)) {
    throw new HTTPException(401, { message: "Unauthorized" });
  }
  if (!piSessionId) {
    throw new HTTPException(401, {
      message: "delegated capability requires X-Kaneo-Pi-Session-Id",
    });
  }
  const hash = hashDelegationSecret(rawToken);
  const [grant] = await db
    .select()
    .from(schema.agentDelegationGrantTable)
    .where(eq(schema.agentDelegationGrantTable.capabilityHash, hash))
    .limit(1);
  if (!grant) {
    throw new HTTPException(401, { message: STALE_DELEGATION_CODE });
  }
  const now = new Date();
  if (
    grant.claimedSessionId !== piSessionId ||
    !grant.agentPrincipalId ||
    !grant.capabilityExpiresAt ||
    grant.capabilityExpiresAt <= now ||
    grant.expiresAt <= now ||
    (grant.status !== "active" && grant.status !== "ready_for_review")
  ) {
    throw stale();
  }
  const [binding] = await db
    .select()
    .from(schema.agentSessionBindingTable)
    .where(eq(schema.agentSessionBindingTable.id, grant.parentBindingId))
    .limit(1);
  if (
    !binding ||
    binding.status !== "active" ||
    binding.bindingGeneration !== grant.parentBindingGeneration
  ) {
    throw stale();
  }
  const [principal] = await db
    .select({ userId: schema.agentPrincipalTable.userId, isActive: schema.agentPrincipalTable.isActive })
    .from(schema.agentPrincipalTable)
    .where(eq(schema.agentPrincipalTable.id, grant.agentPrincipalId))
    .limit(1);
  if (!principal || !principal.isActive || principal.userId !== grant.userId) {
    throw stale();
  }
  return {
    userId: grant.userId,
    agentPrincipalId: grant.agentPrincipalId,
    sessionId: grant.claimedSessionId,
    grantId: grant.id,
    generation: grant.generation,
    parentBindingId: grant.parentBindingId,
    parentBindingGeneration: grant.parentBindingGeneration,
    parentTaskId: grant.parentTaskId,
    rootTaskId: grant.rootTaskId,
    projectId: grant.projectId,
    vaultDocIds: parseGrantIdList(grant.vaultDocIdsJson),
    vaultWriteDocIds: parseGrantIdList(grant.vaultWriteDocIdsJson),
    vaultCreateProjectId: grant.vaultCreateProjectId,
    credentialFingerprint: `delegated:${grant.id}:${hash.slice(0, 16)}`,
    capabilityHash: hash,
  };
}

export async function loadDelegatedTaskScope(ctx: DelegationCapabilityContext) {
  const assigned = await subtreeTaskIds(db, ctx.rootTaskId, ctx.projectId);
  return {
    assigned,
    readable: new Set([...assigned, ctx.parentTaskId]),
  };
}

export async function hasUnreleasedDelegation(sessionId: string) {
  const grant = await findUnreleasedDelegationForSession(sessionId);
  return Boolean(grant);
}

// Paths an owner-key caller may still use while its session holds an
// unreleased delegation: narrow handshakes only (no task/document payload).
const OWNER_KEY_HANDSHAKE_PREFIXES = [
  "/api/agent-session/delegations/session-state",
  "/api/agent-session/delegations/resume",
  "/api/agent-session/delegations/claim",
  "/api/agent-session/sessions/announce",
  "/api/agent-session/sessions/roster",
];

function isHandshakePath(path: string): boolean {
  return OWNER_KEY_HANDSHAKE_PREFIXES.some((prefix) => path.startsWith(prefix));
}

async function readJsonBody(c: Context): Promise<Record<string, unknown>> {
  try {
    const body = (await c.req.raw.clone().json()) as unknown;
    return body && typeof body === "object" && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function bodyString(body: Record<string, unknown>, key: string): string | null {
  const value = body[key];
  return typeof value === "string" && value ? value : null;
}

async function assertDelegatedTaskStatusAllowed(
  ctx: DelegationCapabilityContext,
  body: Record<string, unknown>,
) {
  // Manifest description guard applies whether or not a status is present.
  if (body.description !== undefined) {
    const [manifest] = await db
      .select({ id: schema.executionManifestTable.id })
      .from(schema.executionManifestTable)
      .where(eq(schema.executionManifestTable.projectId, ctx.projectId))
      .limit(1);
    if (manifest) {
      throw new HTTPException(403, {
        message:
          "Descriptions are read-only in manifest projects; this binding cannot write them.",
      });
    }
  }
  const status = bodyString(body, "status");
  if (!status) return;
  if (status === "planned" || status === "archived") throw forbidden();
  const [column] = await db
    .select({ isFinal: schema.columnTable.isFinal })
    .from(schema.columnTable)
    .where(
      and(
        eq(schema.columnTable.projectId, ctx.projectId),
        eq(schema.columnTable.slug, status),
      ),
    )
    .limit(1);
  if (column?.isFinal === true) throw forbidden();
}

async function enforceDelegatedCapabilityScope(
  c: Context,
  ctx: DelegationCapabilityContext,
) {
  const path = c.req.path;
  const method = c.req.method.toUpperCase();

  if (path.startsWith("/api/agent-session/delegations")) {
    if (
      path.startsWith("/api/agent-session/delegations/me/") ||
      path === "/api/agent-session/delegations/resume" ||
      path === "/api/agent-session/delegations/session-state"
    ) {
      return;
    }
    throw forbidden();
  }
  if (path.startsWith("/api/agent-session/session-messages")) {
    if (path.includes("/by-comment/")) throw forbidden();
    return;
  }
  if (isHandshakePath(path)) return;
  if (path.startsWith("/api/agent-session/sessions/roster")) return;

  const { assigned, readable } = await loadDelegatedTaskScope(ctx);
  const body = method === "GET" ? {} : await readJsonBody(c);
  const segments = path.split("/").filter(Boolean); // api, <resource>, ...

  // /api/task/*
  if (segments[1] === "task") {
    const paramId = segments[2] && segments[2] !== "tasks" ? segments[2] : null;
    // Move uses /move/:id, status uses /status/:id etc.
    const namedId =
      paramId && ["move", "status", "priority", "work-markers", "assignee", "due-date", "title", "description", "image-upload"].includes(paramId)
        ? segments[3] ?? null
        : paramId;
    if (method === "GET" && segments[2] === "tasks") throw forbidden();
    if (method === "POST" && !namedId) throw forbidden(); // generic create
    if (method === "DELETE") throw forbidden(); // generic delete (dedicated op only)
    if (namedId) {
      const isPlainTaskRoute = segments.length === 3 || (segments.length === 2 && false);
      if (method === "GET") {
        if (!isPlainTaskRoute) throw forbidden();
        if (!readable.has(namedId)) throw forbidden();
        if (await isTaskEffectivelyAgentHidden(namedId)) {
          throw new HTTPException(404, { message: "Not found" });
        }
        return;
      }
      if (method === "PUT" || method === "PATCH") {
        if (segments[2] === "move" || segments[2] === "reorder") throw forbidden();
        if (!assigned.has(namedId)) throw forbidden();
        if (typeof body.expectedContentRevision !== "number") {
          throw forbidden(
            "delegated update_task requires expectedContentRevision from the caller",
          );
        }
        await assertDelegatedTaskStatusAllowed(ctx, body);
        return;
      }
      throw forbidden();
    }
    throw forbidden();
  }

  // /api/activity/*
  if (segments[1] === "activity") {
    if (method === "GET") {
      const taskId = segments[2] ?? bodyString(body, "taskId") ?? c.req.query("taskId");
      if (!taskId || !readable.has(taskId)) throw forbidden();
      return;
    }
    if (method === "POST") {
      if (segments[2] === "create") throw forbidden();
      const taskId = bodyString(body, "taskId");
      if (!taskId || !readable.has(taskId)) throw forbidden();
      if (body.agentHidden === true) throw forbidden();
      return;
    }
    throw forbidden();
  }

  // /api/document/*
  if (segments[1] === "document") {
    const docId = segments[2] ?? null;
    if (path.includes("/share")) throw forbidden();
    const readIds = new Set([...ctx.vaultDocIds, ...ctx.vaultWriteDocIds]);
    if (method === "GET") {
      if (!docId || docId === "comment") throw forbidden();
      if (!readIds.has(docId)) throw forbidden();
      return;
    }
    if (method === "POST") {
      if (segments[3] === "comment" && docId) {
        if (!ctx.vaultWriteDocIds.includes(docId)) throw forbidden();
        return;
      }
      // Create: only when parent granted create in this exact project.
      if (!ctx.vaultCreateProjectId) throw forbidden();
      if (bodyString(body, "projectId") !== ctx.vaultCreateProjectId) {
        throw forbidden();
      }
      return;
    }
    if (method === "PUT") {
      if (!docId || !ctx.vaultWriteDocIds.includes(docId)) throw forbidden();
      return;
    }
    throw forbidden();
  }

  // /api/content-asset/upload|finalize — task-scoped tickets.
  if (segments[1] === "content-asset") {
    if (method !== "POST") throw forbidden();
    const taskId = bodyString(body, "taskId");
    const documentId = bodyString(body, "documentId");
    if (taskId) {
      if (!assigned.has(taskId)) throw forbidden();
      return;
    }
    if (documentId && ctx.vaultWriteDocIds.includes(documentId)) return;
    throw forbidden();
  }

  // GET /api/asset/:id — resolve the owning task/document server-side.
  if (segments[1] === "asset" && method === "GET") {
    const assetId = segments[2];
    if (!assetId) throw forbidden();
    const [asset] = await db
      .select({
        taskId: schema.assetTable.taskId,
        documentId: schema.assetTable.documentId,
      })
      .from(schema.assetTable)
      .where(eq(schema.assetTable.id, assetId))
      .limit(1);
    if (!asset) throw new HTTPException(404, { message: "Not found" });
    if (asset.taskId && assigned.has(asset.taskId)) return;
    if (
      asset.documentId &&
      [...ctx.vaultDocIds, ...ctx.vaultWriteDocIds].includes(asset.documentId)
    ) {
      return;
    }
    throw forbidden();
  }

  // GET single project of the grant (title context only); mutations denied.
  if (segments[1] === "project" && method === "GET" && segments.length === 3) {
    if (segments[2] === ctx.projectId) return;
    throw forbidden();
  }

  throw forbidden();
}

/**
 * Central guard run after authenticateApiRequest on every REST request:
 * 1. delegated capability → scope-check above (default deny);
 * 2. owner-key request carrying a Pi session id that holds an unreleased
 *    delegation → handshake paths only, never data operations.
 */
export async function enforceDelegatedGuards(c: Context): Promise<void> {
  const path = c.req.path;
  if (path.startsWith("/api/mcp") || path.startsWith("/api/.well-known/")) {
    return;
  }
  const delegation = c.get("delegation") as
    | DelegationCapabilityContext
    | undefined;
  const piSessionId =
    (typeof c.get("piSessionId") === "string" ? c.get("piSessionId") : null) ??
    c.req.header("X-Kaneo-Pi-Session-Id") ??
    null;

  if (delegation) {
    if (piSessionId && piSessionId !== delegation.sessionId) throw stale();
    await enforceDelegatedCapabilityScope(c, delegation);
    return;
  }

  if (piSessionId && !isHandshakePath(path)) {
    if (await hasUnreleasedDelegation(piSessionId)) {
      throw new HTTPException(403, {
        message:
          "stale_delegation: this session holds a delegation; owner-key data operations are disabled until parent release",
      });
    }
  }
}
