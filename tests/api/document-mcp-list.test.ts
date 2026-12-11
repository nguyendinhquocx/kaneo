import { describe, expect, it, vi } from "vitest";
import { registerMcpTools } from "../../apps/api/src/mcp/tools";

// UAT regression (2026-12-11): list_documents called `/api/document/?...`
// (trailing slash) which Hono 404s — the document router's GET "/" mounts
// at /api/document. The MCP handler must request the no-slash path.

type ToolHandler = (args: Record<string, unknown>) => Promise<unknown>;

function captureListDocumentsHandler(fetchImpl: typeof fetch) {
  const handlers = new Map<string, ToolHandler>();
  const fakeServer = {
    registerTool: (name: string, _schema: unknown, handler: ToolHandler) => {
      handlers.set(name, handler);
    },
  };
  vi.stubGlobal("fetch", fetchImpl);
  registerMcpTools(fakeServer as never, "http://internal.test", "token", "x-api-key");
  const handler = handlers.get("list_documents");
  if (!handler) throw new Error("list_documents handler not registered");
  return handler;
}

describe("MCP list_documents internal REST path", () => {
  it("requests /api/document without trailing slash and returns metadata rows", async () => {
    const seenUrls: string[] = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request) => {
      seenUrls.push(String(input));
      return new Response(
        JSON.stringify([
          {
            id: "doc-1",
            projectId: "project-1",
            title: "Vault doc",
            revision: 1,
            archivedAt: null,
            createdAt: "2026-12-11T00:00:00.000Z",
            updatedAt: "2026-12-11T00:00:00.000Z",
            content: "must-not-leak",
          },
        ]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as unknown as typeof fetch;

    const handler = captureListDocumentsHandler(fetchImpl);
    const result = (await handler({ projectId: "project-1" })) as {
      content: Array<{ type: string; text: string }>;
    };

    expect(seenUrls).toEqual([
      "http://internal.test/api/document?projectId=project-1",
    ]);
    const payload = JSON.parse(result.content[0].text) as {
      items: Array<Record<string, unknown>>;
    };
    expect(payload.items).toHaveLength(1);
    expect(payload.items[0].id).toBe("doc-1");
    expect(payload.items[0]).not.toHaveProperty("content");
    vi.unstubAllGlobals();
  });
});
