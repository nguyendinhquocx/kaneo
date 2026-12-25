import { client } from "@kaneo/libs";
import type { InferRequestType, InferResponseType } from "hono";

type ReviewTaskRunRoute =
  (typeof client)["execution"]["task"][":taskId"]["runs"][":runId"]["review"]["$post"];

export type ReviewTaskRunRequest = {
  taskId: string;
  runId: string;
  idempotencyKey: string;
  json: InferRequestType<ReviewTaskRunRoute>["json"];
};

export type ReviewTaskRunResponse = InferResponseType<ReviewTaskRunRoute, 200>;
export type ProjectionRecoveryCode =
  | "projection_backlog"
  | "projection_terminal_failed"
  | "projection_drift";
export type ReviewTaskRunFailureKind = "projection" | "business" | "ambiguous";
export type ProjectionRecoverySnapshot = {
  eligible: number | null;
  terminalFailed: number | null;
};

const PROJECTION_CODES = new Set<ProjectionRecoveryCode>([
  "projection_backlog",
  "projection_terminal_failed",
  "projection_drift",
]);

const REVIEW_RESPONSE_KEYS = [
  "id",
  "taskId",
  "scheduleId",
  "manifestId",
  "manifestVersion",
  "protocolVersion",
  "repositoryOwner",
  "repositoryName",
  "baseBranch",
  "state",
  "role",
  "agentPrincipalId",
  "hostId",
  "branchName",
  "scope",
  "baseSha",
  "commitSha",
  "prNumber",
  "prUrl",
  "prState",
  "evidence",
  "blocker",
  "nextAction",
  "runRevision",
  "taskRevisionAtClaim",
  "scheduleRevision",
  "parentRunId",
  "logicalSessionId",
  "retryAt",
  "modelFailed",
  "failureKind",
  "attempt",
  "maxAttempts",
  "lastCheckpointSha",
  "lastCommitSha",
  "finalizationReceipt",
  "manualRecoveryRequired",
  "leaseEpoch",
  "leaseActive",
  "leaseExpiresAt",
  "lastHeartbeatAt",
  "createdAt",
  "updatedAt",
] as const;

export class ReviewTaskRunError extends Error {
  constructor(
    readonly kind: ReviewTaskRunFailureKind,
    message: string,
    readonly status: number | null,
    readonly rawBody: string,
    readonly code?: string,
    readonly snapshot?: ProjectionRecoverySnapshot,
  ) {
    super(message);
    this.name = "ReviewTaskRunError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const actual = Object.keys(value);
  return (
    actual.length === expected.length &&
    expected.every((key) => Object.hasOwn(value, key))
  );
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isIsoUtc(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isReviewResponse(value: unknown): value is ReviewTaskRunResponse {
  if (!isRecord(value) || !hasExactKeys(value, REVIEW_RESPONSE_KEYS)) {
    return false;
  }
  const stringKeys = [
    "id",
    "taskId",
    "repositoryOwner",
    "repositoryName",
    "baseBranch",
    "state",
    "role",
    "hostId",
    "branchName",
  ] as const;
  if (!stringKeys.every((key) => typeof value[key] === "string")) {
    return false;
  }
  const nullableStringKeys = [
    "scheduleId",
    "manifestId",
    "agentPrincipalId",
    "baseSha",
    "commitSha",
    "prUrl",
    "prState",
    "blocker",
    "nextAction",
    "parentRunId",
    "logicalSessionId",
    "retryAt",
    "modelFailed",
    "failureKind",
    "lastCheckpointSha",
    "lastCommitSha",
  ] as const;
  if (!nullableStringKeys.every((key) => isStringOrNull(value[key]))) {
    return false;
  }
  const numberKeys = [
    "manifestVersion",
    "protocolVersion",
    "runRevision",
    "taskRevisionAtClaim",
    "scheduleRevision",
    "attempt",
    "maxAttempts",
    "leaseEpoch",
  ] as const;
  if (
    !numberKeys.every(
      (key) => key === "scheduleRevision" || isNumber(value[key]),
    )
  ) {
    return false;
  }
  if (
    (value.scheduleRevision !== null && !isNumber(value.scheduleRevision)) ||
    (value.prNumber !== null && !isNumber(value.prNumber))
  ) {
    return false;
  }
  if (
    !Array.isArray(value.scope) ||
    !value.scope.every((item) => typeof item === "string") ||
    !isRecord(value.evidence) ||
    !isRecord(value.finalizationReceipt) ||
    typeof value.manualRecoveryRequired !== "boolean" ||
    typeof value.leaseActive !== "boolean" ||
    !isIsoUtc(value.leaseExpiresAt) ||
    !isIsoUtc(value.lastHeartbeatAt) ||
    !isIsoUtc(value.createdAt) ||
    !isIsoUtc(value.updatedAt) ||
    (value.retryAt !== null && !isIsoUtc(value.retryAt))
  ) {
    return false;
  }
  return true;
}

function parseJson(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody) as unknown;
  } catch {
    return undefined;
  }
}

function errorMessage(
  value: unknown,
  rawBody: string,
  fallback: string,
): string {
  if (isRecord(value)) {
    if (typeof value.message === "string" && value.message.trim()) {
      return value.message;
    }
    if (typeof value.error === "string" && value.error.trim()) {
      return value.error;
    }
  }
  return rawBody.trim() || fallback;
}

function isProjectionSnapshot(
  value: unknown,
): value is ProjectionRecoverySnapshot {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, ["eligible", "terminalFailed"])
  ) {
    return false;
  }
  return [value.eligible, value.terminalFailed].every(
    (counter) =>
      counter === null ||
      (typeof counter === "number" &&
        Number.isInteger(counter) &&
        counter >= 0),
  );
}

