// SPEC-2026-11-10-kaneo-card-agent-collaboration T4: agent-session binding
// routes. Authenticated (session or API key). The agentPrincipalId comes
// from the caller's local config (extension env), never from model args,
// and the server re-proves ownership against the principal row.
import { and, desc, eq, gte, or } from "drizzle-orm";
import type { Context, Next } from "hono";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { describeRoute, validator } from "hono-openapi";
import * as v from "valibot";
import db, { schema } from "../database";
import { createDocumentComment } from "../document/controllers/document-comment-controllers";
import {
  createDocument,
  updateDocument,
} from "../document/controllers/document-controllers";
import {
  phaseCardTaskGuard,
  requestActorIsAgent,
} from "../execution/phase-progress";
import { isTaskAgentControlled } from "../share/full-access";
import { buildAssetResponse } from "../storage/asset-response";
import { getPrivateObject } from "../storage/s3";
import { authenticateApiRequest } from "../utils/authenticate-api-request";
import { requireWorkspacePermission } from "../utils/require-workspace-permission";
import { workspaceAccess } from "../utils/workspace-access-middleware";
import {
  AGENT_ACTOR_VERSION,
  type AgentActor,
  clampSessionTitle,
} from "./agent-actor";
import { projectAgentActorsForViewer } from "./agent-actor-projection";
import {
  createAgentSessionComment,
  resolveAgentSessionIdentity,
} from "./agent-comment-service";
import {
  bindAgentSession,
  bindingTaskScope,
  findActiveBindingForTask,
  getOwnedAgentPrincipal,
  heartbeatAgentSessionBinding,
  showAgentSessionBinding,
  unbindAgentSession,
} from "./binding-service";
import {
  bindingCardCreateComment,
  bindingCardCreateSubtask,
  bindingCardCreateSubtaskComment,
  bindingCardCreateUploadTicket,
  bindingCardDeleteSubtask,
  bindingCardFinalizeUpload,
  bindingCardGet,
  bindingCardGetSubtask,
  bindingCardListComments,
  bindingCardListSubtaskComments,
  bindingCardUpdate,
  bindingCardUpdateSubtask,
  bindingCardUpdateWorkMarkers,
  canBindingReadAsset,
  canBindingReadDeliveredHiddenCommentAsset,
} from "./card-tools";
import { getCommentContext } from "./comment-context";
import {
  acknowledgeCommentDelivery,
  claimNextCommentDelivery,
  getCommentDeliveryStatus,
  getLatestDeliveryForComment,
  queueCommentDelivery,
} from "./delivery-service";
import {
  announceAgentSessionPresence,
  assertSessionNotBoundToOtherPrincipal,
  assertSessionPresenceForWebBind,
  listAgentSessionRoster,
} from "./presence-service";
import {
  acceptDelegation,
  checkpointDelegation,
  claimDelegation,
  delegatedContext,
  delegatedCreateSubtask,
  delegatedDeleteDescendant,
  delegatedUpdateTask,
  delegationStatus,
  listDelegationsForChildRoots,
  listDelegationsForParent,
  listGrantsForExactTask,
  prepareDelegation,
  releaseDelegationSession,
  renewDelegation,
  requestDelegationChanges,
  resumeDelegation,
  revokeDelegation,
  sessionDelegationState,
  STALE_DELEGATION_CODE,
  type DelegationCapabilityContext,
} from "./delegation-service";
import {
  acknowledgeSessionMessage,
  claimNextSessionMessage,
  createDelegatedSessionComment,
  getSessionMessageReceiptHistory,
  resendSessionMessage,
} from "./session-message-service";
import { resolveTaskSubtreeScope } from "../share/task-share-access";

const app = new Hono<{
  Variables: {
    userId: string;
    apiKey?: { id?: string; permissions?: Record<string, string[]> | null };
  };
}>();

app.use("*", async (c, next) => {
  await authenticateApiRequest(c);
  await next();
});

const requireTaskUpdate = requireWorkspacePermission({ task: ["update"] });

// --- SPEC-2026-11-30 session comment creation routes -----------------------

const agentSessionCommentBody = v.object({
  taskId: v.pipe(v.string(), v.minLength(1)),
  content: v.pipe(v.string(), v.minLength(1)),
  // Runtime session context — the server re-proves ownership against this
  // account's own presence/binding rows; it is never trusted as identity.
  sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  idempotencyKey: v.optional(v.pipe(v.string(), v.maxLength(128))),
  mentionSessionIds: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
      v.maxLength(20),
    ),
  ),
});

function buildAgentSessionCommentRoute(
  channel: "generic" | "collaboration" | "asset_auto",
) {
  return async (c: Context) => {
    const body = (
      c.req as unknown as { valid: (target: string) => unknown }
    ).valid("json") as {
      taskId: string;
      content: string;
      sessionId: string;
      idempotencyKey?: string;
      mentionSessionIds?: string[];
    };
    const activity = await createAgentSessionComment({
      userId: getUserId(c),
      taskId: body.taskId,
      content: body.content,
      sessionId: body.sessionId,
      channel,
      idempotencyKey: body.idempotencyKey,
      mentionSessionIds: body.mentionSessionIds,
    });
    // Create responses run through the SAME viewer-aware projection as
    // reads: the snapshot card surfaces only when this caller (user + API-key
    // workspace restrictions) can still read the source task. Never build
    // the actor by hand from the stored row.
    const projections = await projectAgentActorsForViewer([activity], {
      userId: getUserId(c),
      apiKey: c.get("apiKey"),
    });
    return c.json({
      id: activity.id,
      taskId: activity.taskId,
      content: activity.content ?? "",
      createdAt: activity.createdAt,
      userId: activity.userId,
      agentActor: projections.get(activity.id) ?? null,
      sessionMessageReceipts: activity.sessionMessageReceipts ?? [],
    });
  };
}

async function requireBoundTaskUpdate(c: Context, next: Next) {
  try {
    return await requireTaskUpdate(c, next);
  } catch (error) {
    if (error instanceof HTTPException && error.status === 403) {
      throw new HTTPException(409, { message: "stale_binding" });
    }
    throw error;
  }
}

async function authorizeBindingWorkspace(c: Context, next: Next) {
  const [binding] = await db
    .select({ projectId: schema.agentSessionBindingTable.projectId })
    .from(schema.agentSessionBindingTable)
    .where(
      eq(schema.agentSessionBindingTable.id, c.req.param("bindingId") ?? ""),
    )
    .limit(1);
  if (!binding) throw new HTTPException(409, { message: "stale_binding" });
  const [project] = await db
    .select({ workspaceId: schema.projectTable.workspaceId })
    .from(schema.projectTable)
    .where(eq(schema.projectTable.id, binding.projectId))
    .limit(1);
  if (!project) throw new HTTPException(404, { message: "Not found" });
  c.set("workspaceId", project.workspaceId);
  return requireBoundTaskUpdate(c, next);
}

async function authorizeBindTask(c: Context, next: Next) {
  const body = (
    c.req as unknown as { valid: (target: string) => unknown }
  ).valid("json") as { taskId?: string };
  const [task] = await db
    .select({ projectId: schema.taskTable.projectId })
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, body.taskId ?? ""))
    .limit(1);
  if (!task) throw new HTTPException(404, { message: "Not found" });
  const [project] = await db
    .select({ workspaceId: schema.projectTable.workspaceId })
    .from(schema.projectTable)
    .where(eq(schema.projectTable.id, task.projectId))
    .limit(1);
  if (!project) throw new HTTPException(404, { message: "Not found" });
  c.set("workspaceId", project.workspaceId);
  return requireTaskUpdate(c, next);
}

