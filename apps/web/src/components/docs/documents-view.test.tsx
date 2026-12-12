import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import DocumentsView from "./documents-view";

const state = vi.hoisted(() => ({
  documents: [] as Array<Record<string, unknown>>,
  isLoading: false,
  isError: false,
  refetch: vi.fn(),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/hooks/queries/document/use-documents", () => ({
  useGetDocuments: () => ({
    data: state.documents,
    isLoading: state.isLoading,
    isError: state.isError,
    refetch: state.refetch,
  }),
  useArchiveDocument: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canWriteDocuments: () => true,
    canDeleteDocuments: () => true,
  }),
}));
vi.mock("@/components/activity/agent-actor-identity", () => ({
  default: ({
    actor,
  }: {
    actor: { sessionTitle?: string; hostId?: string };
  }) => (
    <span data-testid="agent-actor">
      {actor.sessionTitle} · {actor.hostId}
    </span>
  ),
}));
vi.mock("@/fetchers/document/document-api", () => ({
  toDocumentAgentActorView: (actor: Record<string, unknown> | null) =>
    actor
      ? {
          ...actor,
          executionContext: actor.executionContext ?? undefined,
          bindingAtCreation: actor.bindingAtCreation ?? undefined,
        }
      : null,
}));

afterEach(() => {
  cleanup();
  state.documents = [];
  state.isLoading = false;
  state.isError = false;
  state.refetch.mockClear();
});

const agentActor = {
  actorType: "agent_session",
  sessionId: "session-1",
  sessionTitle: "Doc Worker",
  hostId: "pi-laptop",
  executionContext: null,
  bindingAtCreation: null,
};

function doc(overrides: Record<string, unknown> = {}) {
  return {
    id: "doc-1",
    projectId: "proj-1",
    title: "Agent-written doc",
    revision: 2,
    archivedAt: null,
    createdByUserId: "user-1",
    createdByAgentActor: agentActor,
    lastEditedByAgentActor: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-02T00:00:00.000Z",
    ...overrides,
  };
}

describe("DocumentsView agent attribution (SPEC-2026-12-06 T4)", () => {
  // Owner UAT 2026-12-12: the document LIST no longer shows agent
  // attribution at all (attribution stays inside the document header).
  it("never shows agent attribution in the document list", () => {
    state.documents = [doc()];
    render(
      <DocumentsView projectId="proj-1" onOpen={vi.fn()} onCreate={vi.fn()} />,
    );
    expect(screen.queryByText("agentCreated")).toBeNull();
    expect(screen.queryByTestId("agent-actor")).toBeNull();
    expect(screen.getByText("Agent-written doc")).toBeInTheDocument();
  });

  it("keeps human documents free of agent identity", () => {
    state.documents = [
      doc({
        id: "doc-2",
        title: "Human doc",
        createdByAgentActor: null,
        lastEditedByAgentActor: null,
      }),
    ];
    render(
      <DocumentsView projectId="proj-1" onOpen={vi.fn()} onCreate={vi.fn()} />,
    );
    expect(screen.queryByText("agentCreated")).toBeNull();
    expect(screen.queryByTestId("agent-actor")).toBeNull();
    expect(screen.getByText("Human doc")).toBeInTheDocument();
  });

  it("shows an error with retry instead of the empty state when loading fails", () => {
    state.isError = true;
    render(
      <DocumentsView projectId="proj-1" onOpen={vi.fn()} onCreate={vi.fn()} />,
    );
    expect(screen.getByText("errors.loadFailed")).toBeInTheDocument();
    fireEvent.click(screen.getByText("errors.retry"));
    expect(state.refetch).toHaveBeenCalled();
  });
});
