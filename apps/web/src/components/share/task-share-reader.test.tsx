import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ShareTaskCard } from "@/fetchers/share/share-task-api";
import TaskShareReader from "./task-share-reader";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a {...props}>{children}</a>
  ),
}));
vi.mock("@/components/share/goal-share-reader", () => ({
  SharedMarkdown: ({ content }: { content: string }) => <span>{content}</span>,
  ShareScopeBadge: () => <span>scope</span>,
}));
vi.mock("@/components/ui/button", () => ({
  Button: ({ children, ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...props}>{children}</button>
  ),
}));
vi.mock("@/components/ui/input", () => ({
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
}));
vi.mock("@/components/ui/textarea", () => ({
  Textarea: (props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => (
    <textarea {...props} />
  ),
}));
vi.mock("@/fetchers/share/share-task-api", () => ({
  ShareTaskConflictError: class ShareTaskConflictError extends Error {},
  createTaskShareComment: vi.fn(),
  createTaskShareSubtask: vi.fn(),
  detachTaskShareLabel: vi.fn(),
  reorderTaskShareSubtask: vi.fn(),
  updateTaskShareTask: vi.fn(),
  updateTaskShareWorkMarkers: vi.fn(),
}));
vi.mock("@/lib/cn", () => ({
  cn: (...classes: Array<string | undefined | false>) =>
    classes.filter(Boolean).join(" "),
}));

afterEach(() => cleanup());

const card: ShareTaskCard = {
  id: "task-root",
  number: 53,
  title: "Shared task",
  description: null,
  status: "to-do",
  statusLabel: "To Do",
  priority: null,
  startDate: null,
  dueDate: null,
  contentRevision: 1,
  workMarkerCounts: { redCross: 0, boxedRedCross: 0, redCircle: 0, greenCheck: 0 },
  labels: [],
  assetRefs: [],
};

describe("TaskShareReader bounded comment scan notice", () => {
  it("shows the true empty state after an exhausted continuation page", () => {
    render(
      <TaskShareReader
        token="share-token"
        projectId="project-1"
        rootTaskId={card.id}
        permission="view"
        card={card}
        subtasks={[]}
        comments={[]}
        commentsScanTruncated={false}
        commentsHasMore={false}
        parent={null}
        statusOptions={[]}
        onRefresh={vi.fn()}
      />,
    );

    expect(screen.getByText("taskNoComments")).toBeVisible();
    expect(screen.queryByText("taskCommentsTruncated")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "taskCommentsLoadOlder" })).not.toBeInTheDocument();
  });

  it("shows truncation and a working continuation action instead of claiming there are no comments", () => {
    const loadOlder = vi.fn();
    render(
      <TaskShareReader
        token="share-token"
        projectId="project-1"
        rootTaskId={card.id}
        permission="view"
        card={card}
        subtasks={[]}
        comments={[]}
        commentsScanTruncated
        commentsHasMore
        onLoadOlderComments={loadOlder}
        parent={null}
        statusOptions={[]}
        onRefresh={vi.fn()}
      />,
    );

    expect(screen.getByText("taskCommentsTruncated")).toBeVisible();
    expect(screen.queryByText("taskNoComments")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "taskCommentsLoadOlder" }));
    expect(loadOlder).toHaveBeenCalledTimes(1);
  });
});
