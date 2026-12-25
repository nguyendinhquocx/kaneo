import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  ReviewTaskRunRequest,
  ReviewTaskRunResponse,
} from "./review-task-run";

type Server = ReturnType<typeof createServer>;
const servers: Server[] = [];

async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected a TCP server address");
  }
  return `http://127.0.0.1:${(address as AddressInfo).port}`;
}

async function loadReviewFetcher(baseUrl: string) {
  vi.stubEnv("VITE_API_URL", baseUrl);
  vi.resetModules();
  return (await import("./review-task-run")).default;
}

async function closeServer(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.resetModules();
  await Promise.all(servers.splice(0).map(closeServer));
});

function reviewRequest(
  idempotencyKey = "review-attempt-1",
): ReviewTaskRunRequest {
  return {
    taskId: "task-1",
    runId: "run-1",
    idempotencyKey,
    json: {
      decision: "reject",
      action: "none",
      reason: "Please update the tests.",
      reviewHeadSha: "b".repeat(40),
    },
  };
}

function validReviewResponse(): ReviewTaskRunResponse {
  return {
    id: "run-1",
    taskId: "task-1",
    scheduleId: null,
    manifestId: "manifest-1",
    manifestVersion: 1,
    protocolVersion: 1,
    repositoryOwner: "owner",
    repositoryName: "repo",
    baseBranch: "main",
    state: "rejected",
    role: "implement",
    agentPrincipalId: "agent-1",
    hostId: "pi-laptop",
    branchName: "pi-laptop/task-1-run-1-worker",
    scope: ["apps/web/src"],
    baseSha: "a".repeat(40),
    commitSha: "b".repeat(40),
    prNumber: null,
    prUrl: null,
    prState: null,
    evidence: {},
    blocker: null,
    nextAction: null,
    runRevision: 2,
    taskRevisionAtClaim: 1,
    scheduleRevision: null,
    parentRunId: null,
    logicalSessionId: null,
    retryAt: null,
    modelFailed: null,
    failureKind: null,
    attempt: 1,
    maxAttempts: 3,
    lastCheckpointSha: null,
    lastCommitSha: "b".repeat(40),
    finalizationReceipt: {},
    manualRecoveryRequired: false,
    leaseEpoch: 1,
    leaseActive: false,
    leaseExpiresAt: "2026-09-07T12:00:00.000Z",
    lastHeartbeatAt: "2026-09-07T11:00:00.000Z",
    createdAt: "2026-09-07T10:00:00.000Z",
    updatedAt: "2026-09-07T12:00:00.000Z",
  };
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

describe("reviewTaskRun response contract", () => {
  it("accepts the exact serialized run wire with ISO timestamps and retryAt null", async () => {
    const baseUrl = await startServer((_request, response) =>
      sendJson(response, 200, validReviewResponse()),
    );
    const review = await loadReviewFetcher(baseUrl);

    await expect(review(reviewRequest())).resolves.toEqual(validReviewResponse());
  });

  it("classifies an exact projection 409 separately from business 4xx", async () => {
    let responseCount = 0;
    const baseUrl = await startServer((_request, response) => {
      responseCount += 1;
      if (responseCount === 1) {
        sendJson(response, 409, {
          code: "projection_backlog",
          message: "Projection work remains.",
          snapshot: { eligible: 1, terminalFailed: 0 },
        });
        return;
      }
      response.writeHead(409, { "Content-Type": "text/plain" });
      response.end("ordinary conflict");
    });
    const review = await loadReviewFetcher(baseUrl);

    await expect(review(reviewRequest())).rejects.toMatchObject({
      kind: "projection",
      code: "projection_backlog",
      status: 409,
    });
    await expect(review(reviewRequest())).rejects.toMatchObject({
      kind: "business",
      status: 409,
      message: "ordinary conflict",
    });
  });

  it("treats a valid projection response as recovery, but wrong snapshot schema as ambiguous", async () => {
    let responseCount = 0;
    const baseUrl = await startServer((_request, response) => {
      responseCount += 1;
      sendJson(
        response,
        409,
        responseCount === 1
          ? {
              code: "projection_terminal_failed",
              message: "Terminal projection rows remain.",
              snapshot: { eligible: null, terminalFailed: 1 },
            }
          : {
              code: "projection_terminal_failed",
              message: "Malformed projection snapshot.",
              snapshot: { eligible: "1", terminalFailed: 1, claimed: 0 },
            },
      );
    });
    const review = await loadReviewFetcher(baseUrl);

    await expect(review(reviewRequest())).rejects.toMatchObject({
      kind: "projection",
      code: "projection_terminal_failed",
      snapshot: { eligible: null, terminalFailed: 1 },
    });
    await expect(review(reviewRequest())).rejects.toMatchObject({
      kind: "ambiguous",
      status: 409,
    });
  });

  it("treats malformed success JSON and unexpected success statuses as ambiguous", async () => {
    let responseCount = 0;
    const baseUrl = await startServer((_request, response) => {
      responseCount += 1;
      if (responseCount === 1) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end("not json");
        return;
      }
      response.writeHead(204).end();
    });
    const review = await loadReviewFetcher(baseUrl);

    await expect(review(reviewRequest())).rejects.toMatchObject({
      kind: "ambiguous",
      status: 200,
    });
    await expect(review(reviewRequest())).rejects.toMatchObject({
      kind: "ambiguous",
      status: 204,
    });
  });

  it("replays a lost response with the same Idempotency-Key and byte-identical body", async () => {
    const headers: string[] = [];
    const bodies: string[] = [];
    let requestCount = 0;
    const baseUrl = await startServer((request, response) => {
      requestCount += 1;
      headers.push(String(request.headers["idempotency-key"]));
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => (body += chunk));
      request.on("end", () => {
        bodies.push(body);
        if (requestCount === 1) {
          response.destroy();
          return;
        }
        sendJson(response, 200, validReviewResponse());
      });
    });
    const review = await loadReviewFetcher(baseUrl);
    const request = reviewRequest("stable-attempt-key");

    await expect(review(request)).rejects.toMatchObject({
      kind: "ambiguous",
      status: null,
    });
    await expect(review(request)).resolves.toEqual(validReviewResponse());
    expect(requestCount).toBe(2);
    expect(headers).toEqual(["stable-attempt-key", "stable-attempt-key"]);
    expect(bodies[0]).toBe(bodies[1]);
  });

  it("does not follow a real redirect and classifies the failed fetch as ambiguous", async () => {
    let redirectTargetHit = false;
    const baseUrl = await startServer((request, response) => {
      if (request.url?.endsWith("/redirect-target")) {
        redirectTargetHit = true;
        response.writeHead(200).end("followed");
        return;
      }
      response.writeHead(302, { Location: "/api/redirect-target" }).end();
    });
    const review = await loadReviewFetcher(baseUrl);

    await expect(review(reviewRequest())).rejects.toMatchObject({
      kind: "ambiguous",
      status: null,
    });
    expect(redirectTargetHit).toBe(false);
  });
});