async function authorizeCardBody(c: Context, next: Next) {
  const body = (await c.req.raw
    .clone()
    .json()
    .catch(() => ({}))) as Record<string, unknown>;
  const bindingId = typeof body.bindingId === "string" ? body.bindingId : "";
  const [binding] = await db
    .select({ projectId: schema.agentSessionBindingTable.projectId })
    .from(schema.agentSessionBindingTable)
    .where(eq(schema.agentSessionBindingTable.id, bindingId))
    .limit(1);
  if (!binding) throw new HTTPException(409, { message: "stale_binding" });
  const [project] = await db
    .select({ workspaceId: schema.projectTable.workspaceId })
    .from(schema.projectTable)
    .where(eq(schema.projectTable.id, binding.projectId))
    .limit(1);
  if (!project) throw new HTTPException(404, { message: "Not found" });
  c.set("workspaceId", project.workspaceId);
  return requireBoundTaskUpdate(c, next);
}

app.use("/bindings/:bindingId", authorizeBindingWorkspace);
app.use("/bindings/:bindingId/*", authorizeBindingWorkspace);
app.use("/card/*", authorizeCardBody);

const bindingCtxEntries = {
  bindingId: v.pipe(v.string(), v.minLength(1)),
  sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  generation: v.pipe(v.number(), v.integer(), v.minValue(1)),
};

const queryGeneration = v.pipe(
  v.string(),
  v.transform(Number),
  v.integer(),
  v.minValue(1),
);

const bindingQueryCtxSchema = v.object({
  sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  generation: queryGeneration,
});

const getUserId = (c: { get: (key: string) => unknown }) =>
  (c.get("userId") as string) ?? "";

async function assertBindingPrincipalOwner(userId: string, bindingId: string) {
  const [binding] = await db
    .select({
      agentPrincipalId: schema.agentSessionBindingTable.agentPrincipalId,
    })
    .from(schema.agentSessionBindingTable)
    .where(eq(schema.agentSessionBindingTable.id, bindingId))
    .limit(1);
  if (!binding) throw new HTTPException(409, { message: "stale_binding" });
  await getOwnedAgentPrincipal(userId, binding.agentPrincipalId);
}

// Owner-only compact status. The workspace-access guard blocks guest
// capability routes; the response omits principal IDs and raw metadata, but
// exposes bindingId/sessionId/generation so Send-to-Pi can target the exact
// bound session (delivery routes re-verify principal ownership server-side).
app.get(
  "/tasks/:taskId/binding-status",
  describeRoute({
    operationId: "getTaskAgentBindingStatus",
    tags: ["Agent Sessions"],
  }),
  validator("param", v.object({ taskId: v.pipe(v.string(), v.minLength(1)) })),
  workspaceAccess.fromTask("taskId"),
  async (c) => {
    const { taskId } = c.req.valid("param");
    const binding = await findActiveBindingForTask(taskId);
    if (!binding) {
      // Spec T5: the owner must be able to tell "never bound" apart from
      // "a formal run owns this card", so the UI can explain why Send-to-Pi
      // disappeared instead of silently hiding it.
      const formalRunOwned = await isTaskAgentControlled(taskId);
      return c.json({ bound: false, online: false, formalRunOwned });
    }
    const [task] = await db
      .select({ projectId: schema.taskTable.projectId })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, taskId))
      .limit(1);
    if (!task || task.projectId !== binding.projectId) {
      return c.json({ bound: false, online: false });
    }
    const online = Boolean(
      binding.lastHeartbeatAt &&
        Date.now() - binding.lastHeartbeatAt.getTime() <= 90_000,
    );
    // SPEC-2026-11-30 §4.5: the poller capability version gates agent
    // Send-to-Pi in the UI; a missing presence row means version 0.
    const [presence] = await db
      .select({
        commentDeliveryVersion:
          schema.agentSessionPresenceTable.commentDeliveryVersion,
      })
      .from(schema.agentSessionPresenceTable)
      .where(eq(schema.agentSessionPresenceTable.sessionId, binding.sessionId))
      .limit(1);
    return c.json({
      bound: true,
      online,
      hostId: binding.hostId,
      bindingId: binding.id,
      rootTaskId: binding.taskId,
      sessionId: binding.sessionId,
      bindingGeneration: binding.bindingGeneration,
      commentDeliveryVersion: presence?.commentDeliveryVersion ?? 0,
    });
  },
);

app.post(
  "/bindings",
  describeRoute({
    operationId: "bindAgentSession",
    tags: ["Agent Sessions"],
    description: "Bind one exact Pi session to one card",
  }),
  validator(
    "json",
    v.object({
      taskId: v.pipe(v.string(), v.minLength(1)),
      agentPrincipalId: v.pipe(v.string(), v.minLength(1)),
      sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
    }),
  ),
  authorizeBindTask,
  async (c) => {
    const body = c.req.valid("json");
    // SPEC-2026-11-25 D3: a browser/session-cookie caller may only bind a
    // session that its own extension announced recently. These preflight
    // checks return fast errors; bindAgentSession repeats the ownership
    // invariant under the session advisory lock before any prior binding is
    // revoked, closing the check-then-act race.
    const isWebCaller = !requestActorIsAgent(c);
    if (isWebCaller) {
      await assertSessionPresenceForWebBind(
        getUserId(c),
        body.sessionId,
        body.agentPrincipalId,
      );
      await assertSessionNotBoundToOtherPrincipal(getUserId(c), body.sessionId);
    }
    const binding = await bindAgentSession({
      userId: getUserId(c),
      taskId: body.taskId,
      agentPrincipalId: body.agentPrincipalId,
      sessionId: body.sessionId,
      isWebCaller,
    });
    return c.json(binding);
  },
);

