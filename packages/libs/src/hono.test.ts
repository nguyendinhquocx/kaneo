import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

type Server = ReturnType<typeof createServer>;
const servers: Server[] = [];

async function startServer(
  handler: (request: IncomingMessage, response: ServerResponse) => void,
): Promise<{ server: Server; baseUrl: string }> {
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
  return {
    server,
    baseUrl: `http://127.0.0.1:${(address as AddressInfo).port}`,
  };
}

async function loadClient(baseUrl: string) {
  vi.stubEnv("VITE_API_URL", baseUrl);
  vi.resetModules();
  return import("./hono");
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

describe("Hono client fetch wrapper", () => {
  it("preserves Idempotency-Key and adds default headers through the real client", async () => {
    let receivedKey: string | undefined;
    let receivedContentType: string | undefined;
    let receivedWindowId: string | undefined;
    const { baseUrl } = await startServer((request, response) => {
      receivedKey = request.headers["idempotency-key"] as string | undefined;
      receivedContentType = request.headers["content-type"];
      receivedWindowId = request.headers["x-kaneo-window-id"];
      response.writeHead(200, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    const { client } = await loadClient(baseUrl);
    const response = await client.execution.task[":taskId"].runs[
      ":runId"
    ].review.$post(
      {
        param: { taskId: "task-1", runId: "run-1" },
        json: {} as never,
      },
      {
        headers: { "Idempotency-Key": "review-attempt-1" },
        init: { redirect: "error" },
      },
    );

    expect(response.status).toBe(200);
    expect(receivedKey).toBe("review-attempt-1");
    expect(receivedContentType).toContain("application/json");
    expect(receivedWindowId).toBeTruthy();
  });

  it("does not follow an actual 302 when redirect is error", async () => {
    let redirectTargetHit = false;
    const { baseUrl } = await startServer((request, response) => {
      if (request.url?.endsWith("/redirect-target")) {
        redirectTargetHit = true;
        response.writeHead(200).end("followed");
        return;
      }
      response.writeHead(302, { Location: "/api/redirect-target" }).end();
    });
    const { client } = await loadClient(baseUrl);

    await expect(
      client.execution.task[":taskId"].runs[":runId"].review.$post(
        {
          param: { taskId: "task-1", runId: "run-1" },
          json: {} as never,
        },
        { init: { redirect: "error" } },
      ),
    ).rejects.toThrow();
    expect(redirectTargetHit).toBe(false);
  });

  it("aborts response body consumption through the wrapper", async () => {
    const { baseUrl } = await startServer((_request, response) => {
      response.writeHead(200, { "Content-Type": "application/json" });
      response.write('{"partial":');
    });
    const { client } = await loadClient(baseUrl);
    const controller = new AbortController();
    const response = await client.execution.task[":taskId"].runs[
      ":runId"
    ].review.$post(
      {
        param: { taskId: "task-1", runId: "run-1" },
        json: {} as never,
      },
      { init: { signal: controller.signal, redirect: "error" } },
    );

    const abortTimer = setTimeout(() => controller.abort(), 100);
    try {
      await expect(response.text()).rejects.toThrow();
    } finally {
      clearTimeout(abortTimer);
    }
  });
});
