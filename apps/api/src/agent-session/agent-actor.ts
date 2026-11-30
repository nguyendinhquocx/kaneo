// SPEC-2026-11-30-kaneo-agent-comment-collaboration: structured agent actor
// for comments created by Pi/Li sessions. The stored payload lives at
// `activity.eventData.agentActor`; the provenance sentinel is the
// SERVER-RESERVED `activity.externalSource="agent-session"` value. Only the
// agent-comment service (and the lease-fenced execution marker operation)
// may set the sentinel — public/client-controlled writers strip or reject
// both, and every read projection trusts the actor object only when the
// sentinel is present and the payload is well-formed.
import type { schema } from "../database";

export const AGENT_SESSION_SOURCE = "agent-session";
export const AGENT_ACTOR_EVENT_KEY = "agentActor";
export const AGENT_ACTOR_VERSION = 1;

export type AgentActorExecutionRunContext = {
  runId: string;
  taskRunId: string;
  leaseEpoch: number;
};

export type AgentActorBindingSnapshot = {
  taskId: string;
  taskNumber: number | null;
  taskTitle: string | null;
};

export type AgentActor = {
  version: number;
  actorType: "agent_session" | "execution_run";
  agentPrincipalId: string;
  hostId: string;
  sessionId?: string;
  sessionTitle?: string;
  executionContext?: AgentActorExecutionRunContext | null;
  bindingAtCreation: AgentActorBindingSnapshot | null;
  // Server-derived compatibility class, never accepted from a client and
  // never returned through a public projection. Drives reduced-share
  // filtering only.
  shareVisibilityAtCreation: "member" | "bound_agent";
};

export type SessionIdPresence = {
  sessionId: string;
  hostId: string;
  agentPrincipalId: string;
  title: string | null;
};

export type ActivityLikeRow = {
  id: string;
  type: string;
  userId: string | null;
  content: string | null;
  externalSource: string | null;
  eventData: unknown;
};

export const SESSION_TITLE_MAX_LENGTH = 120;

export function clampSessionTitle(rawTitle: string | null | undefined) {
  return (rawTitle ?? "").trim().slice(0, SESSION_TITLE_MAX_LENGTH);
}

// Display fallback per §3.2: empty title -> "Pi session <first 8 chars>".
export function agentSessionDisplayName(input: {
  sessionId: string;
  sessionTitle: string | null | undefined;
  hostId: string;
}) {
  const title = clampSessionTitle(input.sessionTitle);
  const name = title || `Pi session ${input.sessionId.slice(0, 8)}`;
  return { name, host: input.hostId };
}