// SPEC-2026-11-25 T1: presence announce + roster. Both are user-scoped
// (no workspace) like /bindings; the announce principal is proved against
// the caller's own active principal rows.
app.post(
  "/sessions/announce",
  describeRoute({
    operationId: "announceAgentSession",
    tags: ["Agent Sessions"],
    description:
      "Unbound Pi session self-registers presence; returns an active binding for this session when one exists so the extension can adopt it",
  }),
  validator(
    "json",
    v.object({
      sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
      agentPrincipalId: v.pipe(v.string(), v.minLength(1)),
      host: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
      title: v.optional(v.pipe(v.string(), v.maxLength(300))),
      cwd: v.optional(v.pipe(v.string(), v.maxLength(500))),
      model: v.optional(v.pipe(v.string(), v.maxLength(200))),
      // SPEC-2026-11-30 §4.5: delivery-protocol capability of THIS session's
      // poller. 1 only when the poller parses structured commentAuthor;
      // old/missing clients write 0. Compatibility signal only.
      commentDeliveryVersion: v.optional(
        v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(2)),
      ),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const result = await announceAgentSessionPresence({
      userId: getUserId(c),
      sessionId: body.sessionId,
      agentPrincipalId: body.agentPrincipalId,
      host: body.host,
      title: body.title,
      cwd: body.cwd,
      model: body.model,
      commentDeliveryVersion: body.commentDeliveryVersion,
    });
    return c.json(result);
  },
);

app.get(
  "/sessions/roster",
  describeRoute({
    operationId: "listAgentSessionRoster",
    tags: ["Agent Sessions"],
    description:
      "Live (TTL-filtered) agent sessions of the authenticated user with their active binding when bound",
  }),
  async (c) => {
    return c.json(await listAgentSessionRoster(getUserId(c)));
  },
);

app.get(
  "/bindings/:bindingId",
  describeRoute({
    operationId: "showAgentSessionBinding",
    tags: ["Agent Sessions"],
  }),
  validator("query", bindingQueryCtxSchema),
  async (c) => {
    const query = c.req.valid("query");
    const binding = await showAgentSessionBinding({
      userId: getUserId(c),
      bindingId: c.req.param("bindingId"),
      sessionId: query.sessionId,
      generation: query.generation,
    });
    return c.json(binding);
  },
);

app.delete(
  "/bindings/:bindingId",
  describeRoute({
    operationId: "unbindAgentSession",
    tags: ["Agent Sessions"],
  }),
  validator("query", bindingQueryCtxSchema),
  async (c) => {
    const query = c.req.valid("query");
    const result = await unbindAgentSession({
      userId: getUserId(c),
      bindingId: c.req.param("bindingId"),
      sessionId: query.sessionId,
      generation: query.generation,
    });
    return c.json(result);
  },
);

app.post(
  "/bindings/:bindingId/deliveries",
  describeRoute({
    operationId: "queueAgentSessionCommentDelivery",
    tags: ["Agent Sessions"],
  }),
  validator(
    "json",
    v.object({
      sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
      generation: v.pipe(v.number(), v.integer(), v.minValue(1)),
      commentId: v.pipe(v.string(), v.minLength(1)),
      clientActionKey: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    }),
  ),
  async (c) => {
    if (requestActorIsAgent(c)) {
      throw new HTTPException(403, {
        message: "Only an authenticated browser actor can send a comment to Pi",
      });
    }
    const body = c.req.valid("json");
    // SPEC-2026-12-06 T4: Send-to-Pi is hidden/rejected for a target that
    // was already selected as a session mention on this comment.
    const [targetBinding] = await db
      .select({ sessionId: schema.agentSessionBindingTable.sessionId })
      .from(schema.agentSessionBindingTable)
      .where(
        eq(
          schema.agentSessionBindingTable.id,
          c.req.param("bindingId") ?? "",
        ),
      )
      .limit(1);
    if (targetBinding) {
      const [alreadyMentioned] = await db
        .select({ id: schema.agentSessionMessageTable.id })
        .from(schema.agentSessionMessageTable)
        .where(
          and(
            eq(schema.agentSessionMessageTable.commentId, body.commentId),
            eq(
              schema.agentSessionMessageTable.recipientSessionId,
              targetBinding.sessionId,
            ),
          ),
        )
        .limit(1);
      if (alreadyMentioned) {
        throw new HTTPException(409, {
          message: "session already mentioned on this comment",
        });
      }
    }
    const result = await queueCommentDelivery({
      userId: getUserId(c),
      bindingId: c.req.param("bindingId") ?? "",
      sessionId: body.sessionId,
      generation: body.generation,
      commentId: body.commentId,
      clientActionKey: body.clientActionKey,
    });
    return c.json(result);
  },
);

// Pi holds one bounded long-poll for this exact binding/session/generation.
// Workspace-member read: latest receipt for one comment (post-reload
// restore). No principal ownership check; receipts carry no content.
app.get(
  "/bindings/:bindingId/deliveries/by-comment/:commentId",
  describeRoute({
    operationId: "getCommentDeliveryByComment",
    tags: ["Agent Sessions"],
  }),
  async (c) => {
    const result = await getLatestDeliveryForComment({
      userId: getUserId(c),
      bindingId: c.req.param("bindingId") ?? "",
      commentId: c.req.param("commentId") ?? "",
    });
    return c.json({ delivery: result });
  },
);

app.get(
  "/bindings/:bindingId/deliveries/claim",
  describeRoute({
    operationId: "claimAgentSessionCommentDelivery",
    tags: ["Agent Sessions"],
  }),
  validator(
    "query",
    v.object({
      sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
      generation: queryGeneration,
      waitMs: v.optional(
        v.pipe(
          v.string(),
          v.transform(Number),
          v.integer(),
          v.minValue(0),
          v.maxValue(25_000),
        ),
      ),
    }),
  ),
  async (c) => {
    const query = c.req.valid("query");
    const bindingId = c.req.param("bindingId") ?? "";
    await assertBindingPrincipalOwner(getUserId(c), bindingId);
    const result = await claimNextCommentDelivery({
      userId: getUserId(c),
      bindingId,
      sessionId: query.sessionId,
      generation: query.generation,
      waitMs: query.waitMs,
      signal: c.req.raw.signal,
      // SPEC-2026-11-30: the recipient poller's key scopes are re-checked
      // inside the claim transaction before any payload is returned.
      apiKey: c.get("apiKey"),
    });
    return c.json(result);
  },
);

app.post(
  "/bindings/:bindingId/deliveries/:deliveryId/ack",
  describeRoute({
    operationId: "ackAgentSessionCommentDelivery",
    tags: ["Agent Sessions"],
  }),
  validator(
    "json",
    v.object({
      sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
      generation: v.pipe(v.number(), v.integer(), v.minValue(1)),
      outcome: v.picklist(["enqueued", "failed_before_send"]),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const bindingId = c.req.param("bindingId") ?? "";
    await assertBindingPrincipalOwner(getUserId(c), bindingId);
    const result = await acknowledgeCommentDelivery({
      userId: getUserId(c),
      bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      deliveryId: c.req.param("deliveryId") ?? "",
      outcome: body.outcome,
    });
    return c.json(result);
  },
);

app.get(
  "/bindings/:bindingId/deliveries/:deliveryId",
  describeRoute({
    operationId: "getAgentSessionCommentDeliveryStatus",
    tags: ["Agent Sessions"],
  }),
  async (c) => {
    const result = await getCommentDeliveryStatus({
      bindingId: c.req.param("bindingId") ?? "",
      deliveryId: c.req.param("deliveryId") ?? "",
    });
    return c.json(result);
  },
);

app.post(
  "/bindings/:bindingId/heartbeat",
  describeRoute({
    operationId: "heartbeatAgentSessionBinding",
    tags: ["Agent Sessions"],
  }),
  validator(
    "json",
    v.object({
      sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
      generation: v.pipe(v.number(), v.integer(), v.minValue(1)),
      commentDeliveryVersion: v.optional(
        v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(2)),
      ),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const bindingId = c.req.param("bindingId");
    const binding = await heartbeatAgentSessionBinding({
      userId: getUserId(c),
      bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      commentDeliveryVersion: body.commentDeliveryVersion,
    });
    return c.json(binding);
  },
);

// Binding-scoped inbox: pending control requests for the bound card. The
// poll and every ack carry bindingId+sessionId+generation; a mismatch is a
// typed stale binding, never a silent retarget.
app.get(
  "/bindings/:bindingId/inbox",
  describeRoute({
    operationId: "pollAgentSessionInbox",
    tags: ["Agent Sessions"],
  }),
  validator(
    "query",
    v.object({
      sessionId: v.pipe(v.string(), v.minLength(1)),
      generation: queryGeneration,
    }),
  ),
  async (c) => {
    const query = c.req.valid("query");
    const { binding, scope } = await bindingTaskScope({
      userId: getUserId(c),
      bindingId: c.req.param("bindingId"),
      sessionId: query.sessionId,
      generation: query.generation,
    });
    const taskIds = scope.tasks.map((task) => task.id);
    const requests = await db
      .select()
      .from(schema.executionControlRequestTable)
      .where(
        and(
          eq(schema.executionControlRequestTable.state, "pending"),
          eq(schema.executionControlRequestTable.taskId, binding.taskId),
        ),
      )
      .orderBy(desc(schema.executionControlRequestTable.createdAt))
      .limit(20);
    void taskIds;
    return c.json({
      binding: {
        bindingId: binding.id,
        bindingGeneration: binding.bindingGeneration,
        status: binding.status,
        hostId: binding.hostId,
      },
      items: requests,
    });
  },
);

app.post(
  "/card/get",
  describeRoute({ operationId: "kaneoCardGet", tags: ["Agent Card"] }),
  validator("json", v.object({ ...bindingCtxEntries })),
  async (c) => {
    const body = c.req.valid("json");
    const ctx = {
      userId: getUserId(c),
      bindingId: body.bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      apiKey: c.get("apiKey"),
    };
    return c.json(await bindingCardGet(ctx));
  },
);

app.post(
  "/card/update",
  describeRoute({ operationId: "kaneoCardUpdate", tags: ["Agent Card"] }),
  validator(
    "json",
    v.object({
      ...bindingCtxEntries,
      patch: v.object({
        title: v.optional(v.string()),
        description: v.optional(v.string()),
        status: v.optional(v.string()),
        priority: v.optional(v.string()),
        startDate: v.optional(v.nullable(v.string())),
        dueDate: v.optional(v.nullable(v.string())),
      }),
      expectedContentRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const ctx = {
      userId: getUserId(c),
      bindingId: body.bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      apiKey: c.get("apiKey"),
    };
    const result = await bindingCardUpdate(ctx, {
      patch: body.patch,
      expectedContentRevision: body.expectedContentRevision,
    });
    return c.json(result);
  },
);

app.post(
  "/card/subtasks",
  describeRoute({
    operationId: "kaneoCardCreateSubtask",
    tags: ["Agent Card"],
  }),
  validator(
    "json",
    v.object({
      ...bindingCtxEntries,
      title: v.pipe(v.string(), v.minLength(1)),
      description: v.optional(v.string()),
      status: v.optional(v.string()),
      priority: v.optional(v.string()),
      expectedParentContentRevision: v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
      ),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const ctx = {
      userId: getUserId(c),
      bindingId: body.bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      apiKey: c.get("apiKey"),
    };
    const result = await bindingCardCreateSubtask(ctx, {
      title: body.title,
      description: body.description,
      status: body.status,
      priority: body.priority,
      expectedParentContentRevision: body.expectedParentContentRevision,
    });
    return c.json(result);
  },
);

app.post(
  "/card/subtasks/:subtaskId/get",
  describeRoute({
    operationId: "kaneoCardGetSubtask",
    tags: ["Agent Card"],
  }),
  validator("json", v.object({ ...bindingCtxEntries })),
  async (c) => {
    const body = c.req.valid("json");
    const ctx = {
      userId: getUserId(c),
      bindingId: body.bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      apiKey: c.get("apiKey"),
    };
    const result = await bindingCardGetSubtask(ctx, c.req.param("subtaskId"));
    return c.json(result);
  },
);

app.post(
  "/card/subtasks/:subtaskId/comments",
  describeRoute({
    operationId: "kaneoCardListSubtaskComments",
    tags: ["Agent Card"],
  }),
  validator(
    "json",
    v.object({
      ...bindingCtxEntries,
      limit: v.optional(v.pipe(v.number(), v.integer())),
      cursor: v.optional(v.string()),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const ctx = {
      userId: getUserId(c),
      bindingId: body.bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      apiKey: c.get("apiKey"),
    };
    const result = await bindingCardListSubtaskComments(
      ctx,
      c.req.param("subtaskId"),
      body.limit,
      body.cursor,
    );
    return c.json(result);
  },
);

app.post(
  "/card/subtasks/:subtaskId/comments/create",
  describeRoute({
    operationId: "kaneoCardCreateSubtaskComment",
    tags: ["Agent Card"],
  }),
  validator(
    "json",
    v.object({
      ...bindingCtxEntries,
      content: v.pipe(v.string(), v.minLength(1)),
      mentionSessionIds: v.optional(
        v.pipe(
          v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
          v.maxLength(20),
        ),
      ),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const ctx = {
      userId: getUserId(c),
      bindingId: body.bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      apiKey: c.get("apiKey"),
    };
    const result = await bindingCardCreateSubtaskComment(
      ctx,
      c.req.param("subtaskId"),
      body.content,
      body.mentionSessionIds,
    );
    return c.json(result);
  },
);

app.post(
  "/card/subtasks/:subtaskId/update",
  describeRoute({
    operationId: "kaneoCardUpdateSubtask",
    tags: ["Agent Card"],
  }),
  validator(
    "json",
    v.object({
      ...bindingCtxEntries,
      patch: v.object({
        title: v.optional(v.string()),
        description: v.optional(v.string()),
        status: v.optional(v.string()),
        priority: v.optional(v.string()),
        startDate: v.optional(v.nullable(v.string())),
        dueDate: v.optional(v.nullable(v.string())),
        workMarkerCounts: v.optional(v.record(v.string(), v.number())),
      }),
      expectedContentRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const subtaskId = c.req.param("subtaskId");
    const ctx = {
      userId: getUserId(c),
      bindingId: body.bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      apiKey: c.get("apiKey"),
    };
    const result = await bindingCardUpdateSubtask(ctx, subtaskId, {
      patch: body.patch,
      expectedContentRevision: body.expectedContentRevision,
    });
    return c.json(result);
  },
);

app.post(
  "/card/subtasks/:subtaskId/delete",
  describeRoute({
    operationId: "kaneoCardDeleteSubtask",
    tags: ["Agent Card"],
  }),
  validator(
    "json",
    v.object({
      ...bindingCtxEntries,
      expectedParentContentRevision: v.pipe(
        v.number(),
        v.integer(),
        v.minValue(1),
      ),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const subtaskId = c.req.param("subtaskId");
    const ctx = {
      userId: getUserId(c),
      bindingId: body.bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      apiKey: c.get("apiKey"),
    };
    const result = await bindingCardDeleteSubtask(ctx, subtaskId, {
      expectedParentContentRevision: body.expectedParentContentRevision,
    });
    return c.json(result);
  },
);

app.post(
  "/card/comments",
  describeRoute({ operationId: "kaneoCardListComments", tags: ["Agent Card"] }),
  validator(
    "json",
    v.object({
      ...bindingCtxEntries,
      limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
      cursor: v.optional(v.string()),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const ctx = {
      userId: getUserId(c),
      bindingId: body.bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      apiKey: c.get("apiKey"),
    };
    const result = await bindingCardListComments(ctx, body.limit, body.cursor);
    return c.json(result);
  },
);

app.post(
  "/card/comments/create",
  describeRoute({
    operationId: "kaneoCardCreateComment",
    tags: ["Agent Card"],
  }),
  validator(
    "json",
    v.object({
      ...bindingCtxEntries,
      content: v.pipe(v.string(), v.minLength(1)),
      mentionSessionIds: v.optional(
        v.pipe(
          v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
          v.maxLength(20),
        ),
      ),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const ctx = {
      userId: getUserId(c),
      bindingId: body.bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      apiKey: c.get("apiKey"),
    };
    const result = await bindingCardCreateComment(
      ctx,
      body.content,
      body.mentionSessionIds,
    );
    return c.json(result);
  },
);

app.post(
  "/card/work-markers",
  describeRoute({
    operationId: "kaneoCardUpdateWorkMarkers",
    tags: ["Agent Card"],
  }),
  validator(
    "json",
    v.object({
      ...bindingCtxEntries,
      workMarkerCounts: v.record(v.string(), v.number()),
      expectedContentRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const ctx = {
      userId: getUserId(c),
      bindingId: body.bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      apiKey: c.get("apiKey"),
    };
    const result = await bindingCardUpdateWorkMarkers(ctx, {
      workMarkerCounts: body.workMarkerCounts,
      expectedContentRevision: body.expectedContentRevision,
    });
    return c.json(result);
  },
);

app.post(
  "/card/assets/upload-ticket",
  describeRoute({
    operationId: "kaneoCardUploadTicket",
    tags: ["Agent Card"],
  }),
  validator(
    "json",
    v.object({
      ...bindingCtxEntries,
      ownerType: v.picklist(["task_description", "task_comment"]),
      ownerId: v.pipe(v.string(), v.minLength(1)),
      filename: v.pipe(v.string(), v.minLength(1)),
      contentType: v.pipe(v.string(), v.minLength(1)),
      size: v.pipe(v.number(), v.minValue(1)),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const ctx = {
      userId: getUserId(c),
      bindingId: body.bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      apiKey: c.get("apiKey"),
    };
    const result = await bindingCardCreateUploadTicket(ctx, {
      ownerType: body.ownerType,
      ownerId: body.ownerId,
      filename: body.filename,
      contentType: body.contentType,
      size: body.size,
    });
    return c.json(result);
  },
);

app.post(
  "/card/assets/finalize",
  describeRoute({
    operationId: "kaneoCardFinalizeUpload",
    tags: ["Agent Card"],
  }),
  validator(
    "json",
    v.object({
      ...bindingCtxEntries,
      ownerType: v.picklist(["task_description", "task_comment"]),
      ownerId: v.pipe(v.string(), v.minLength(1)),
      key: v.pipe(v.string(), v.minLength(1)),
      filename: v.pipe(v.string(), v.minLength(1)),
      contentType: v.pipe(v.string(), v.minLength(1)),
      size: v.pipe(v.number(), v.minValue(1)),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const ctx = {
      userId: getUserId(c),
      bindingId: body.bindingId,
      sessionId: body.sessionId,
      generation: body.generation,
      apiKey: c.get("apiKey"),
    };
    const result = await bindingCardFinalizeUpload(ctx, {
      ownerType: body.ownerType,
      ownerId: body.ownerId,
      key: body.key,
      filename: body.filename,
      contentType: body.contentType,
      size: body.size,
    });
    return c.json(result);
  },
);

app.post(
  "/comments",
  describeRoute({
    operationId: "createAgentSessionComment",
    tags: ["Agent Sessions"],
    description:
      "Create a comment attributed to an unbound Pi/Li session; fails closed when the session is bound",
  }),
  validator("json", agentSessionCommentBody),
  workspaceAccess.fromTaskId(),
  phaseCardTaskGuard("body", "taskId"),
  requireTaskUpdate,
  buildAgentSessionCommentRoute("generic"),
);

app.post(
  "/collaboration-comments",
  describeRoute({
    operationId: "createAgentCollaborationComment",
    tags: ["Agent Sessions"],
    description:
      "Comment-only cross-card comment by a bound or unbound Pi/Li session; no task CRUD beyond the comment",
  }),
  validator("json", agentSessionCommentBody),
  workspaceAccess.fromTaskId(),
  phaseCardTaskGuard("body", "taskId"),
  requireTaskUpdate,
  buildAgentSessionCommentRoute("collaboration"),
);

app.post(
  "/comments/assets",
  describeRoute({
    operationId: "createAgentSessionAssetComment",
    tags: ["Agent Sessions"],
    description:
      "Upload-asset auto-comment attributed to a Pi/Li session; server re-verifies the asset/task relation and keeps legacy member share visibility",
  }),
  validator("json", agentSessionCommentBody),
  workspaceAccess.fromTaskId(),
  phaseCardTaskGuard("body", "taskId"),
  requireTaskUpdate,
  buildAgentSessionCommentRoute("asset_auto"),
);

// SPEC-2026-11-30 T4: read-only related-card context behind a comment
// attribution. Bounded, permission-rechecked per request; the source card
// comes from the stored actor snapshot, never a caller-chosen task id.
app.get(
  "/comments/:activityId/context",
  describeRoute({
    operationId: "getAgentCommentContext",
    tags: ["Agent Sessions"],
    description:
      "Read-only bounded snapshot of the source card captured in an agent comment's binding snapshot",
  }),
  validator(
    "param",
    v.object({ activityId: v.pipe(v.string(), v.minLength(1)) }),
  ),
  validator(
    "query",
    v.object({
      descriptionOffset: v.optional(
        v.pipe(v.string(), v.transform(Number), v.integer(), v.minValue(0)),
      ),
      childrenCursor: v.optional(v.string()),
      commentsCursor: v.optional(v.string()),
      childrenLimit: v.optional(
        v.pipe(
          v.string(),
          v.transform(Number),
          v.integer(),
          v.minValue(1),
          v.maxValue(20),
        ),
      ),
      commentsLimit: v.optional(
        v.pipe(
          v.string(),
          v.transform(Number),
          v.integer(),
          v.minValue(1),
          v.maxValue(10),
        ),
      ),
    }),
  ),
  async (c) => {
    const { activityId } = c.req.valid("param");
    const query = c.req.valid("query");
    const result = await getCommentContext({
      activityId,
      viewer: { userId: getUserId(c), apiKey: c.get("apiKey") },
      descriptionOffset: query.descriptionOffset,
      childrenCursor: query.childrenCursor,
      commentsCursor: query.commentsCursor,
      childrenLimit: query.childrenLimit,
      commentsLimit: query.commentsLimit,
    });
    return c.json(result);
  },
);

// Typed stale-binding errors surface as 409 with the stable code so the
// extension can distinguish them from ordinary failures.
app.onError((error, c) => {
  if (error instanceof Error && error.message === "stale_binding") {
    return c.json({ error: "stale_binding" }, 409);
  }
  throw error;
});

app.get(
  "/bindings/:bindingId/card/assets/:assetId",
  describeRoute({ operationId: "kaneoCardGetAsset", tags: ["Agent Card"] }),
  validator("query", bindingQueryCtxSchema),
  async (c) => {
    const query = c.req.valid("query");
    const assetId = c.req.param("assetId");
    const bindingId = c.req.param("bindingId") ?? "";
    const generation = query.generation ?? 1;
    const { scope } = await bindingTaskScope({
      userId: getUserId(c),
      bindingId,
      sessionId: query.sessionId,
      generation,
    });
    const [asset] = await db
      .select({
        id: schema.assetTable.id,
        objectKey: schema.assetTable.objectKey,
        filename: schema.assetTable.filename,
        mimeType: schema.assetTable.mimeType,
        taskId: schema.assetTable.taskId,
        surface: schema.assetTable.surface,
        // SPEC-2026-12-02-kaneo-agent-hidden-context-items: comment-bound
        // assets inherit hidden state from their comment.
        activityId: schema.assetTable.activityId,
      })
      .from(schema.assetTable)
      .where(eq(schema.assetTable.id, assetId))
      .limit(1);
    if (!asset) {
      throw new HTTPException(404, { message: "Not found" });
    }
    const ordinaryRead = await canBindingReadAsset(scope, asset);
    const explicitDeliveryRead = ordinaryRead
      ? false
      : await canBindingReadDeliveredHiddenCommentAsset({
          scope,
          bindingId,
          sessionId: query.sessionId,
          generation,
          assetId: asset.id,
          assetTaskId: asset.taskId,
          assetActivityId: asset.activityId,
        });
    if (!ordinaryRead && !explicitDeliveryRead) {
      throw new HTTPException(404, { message: "Not found" });
    }
    try {
      const object = await getPrivateObject(asset.objectKey);
      return buildAssetResponse(asset, object, "private, no-store");
    } catch {
      throw new HTTPException(404, { message: "Not found" });
    }
  },
);

// --- SPEC-2026-12-06 T4 session-aware Vault document routes ----------------
// Identity is derived server-side from the caller's own presence/principal
// rows (resolveAgentSessionIdentity); sessionId in the body is a lookup
// key for that proof, never an identity claim. Model-supplied actor fields
// are rejected by the schemas (unknown keys fail closed at valibot object
// level for these routes' explicit fields).

const requireTaskRead = requireWorkspacePermission({ task: ["read"] });

async function resolveDocumentAgentActor(
  userId: string,
  sessionId: string,
): Promise<AgentActor> {
  const { principal, presence, binding } = await resolveAgentSessionIdentity({
    userId,
    sessionId,
  });
  return {
    version: AGENT_ACTOR_VERSION,
    actorType: "agent_session",
    agentPrincipalId: principal.id,
    hostId: presence.host || principal.hostId,
    sessionId,
    sessionTitle: clampSessionTitle(presence.title),
    executionContext: null,
    bindingAtCreation: null,
    shareVisibilityAtCreation: binding ? "bound_agent" : "member",
  };
}

function documentMetadataDto(document: {
  id: string;
  projectId: string;
  title: string;
  revision: number;
  archivedAt: Date | null;
  createdByAgentActor?: unknown;
  lastEditedByAgentActor?: unknown;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: document.id,
    projectId: document.projectId,
    title: document.title,
    revision: document.revision,
    archivedAt: document.archivedAt,
    createdByAgentActor: document.createdByAgentActor ?? null,
    lastEditedByAgentActor: document.lastEditedByAgentActor ?? null,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
  };
}

const agentDocumentCreateBody = v.object({
  projectId: v.pipe(v.string(), v.minLength(1)),
  title: v.pipe(v.string(), v.minLength(1)),
  content: v.optional(v.string()),
  sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
});

const agentDocumentUpdateBody = v.object({
  title: v.pipe(v.string(), v.minLength(1)),
  content: v.string(),
  expectedRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
});

const agentDocumentCommentBody = v.object({
  content: v.pipe(v.string(), v.minLength(1)),
  sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  clientActionKey: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
});

app.post(
  "/documents",
  describeRoute({
    operationId: "createAgentSessionDocument",
    tags: ["Agent Sessions"],
    description:
      "Create a Vault document attributed to a Pi/Li session (server-derived actor; no hard delete)",
  }),
  validator("json", agentDocumentCreateBody),
  workspaceAccess.fromProjectId(),
  requireTaskUpdate,
  async (c) => {
    const body = c.req.valid("json");
    const actor = await resolveDocumentAgentActor(getUserId(c), body.sessionId);
    const document = await createDocument(
      body.projectId,
      body.title,
      body.content ?? "",
      getUserId(c),
      actor,
    );
    return c.json(documentMetadataDto(document));
  },
);

app.put(
  "/documents/:documentId",
  describeRoute({
    operationId: "updateAgentSessionDocument",
    tags: ["Agent Sessions"],
    description:
      "Full-replace a Vault document with revision CAS and server-derived editor attribution",
  }),
  validator("json", agentDocumentUpdateBody),
  workspaceAccess.fromDocument("documentId"),
  requireTaskUpdate,
  async (c) => {
    const body = c.req.valid("json");
    const actor = await resolveDocumentAgentActor(getUserId(c), body.sessionId);
    const updated = await updateDocument(
      c.req.param("documentId") ?? "",
      body.title,
      body.content,
      body.expectedRevision,
      actor,
    );
    return c.json(documentMetadataDto(updated));
  },
);

app.post(
  "/documents/:documentId/comments",
  describeRoute({
    operationId: "createAgentSessionDocumentComment",
    tags: ["Agent Sessions"],
    description:
      "Comment on a Vault document as a Pi/Li session; idempotent per clientActionKey",
  }),
  validator("json", agentDocumentCommentBody),
  workspaceAccess.fromDocument("documentId"),
  requireTaskUpdate,
  async (c) => {
    const body = c.req.valid("json");
    const actor = await resolveDocumentAgentActor(getUserId(c), body.sessionId);
    const comment = await createDocumentComment(
      c.req.param("documentId") ?? "",
      getUserId(c),
      body.content,
      { agentActor: actor, clientActionKey: body.clientActionKey },
    );
    return c.json({
      id: comment.id,
      documentId: comment.documentId,
      createdAt: comment.createdAt,
      updatedAt: comment.updatedAt,
      agentActor: comment.agentActor,
    });
  },
);

app.get(
  "/documents/:documentId/assets/:assetId",
  describeRoute({
    operationId: "getAgentSessionDocumentAsset",
    tags: ["Agent Sessions"],
    description:
      "Read one Vault document asset after ACL + exact document ownership checks",
  }),
  validator(
    "query",
    v.object({
      sessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
    }),
  ),
  workspaceAccess.fromDocument("documentId"),
  requireTaskRead,
  async (c) => {
    const { sessionId } = c.req.valid("query");
    await resolveDocumentAgentActor(getUserId(c), sessionId);
    const [asset] = await db
      .select({
        id: schema.assetTable.id,
        objectKey: schema.assetTable.objectKey,
        filename: schema.assetTable.filename,
        mimeType: schema.assetTable.mimeType,
      })
      .from(schema.assetTable)
      .where(
        and(
          eq(schema.assetTable.id, c.req.param("assetId") ?? ""),
          eq(schema.assetTable.documentId, c.req.param("documentId") ?? ""),
        ),
      )
      .limit(1);
    if (!asset) {
      throw new HTTPException(404, { message: "Not found" });
    }
    try {
      const object = await getPrivateObject(asset.objectKey);
      return buildAssetResponse(asset, object, "private, no-store");
    } catch {
      throw new HTTPException(404, { message: "Not found" });
    }
  },
);

// --- SPEC-2026-12-06 scoped delegation + session messages ------------------

function getDelegationCtx(c: Context): DelegationCapabilityContext | undefined {
  return (c as unknown as { get: (k: string) => unknown }).get(
    "delegation",
  ) as DelegationCapabilityContext | undefined;
}

function requireDelegation(c: Context): DelegationCapabilityContext {
  const ctx = getDelegationCtx(c);
  if (!ctx) {
    throw new HTTPException(409, { message: STALE_DELEGATION_CODE });
  }
  return ctx;
}

function requirePiSessionId(c: Context): string {
  const header =
    c.req.header("X-Kaneo-Pi-Session-Id")?.trim() ||
    ((c as unknown as { get: (k: string) => unknown }).get("piSessionId") as
      | string
      | null
      | undefined) ||
    null;
  if (!header) {
    throw new HTTPException(400, {
      message: "X-Kaneo-Pi-Session-Id header is required",
    });
  }
  return header;
}

// Parent lifecycle routes are Pi-parent only: the runtime session header
// must be present and equal the bound parent session in the body. A
// delegated capability is already denied by the central guard on these
// paths; this binds owner-key calls to the exact parent session too.
function assertParentRuntimeSession(c: Context, parentSessionId: string) {
  const header = c.req.header("X-Kaneo-Pi-Session-Id")?.trim();
  if (!header || header !== parentSessionId) {
    throw new HTTPException(403, {
      message:
        "parent delegation lifecycle requires the bound parent runtime session header",
    });
  }
}

const parentDelegationBody = v.object({
  grantId: v.pipe(v.string(), v.minLength(1)),
  parentBindingId: v.pipe(v.string(), v.minLength(1)),
  parentSessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
  parentGeneration: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

app.post(
  "/delegations/prepare",
  describeRoute({ operationId: "prepareSubtaskDelegation", tags: ["Agent Sessions"] }),
  validator(
    "json",
    v.object({
      rootTaskId: v.pipe(v.string(), v.minLength(1)),
      parentBindingId: v.pipe(v.string(), v.minLength(1)),
      parentSessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
      parentGeneration: v.pipe(v.number(), v.integer(), v.minValue(1)),
      targetSessionId: v.optional(
        v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
      ),
      targetPrincipalId: v.optional(v.pipe(v.string(), v.minLength(1))),
      vaultDocIds: v.optional(v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.maxLength(50))),
      vaultWriteDocIds: v.optional(v.pipe(v.array(v.pipe(v.string(), v.minLength(1))), v.maxLength(50))),
      vaultCreateProjectId: v.optional(v.pipe(v.string(), v.minLength(1))),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    assertParentRuntimeSession(c, body.parentSessionId);
    return c.json(
      await prepareDelegation({ userId: getUserId(c), ...body }),
    );
  },
);

app.get(
  "/delegations",
  describeRoute({ operationId: "listDelegations", tags: ["Agent Sessions"] }),
  validator(
    "query",
    v.object({ parentBindingId: v.pipe(v.string(), v.minLength(1)) }),
  ),
  async (c) => {
    const { parentBindingId } = c.req.valid("query");
    return c.json({
      delegations: await listDelegationsForParent({
        userId: getUserId(c),
        parentBindingId,
      }),
    });
  },
);

app.get(
  "/delegations/status",
  describeRoute({ operationId: "getDelegationStatus", tags: ["Agent Sessions"] }),
  validator(
    "query",
    v.object({ grantId: v.pipe(v.string(), v.minLength(1)) }),
  ),
  async (c) => {
    const { grantId } = c.req.valid("query");
    return c.json(
      await delegationStatus({ userId: getUserId(c), grantId }),
    );
  },
);

for (const [path, operationId, fn] of [
  ["/delegations/revoke", "revokeDelegation", revokeDelegation],
  ["/delegations/renew", "renewDelegation", renewDelegation],
  ["/delegations/accept", "acceptDelegation", acceptDelegation],
  ["/delegations/request-changes", "requestDelegationChanges", requestDelegationChanges],
] as const) {
  app.post(
    path,
    describeRoute({ operationId, tags: ["Agent Sessions"] }),
    validator("json", parentDelegationBody),
    async (c) => {
      const body = c.req.valid("json");
      assertParentRuntimeSession(c, body.parentSessionId);
      return c.json(await fn({ userId: getUserId(c), ...body }));
    },
  );
}

app.post(
  "/delegations/release",
  describeRoute({ operationId: "releaseDelegationSession", tags: ["Agent Sessions"] }),
  validator(
    "json",
    v.object({
      grantId: v.pipe(v.string(), v.minLength(1)),
      parentBindingId: v.pipe(v.string(), v.minLength(1)),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    const [bindingRow] = await db
      .select({ sessionId: schema.agentSessionBindingTable.sessionId })
      .from(schema.agentSessionBindingTable)
      .where(eq(schema.agentSessionBindingTable.id, body.parentBindingId))
      .limit(1);
    if (bindingRow) {
      assertParentRuntimeSession(c, bindingRow.sessionId);
    }
    return c.json(
      await releaseDelegationSession({ userId: getUserId(c), ...body }),
    );
  },
);

app.post(
  "/delegations/claim",
  describeRoute({ operationId: "claimDelegation", tags: ["Agent Sessions"] }),
  validator(
    "json",
    v.object({
      inviteToken: v.pipe(v.string(), v.minLength(1)),
      agentPrincipalId: v.optional(v.pipe(v.string(), v.minLength(1))),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    return c.json(
      await claimDelegation({
        userId: getUserId(c),
        inviteToken: body.inviteToken,
        sessionId: requirePiSessionId(c),
        agentPrincipalId: body.agentPrincipalId,
        credentialFingerprint: c.get("apiKey")?.id
          ? `apikey:${c.get("apiKey")!.id}`
          : undefined,
      }),
    );
  },
);

app.post(
  "/delegations/resume",
  describeRoute({ operationId: "resumeDelegation", tags: ["Agent Sessions"] }),
  validator(
    "json",
    v.object({ agentPrincipalId: v.optional(v.pipe(v.string(), v.minLength(1))) }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    return c.json(
      await resumeDelegation({
        userId: getUserId(c),
        sessionId: requirePiSessionId(c),
        agentPrincipalId: body.agentPrincipalId,
      }),
    );
  },
);

app.post(
  "/delegations/session-state",
  describeRoute({ operationId: "getDelegationSessionState", tags: ["Agent Sessions"] }),
  validator("json", v.object({})),
  async (c) =>
    c.json(
      await sessionDelegationState({
        userId: getUserId(c),
        sessionId: requirePiSessionId(c),
      }),
    ),
);

app.get(
  "/delegations/me/context",
  describeRoute({ operationId: "getDelegatedContext", tags: ["Agent Sessions"] }),
  async (c) => c.json(await delegatedContext(requireDelegation(c))),
);

app.post(
  "/delegations/me/checkpoint",
  describeRoute({ operationId: "checkpointDelegation", tags: ["Agent Sessions"] }),
  validator("json", v.object({ summary: v.pipe(v.string(), v.minLength(1), v.maxLength(4000)) })),
  async (c) =>
    c.json(await checkpointDelegation(requireDelegation(c), c.req.valid("json").summary)),
);

app.post(
  "/delegations/me/update",
  describeRoute({ operationId: "updateDelegatedTask", tags: ["Agent Sessions"] }),
  validator(
    "json",
    v.object({
      taskId: v.pipe(v.string(), v.minLength(1)),
      expectedContentRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
      title: v.optional(v.pipe(v.string(), v.minLength(1))),
      description: v.optional(v.nullable(v.string())),
      status: v.optional(v.pipe(v.string(), v.minLength(1))),
      priority: v.optional(v.pipe(v.string(), v.minLength(1))),
      startDate: v.optional(v.nullable(v.string())),
      dueDate: v.optional(v.nullable(v.string())),
      workMarkerCounts: v.optional(v.unknown()),
    }),
  ),
  async (c) => c.json(await delegatedUpdateTask(requireDelegation(c), c.req.valid("json"))),
);

app.post(
  "/delegations/me/create-subtask",
  describeRoute({ operationId: "createDelegatedSubtask", tags: ["Agent Sessions"] }),
  validator(
    "json",
    v.object({
      parentTaskId: v.pipe(v.string(), v.minLength(1)),
      title: v.pipe(v.string(), v.minLength(1)),
      description: v.optional(v.string()),
      status: v.optional(v.pipe(v.string(), v.minLength(1))),
      priority: v.optional(v.pipe(v.string(), v.minLength(1))),
      expectedParentContentRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
    }),
  ),
  async (c) =>
    c.json(await delegatedCreateSubtask(requireDelegation(c), c.req.valid("json"))),
);

app.post(
  "/delegations/me/delete-descendant",
  describeRoute({ operationId: "deleteDelegatedDescendant", tags: ["Agent Sessions"] }),
  validator(
    "json",
    v.object({
      taskId: v.pipe(v.string(), v.minLength(1)),
      expectedContentRevision: v.pipe(v.number(), v.integer(), v.minValue(1)),
    }),
  ),
  async (c) =>
    c.json(await delegatedDeleteDescendant(requireDelegation(c), c.req.valid("json"))),
);

app.post(
  "/delegations/me/comment",
  describeRoute({ operationId: "createDelegatedComment", tags: ["Agent Sessions"] }),
  validator(
    "json",
    v.object({
      taskId: v.pipe(v.string(), v.minLength(1)),
      content: v.pipe(v.string(), v.minLength(1)),
      mentionSessionIds: v.optional(
        v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(200))), v.maxLength(20)),
      ),
      clientActionKey: v.optional(v.pipe(v.string(), v.maxLength(128))),
      agentHidden: v.optional(v.boolean()),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    if (body.agentHidden === true) {
      throw new HTTPException(403, {
        message: "hidden comments cannot be created by a delegated session",
      });
    }
    return c.json(await createDelegatedSessionComment(requireDelegation(c), body));
  },
);

app.get(
  "/session-messages/claim",
  describeRoute({ operationId: "claimSessionMessage", tags: ["Agent Sessions"] }),
  validator(
    "query",
    v.object({
      waitMs: v.optional(
        v.pipe(v.string(), v.transform(Number), v.integer(), v.minValue(0), v.maxValue(25_000)),
      ),
    }),
  ),
  async (c) => {
    const query = c.req.valid("query");
    const delegation = getDelegationCtx(c);
    const sessionId = delegation?.sessionId ?? requirePiSessionId(c);
    return c.json(
      await claimNextSessionMessage({
        userId: getUserId(c),
        sessionId,
        waitMs: query.waitMs,
        apiKey: c.get("apiKey"),
        delegation,
      }),
    );
  },
);

app.post(
  "/session-messages/ack",
  describeRoute({ operationId: "ackSessionMessage", tags: ["Agent Sessions"] }),
  validator(
    "json",
    v.object({
      messageId: v.pipe(v.string(), v.minLength(1)),
      outcome: v.picklist(["enqueued", "failed_before_send"]),
    }),
  ),
  async (c) => {
    const delegation = getDelegationCtx(c);
    const sessionId = delegation?.sessionId ?? requirePiSessionId(c);
    const body = c.req.valid("json");
    return c.json(
      await acknowledgeSessionMessage({
        userId: getUserId(c),
        sessionId,
        messageId: body.messageId,
        outcome: body.outcome,
      }),
    );
  },
);

app.post(
  "/session-messages/resend",
  describeRoute({ operationId: "resendSessionMessage", tags: ["Agent Sessions"] }),
  validator(
    "json",
    v.object({
      commentId: v.pipe(v.string(), v.minLength(1)),
      recipientSessionId: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
      resendActionKey: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
      expectedLatestAttemptId: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(200))),
    }),
  ),
  async (c) => {
    const body = c.req.valid("json");
    return c.json(
      await resendSessionMessage({
        userId: getUserId(c),
        commentId: body.commentId,
        recipientSessionId: body.recipientSessionId,
        resendActionKey: body.resendActionKey,
        expectedLatestAttemptId: body.expectedLatestAttemptId ?? null,
        senderSessionId:
          ((c as unknown as { get: (k: string) => unknown }).get("piSessionId") as string | null) ??
          getDelegationCtx(c)?.sessionId ??
          null,
      }),
    );
  },
);

app.get(
  "/session-messages/by-comment/:commentId",
  describeRoute({ operationId: "getSessionMessageHistory", tags: ["Agent Sessions"] }),
  async (c) =>
    c.json(
      await getSessionMessageReceiptHistory({
        userId: getUserId(c),
        commentId: c.req.param("commentId") ?? "",
        apiKey: c.get("apiKey"),
      }),
    ),
);

app.get(
  "/tasks/:taskId/delegations",
  describeRoute({ operationId: "listTaskDelegations", tags: ["Agent Sessions"] }),
  validator("param", v.object({ taskId: v.pipe(v.string(), v.minLength(1)) })),
  workspaceAccess.fromTask("taskId"),
  async (c) => {
    const { taskId } = c.req.valid("param");
    return c.json({ delegations: await listGrantsForExactTask(taskId) });
  },
);

app.get(
  "/tasks/:taskId/delegations/children",
  describeRoute({ operationId: "listChildTaskDelegations", tags: ["Agent Sessions"] }),
  validator("param", v.object({ taskId: v.pipe(v.string(), v.minLength(1)) })),
  workspaceAccess.fromTask("taskId"),
  async (c) => {
    const { taskId } = c.req.valid("param");
    return c.json({ delegations: await listDelegationsForChildRoots(taskId) });
  },
);

app.get(
  "/tasks/:taskId/session-mention-candidates",
  describeRoute({
    operationId: "listSessionMentionCandidates",
    tags: ["Agent Sessions"],
  }),
  validator("param", v.object({ taskId: v.pipe(v.string(), v.minLength(1)) })),
  workspaceAccess.fromTask("taskId"),
  async (c) => {
    const { taskId } = c.req.valid("param");
    const userId = getUserId(c);
    const now = Date.now();
    const onlineCutoff = new Date(now - 90_000);
    const ttlCutoff = new Date(now - 5 * 60_000);
    const [task] = await db
      .select({ projectId: schema.taskTable.projectId })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, taskId))
      .limit(1);
    if (!task) throw new HTTPException(404, { message: "Not found" });

    type Candidate = {
      sessionId: string;
      title: string;
      host: string;
      cwd: string;
      online: boolean;
      commentDeliveryVersion: number;
      source: string;
    };
    const bySession = new Map<string, Candidate>();
    const presenceRows = await db
      .select({
        sessionId: schema.agentSessionPresenceTable.sessionId,
        title: schema.agentSessionPresenceTable.title,
        host: schema.agentSessionPresenceTable.host,
        cwd: schema.agentSessionPresenceTable.cwd,
        lastSeenAt: schema.agentSessionPresenceTable.lastSeenAt,
        commentDeliveryVersion:
          schema.agentSessionPresenceTable.commentDeliveryVersion,
      })
      .from(schema.agentSessionPresenceTable)
      .innerJoin(
        schema.agentPrincipalTable,
        and(
          eq(
            schema.agentPrincipalTable.id,
            schema.agentSessionPresenceTable.agentPrincipalId,
          ),
          eq(schema.agentPrincipalTable.userId, userId),
          eq(schema.agentPrincipalTable.isActive, true),
        ),
      )
      .where(gte(schema.agentSessionPresenceTable.lastSeenAt, ttlCutoff));
    for (const row of presenceRows) {
      if (row.commentDeliveryVersion < 2) continue;
      bySession.set(row.sessionId, {
        sessionId: row.sessionId,
        title: row.title,
        host: row.host,
        cwd: row.cwd,
        online: row.lastSeenAt >= onlineCutoff,
        commentDeliveryVersion: row.commentDeliveryVersion,
        source: "presence",
      });
    }

    let subtreeIds = new Set<string>();
    try {
      const scope = await resolveTaskSubtreeScope(taskId, task.projectId);
      subtreeIds = new Set(scope.tasks.map((t) => t.id));
    } catch {
      subtreeIds = new Set([taskId]);
    }

    const extraSessions = new Map<string, string>();
    const binding = await findActiveBindingForTask(taskId).catch(() => null);
    if (binding) {
      extraSessions.set(binding.sessionId, "binding");
      if (
        binding.lastHeartbeatAt &&
        binding.lastHeartbeatAt >= onlineCutoff &&
        !bySession.has(binding.sessionId)
      ) {
        bySession.set(binding.sessionId, {
          sessionId: binding.sessionId,
          title: "",
          host: binding.hostId,
          cwd: "",
          online: true,
          commentDeliveryVersion: 2,
          source: "binding",
        });
      }
    }
    const grants = await db
      .select()
      .from(schema.agentDelegationGrantTable)
      .where(
        and(
          eq(schema.agentDelegationGrantTable.userId, userId),
          or(
            eq(schema.agentDelegationGrantTable.status, "active"),
            eq(schema.agentDelegationGrantTable.status, "ready_for_review"),
          ),
        ),
      );
    for (const grant of grants) {
      const sessionId = grant.claimedSessionId ?? grant.targetSessionId;
      if (!sessionId) continue;
      if (!subtreeIds.has(grant.rootTaskId) && grant.parentTaskId !== taskId) {
        continue;
      }
      extraSessions.set(sessionId, "delegation");
    }
    for (const [sessionId, source] of extraSessions) {
      if (bySession.has(sessionId)) continue;
      const [presence] = await db
        .select({
          title: schema.agentSessionPresenceTable.title,
          host: schema.agentSessionPresenceTable.host,
          cwd: schema.agentSessionPresenceTable.cwd,
          lastSeenAt: schema.agentSessionPresenceTable.lastSeenAt,
          commentDeliveryVersion:
            schema.agentSessionPresenceTable.commentDeliveryVersion,
        })
        .from(schema.agentSessionPresenceTable)
        .where(eq(schema.agentSessionPresenceTable.sessionId, sessionId))
        .limit(1);
      bySession.set(sessionId, {
        sessionId,
        title: presence?.title ?? "",
        host: presence?.host ?? "",
        cwd: presence?.cwd ?? "",
        online: Boolean(presence && presence.lastSeenAt >= onlineCutoff),
        commentDeliveryVersion: presence?.commentDeliveryVersion ?? 2,
        source,
      });
    }
    return c.json({ candidates: [...bySession.values()] });
  },
);

export default app;
