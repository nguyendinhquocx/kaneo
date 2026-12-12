import { render } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  invalidateQueries: vi.fn(),
  removeQueries: vi.fn(),
  isMutating: vi.fn((_filters?: unknown) => 0),
  navigate: vi.fn(),
  location: { search: {} as Record<string, unknown> },
}));

const queryClientStub = {
  invalidateQueries: mocks.invalidateQueries,
  removeQueries: mocks.removeQueries,
  isMutating: mocks.isMutating,
};

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => queryClientStub,
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => mocks.navigate,
  useLocation: () => mocks.location,
}));

vi.mock("@/lib/auth-client", () => ({
  authClient: {
    useSession: () => ({ data: { user: { id: "user-1" } } }),
  },
}));

vi.mock("@kaneo/libs", () => ({
  windowId: "test-window-id",
}));

import { getWsUrl, useProjectWebSocket } from "./use-project-websocket";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  readonly url: string;
  readonly readyState = 1;
  onmessage: ((event: { data: string }) => void) | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send() {}

  close() {}
}

function WebSocketHarness() {
  useProjectWebSocket("project-1");
  return null;
}

describe("getWsUrl", () => {
  beforeEach(() => {
    vi.stubEnv("VITE_API_URL", "http://localhost:1337");
    vi.stubGlobal("WebSocket", FakeWebSocket);
    FakeWebSocket.instances = [];
    mocks.invalidateQueries.mockReset();
    mocks.removeQueries.mockReset();
    mocks.navigate.mockReset();
    mocks.location.search = {};
    mocks.isMutating.mockReset();
    mocks.isMutating.mockReturnValue(0);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("builds a ws:// URL from an http API base", () => {
    expect(getWsUrl("project-123")).toBe(
      "ws://localhost:1337/api/ws/project-123?windowId=test-window-id",
    );
  });

  it("builds a wss:// URL from an https API base", () => {
    vi.stubEnv("VITE_API_URL", "https://example.com");
    expect(getWsUrl("project-123")).toBe(
      "wss://example.com/api/ws/project-123?windowId=test-window-id",
    );
  });

  it("does not append /api when the base already ends with /api", () => {
    vi.stubEnv("VITE_API_URL", "https://example.com/api");
    expect(getWsUrl("p1")).toBe(
      "wss://example.com/api/ws/p1?windowId=test-window-id",
    );
  });

  it("trims trailing slashes from the API base", () => {
    vi.stubEnv("VITE_API_URL", "http://localhost:1337///");
    expect(getWsUrl("p1")).toBe(
      "ws://localhost:1337/api/ws/p1?windowId=test-window-id",
    );
  });

  it("URL-encodes the projectId", () => {
    expect(getWsUrl("a b/c?d")).toBe(
      "ws://localhost:1337/api/ws/a%20b%2Fc%3Fd?windowId=test-window-id",
    );
  });

  it("invalidates card, comment, and relation caches for project events", () => {
    const { unmount } = render(createElement(WebSocketHarness));
    const ws = FakeWebSocket.instances[0];

    ws.onmessage?.({
      data: JSON.stringify({
        type: "TASK_UPDATED",
        projectId: "project-1",
        taskId: "task-1",
      }),
    });
    ws.onmessage?.({
      data: JSON.stringify({
        type: "COMMENT_UPDATED",
        projectId: "project-1",
        taskId: "task-1",
      }),
    });
    ws.onmessage?.({
      data: JSON.stringify({
        type: "TASK_RELATION_UPDATED",
        projectId: "project-1",
        sourceTaskId: "task-1",
        targetTaskId: "task-2",
      }),
    });

    const queryKeys = mocks.invalidateQueries.mock.calls.map(
      ([input]) => input.queryKey,
    );
    expect(queryKeys).toContainEqual(["tasks", "project-1"]);
    expect(queryKeys).toContainEqual(["task", "task-1"]);
    expect(queryKeys).toContainEqual(["activities", "task-1"]);
    expect(queryKeys).toContainEqual(["comments", "task-1"]);
    expect(queryKeys).toContainEqual(["task-relations", "task-1"]);
    expect(queryKeys).toContainEqual(["task", "task-2"]);
    expect(queryKeys).toContainEqual(["task-relations", "task-2"]);

    unmount();
  });

  it("drops caches and navigates away when the open document is deleted", () => {
    mocks.location.search = { doc: "doc-1" };
    const { unmount } = render(createElement(WebSocketHarness));
    const ws = FakeWebSocket.instances[0];

    ws.onmessage?.({
      data: JSON.stringify({
        type: "DOCUMENT_DELETED",
        projectId: "project-1",
        documentId: "doc-1",
      }),
    });

    expect(mocks.removeQueries).toHaveBeenCalledWith({
      queryKey: ["document", "doc-1"],
    });
    expect(mocks.removeQueries).toHaveBeenCalledWith({
      queryKey: ["document-comments", "doc-1"],
    });
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["documents", "project-1"],
    });
    unmount();
  });

  it("reads the latest location after navigation for delete handling", () => {
    const { unmount, rerender } = render(createElement(WebSocketHarness));
    const ws = FakeWebSocket.instances[0];
    // Socket connected while on the list (no doc param); user then
    // navigates INTO the document — handler must see the NEW location
    // object (replace the whole object, as the router would).
    mocks.location = { search: { doc: "doc-9" } };
    rerender(createElement(WebSocketHarness));
    expect(FakeWebSocket.instances).toHaveLength(1);
    ws.onmessage?.({
      data: JSON.stringify({
        type: "DOCUMENT_DELETED",
        projectId: "project-1",
        documentId: "doc-9",
      }),
    });
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    const navArg = mocks.navigate.mock.calls[0]?.[0] as {
      replace?: boolean;
      search?: (prev: Record<string, unknown>) => Record<string, unknown>;
    };
    expect(navArg.replace).toBe(true);
    expect(navArg.search?.({ doc: "doc-9", other: 1 }).doc).toBeUndefined();
    expect(navArg.search?.({ doc: "doc-9", other: 1 }).other).toBe(1);
    unmount();
  });

  it("invalidates document caches on document update broadcasts", () => {
    const { unmount } = render(createElement(WebSocketHarness));
    const ws = FakeWebSocket.instances[0];

    ws.onmessage?.({
      data: JSON.stringify({
        type: "DOCUMENT_COMMENT_UPDATED",
        projectId: "project-1",
        documentId: "doc-2",
      }),
    });

    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["document-comments", "doc-2"],
    });
    expect(mocks.navigate).not.toHaveBeenCalled();
    unmount();
  });

  it("defers the project task-list refetch while a reorder batch is pending", () => {
    mocks.isMutating.mockReturnValue(1);
    const { unmount } = render(createElement(WebSocketHarness));
    const ws = FakeWebSocket.instances[0];

    ws.onmessage?.({
      data: JSON.stringify({
        type: "TASK_UPDATED",
        projectId: "project-1",
        taskId: "task-1",
      }),
    });

    expect(
      mocks.invalidateQueries.mock.calls.map(([input]) => input.queryKey),
    ).not.toContainEqual(["tasks", "project-1"]);
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["task", "task-1"],
    });
    const filters = mocks.isMutating.mock.calls[0]?.[0] as
      | { predicate: (mutation: unknown) => boolean }
      | undefined;
    const predicate = filters?.predicate;
    if (!predicate) throw new Error("Expected reorder mutation predicate");
    expect(
      predicate({
        options: { mutationKey: ["project-task-reorder"] },
        state: { variables: { projectId: "project-1" } },
      }),
    ).toBe(true);
    expect(
      predicate({
        options: { mutationKey: ["project-task-reorder"] },
        state: { variables: { projectId: "project-2" } },
      }),
    ).toBe(false);
    expect(
      predicate({
        options: { mutationKey: ["other-mutation"] },
        state: { variables: { projectId: "project-1" } },
      }),
    ).toBe(false);

    // The reorder mutation settles and triggers its own project refetch. A
    // later websocket event may then invalidate normally.
    mocks.isMutating.mockReturnValue(0);
    mocks.invalidateQueries.mockClear();
    ws.onmessage?.({
      data: JSON.stringify({
        type: "TASK_UPDATED",
        projectId: "project-1",
        taskId: "task-1",
      }),
    });
    expect(mocks.invalidateQueries).toHaveBeenCalledWith({
      queryKey: ["tasks", "project-1"],
    });
    unmount();
  });

  it("invalidates task runs and evidence when a run update arrives", () => {
    const { unmount } = render(createElement(WebSocketHarness));
    const ws = FakeWebSocket.instances[0];

    ws.onmessage?.({
      data: JSON.stringify({
        type: "TASK_RUN_UPDATED",
        taskId: "task-1",
        runId: "run-1",
      }),
    });

    expect(mocks.invalidateQueries).toHaveBeenNthCalledWith(1, {
      queryKey: ["execution-runs", "task-1"],
    });
    expect(mocks.invalidateQueries).toHaveBeenNthCalledWith(2, {
      queryKey: ["execution-run-evidence", "task-1", "run-1"],
    });

    unmount();
  });
});
