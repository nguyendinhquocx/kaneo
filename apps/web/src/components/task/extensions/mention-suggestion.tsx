import { Extension } from "@tiptap/core";
import { PluginKey } from "@tiptap/pm/state";
import { ReactRenderer } from "@tiptap/react";
import Suggestion, { type SuggestionOptions } from "@tiptap/suggestion";
import MentionList, {
  type MentionListRef,
  type MentionMember,
} from "./mention-list";

type MentionSuggestionOptions = {
  getMembers: () => MentionMember[];
  // SPEC-2026-12-06 T5: agent-session candidates shown in a separate
  // section (each section capped at 8); keyboard traverses both.
  getAgents?: () => MentionMember[];
};

// Adds an @-triggered autocomplete of workspace members to an editor. On select
// it inserts a `kaneoMention` node (which round-trips through Markdown). Built on
// @tiptap/suggestion so it stays self-contained and does not touch the editor's
// own keyboard/menu handling.
export const MentionSuggestion = Extension.create<MentionSuggestionOptions>({
  name: "kaneoMentionSuggestion",

  addOptions() {
    return { getMembers: () => [], getAgents: () => [] };
  },

  addProseMirrorPlugins() {
    const getMembers = this.options.getMembers;
    const getAgents = this.options.getAgents ?? (() => []);

    const suggestion: Omit<SuggestionOptions, "editor"> = {
      char: "@",
      pluginKey: new PluginKey("kaneoMentionSuggestion"),
      allowSpaces: false,
      items: ({ query }) => {
        const q = query.toLowerCase();
        const people = getMembers()
          .filter((m) => m.kind !== "agent_session")
          .filter((m) => m.label?.toLowerCase().includes(q))
          .slice(0, 8);
        const agents = getAgents()
          .filter((m) => m.label?.toLowerCase().includes(q))
          .slice(0, 8);
        return [...people, ...agents];
      },
      command: ({ editor, range, props }) => {
        const member = props as unknown as MentionMember;
        editor
          .chain()
          .focus()
          .insertContentAt(range, [
            {
              type: "kaneoMention",
              attrs: {
                id: member.id,
                label: member.label,
                kind: member.kind ?? "user",
                sessionId: member.sessionId ?? "",
              },
            },
            { type: "text", text: " " },
          ])
          .run();
      },
      render: () => {
        let component: ReactRenderer<MentionListRef> | null = null;
        let popup: HTMLDivElement | null = null;

        const place = (clientRect?: (() => DOMRect | null) | null) => {
          if (!popup || !clientRect) return;
          const rect = clientRect();
          if (!rect) return;
          // SPEC-2026-12-06 T5: clamp the popup inside the viewport
          // (320px stress + zoom) and flip above the anchor when the
          // space below is too small.
          const popupWidth = popup.offsetWidth || 280;
          const popupHeight = popup.offsetHeight || 200;
          const margin = 8;
          const left = Math.max(
            margin,
            Math.min(
              rect.left + window.scrollX,
              window.scrollX + window.innerWidth - popupWidth - margin,
            ),
          );
          const below = rect.bottom + window.scrollY + 4;
          const maxTop =
            window.scrollY + window.innerHeight - popupHeight - margin;
          const top =
            below > maxTop
              ? Math.max(window.scrollY + margin, rect.top + window.scrollY - popupHeight - 4)
              : below;
          popup.style.top = `${top}px`;
          popup.style.left = `${left}px`;
        };

        return {
          onStart: (props) => {
            component = new ReactRenderer(MentionList, {
              props,
              editor: props.editor,
            });
            popup = document.createElement("div");
            popup.className = "kaneo-mention-popup";
            popup.appendChild(component.element);
            document.body.appendChild(popup);
            place(props.clientRect);
          },
          onUpdate: (props) => {
            component?.updateProps(props);
            place(props.clientRect);
          },
          onKeyDown: (props) => {
            if (props.event.key === "Escape") return false;
            return component?.ref?.onKeyDown(props) ?? false;
          },
          onExit: () => {
            popup?.remove();
            popup = null;
            component?.destroy();
            component = null;
          },
        };
      },
    };

    return [Suggestion({ editor: this.editor, ...suggestion })];
  },
});