function ambiguous(
  message: string,
  status: number | null,
  rawBody = "",
): never {
  throw new ReviewTaskRunError("ambiguous", message, status, rawBody);
}

async function reviewTaskRun({
  taskId,
  runId,
  idempotencyKey,
  json,
}: ReviewTaskRunRequest): Promise<ReviewTaskRunResponse> {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 30_000);
  try {
    let response: Response;
    try {
      response = await client.execution.task[":taskId"].runs[
        ":runId"
      ].review.$post(
        {
          param: { taskId, runId },
          json,
        },
        {
          headers: { "Idempotency-Key": idempotencyKey },
          init: { redirect: "error", signal: controller.signal },
        },
      );
    } catch {
      ambiguous(
        "Review response was not received; the same review attempt can be replayed safely.",
        null,
      );
    }

    let rawBody: string;
    try {
      // Keep the deadline active until the body is fully consumed and parsed.
      rawBody = await response.text();
    } catch {
      ambiguous(
        "Review response body could not be read; the same review attempt can be replayed safely.",
        response.status,
      );
    }

    if (response.status === 200) {
      const body = parseJson(rawBody);
      if (isReviewResponse(body)) return body;
      ambiguous(
        "Review response did not match the expected wire schema.",
        200,
        rawBody,
      );
    }

    if (response.status === 409) {
      const body = parseJson(rawBody);
      const code = isRecord(body) ? body.code : undefined;
      if (
        typeof code === "string" &&
        PROJECTION_CODES.has(code as ProjectionRecoveryCode)
      ) {
        if (
          isRecord(body) &&
          hasExactKeys(body, ["code", "message", "snapshot"]) &&
          typeof body.message === "string" &&
          isProjectionSnapshot(body.snapshot)
        ) {
          throw new ReviewTaskRunError(
            "projection",
            body.message,
            response.status,
            rawBody,
            code,
            body.snapshot,
          );
        }
        ambiguous(
          "Projection recovery response did not match the expected wire schema.",
          response.status,
          rawBody,
        );
      }
    }

    if (response.status >= 400 && response.status < 500) {
      const body = parseJson(rawBody);
      throw new ReviewTaskRunError(
        "business",
        errorMessage(
          body,
          rawBody,
          `Review failed with HTTP ${response.status}.`,
        ),
        response.status,
        rawBody,
        isRecord(body) && typeof body.code === "string" ? body.code : undefined,
      );
    }

    ambiguous(
      `Review response was ambiguous (HTTP ${response.status}). Replay the same review attempt.`,
      response.status,
      rawBody,
    );
  } finally {
    clearTimeout(deadline);
  }
}

export default reviewTaskRun;
