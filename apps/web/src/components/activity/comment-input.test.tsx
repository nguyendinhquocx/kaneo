import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  createCommentMock,
  parentTaskFixture,
  shareCapabilityFixture,
  toastErrorMock,
  toastSuccessMock,
} = vi.hoisted(() => ({
  createCommentMock: vi.fn(),
  parentTaskFixture: { effectiveAgentHidden: false },
  shareCapabilityFixture: { current: null as null | { token: string } },
  toastErrorMock: vi.fn(),
  toastSuccessMock: vi.fn(),
}));

vi.mock("@/hooks/queries/agent-session/use-get-task-binding-status", () => ({
  useGetTaskBindingStatus: () => ({ data: undefined }),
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
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({
    invalidateQueries: vi.fn(async () => {}),
  }),
}));
vi.mock("@/hooks/mutations/comment/use-create-comment", () => ({
  default: () => ({ mutateAsync: createCommentMock, isPending: false }),
}));
vi.mock("@/hooks/queries/task/use-get-task", () => ({
  default: () => ({ data: parentTaskFixture }),
}));
vi.mock("@/components/share/share-capability", () => ({
  getShareCapability: () => shareCapabilityFixture.current,
}));
vi.mock("@/lib/toast", () => ({
  toast: { error: toastErrorMock, success: toastSuccessMock },
}));
vi.mock("@/components/activity/comment-editor", () => ({
  default: ({ value, onChange, disabled, onSubmitShortcut }: {
    value: string;
    onChange?: (value: string) => void;
    disabled?: boolean;
    onSubmitShortcut?: () => void;
  }) => (
    <div>
      <textarea
        aria-label="comment draft"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange?.(event.target.value)}
      />
      <button type="button" onClick={onSubmitShortcut}>submit-shortcut</button>
    </div>
  ),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      if (!options) return key;
      return `${key} ${Object.values(options).join(" ")}`;
    },
  }),
}));

import CommentInput from "./comment-input";

describe("CommentInput hidden-agent privacy and recovery", () => {
  afterEach(() => cleanup());

  beforeEach(() => {
    createCommentMock.mockReset();
    toastErrorMock.mockReset();
    toastSuccessMock.mockReset();
    parentTaskFixture.effectiveAgentHidden = false;
    shareCapabilityFixture.current = null;
  });

  it("defaults visible, includes the hidden flag and idempotency key, then resets", async () => {
    createCommentMock.mockResolvedValue({ id: "comment-1" });
    render(<CommentInput taskId="task-1" />);

    const toggle = screen.getByRole("button", {
      name: /tasks:subtasks.hideFromAgent/,
    });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    expect(toggle).not.toBeDisabled();
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "true");

    fireEvent.change(screen.getByRole("textbox", { name: "comment draft" }), {
      target: { value: "Private note" },
    });
    fireEvent.click(
      screen.getByRole("button", { name: "activity:comment.submitShortcut" }),
    );

    await waitFor(() => expect(createCommentMock).toHaveBeenCalledTimes(1));
    expect(createCommentMock).toHaveBeenCalledWith({
      taskId: "task-1",
      comment: "Private note",
      agentHidden: true,
      clientActionKey: expect.any(String),
    });
    expect(screen.getByRole("textbox", { name: "comment draft" })).toHaveValue("");
    expect(
      screen.getByRole("button", { name: /tasks:subtasks.hideFromAgent/ }),
    ).toHaveAttribute("aria-pressed", "false");
  });

  it("inherits hidden state from the parent and locks the toggle", () => {
    parentTaskFixture.effectiveAgentHidden = true;
    render(<CommentInput taskId="hidden-parent" />);

    const toggle = screen.getByRole("button", {
      name: /tasks:subtasks.hiddenByParent/,
    });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(toggle).toBeDisabled();
    expect(
      screen.queryByText("tasks:subtasks.hiddenByParent"),
    ).not.toBeInTheDocument();
  });

  it("retries unknown outcome with the same action key while preserving draft", async () => {
    createCommentMock
      .mockRejectedValueOnce(new Error("network timeout"))
      .mockResolvedValueOnce({ id: "replayed-comment" });
    render(<CommentInput taskId="task-1" />);
    fireEvent.change(screen.getByRole("textbox", { name: "comment draft" }), {
      target: { value: "Retry this comment" },
    });

    const submit = () =>
      screen.getByRole("button", { name: "tasks:subtasks.retryCreate" });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "activity:comment.submitShortcut" }),
      );
    });
    await waitFor(() => expect(createCommentMock).toHaveBeenCalledTimes(1));
    const firstKey = createCommentMock.mock.calls[0]?.[0].clientActionKey;
    expect(screen.getByRole("status")).toHaveTextContent(
      "tasks:subtasks.uncertainCreate",
    );
    expect(toastErrorMock).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "comment draft" })).toHaveValue(
      "Retry this comment",
    );
    expect(submit()).toBeEnabled();

    await act(async () => fireEvent.click(submit()));
    await waitFor(() => expect(createCommentMock).toHaveBeenCalledTimes(2));
    expect(createCommentMock.mock.calls[1]?.[0].clientActionKey).toBe(firstKey);
    expect(screen.getByRole("textbox", { name: "comment draft" })).toHaveValue("");
  });

  it("does not expose owner privacy controls in a bearer-share editor", () => {
    shareCapabilityFixture.current = { token: "capability" };
    render(<CommentInput taskId="task-1" />);
    expect(
      screen.queryByRole("button", { name: /tasks:subtasks.hideFromAgent/ }),
    ).not.toBeInTheDocument();
  });
});
