import { client } from "@kaneo/libs";
import type { InferRequestType, InferResponseType } from "hono";

type ReconcilePhaseProjectionsRoute =
  (typeof client)["execution"]["task"][":taskId"]["phase-projections"]["reconcile"]["$post"];

export type ReconcilePhaseProjectionsRequest = {
  taskId: string;
  resetFailed: boolean;
  excludeReset: string[];
};

export type ReconcilePhaseProjectionsResponse = InferResponseType<
  ReconcilePhaseProjectionsRoute,
  200
>;

type ReconcileJson = InferRequestType<ReconcilePhaseProjectionsRoute>["json"];

export class ReconcilePhaseProjectionsError extends Error {
  constructor(
    readonly kind: "business" | "ambiguous",
    message: string,
    readonly status: number | null,
    readonly rawBody: string,
  ) {
    super(message);
    this.name = "ReconcilePhaseProjectionsError";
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

function isCounter(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isReconcileResponse(
  value: unknown,
): value is ReconcilePhaseProjectionsResponse {
  if (
    !isRecord(value) ||
    !hasExactKeys(value, [
      "displayPending",
      "eligible",
      "terminalFailed",
      "drifted",
      "applied",
      "claimed",
      "failed",
      "rows",
    ]) ||
    typeof value.displayPending !== "boolean" ||
    ![
      value.eligible,
      value.terminalFailed,
      value.drifted,
      value.applied,
      value.claimed,
      value.failed,
    ].every(isCounter) ||
    !Array.isArray(value.rows)
  ) {
    return false;
  }
  return value.rows.every(
    (row) =>
      isRecord(row) &&
      hasExactKeys(row, ["identity", "state", "attempts", "resetOccurred"]) &&
      typeof row.identity === "string" &&
      row.identity.length > 0 &&
      typeof row.state === "string" &&
      isCounter(row.attempts) &&
      typeof row.resetOccurred === "boolean",
  );
}

function parseJson(rawBody: string): unknown {
  try {
    return JSON.parse(rawBody) as unknown;
  } catch {
    return undefined;
  }
}

function serverMessage(body: unknown, rawBody: string, status: number): string {
  if (isRecord(body)) {
    if (typeof body.message === "string" && body.message.trim()) {
      return body.message;
    }
    if (typeof body.error === "string" && body.error.trim()) {
      return body.error;
    }
  }
  return rawBody.trim() || `Projection reconcile failed with HTTP ${status}.`;
}

async function reconcilePhaseProjections({
  taskId,
  resetFailed,
  excludeReset,
}: ReconcilePhaseProjectionsRequest): Promise<ReconcilePhaseProjectionsResponse> {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(), 30_000);
  try {
    let response: Response;
    try {
      const json: ReconcileJson = { resetFailed, excludeReset };
      response = await client.execution.task[":taskId"][
        "phase-projections"
      ].reconcile.$post(
        { param: { taskId }, json },
        { init: { redirect: "error", signal: controller.signal } },
      );
    } catch {
      throw new ReconcilePhaseProjectionsError(
        "ambiguous",
        "Projection reconciliation response was not received.",
        null,
        "",
      );
    }

    let rawBody: string;
    try {
      // The deadline deliberately includes body consumption and JSON parsing.
      rawBody = await response.text();
    } catch {
      throw new ReconcilePhaseProjectionsError(
        "ambiguous",
        "Projection reconciliation response body could not be read.",
        response.status,
        "",
      );
    }

    if (response.status >= 400 && response.status < 500) {
      const body = parseJson(rawBody);
      throw new ReconcilePhaseProjectionsError(
        "business",
        serverMessage(body, rawBody, response.status),
        response.status,
        rawBody,
      );
    }
    if (response.status !== 200) {
      throw new ReconcilePhaseProjectionsError(
        "ambiguous",
        `Projection reconciliation response was ambiguous (HTTP ${response.status}).`,
        response.status,
        rawBody,
      );
    }

    const body = parseJson(rawBody);
    if (!isReconcileResponse(body)) {
      throw new ReconcilePhaseProjectionsError(
        "ambiguous",
        "Projection reconciliation response did not match the expected wire schema.",
        response.status,
        rawBody,
      );
    }
    return body;
  } finally {
    clearTimeout(deadline);
  }
}

export default reconcilePhaseProjections;
