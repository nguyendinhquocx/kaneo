import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import DocumentWorkspace from "./document-workspace";

const state = vi.hoisted(() => ({
  comments: [] as Array<Record<string, unknown>>,
  commentsLoading: false,
  commentsError: false,
  refetchComments: vi.fn(),
  mutateComment: vi.fn(),
  updateDocument: vi.fn(),
  editorProps: null as Record<string, unknown> | null,
  bodyEditorProps: null as Record<string, unknown> | null,
  documentDeleted: false,
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/hooks/queries/document/use-documents", () => ({
  useGetDocument: () => ({
    data: state.documentDeleted
      ? undefined
      : {
          id: "doc-1",
          projectId: "proj-1",
          title: "Lifecycle doc",
          content: "body",
          revision: 3,
          archivedAt: null,
          createdByUserId: "user-1",
          createdByAgentActor: null,
          lastEditedByAgentActor: null,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-01T00:00:00.000Z",
        },
    isLoading: false,
    refetch: vi.fn(),
  }),
  useGetDocumentComments: () => ({
    data: state.comments,
    isLoading: state.commentsLoading,
    isError: state.commentsError,
    refetch: state.refetchComments,
  }),
  useCreateDocumentComment: () => ({
    mutateAsync: state.mutateComment,
    isPending: false,
  }),
  useDeleteDocumentComment: () => ({ mutate: vi.fn(), isPending: false }),
  useUpdateDocument: () => ({ mutateAsync: state.updateDocument, isPending: false }),
  useArchiveDocument: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useDeleteDocument: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canWriteDocuments: () => true,
    canDeleteDocuments: () => true,
  }),
}));
vi.mock("@/components/activity/comment-editor", () => ({
  default: (props: Record<string, unknown>) => {
    const owner = props.uploadOwner as { ownerType?: string } | undefined;
    if (owner?.ownerType === "document_comment") {
      state.editorProps = props;
    } else {
      state.bodyEditorProps = props;
    }
    return (
      <div
        data-testid={
          owner?.ownerType === "document_comment"
            ? "comment-editor"
            : "body-editor"
        }
        data-disabled={String(props.disabled)}
      />
    );
  },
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
vi.mock("@/components/public-project/markdown-renderer", () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));
vi.mock("@/components/share/share-dialog", () => ({ default: () => null }));
vi.mock("@/components/share/share-capability", () => ({
  getShareCapability: () => null,
}));
vi.mock("@/lib/toast", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

afterEach(() => {
  cleanup();
  state.comments = [];
  state.commentsLoading = false;
  state.commentsError = false;
  state.refetchComments.mockClear();
  state.mutateComment.mockReset();
  state.updateDocument.mockReset();
  state.editorProps = null;
  state.bodyEditorProps = null;
  state.documentDeleted = false;
});

function renderWorkspace() {
  return render(<DocumentWorkspace documentId="doc-1" onBack={vi.fn()} />);
}

function typeDraft(text: string) {
  // The mock editor has no input; drive onChange through the captured prop.
  const onChange = state.editorProps?.onChange as (value: string) => void;
  act(() => onChange(text));
}

describe("DocumentWorkspace conflict draft (Terra gate-10)", () => {
  it("copy draft uses current title+content, including edits after conflict", async () => {
    state.updateDocument.mockResolvedValue({ conflict: true });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    renderWorkspace();
    const titleInput = screen.getByPlaceholderText("titlePlaceholder");
    fireEvent.change(titleInput, { target: { value: "My Draft Title" } });
    await waitFor(
      () => expect(screen.getByText("conflict.message")).toBeInTheDocument(),
      { timeout: 4000 },
    );
    const onBodyChange = state.bodyEditorProps?.onChange as (
      value: string,
    ) => void;
    act(() => onBodyChange("draft v2 after conflict"));
    fireEvent.change(titleInput, { target: { value: "My Draft Title v2" } });
    fireEvent.click(screen.getByText("conflict.copyDraft"));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copied).toContain("My Draft Title v2");
    expect(copied).toContain("draft v2 after conflict");
  });
});

describe("DocumentWorkspace remote delete (Terra gate-12)", () => {
  it("keeps the draft copyable when the document is deleted elsewhere", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    const { rerender } = renderWorkspace();
    const titleInput = screen.getByPlaceholderText("titlePlaceholder");
    fireEvent.change(titleInput, { target: { value: "Draft Title" } });
    const onBodyChange = state.bodyEditorProps?.onChange as (
      value: string,
    ) => void;
    act(() => onBodyChange("unsaved remote-delete draft"));
    state.documentDeleted = true;
    rerender(<DocumentWorkspace documentId="doc-1" onBack={vi.fn()} />);
    expect(screen.getByText("deletedMessage")).toBeInTheDocument();
    fireEvent.click(screen.getByText("conflict.copyDraft"));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copied = String(writeText.mock.calls[0]?.[0] ?? "");
    expect(copied).toContain("Draft Title");
    expect(copied).toContain("unsaved remote-delete draft");
  });
});

describe("DocumentComments states (SPEC-2026-12-06 T4)", () => {
  it("distinguishes loading, load error with retry, and true empty", () => {
    state.commentsLoading = true;
    const first = renderWorkspace();
    expect(screen.queryByText("comments.empty")).toBeNull();
    first.unmount();

    state.commentsLoading = false;
    state.commentsError = true;
    const second = renderWorkspace();
    expect(screen.getByText("comments.loadError")).toBeInTheDocument();
    expect(screen.queryByText("comments.empty")).toBeNull();
    fireEvent.click(screen.getByText("comments.retry"));
    expect(state.refetchComments).toHaveBeenCalled();
    second.unmount();

    state.commentsError = false;
    renderWorkspace();
    expect(screen.getByText("comments.empty")).toBeInTheDocument();
  });

  it("renders agent identity for agent comments and userName otherwise", () => {
    state.comments = [
      {
        id: "c1",
        documentId: "doc-1",
        userId: "user-1",
        userName: "Owner One",
        userImage: null,
        content: "agent note",
        agentActor: {
          actorType: "agent_session",
          sessionId: "s1",
          sessionTitle: "Doc Worker",
          hostId: "pi-laptop",
          executionContext: null,
          bindingAtCreation: null,
        },
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "c2",
        documentId: "doc-1",
        userId: "user-1",
        userName: "Owner One",
        userImage: null,
        content: "human note",
        agentActor: null,
        createdAt: "2026-01-01T00:01:00.000Z",
        updatedAt: "2026-01-01T00:01:00.000Z",
      },
    ];
    renderWorkspace();
    expect(screen.getByTestId("agent-actor")).toHaveTextContent(
      "Doc Worker · pi-laptop",
    );
    expect(screen.getByText("Owner One")).toBeInTheDocument();
  });
});

describe("DocumentComments submit lifecycle (SPEC-2026-12-06 T4)", () => {
  it("freezes the composer while pending, then clears the draft on success", async () => {
    let resolveSubmit: (value: unknown) => void = () => {};
    state.mutateComment.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveSubmit = resolve;
        }),
    );
    renderWorkspace();
    typeDraft("hello agent");

    fireEvent.click(screen.getByText("comments.submit"));
    await waitFor(() =>
      expect(screen.getByTestId("comment-editor")).toHaveAttribute(
        "data-disabled",
        "true",
      ),
    );
    const firstKey = state.mutateComment.mock.calls[0][0].clientActionKey;
    expect(firstKey).toBeTruthy();

    act(() => resolveSubmit({ id: "c-new", documentId: "doc-1" }));
    await waitFor(() =>
      expect(screen.getByTestId("comment-editor")).toHaveAttribute(
        "data-disabled",
        "false",
      ),
    );
    expect(state.mutateComment).toHaveBeenCalledTimes(1);
  });

  it("retains snapshot+key after an uncertain 5xx and reuses the same key on retry", async () => {
    const failure = Object.assign(new Error("HTTP 500"), { status: 500 });
    state.mutateComment
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce({ id: "c-new", documentId: "doc-1" });
    renderWorkspace();
    typeDraft("maybe saved");

    fireEvent.click(screen.getByText("comments.submit"));
    expect(await screen.findByText("comments.uncertain")).toBeInTheDocument();
    // C4: while uncertain the composer is frozen with its key — editing the
    // draft must not silently mint a new submission.
    expect(screen.getByTestId("comment-editor")).toHaveAttribute(
      "data-disabled",
      "true",
    );
    typeDraft("edited after uncertainty");

    fireEvent.click(screen.getByText("comments.retrySubmit"));
    await waitFor(() => expect(state.mutateComment).toHaveBeenCalledTimes(2));
    const [first, second] = state.mutateComment.mock.calls.map((c) => c[0]);
    expect(second.clientActionKey).toBe(first.clientActionKey);
    expect(second.content).toBe("maybe saved");
    expect(second.content).not.toBe("edited after uncertainty");
  });

  it("blocks submit while an attachment upload is pending", async () => {
    state.mutateComment.mockResolvedValue({ id: "c-new", documentId: "doc-1" });
    renderWorkspace();
    typeDraft("with attachment");
    const onUploadPendingChange = state.editorProps?.onUploadPendingChange as (
      pending: boolean,
    ) => void;
    act(() => onUploadPendingChange(true));

    const submit = screen.getByText("comments.submit");
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(state.mutateComment).not.toHaveBeenCalled();

    act(() => onUploadPendingChange(false));
    expect(screen.getByText("comments.submit")).not.toBeDisabled();
  });
});
