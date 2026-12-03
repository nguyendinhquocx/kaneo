import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ProjectDisplayMenu from "./project-display-menu";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

afterEach(cleanup);

describe("ProjectDisplayMenu", () => {
  it("exposes five independent display switches including agent assignments", () => {
    const setters = {
      setShowSubtaskCards: vi.fn(),
      setShowNextSubtaskPreview: vi.fn(),
      setShowAssignees: vi.fn(),
      setShowPriority: vi.fn(),
      setShowAgentAssignments: vi.fn(),
    };
    render(
      <ProjectDisplayMenu
        showSubtaskCards={false}
        showNextSubtaskPreview
        showAssignees={false}
        showPriority={false}
        showAgentAssignments
        {...setters}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "tasks:display.menu" }));
    const assigneeSwitch = screen.getByRole("menuitemcheckbox", {
      name: "tasks:display.showAssignees",
    });
    const prioritySwitch = screen.getByRole("menuitemcheckbox", {
      name: "tasks:display.showPriority",
    });
    expect(assigneeSwitch).toHaveAttribute("aria-checked", "false");
    expect(prioritySwitch).toHaveAttribute("aria-checked", "false");

    fireEvent.click(assigneeSwitch);
    expect(setters.setShowAssignees.mock.calls[0]?.[0]).toBe(true);
    expect(setters.setShowPriority).not.toHaveBeenCalled();

    // SPEC-2026-12-04 T6: "Hiện Agents được giao" toggle — independent of
    // the other switches, default-checked (defaults visible).
    const agentSwitch = screen.getByRole("menuitemcheckbox", {
      name: "tasks:display.showAgentAssignments",
    });
    expect(agentSwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(agentSwitch);
    expect(setters.setShowAgentAssignments.mock.calls[0]?.[0]).toBe(false);
    expect(setters.setShowSubtaskCards).not.toHaveBeenCalled();
  });
});
