import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { cloneElement, isValidElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import CommentCard from "./comment-card";

const uiState = vi.hoisted(() => ({
  canShare: false,
  canUpdate: false,
  capability: null as unknown,
  binding: null as unknown,
  currentUser: null as null | { id: string },
}));

vi.mock("@/hooks/queries/agent-session/use-session-messages", () => ({
  useGetSessionMessageHistory: () => ({
    data: undefined,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useGetSessionMentionCandidates: () => ({ data: undefined }),
  useGetTaskDelegations: () => ({ data: undefined }),
  useGetChildTaskDelegations: () => ({ data: undefined }),
}));
vi.mock("@/components/activity/comment-editor", () => ({
  default: ({ value }: { value: string }) => <div>{value}</div>,
}));

vi.mock("@/components/providers/auth-provider/hooks/use-auth", () => ({
  useAuth: () => ({ user: uiState.currentUser }),
}));

vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canManageShareLinks: () => uiState.canShare,
    canManageTasks: () => uiState.canUpdate,
  }),
}));
vi.mock("@/components/share/share-capability", () => ({
  getShareCapability: () => uiState.capability,
}));
vi.mock("@/components/share/copy-share-link-button", () => ({
  CopyShareLinkButton: () => <button type="button">share:copy</button>,
}));
vi.mock("@/hooks/queries/agent-session/use-get-task-binding-status", () => ({
  useGetTaskBindingStatus: () => ({ data: uiState.binding, isLoading: false, isError: false }),
}));
vi.mock("@/hooks/queries/agent-session/use-get-comment-delivery-status", () => ({
  useGetCommentDeliveryStatus: () => ({ data: undefined }),
}));
vi.mock("@/hooks/mutations/agent-session/use-send-comment-to-pi", () => ({
  useSendCommentToPi: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

vi.mock("@/hooks/mutations/comment/use-update-comment", () => ({
  default: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: { sessionId?: string; host?: string }) => {
      if (key === "activity:comment.sendToPi") return "Send to Pi";
      if (key === "activity:comment.sendToPiTarget") {
        return `session ${vars?.sessionId} on ${vars?.host}`;
      }
      if (key === "activity:comment.resendToPi") return "Send again";
      return key;
    },
  }),
}));

vi.mock("@/lib/format", () => ({
  formatRelativeTime: () => "2 hours ago",
  formatDateTime: () => "Apr 5, 2026, 11:38 AM",
}));

vi.mock("@/components/ui/tooltip", async () => {
  const React = await import("react");

  function Tooltip({ children }: { children: ReactNode }) {
    const [open, setOpen] = React.useState(false);
    return (
      <div data-testid="tooltip-root">
        {React.Children.map(children, (child) =>
          isValidElement(child)
            ? cloneElement(
                child as ReactElement<{
                  open?: boolean;
                  setOpen?: (open: boolean) => void;
                }>,
                {
                  open,
                  setOpen,
                },
              )
            : child,
        )}
      </div>
    );
  }

  function TooltipTrigger({
    children,
    setOpen,
  }: {
    children: ReactElement;
    setOpen?: (open: boolean) => void;
  }) {
    return cloneElement(children as ReactElement<Record<string, unknown>>, {
      onMouseEnter: () => setOpen?.(true),
      onMouseLeave: () => setOpen?.(false),
      onFocus: () => setOpen?.(true),
      onBlur: () => setOpen?.(false),
    });
  }

  function TooltipContent({
    children,
    open,
  }: {
    children: ReactNode;
    open?: boolean;
  }) {
    return open ? <div role="tooltip">{children}</div> : null;
  }

  function TooltipProvider({ children }: { children: ReactNode }) {
    return <>{children}</>;
  }

  return {
    Tooltip,
    TooltipContent,
    TooltipProvider,
    TooltipTrigger,
  };
});

function renderCommentCard(
  options: Partial<typeof uiState> & {
    externalSource?: string | null;
    agentHidden?: boolean;
    effectiveAgentHidden?: boolean;
    content?: string;
    agentActor?: Parameters<typeof CommentCard>[0]["agentActor"];
  } = {},
) {
  uiState.canShare = options.canShare ?? false;
  uiState.canUpdate = options.canUpdate ?? false;
  uiState.capability = options.capability ?? null;
  uiState.binding = options.binding ?? null;
  uiState.currentUser = options.currentUser ?? null;
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  return render(
    <QueryClientProvider client={queryClient}>
      <CommentCard
        commentId="comment-1"
        taskId="task-1"
        content={options.content ?? "Test comment"}
        createdAt="2026-04-05T09:38:50.000Z"
        agentActor={options.agentActor}
        externalSource={options.externalSource}
        agentHidden={options.agentHidden}
        effectiveAgentHidden={options.effectiveAgentHidden}
        user={{
          id: "user-1",
          name: "Tin",
          email: "tin@example.com",
          image: null,
        }}
      />
    </QueryClientProvider>,
  );
}

