// SPEC-2026-12-06 T5: real-editor integration for the session-mention
// picker. This file deliberately does NOT mock CommentEditor or the
// suggestion stack for the picker test: a real tiptap Editor runs the
// real MentionSuggestion plugin + MentionList popup. Draft derivation,
// hidden blocking, and the formal-run helper are covered through
// CommentInput with the editor surface stubbed (the picker itself is the
// real-editor part).
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { EditorContent, useEditor } from "@tiptap/react";
import type { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KaneoMention } from "@/components/task/extensions/kaneo-mention";
import { MentionSuggestion } from "@/components/task/extensions/mention-suggestion";
import type { MentionMember } from "@/components/task/extensions/mention-list";
import { deriveSessionMentionIds } from "./comment-input";

const {
  createCommentMock,
  parentTaskFixture,
  bindingStatusFixture,
  candidatesFixture,
  toastErrorMock,
  toastSuccessMock,
} = vi.hoisted(() => ({
  createCommentMock: vi.fn(),
  parentTaskFixture: { effectiveAgentHidden: false },
  bindingStatusFixture: { formalRunOwned: false } as { formalRunOwned: boolean },
  candidatesFixture: {
    current: [] as Array<{
      sessionId: string;
      title: string;
      host: string;
      cwd: string;
      online: boolean;
      commentDeliveryVersion: number;
      source: string;
    }>,
  },
  toastErrorMock: vi.fn(),
  toastSuccessMock: vi.fn(),
}));

vi.mock("@/hooks/queries/agent-session/use-get-task-binding-status", () => ({
  useGetTaskBindingStatus: () => ({ data: bindingStatusFixture }),
}));
vi.mock("@/hooks/queries/agent-session/use-session-messages", () => ({
  useGetSessionMessageHistory: () => ({
    data: undefined,
    isError: false,
    isFetching: false,
    refetch: vi.fn(),
  }),
  useGetSessionMentionCandidates: () => ({
    data: { candidates: candidatesFixture.current },
  }),
  useGetTaskDelegations: () => ({ data: undefined }),
  useGetChildTaskDelegations: () => ({ data: undefined }),
}));
vi.mock("@/components/activity/comment-editor", () => ({
  default: ({
    value,
    onChange,
    onSubmitShortcut,
  }: {
    value: string;
    onChange?: (value: string) => void;
    onSubmitShortcut?: () => void;
  }) => (
    <div>
      <textarea
        aria-label="comment draft"
        value={value}
        onChange={(event) => onChange?.(event.target.value)}
      />
      <button type="button" onClick={onSubmitShortcut}>
        submit-shortcut
      </button>
    </div>
  ),
}));
vi.mock("@/hooks/mutations/comment/use-create-comment", () => ({
  default: () => ({ mutateAsync: createCommentMock, isPending: false }),
}));
vi.mock("@/hooks/queries/task/use-get-task", () => ({
  default: () => ({ data: parentTaskFixture }),
}));
vi.mock("@/components/share/share-capability", () => ({
  getShareCapability: () => null,
}));
vi.mock("@/lib/toast", () => ({
  toast: { error: toastErrorMock, success: toastSuccessMock },
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn(async () => {}) }),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) =>
      options ? `${key}:${Object.values(options).join(",")}` : key,
  }),
}));

import CommentInput from "./comment-input";

const people: MentionMember[] = [
  { id: "user-1", label: "Alice Person", kind: "user" },
];
const agents: MentionMember[] = [
  {
    id: "session-a",
    label: "Worker · pi-laptop · repo-a",
    kind: "agent_session",
    sessionId: "session-a",
    host: "pi-laptop",
    online: true,
  },
  {
    id: "session-b",
    label: "Worker · pi-laptop · repo-b",
    kind: "agent_session",
    sessionId: "session-b",
    host: "pi-laptop",
    online: false,
  },
];

let editor: Editor | null = null;

afterEach(() => {
  cleanup();
  editor?.destroy();
  editor = null;
  document.body.innerHTML = "";
});

beforeEach(() => {
  createCommentMock.mockReset();
  toastErrorMock.mockReset();
  toastSuccessMock.mockReset();
  parentTaskFixture.effectiveAgentHidden = false;
  bindingStatusFixture.formalRunOwned = false;
  candidatesFixture.current = [
    {
      sessionId: "session-a",
      title: "Worker",
      host: "pi-laptop",
      cwd: "D:/repo-a",
      online: true,
      commentDeliveryVersion: 2,
      source: "presence",
    },
    {
      sessionId: "session-b",
      title: "Worker",
      host: "pi-laptop",
      cwd: "D:/repo-b",
      online: false,
      commentDeliveryVersion: 2,
      source: "presence",
    },
  ];
});

