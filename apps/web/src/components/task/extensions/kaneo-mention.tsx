import { mergeAttributes, Node } from "@tiptap/core";

// Inline atom node for an @mention of a workspace member OR an agent
// session. User mentions store the member id (backend notifications) and
// round-trip as `<kaneo-mention id label></kaneo-mention>`. Agent-session
// mentions are a DISTINCT structured marker
// `<kaneo-session-mention sessionId label></kaneo-session-mention>` so the
// submit path can derive recipient session IDs from the frozen draft
// without ever treating typed/pasted plain `@title` text as a recipient
// (SPEC-2026-12-06 T4/T5), mirroring the KaneoIssueLink extension.
export const KaneoMention = Node.create({
  name: "kaneoMention",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      id: {
        default: "",
        parseHTML: (el) =>
          el.getAttribute("id") || el.getAttribute("data-id") || "",
        renderHTML: (attrs) => ({ "data-id": attrs.id }),
      },
      label: {
        default: "",
        parseHTML: (el) =>
          el.getAttribute("label") || el.getAttribute("data-label") || "",
        renderHTML: (attrs) => ({ "data-label": attrs.label }),
      },
      kind: {
        default: "user",
        parseHTML: (el) =>
          el.getAttribute("data-kind") ||
          el.getAttribute("kind") ||
          (el.tagName.toLowerCase() === "kaneo-session-mention"
            ? "agent_session"
            : "user"),
        renderHTML: (attrs) => ({ "data-kind": attrs.kind }),
      },
      sessionId: {
        default: "",
        parseHTML: (el) =>
          el.getAttribute("sessionId") ||
          el.getAttribute("data-session-id") ||
          "",
        renderHTML: (attrs) => ({ "data-session-id": attrs.sessionId }),
      },
    };
  },

  parseHTML() {
    return [
      { tag: "kaneo-session-mention[sessionId]" },
      { tag: "kaneo-mention[id]" },
      { tag: "span[data-type='kaneo-mention']" },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, {
        "data-type": "kaneo-mention",
        class: "kaneo-mention",
      }),
      `@${node.attrs.label || ""}`,
    ];
  },

  renderText({ node }) {
    return `@${node.attrs.label || ""}`;
  },

  renderMarkdown(node: {
    attrs?: { id?: string; label?: string; kind?: string; sessionId?: string };
  }) {
    const id = String(node.attrs?.id || "");
    const label = String(node.attrs?.label || "");
    if (node.attrs?.kind === "agent_session") {
      const sessionId = String(node.attrs?.sessionId || id || "");
      if (!sessionId) return `@${label}`;
      return `<kaneo-session-mention sessionId="${sessionId}" label="${label}"></kaneo-session-mention>`;
    }
    if (!id) return `@${label}`;
    return `<kaneo-mention id="${id}" label="${label}"></kaneo-mention>`;
  },
});
