import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AgentAssignmentIndicator from "./agent-assignment-indicator";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, string>) => {
      const table: Record<string, string> = {
        "detail.agentBinding.host": `Host: ${vars?.host ?? ""}`,
        "detail.agentBinding.online": "Pi connected",
        "detail.agentBinding.offline": "Pi offline",
      };
      return table[key] ?? key;
    },
  }),
}));

afterEach(cleanup);

describe("AgentAssignmentIndicator (SPEC-2026-12-04 T6 + SPEC-2026-12-06 T1)", () => {
  it("shows only dot + title at rest, with status and host in the accessible name", () => {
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
    // Resting visual: no status text, no pill chrome (owner Revision 1).
    expect(screen.queryByText("Pi connected")).toBeNull();
    expect(screen.queryByText(/agentBinding\./)).toBeNull();
    const badge = screen.getByRole("button", {
      name: "Fix build · Pi connected · Host: pi-laptop",
    });
    expect(badge).toHaveAttribute("tabindex", "0");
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
      screen.getByRole("button", {
        name: "Refactor widget · Pi offline",
      }),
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

  it("reveals status text on focus and hides it again on Escape", () => {
    render(
      <AgentAssignmentIndicator
        assignment={{
          title: "Fix build",
          host: "pi-laptop",
          online: false,
        }}
      />,
    );
    const badge = screen.getByRole("button", {
      name: /Fix build · Pi offline/,
    });

    fireEvent.focus(badge);
    expect(screen.getByText("Pi offline")).toBeInTheDocument();

    fireEvent.keyDown(badge, { key: "Escape" });
    expect(screen.queryByText("Pi offline")).toBeNull();
  });

  it("toggles pinned status with Enter/Space/click and stops row activation", () => {
    const onRowClick = vi.fn();
    render(
      // biome-ignore lint/a11y/noStaticElementInteractions: test harness row capturing bubbled events
      <div onClick={onRowClick} onKeyDown={onRowClick}>
        <AgentAssignmentIndicator
          assignment={{
            title: "Fix build",
            host: "pi-laptop",
            online: true,
          }}
        />
      </div>,
    );
    const badge = screen.getByRole("button", { name: /Fix build/ });

    fireEvent.click(badge);
    expect(screen.getByText("Pi connected")).toBeInTheDocument();
    expect(onRowClick).not.toHaveBeenCalled();

    fireEvent.keyDown(badge, { key: "Enter" });
    expect(screen.queryByText("Pi connected")).toBeNull();
    expect(onRowClick).not.toHaveBeenCalled();

    fireEvent.keyDown(badge, { key: " " });
    expect(screen.getByText("Pi connected")).toBeInTheDocument();
    expect(onRowClick).not.toHaveBeenCalled();
  });
});