function EditorHarness() {
  const instance = useEditor({
    extensions: [
      StarterKit,
      Markdown,
      KaneoMention,
      MentionSuggestion.configure({
        getMembers: () => people,
        getAgents: () => agents,
      }),
    ],
    content: "<p></p>",
    onCreate: ({ editor: created }) => {
      editor = created;
    },
  });
  return <EditorContent editor={instance} />;
}

async function mountRealEditor() {
  render(<EditorHarness />);
  await waitFor(() => expect(editor).not.toBeNull());
  return editor!;
}

describe("real-editor session mention picker", () => {
  it("opens labeled People/Agent groups and selects an agent as a structured node", async () => {
    const instance = await mountRealEditor();
    instance.chain().focus().insertContent("@").run();

    await waitFor(() => {
      expect(document.querySelector('[role="listbox"]')).not.toBeNull();
    });
    expect(screen.getByRole("group", { name: "sessionMention.people" })).toBeTruthy();
    expect(
      screen.getByRole("group", { name: "sessionMention.agentSessions" }),
    ).toBeTruthy();
    // Duplicate title+host rows carry distinct accessible names.
    expect(
      screen.getByLabelText(/Worker · pi-laptop · repo-a/),
    ).toBeTruthy();
    expect(
      screen.getByLabelText(/Worker · pi-laptop · repo-b/),
    ).toBeTruthy();

    // ArrowDown traverses People -> first agent; Enter selects it.
    instance.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }),
    );
    await waitFor(() => {
      expect(
        screen
          .getByLabelText(/repo-a/)
          .getAttribute("aria-selected"),
      ).toBe("true");
    });
    instance.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );

    await waitFor(() => {
      const markdown = instance.getMarkdown();
      expect(markdown).toContain(
        '<kaneo-session-mention sessionId="session-a"',
      );
    });
    expect(
      deriveSessionMentionIds(instance.getMarkdown()),
    ).toEqual(["session-a"]);
  });

  it("typed plain @title text never derives a recipient", async () => {
    const instance = await mountRealEditor();
    instance.commands.setContent("<p>@Worker please look</p>");
    expect(deriveSessionMentionIds(instance.getMarkdown())).toEqual([]);
    // Deleting a structured node removes its recipient on the next derive.
    instance.commands.setContent(
      '<p><kaneo-session-mention sessionId="session-b" label="Worker"></kaneo-session-mention></p>',
    );
    expect(deriveSessionMentionIds(instance.getMarkdown())).toEqual([
      "session-b",
    ]);
    instance.commands.setContent("<p>@Worker</p>");
    expect(deriveSessionMentionIds(instance.getMarkdown())).toEqual([]);
    // A literal typed marker (text node, not a structured node) must not derive.
    instance.commands.setContent(
      "<p>&lt;kaneo-session-mention sessionId=&quot;session-a&quot;&gt;</p>",
    );
    expect(deriveSessionMentionIds(instance.getMarkdown())).toEqual([]);
  });
});

describe("CommentInput session-mention submit rules", () => {
  // The picker itself is covered against the real editor above; here the
  // editor surface is stubbed to a textarea so draft derivation, hidden
  // blocking, and the formal-run helper can be asserted deterministically.
  it("blocks submit while hidden with mentions selected and keeps the draft", async () => {
    render(<CommentInput taskId="task-1" />);
    const draft = screen.getByLabelText("comment draft");
    fireEvent.change(draft, {
      target: {
        value:
          'hi <kaneo-session-mention sessionId="session-a" label="Worker"></kaneo-session-mention>',
      },
    });
    // Turn hidden on, then submit must block with the corrective message.
    fireEvent.click(screen.getByRole("button", { name: /tasks:subtasks.hideFromAgent/ }));
    fireEvent.click(screen.getByText("submit-shortcut"));
    expect(createCommentMock).not.toHaveBeenCalled();
    expect(toastErrorMock).toHaveBeenCalledWith(
      "activity:sessionMention.hiddenBlocked",
    );
    expect((draft as HTMLTextAreaElement).value).toContain(
      "kaneo-session-mention",
    );
  });

  it("shows the formal-run helper only while a mention is selected", async () => {
    bindingStatusFixture.formalRunOwned = true;
    render(<CommentInput taskId="task-1" />);
    const draft = screen.getByLabelText("comment draft");
    expect(
      screen.queryByText("activity:sessionMention.formalHelper"),
    ).toBeNull();
    fireEvent.change(draft, {
      target: {
        value:
          'hi <kaneo-session-mention sessionId="session-a" label="Worker"></kaneo-session-mention>',
      },
    });
    expect(
      screen.getByText("activity:sessionMention.formalHelper"),
    ).toBeTruthy();
  });
});
