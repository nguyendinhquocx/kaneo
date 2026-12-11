import { beforeEach, describe, expect, it, vi } from "vitest";

// SPEC-2026-12-06 T2: /api/mcp binds the transport to the full auth tuple
// (user, Pi session, auth mode, credential fingerprint, grant/generation).
// Delegated capability reuse across any tuple change fails before tools run.

const mocks = vi.hoisted(() => ({
  verifyApiKey: vi.fn(async (token: string) => {
    if (token === "key-a") {
      return { valid: true, key: { id: "key-a-id", userId: "user-1" } };
    }
    return null;
  }),
  registerMcpTools: vi.fn(),
}));

vi.mock("../../apps/api/src/auth", () => ({
  auth: { api: { getSession: vi.fn(async () => null) } },
}));
vi.mock("../../apps/api/src/utils/verify-api-key", () => ({
  verifyApiKey: mocks.verifyApiKey,
}));
vi.mock("../../apps/api/src/database", () => ({
  default: {},
  schema: {},
}));
vi.mock("../../apps/api/src/mcp/tools", () => ({
  registerMcpTools: mocks.registerMcpTools,
}));
vi.mock("../../apps/api/src/agent-session/delegation-auth", () => ({
  isDelegatedToken: (token: string | null | undefined) =>
    Boolean(token && token.startsWith("kaneo_del_")),
  resolveDelegatedCapability: vi.fn(
    async (rawToken: string, piSessionId: string | null) => {
      if (rawToken !== "kaneo_del_good" || piSessionId !== "pi-session-1") {
        throw new Error("stale_delegation");
      }
      return {
        userId: "user-1",
        agentPrincipalId: "principal-1",
        sessionId: "pi-session-1",
        grantId: "grant-1",
        generation: 1,
        parentBindingId: "binding-1",
        parentBindingGeneration: 1,
        parentTaskId: "parent-1",
        rootTaskId: "root-1",
        projectId: "project-1",
        vaultDocIds: [],
        vaultWriteDocIds: [],
        vaultCreateProjectId: null,
        credentialFingerprint: "delegated:grant-1:abc123",
      };
    },
  ),
}));

import mcpRoutes from "../../apps/api/src/mcp";

function request(
  token: string,
  options: { sessionId?: string; piSessionId?: string; initialize?: boolean } = {},
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${token}`,
  };
  if (options.sessionId) headers["mcp-session-id"] = options.sessionId;
  if (options.piSessionId) headers["X-Kaneo-Pi-Session-Id"] = options.piSessionId;
  return mcpRoutes.request("/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify(
      options.initialize === false
        ? { jsonrpc: "2.0", method: "notifications/initialized" }
        : {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-03-26",
              capabilities: {},
              clientInfo: { name: "delegated-auth-test", version: "1.0.0" },
            },
          },
    ),
  });
}

async function openDelegatedSession(): Promise<string> {
  const response = await request("kaneo_del_good", {
    piSessionId: "pi-session-1",
  });
  expect(response.status).toBe(200);
  const sessionId = response.headers.get("mcp-session-id");
  expect(sessionId).toBeTruthy();
  return sessionId as string;
}

describe("delegated MCP capability binding", () => {
  beforeEach(() => {
    mocks.registerMcpTools.mockClear();
  });

  it("registers tools with delegated auth mode and Pi session identity", async () => {
    await openDelegatedSession();
    expect(mocks.registerMcpTools).toHaveBeenCalledWith(
      expect.anything(),
      expect.any(String),
      "kaneo_del_good",
      "delegated",
      { piSessionId: "pi-session-1" },
    );
  });

  it("rejects delegated initialize without the Pi session header", async () => {
    const response = await request("kaneo_del_good");
    expect(response.status).toBe(401);
  });

  it("rejects session reuse with the owner API key", async () => {
    const sessionId = await openDelegatedSession();
    const swapped = await request("key-a", { sessionId });
    expect(swapped.status).toBe(401);
  });

  it("rejects session reuse with a different Pi session", async () => {
    const sessionId = await openDelegatedSession();
    const swapped = await request("kaneo_del_good", {
      sessionId,
      piSessionId: "pi-session-2",
    });
    // resolveDelegatedCapability rejects the tuple mismatch (mock throws).
    expect(swapped.status).toBe(401);
  });

  it("accepts same-tuple reuse", async () => {
    const sessionId = await openDelegatedSession();
    const again = await request("kaneo_del_good", {
      sessionId,
      piSessionId: "pi-session-1",
      initialize: false,
    });
    expect(again.status).not.toBe(401);
  });
});
