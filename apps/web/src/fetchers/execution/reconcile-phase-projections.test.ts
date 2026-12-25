import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReconcilePhaseProjectionsRequest } from "./reconcile-phase-projections";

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

async function loadReconcileFetcher(baseUrl: string) {
  vi.stubEnv("VITE_API_URL", baseUrl);
  vi.resetModules();
  return (await import("./reconcile-phase-projections")).default;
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

function validReconcileResponse() {
  return {
    displayPending: false,
    eligible: 0,
    terminalFailed: 0,
    drifted: 0,
    applied: 1,
    claimed: 1,
    failed: 0,
    rows: [
      {
        identity: "projection-1",
        state: "applied",
        attempts: 1,
        resetOccurred: false,
      },
    ],
  };
}

function sendJson(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
}

function request(): ReconcilePhaseProjectionsRequest {
  return {
    taskId: "task-1",
    resetFailed: true,
    excludeReset: ["projection-old"],
  };
}

describe("reconcilePhaseProjections response contract", () => {
  it("sends reset/exclusion policy and validates the exact eight-field response", async () => {
    let requestBody = "";
    const baseUrl = await startServer((incoming, response) => {
      incoming.setEncoding("utf8");
      incoming.on("data", (chunk: string) => (requestBody += chunk));
      incoming.on("end", () => sendJson(response, 200, validReconcileResponse()));
    });
    const reconcile = await loadReconcileFetcher(baseUrl);

    await expect(reconcile(request())).resolves.toEqual(validReconcileResponse());
    expect(JSON.parse(requestBody)).toEqual({
      resetFailed: true,
      excludeReset: ["projection-old"],
    });
  });

  it("treats a plain-text 4xx as a business stop", async () => {
    const baseUrl = await startServer((_request, response) => {
      response.writeHead(409, { "Content-Type": "text/plain" });
      response.end("child left the phase mapping");
    });
    const reconcile = await loadReconcileFetcher(baseUrl);

    await expect(reconcile(request())).rejects.toMatchObject({
      kind: "business",
      status: 409,
      message: "child left the phase mapping",
    });
  });

  it("treats malformed 200 and 204 as ambiguous outcomes", async () => {
    let responseCount = 0;
    const baseUrl = await startServer((_request, response) => {
      responseCount += 1;
      if (responseCount === 1) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ ...validReconcileResponse(), rows: [{}] }));
        return;
      }
      response.writeHead(204).end();
    });
    const reconcile = await loadReconcileFetcher(baseUrl);

    await expect(reconcile(request())).rejects.toMatchObject({
      kind: "ambiguous",
      status: 200,
    });
    await expect(reconcile(request())).rejects.toMatchObject({
      kind: "ambiguous",
      status: 204,
    });
  });
});