export function executionRunDisplayName(input: {
  runId: string;
  hostId: string;
  sessionTitle?: string | null;
}) {
  const shortRunId = input.runId.slice(0, 8);
  const title = clampSessionTitle(input.sessionTitle);
  return {
    name: `Execution run ${shortRunId}`,
    host: input.hostId,
    verifiedTitle: title || null,
  };
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isValidExecutionRunContext(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const context = value as Record<string, unknown>;
  return (
    isNonEmptyString(context.runId) &&
    isNonEmptyString(context.taskRunId) &&
    typeof context.leaseEpoch === "number" &&
    Number.isInteger(context.leaseEpoch) &&
    context.leaseEpoch >= 1
  );
}

function isValidBindingSnapshot(value: unknown) {
  if (value === null) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const snapshot = value as Record<string, unknown>;
  return (
    isNonEmptyString(snapshot.taskId) &&
    (typeof snapshot.taskNumber === "number" ||
      snapshot.taskNumber === null) &&
    (typeof snapshot.taskTitle === "string" || snapshot.taskTitle === null)
  );
}

/**
 * Parse and validate the stored actor payload. Trust requires the
 * server-owned sentinel; a legacy/historic row with JSON actor data but no
 * sentinel is ALWAYS projected as legacy (actor stripped), never used for
 * delivery or permission decisions. A malformed payload behind a sentinel
 * fails closed the same way.
 */
export function parseTrustedAgentActor(
  activity: Pick<ActivityLikeRow, "externalSource" | "eventData">,
): AgentActor | null {
  if (activity.externalSource !== AGENT_SESSION_SOURCE) return null;
  const eventData = activity.eventData;
  if (!eventData || typeof eventData !== "object" || Array.isArray(eventData)) {
    return null;
  }
  const raw = (eventData as Record<string, unknown>)[AGENT_ACTOR_EVENT_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Record<string, unknown>;
  if (candidate.version !== AGENT_ACTOR_VERSION) return null;
  if (candidate.actorType !== "agent_session" && candidate.actorType !== "execution_run") {
    return null;
  }
  if (
    !isNonEmptyString(candidate.agentPrincipalId) ||
    !isNonEmptyString(candidate.hostId) ||
    !isValidBindingSnapshot(candidate.bindingAtCreation)
  ) {
    return null;
  }
  if (
    candidate.shareVisibilityAtCreation !== "member" &&
    candidate.shareVisibilityAtCreation !== "bound_agent"
  ) {
    return null;
  }
  if (candidate.actorType === "agent_session") {
    if (!isNonEmptyString(candidate.sessionId)) return null;
    if (
      candidate.executionContext !== undefined &&
      candidate.executionContext !== null
    ) {
      return null;
    }
  } else if (!isValidExecutionRunContext(candidate.executionContext)) {
    return null;
  }
  return {
    version: AGENT_ACTOR_VERSION,
    actorType: candidate.actorType,
    agentPrincipalId: candidate.agentPrincipalId,
    hostId: candidate.hostId,
    sessionId: isNonEmptyString(candidate.sessionId)
      ? candidate.sessionId
      : undefined,
    sessionTitle:
      typeof candidate.sessionTitle === "string"
        ? candidate.sessionTitle
        : undefined,
    executionContext: (candidate.executionContext ?? null) as
      | AgentActorExecutionRunContext
      | null,
    bindingAtCreation: (candidate.bindingAtCreation ?? null) as
      | AgentActorBindingSnapshot
      | null,
    shareVisibilityAtCreation: candidate.shareVisibilityAtCreation,
  };
}

/**
 * Strip the reserved actor namespace from client-controlled eventData.
 * Applied by every public writer regardless of activity type, so a caller
 * can never forge attribution. Mutates nothing — returns a cleaned copy.
 */
export function stripReservedAgentActor(
  eventData: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined {
  if (!eventData) return eventData;
  if (!(AGENT_ACTOR_EVENT_KEY in eventData)) return eventData;
  const cleaned = { ...eventData };
  delete cleaned[AGENT_ACTOR_EVENT_KEY];
  return cleaned;
}

type PublicSchema = typeof schema.activityTable.$inferSelect;

/**
 * Typed actor projection for workspace readers (activity GET, comment
 * lists, create responses, context tool). Rebuilt from the row; raw
 * eventData is never passed through. `sourceCard` is included only when the
 * caller passed a checker proving read access to the snapshot root card
 * (task-read permission + API-key workspace restrictions).
 */
export function projectAgentActorForWorkspaceReader(
  activity: PublicSchema,
  options: { canReadSourceCard: boolean },
): {
  actorType: "agent_session" | "execution_run";
  sessionId?: string;
  sessionTitle?: string;
  hostId?: string;
  executionContext?: AgentActorExecutionRunContext;
  bindingAtCreation?: AgentActorBindingSnapshot;
} | null {
  const actor = parseTrustedAgentActor(activity);
  if (!actor) return null;
  const projected: {
    actorType: "agent_session" | "execution_run";
    sessionId?: string;
    sessionTitle?: string;
    hostId?: string;
    executionContext?: AgentActorExecutionRunContext;
    bindingAtCreation?: AgentActorBindingSnapshot;
  } = { actorType: actor.actorType, hostId: actor.hostId };
  if (actor.actorType === "agent_session") {
    projected.sessionId = actor.sessionId;
    projected.sessionTitle = actor.sessionTitle ?? "";
  } else {
    projected.executionContext = actor.executionContext ?? undefined;
  }
  if (
    options.canReadSourceCard &&
    actor.bindingAtCreation
  ) {
    projected.bindingAtCreation = actor.bindingAtCreation;
  }
  return projected;
}

/**
 * Reduced-share filter predicate: server-derived classification decides
 * inclusion. bound_agent rows (bound root/subtask and cross-card comments
 * by a bound session) are excluded; member rows keep the legacy account-
 * authored visibility. A sentinel row with a missing/malformed actor is
 * excluded fail-closed. Legacy rows without the sentinel are untouched.
 */
export function reducedShareExcludesAgentComment(
  activity: Pick<ActivityLikeRow, "externalSource" | "eventData">,
): boolean {
  if (activity.externalSource !== AGENT_SESSION_SOURCE) return false;
  const actor = parseTrustedAgentActor(activity);
  if (!actor) return true;
  return actor.shareVisibilityAtCreation === "bound_agent";
}

// Delivery sendability per §4.4: agent-session rows are sendable only for a
// valid agent_session actor; execution_run markers are never sendable;
// malformed sentinel payloads fail closed.
export function isAgentSessionCommentSendable(
  activity: Pick<ActivityLikeRow, "externalSource" | "eventData">,
): "not_agent" | "agent_session" | "execution_run" | "malformed" {
  if (activity.externalSource !== AGENT_SESSION_SOURCE) return "not_agent";
  const actor = parseTrustedAgentActor(activity);
  if (!actor) return "malformed";
  return actor.actorType === "agent_session" ? "agent_session" : "execution_run";
}
