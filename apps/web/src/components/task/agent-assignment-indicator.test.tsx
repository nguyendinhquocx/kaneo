import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AgentAssignmentIndicator from "./agent-assignment-indicator";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string>) => {
      const table: Record<string, string> = {
        "agentBinding.online": "Pi connected",
        "agentBinding.offline": "Pi offline",
        "agentBinding.host": `Host: ${vars?.host ?? ""}`,
      };
      return table[key] ?? key;
    },
  }),
}));

afterEach(cleanup);

describe("AgentAssignmentIndicator (SPEC-2026-12-04 T6)", () => {
  it("shows the session title with an online label — never an identifier", () => {
    render(
      <AgentAssignmentIndicator
        assignment={{
          title: "Fix build",
          host: "pi-laptop",
          online: true,
        }}
      />,
    );

    expect(screen.getByText("Fix build — Pi connected")).toBeInTheDocument();
    expect(
      screen.getByRole("img", { name: "Fix build — Pi connected" }),
    ).toHaveAttribute("tabindex", "0");
    // No session/principal id is ever rendered.
    expect(screen.queryByText(/session|principal|[0-9a-f]{8}/i)).toBeNull();
  });

  it("renders a gray offline dot label while the binding stays active", () => {
    render(
      <AgentAssignmentIndicator
        assignment={{ title: "Refactor widget", host: "", online: false }}
      />,
    );

    expect(
      screen.getByRole("img", { name: "Refactor widget — Pi offline" }),
    ).toBeInTheDocument();
    const dot = document.querySelector(".bg-muted-foreground\\/60");
    expect(dot).not.toBeNull();
  });

  it("renders a green online dot", () => {
    render(
      <AgentAssignmentIndicator
        assignment={{ title: "Ship feature", host: "pi-prodesk", online: true }}
      />,
    );
    const dot = document.querySelector(".bg-emerald-500");
    expect(dot).not.toBeNull();
    // Host surfaces as the native tooltip only, not as extra visible text.
    expect(
      screen.getByTitle("Ship feature — Pi connected · Host: pi-prodesk"),
    ).toBeInTheDocument();
  });

  it("falls back to the status label when the session has no title yet", () => {
    render(
      <AgentAssignmentIndicator
        assignment={{ title: "", host: "pi-laptop", online: false }}
      />,
    );
    expect(screen.getAllByText("Pi offline").length).toBeGreaterThan(0);
  });
});
