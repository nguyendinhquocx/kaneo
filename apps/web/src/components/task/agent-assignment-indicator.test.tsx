import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AgentAssignmentIndicator from "./agent-assignment-indicator";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string>) => {
      const table: Record<string, string> = {
        "detail.agentBinding.host": `Host: ${vars?.host ?? ""}`,
      };
      return table[key] ?? key;
    },
  }),
}));

afterEach(cleanup);

describe("AgentAssignmentIndicator (SPEC-2026-12-04 T6, Revision 1 T-r2)", () => {
  it("shows only the session title next to the dot — no status text, no pill", () => {
    render(
      <AgentAssignmentIndicator
        assignment={{
          title: "Fix build",
          host: "pi-laptop",
          online: true,
        }}
      />,
    );

    expect(screen.getByText("Fix build")).toBeInTheDocument();
    expect(screen.getByRole("img", { name: "Fix build" })).toHaveAttribute(
      "tabindex",
      "0",
    );
    // No online/offline status text and no leaked i18n keys.
    expect(screen.queryByText(/Pi (connected|offline)/)).toBeNull();
    expect(screen.queryByText(/agentBinding\./)).toBeNull();
    // No background pill chrome.
    const badge = screen.getByRole("img", { name: "Fix build" });
    expect(badge.className).not.toContain("bg-muted");
    expect(badge.className).not.toContain("border");
    // No session/principal id is ever rendered.
    expect(screen.queryByText(/session|principal|[0-9a-f]{8}/i)).toBeNull();
  });

  it("renders a gray offline dot while the binding stays active", () => {
    render(
      <AgentAssignmentIndicator
        assignment={{ title: "Refactor widget", host: "", online: false }}
      />,
    );

    expect(
      screen.getByRole("img", { name: "Refactor widget" }),
    ).toBeInTheDocument();
    const dot = document.querySelector(".bg-muted-foreground\\/60");
    expect(dot).not.toBeNull();
  });

  it("renders a green online dot and keeps the host as tooltip only", () => {
    render(
      <AgentAssignmentIndicator
        assignment={{ title: "Ship feature", host: "pi-prodesk", online: true }}
      />,
    );
    const dot = document.querySelector(".bg-emerald-500");
    expect(dot).not.toBeNull();
    // Host surfaces as the native tooltip only, not as extra visible text.
    expect(
      screen.getByTitle("Ship feature · Host: pi-prodesk"),
    ).toBeInTheDocument();
    expect(screen.queryByText(/pi-prodesk/)).toBeNull();
  });

  it("falls back to the host label when the session has no title yet", () => {
    render(
      <AgentAssignmentIndicator
        assignment={{ title: "", host: "pi-laptop", online: false }}
      />,
    );
    expect(screen.getByText("pi-laptop")).toBeInTheDocument();
  });

  it("renders nothing when neither title nor host is present", () => {
    const { container } = render(
      <AgentAssignmentIndicator
        assignment={{ title: "", host: "", online: true }}
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
