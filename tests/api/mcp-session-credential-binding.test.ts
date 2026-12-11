import { describe, expect, it, vi } from "vitest";

// SPEC-2026-12-06 T3: /api/mcp binds a transport session to the credential
// fingerprint seen at initialize. Reusing the mcp-session-id with a
// different API key (even of the same user, different scopes), or after
// revocation, must fail before any tool executes.

const mocks = vi.hoisted(() => ({
  verifyApiKey: vi.fn(async (token: string) => {
    if (token === "key-a") {
      return { valid: true, key: { id: "key-a-id", userId: "user-1" } };
    }
    if (token === "key-b") {
      return { valid: true, key: { id: "key-b-id", userId: "user-1" } };
    }
    return null;
  }),
}));

vi.mock("../../apps/api/src/auth", () => ({
  auth: { api: { getSession: vi.fn(async () => null) } },
}));
vi.mock("../../apps/api/src/utils/verify-api-key", () => ({
  verifyApiKey: mocks.verifyApiKey,
}));
vi.mock("../../apps/api/src/database", () => ({
  default: { insert: vi.fn(() => ({ values: vi.fn(async () => []) })) },
  schema: {},
}));
vi.mock("../../apps/api/src/mcp/tools", () => ({
  registerMcpTools: vi.fn(),
}));

import mcpRoutes from "../../apps/api/src/mcp";

function initializeRequest(token: string, sessionId?: string) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  return mcpRoutes.request("/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "binding-test", version: "1.0.0" },
      },
    }),
  });
}

async function openSession(token: string): Promise<string> {
  const response = await initializeRequest(token);
  expect(response.status).toBe(200);
  const sessionId = response.headers.get("mcp-session-id");
  expect(sessionId).toBeTruthy();
  return sessionId as string;
}

describe("MCP session credential binding", () => {
  it("rejects session reuse with a different API key of the same user", async () => {
    const sessionId = await openSession("key-a");
    const swapped = await initializeRequest("key-b", sessionId);
    expect(swapped.status).toBe(401);
  });

  it("accepts session reuse with the same credential", async () => {
    const sessionId = await openSession("key-a");
    const again = await mcpRoutes.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: "Bearer key-a",
        "mcp-session-id": sessionId,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
    });
    expect(again.status).not.toBe(401);
    expect(again.status).not.toBe(404);
  });

  it("rejects a revoked/unknown credential even with a valid session id", async () => {
    const sessionId = await openSession("key-a");
    const revoked = await initializeRequest("key-revoked", sessionId);
    expect(revoked.status).toBe(401);
  });
});