afterEach(() => cleanup());

describe("CommentCard", () => {
  // Terra pre-deploy review: the delivery-status button must appear for
  // agent-authored comments even without inline mention markup (attempts
  // can exist from explicit mentionSessionIds), and stay hidden on plain
  // human comments.
  it("shows delivery status on agent comments, hides it on plain human comments", () => {
    const agentView = renderCommentCard({
      agentActor: {
        actorType: "agent_session",
        sessionId: "child-session",
        sessionTitle: "Doc Worker",
        hostId: "pi-laptop",
      },
    });
    expect(screen.getByRole("button", { name: /deliveryStatus/ })).toBeTruthy();
    agentView.unmount();
    renderCommentCard();
    expect(screen.queryByRole("button", { name: /deliveryStatus/ })).toBeNull();
  });

  it("shows delivery status on human comments containing a session mention", () => {
    renderCommentCard({
      content:
        '<kaneo-session-mention sessionId="s1" label="Worker"></kaneo-session-mention> hello',
    });
    expect(screen.getByRole("button", { name: /deliveryStatus/ })).toBeTruthy();
  });

  it("shows a static hidden marker and hides direct bearer share for hidden comments", () => {
    renderCommentCard({ canShare: true, agentHidden: true, effectiveAgentHidden: true });
    const hiddenMarker = screen.getByRole("img", {
      name: "tasks:subtasks.hiddenMarker",
    });
    expect(hiddenMarker).toBeVisible();
    expect(hiddenMarker.querySelector("svg.lucide-eye-off")).toBeInTheDocument();
    expect(hiddenMarker).toHaveTextContent("");
    expect(screen.queryByRole("button", { name: "share:copy" })).toBeNull();
  });

  it("shows Send to Pi for task:update even without project:share", () => {
    renderCommentCard({
      currentUser: { id: "user-1" },
      canUpdate: true,
      canShare: false,
      binding: {
        bound: true,
        online: true,
        bindingId: "binding-1",
        bindingGeneration: 2,
        sessionId: "pi-session-exact",
        hostId: "pi-prodesk",
      },
    });
    expect(
      screen.getByRole("button", {
        name: /Send to Pi.*pi-session-exact.*pi-prodesk/,
      }),
    ).toBeVisible();
  });

  it("hides Send to Pi on agent-authored comments that the server cannot send again", () => {
    renderCommentCard({
      currentUser: { id: "user-1" },
      canUpdate: true,
      externalSource: "agent-binding",
      binding: {
        bound: true,
        online: true,
        bindingId: "binding-1",
        bindingGeneration: 2,
        sessionId: "pi-session-exact",
        hostId: "pi-prodesk",
      },
    });
    expect(screen.queryByRole("button", { name: /Send to Pi/ })).toBeNull();
  });

  it("hides Send to Pi on share-capability surfaces and keeps a disabled offline action", () => {
    const { rerender } = renderCommentCard({
      currentUser: { id: "user-1" },
      canUpdate: true,
      capability: {
        resourceType: "task",
        permission: "edit",
        token: "share-token",
        projectId: "project-1",
        rootTaskId: "task-1",
      },
      binding: {
        bound: true,
        online: true,
        bindingId: "binding-1",
        bindingGeneration: 1,
        sessionId: "pi-session",
        hostId: "pi-host",
      },
    });
    expect(screen.queryByRole("button", { name: /Send to Pi/ })).toBeNull();

    uiState.capability = null;
    uiState.binding = { bound: true, online: false, hostId: "pi-host" };
    rerender(
      <QueryClientProvider client={new QueryClient()}>
        <CommentCard
          commentId="comment-1"
          taskId="task-1"
          content="Test comment"
          createdAt="2026-04-05T09:38:50.000Z"
          user={{ id: "user-1", name: "Tin", email: "tin@example.com", image: null }}
        />
      </QueryClientProvider>,
    );
    const offlineAction = screen.getByRole("button", {
      name: /Send to Pi.*offline/i,
    });
    expect(offlineAction).toBeDisabled();
  });

  it("shows full date+short time in tooltip on hover/focus", async () => {
    renderCommentCard();

    const trigger = screen.getByRole("button", {
      name: "Apr 5, 2026, 11:38 AM",
    });

    fireEvent.mouseEnter(trigger);
    expect(await screen.findByText("Apr 5, 2026, 11:38 AM")).toBeVisible();

    fireEvent.mouseLeave(trigger);
    expect(screen.queryByText("Apr 5, 2026, 11:38 AM")).not.toBeInTheDocument();

    fireEvent.focus(trigger);
    expect(await screen.findByText("Apr 5, 2026, 11:38 AM")).toBeVisible();
  });
});
