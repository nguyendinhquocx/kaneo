import { describe, expect, it, vi } from "vitest";
import { registerMcpTools } from "../../apps/api/src/mcp/tools";

// UAT regression (2026-12-11): whoami returned the raw BetterAuth session
// token into model-visible tool results. Credential-shaped fields must be
// stripped before the payload leaves the MCP adapter.

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;

describe("MCP whoami credential redaction", () => {
  it("strips token-shaped fields recursively", async () => {
    const handlers = new Map<string, ToolHandler>();
    const fakeServer = {
      registerTool: (name: string, _schema: unknown, handler: ToolHandler) => {
        handlers.set(name, handler);
      },
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            session: {
              id: "sess-1",
              token: "raw-session-token",
              accessToken: "raw-access-token",
              secret: "raw-secret",
              userId: "user-1",
              expiresAt: "2026-12-12T00:00:00.000Z",
            },
            user: {
              id: "user-1",
              email: "owner@example.com",
              name: "Owner",
              password: "raw-password",
              apiKey: "raw-api-key",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
      ) as unknown as typeof fetch,
    );
    registerMcpTools(fakeServer as never, "http://internal.test", "token", "x-api-key");
    const handler = handlers.get("whoami");
    if (!handler) throw new Error("whoami handler not registered");

    const result = (await handler({})) as {
      content: Array<{ type: string; text: string }>;
    };
    const text = result.content[0].text;
    expect(text).not.toContain("raw-session-token");
    expect(text).not.toContain("raw-access-token");
    expect(text).not.toContain("raw-secret");
    expect(text).not.toContain("raw-password");
    expect(text).not.toContain("raw-api-key");
    const payload = JSON.parse(text) as {
      session: Record<string, unknown>;
      user: Record<string, unknown>;
    };
    expect(payload.session.id).toBe("sess-1");
    expect(payload.session.userId).toBe("user-1");
    expect(payload.session).not.toHaveProperty("token");
    expect(payload.session).not.toHaveProperty("accessToken");
    expect(payload.user.email).toBe("owner@example.com");
    vi.unstubAllGlobals();
  });
});
