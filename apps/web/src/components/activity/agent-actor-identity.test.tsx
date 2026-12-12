// SPEC-2026-11-30 post-handoff review hardening R1/F5: the agent identity
// trigger and the snapshot chip are ~44px touch targets, and the accessible
// (and visible) identity carries the FULL host — a long session title may
// truncate, but it can never push the host out of the row or the a11y name.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import AgentActorIdentity from "./agent-actor-identity";

const navigateSpy = vi.hoisted(() => vi.fn());

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) => {
      if (key === "activity:comment.agentSessionFallback") {
        return `Pi session ${vars?.id}`;
      }
      if (key === "activity:comment.atCommentTime") {
        return `At comment time: #${vars?.number} — ${vars?.title}`;
      }
      if (key === "activity:comment.executionRunLabel") {
        return `Execution run ${vars?.id}`;
      }
      return key;
    },
  }),
}));

vi.mock("@/components/ui/popover", () => ({
  Popover: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="popover-root">{children}</div>
  ),
  PopoverTrigger: ({
    children,
    ...props
  }: React.ButtonHTMLAttributes<HTMLButtonElement> & {
    children: React.ReactNode;
  }) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  PopoverContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigateSpy,
}));

vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

afterEach(() => cleanup());

const HOST = "pi-prodesk-host";
const TITLE = "a very long session title that should truncate before host";

function renderIdentity(actorOverrides: Record<string, unknown> = {}) {
  return render(
    <AgentActorIdentity
      actor={{
        actorType: "agent_session",
        sessionId: "session-id-1234",
        sessionTitle: TITLE,
        hostId: HOST,
        ...(actorOverrides as object),
      }}
    />,
  );
}

describe("AgentActorIdentity review hardening (R1/F5)", () => {
  it("keeps the full host in the identity trigger accessible name", () => {
    renderIdentity();
    const trigger = screen.getByRole("button", {
      name: new RegExp(
        `${TITLE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} · ${HOST}`,
      ),
    });
    expect(trigger).toBeVisible();
    expect(trigger.textContent).toContain(HOST);
  });

  it("gives the identity trigger and the snapshot chip ~44px touch targets", () => {
    const { container } = renderIdentity({
      bindingAtCreation: {
        taskId: "task-1",
        taskNumber: 53,
        taskTitle: "Letter quoc app",
        projectId: "project-1",
        workspaceId: "workspace-1",
      },
    });
    const targets = container.querySelectorAll<HTMLButtonElement>("button");
    const hitTargets = [...targets].filter((button) =>
      button.className.includes("min-h-[44px]"),
    );
    const labels = hitTargets.map((button) =>
      button.getAttribute("aria-label"),
    );
    // Identity trigger + snapshot chip both expose the ~44px target class.
    expect(hitTargets.length).toBeGreaterThanOrEqual(2);
    expect(labels.some((label) => label?.includes(HOST))).toBe(true);
    expect(
      labels.some((label) => label?.includes("At comment time: #53")),
    ).toBe(true);
  });

  it("renders the snapshot chip without pill surface/padding and keeps snapshot navigation", () => {
    navigateSpy.mockClear();
    const { container } = renderIdentity({
      bindingAtCreation: {
        taskId: "task-1",
        taskNumber: 53,
        taskTitle: "Letter quoc app",
        projectId: "project-1",
        workspaceId: "workspace-1",
      },
    });
    const chipButton = screen.getByRole<HTMLButtonElement>("button", {
      name: /At comment time: #53/,
    });
    // SPEC-2026-12-02 T2: chip surface is bare metadata — no muted pill
    // background, no pill radius, no underline hover cue on the button.
    expect(chipButton.className).not.toContain("bg-muted");
    expect(chipButton.className).not.toContain("rounded-full");
    expect(chipButton.className).not.toMatch(/(?:^|\s)px-/);
    expect(chipButton.className).not.toContain("hover:underline");
    expect(chipButton.className).not.toContain("underline-offset");
    // Still a perceivable keyboard focus + hover cue via ring/text color.
    expect(chipButton.className).toContain("focus-visible:ring-2");
    expect(chipButton.className).toContain("hover:text-foreground");
    expect(chipButton.className).toContain("min-h-[44px]");
    // Outer comment card surface untouched: the identity wrapper keeps its
    // own classes and the chip wrapper carries no background either.
    const chipWrapper = chipButton.parentElement as HTMLElement;
    expect(chipWrapper.className).not.toContain("bg-muted");
    expect(chipWrapper.className).not.toContain("rounded-full");
    expect(chipWrapper.className).not.toMatch(/(?:^|\s)px-/);

    fireEvent.click(chipButton);
    expect(navigateSpy).toHaveBeenCalledWith({
      to: "/dashboard/workspace/$workspaceId/project/$projectId/task/$taskId",
      params: {
        workspaceId: "workspace-1",
        projectId: "project-1",
        taskId: "task-1",
      },
    });
    expect(container).toBeTruthy();
  });

  it("keeps a pathological host fully readable inside the open popover", () => {
    const longHost = `host-${"x".repeat(320)}`;
    renderIdentity({ hostId: longHost });
    const popoverHost = screen.getByText(longHost);
    expect(popoverHost).toBeVisible();
    expect(popoverHost.className).toContain("break-all");
    expect(popoverHost.className).not.toContain("truncate");
  });

  it("keeps identity on one row: title truncates with ellipsis, host stays inline", () => {
    const { container } = renderIdentity();
    const trigger = container.querySelector("button");
    expect(trigger).not.toBeNull();
    const spans = trigger?.querySelectorAll("span") ?? [];
    // UAT 2026-12-12: one-row header — no flex-wrap/basis-full host drop;
    // the title span truncates (ellipsis) and the host keeps an inline
    // shrink-0 slot on the same row. Full text lives in the popover.
    expect(spans[0]?.className).toContain("min-w-0");
    expect(spans[0]?.className).toContain("truncate");
    const hostSpan = [...spans].find((span) =>
      span.textContent?.includes(HOST),
    );
    expect(hostSpan?.className).toContain("shrink-0");
    expect(hostSpan?.className).toContain("truncate");
    expect(hostSpan?.className).not.toContain("basis-full");
    expect(trigger?.className).not.toContain("flex-wrap");
    expect(trigger?.className).toContain("w-full");
    expect(trigger?.className).toContain("sm:w-auto");
  });
});
