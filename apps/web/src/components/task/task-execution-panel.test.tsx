import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionNotConfiguredError } from "@/fetchers/execution/get-task-runs";
import { ReviewTaskRunError } from "@/fetchers/execution/review-task-run";
import TaskExecutionPanel from "./task-execution-panel";

const useGetTaskRuns = vi.fn();
const useGetTaskRunEvidence = vi.fn();
const useGetExecutionAgents = vi.fn();
const useGetExecutionManifest = vi.fn();
const useReviewTaskRun = vi.fn();
const reconcileMock = vi.hoisted(() => vi.fn());

vi.mock("@/hooks/queries/execution/use-get-task-runs", () => ({
  default: (taskId: string, enabled: boolean) =>
    useGetTaskRuns(taskId, enabled),
}));
vi.mock("@/hooks/queries/execution/use-get-task-run-evidence", () => ({
  default: (taskId: string, runId: string | undefined) =>
    useGetTaskRunEvidence(taskId, runId),
}));
vi.mock("@/hooks/queries/execution/use-get-execution-agents", () => ({
  default: () => useGetExecutionAgents(),
}));
vi.mock("@/hooks/queries/execution/use-get-execution-manifest", () => ({
  default: (projectId: string) => useGetExecutionManifest(projectId),
}));
vi.mock("@/hooks/mutations/execution/use-review-task-run", () => ({
  default: () => useReviewTaskRun(),
}));
vi.mock("@/fetchers/execution/reconcile-phase-projections", () => ({
  default: reconcileMock,
  ReconcilePhaseProjectionsError: class ReconcilePhaseProjectionsError extends Error {
    constructor(
      readonly kind: "business" | "ambiguous",
      message: string,
      readonly status: number | null,
      readonly rawBody: string,
    ) {
      super(message);
    }
  },
}));
vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({ canReviewExecutions: () => true }),
}));
vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const run = {
  id: "run-1",
  taskId: "task-1",
  manifestId: "manifest-1",
  manifestVersion: 2,
  protocolVersion: 1,
  repositoryOwner: "owner",
  repositoryName: "repo",
  baseBranch: "main",
  state: "in_review",
  role: "implement",
  agentPrincipalId: "agent-1",
  hostId: "pi-laptop",
  branchName: "pi-laptop/task-1-run-1-worker",
  scope: ["apps/web/src"],
  baseSha: "a".repeat(40),
  commitSha: "b".repeat(40),
  prNumber: null,
  prUrl: null,
  prState: null,
  evidence: {},
  blocker: null,
  nextAction: null,
  leaseEpoch: 1,
  leaseActive: false,
  leaseExpiresAt: "2026-08-11T00:00:00.000Z",
  lastHeartbeatAt: "2026-08-11T00:00:00.000Z",
  createdAt: "2026-08-11T00:00:00.000Z",
  updatedAt: "2026-08-11T00:00:00.000Z",
};

const manifest = {
  id: "manifest-1",
  projectId: "project-1",
  repositoryOwner: "owner",
  repositoryName: "repo",
  baseBranch: "main",
  docs: [],
  verificationProfile: "web",
  allowedAgentIds: ["agent-1"],
  policy: {},
  manifestVersion: 2,
  protocolVersion: 1,
  createdAt: "2026-08-11T00:00:00.000Z",
  updatedAt: "2026-08-11T00:00:00.000Z",
};

type PanelRun = Omit<typeof run, "commitSha"> & { commitSha: string | null };

function setupPanel(
  runRecord: PanelRun = run,
  mutateAsync = vi.fn().mockResolvedValue(run),
) {
  useGetTaskRuns.mockReturnValue({
    data: [runRecord],
    isLoading: false,
    isError: false,
  });
  useGetTaskRunEvidence.mockReturnValue({
    data: [],
    isLoading: false,
    isError: false,
  });
  useGetExecutionAgents.mockReturnValue({ data: [] });
  useGetExecutionManifest.mockReturnValue({ data: manifest });
  useReviewTaskRun.mockReturnValue({ mutateAsync, isPending: false });
  render(<TaskExecutionPanel taskId="task-1" projectId="project-1" />);
  fireEvent.click(
    screen.getByRole("button", {
      name: "tasks:detail.execution.toggle",
    }),
  );
  return mutateAsync;
}

function fillApprovalEvidence() {
  fireEvent.change(
    screen.getByLabelText("tasks:detail.execution.review.verificationProfile"),
    { target: { value: "web" } },
  );
  fireEvent.change(
    screen.getByLabelText("tasks:detail.execution.review.changedFiles"),
    { target: { value: "apps/web/src/task.ts" } },
  );
  fireEvent.change(
    screen.getByLabelText("tasks:detail.execution.review.commands"),
    { target: { value: "pnpm test" } },
  );
  fireEvent.click(
    screen.getByLabelText("tasks:detail.execution.review.diffWithinScope"),
  );
  fireEvent.click(
    screen.getByLabelText("tasks:detail.execution.review.branchValid"),
  );
  fireEvent.click(
    screen.getByLabelText("tasks:detail.execution.review.testsPassed"),
  );
}

beforeEach(() => {
  reconcileMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("TaskExecutionPanel", () => {
  it("does not mount or request runs when the project has no manifest", () => {
    useGetTaskRuns.mockReturnValue({
      data: [],
      isLoading: false,
      isError: true,
      error: new ExecutionNotConfiguredError(),
    });
    useGetTaskRunEvidence.mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
    });
    useGetExecutionAgents.mockReturnValue({ data: [] });
    useGetExecutionManifest.mockReturnValue({ data: null });
    useReviewTaskRun.mockReturnValue({
      mutateAsync: vi.fn(),
      isPending: false,
    });

    const { container } = render(
      <TaskExecutionPanel taskId="task-1" projectId="project-1" />,
    );
    expect(container.querySelector("section")).toBeNull();
    expect(screen.queryByText("tasks:detail.execution.error")).toBeNull();
    expect(useGetTaskRuns).toHaveBeenCalledWith("task-1", false);
  });

  it("waits for manifest resolution without flashing a panel or requesting runs", () => {
    useGetTaskRuns.mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
    });
    useGetTaskRunEvidence.mockReturnValue({ data: [], isLoading: false });
    useGetExecutionAgents.mockReturnValue({ data: [] });
    useGetExecutionManifest.mockReturnValue({
      data: undefined,
      isLoading: true,
    });
    useReviewTaskRun.mockReturnValue({
      mutateAsync: vi.fn(),
      isPending: false,
    });

    const { container } = render(
      <TaskExecutionPanel taskId="task-1" projectId="project-1" />,
    );

    expect(container.querySelector("section")).toBeNull();
    expect(useGetTaskRuns).toHaveBeenCalledWith("task-1", false);
  });

  it("shows parent review controls and submits bounded verification evidence", async () => {
    const mutateAsync = vi.fn().mockResolvedValue(run);
    useGetTaskRuns.mockReturnValue({
      data: [run],
      isLoading: false,
      isError: false,
    });
    useGetTaskRunEvidence.mockReturnValue({
      data: [],
      isLoading: false,
      isError: false,
    });
    useGetExecutionAgents.mockReturnValue({
      data: [{ id: "agent-1", runtimeId: "pi-laptop", hostId: "pi-laptop" }],
    });
    useGetExecutionManifest.mockReturnValue({ data: manifest });
    useReviewTaskRun.mockReturnValue({ mutateAsync, isPending: false });

    render(<TaskExecutionPanel taskId="task-1" projectId="project-1" />);

    expect(useGetTaskRuns).toHaveBeenCalledWith("task-1", true);
    expect(screen.getByText("tasks:detail.execution.title")).toBeVisible();
    expect(
      screen.queryByRole("button", {
        name: "tasks:detail.execution.review.approve",
      }),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", {
        name: "tasks:detail.execution.toggle",
      }),
    );
    expect(
      screen.getByRole("button", {
        name: "tasks:detail.execution.review.approve",
      }),
    ).toBeVisible();

    fireEvent.change(
      screen.getByLabelText(
        "tasks:detail.execution.review.verificationProfile",
      ),
      {
        target: { value: "web" },
      },
    );
    fireEvent.change(
      screen.getByLabelText("tasks:detail.execution.review.changedFiles"),
      {
        target: {
          value: "apps/web/src/components/task/task-execution-panel.tsx",
        },
      },
    );
    fireEvent.change(
      screen.getByLabelText("tasks:detail.execution.review.commands"),
      {
        target: { value: "pnpm --filter @kaneo/web test -- --run" },
      },
    );
    fireEvent.click(
      screen.getByLabelText("tasks:detail.execution.review.diffWithinScope"),
    );
    fireEvent.click(
      screen.getByLabelText("tasks:detail.execution.review.branchValid"),
    );
    fireEvent.click(
      screen.getByLabelText("tasks:detail.execution.review.testsPassed"),
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "tasks:detail.execution.review.approve",
      }),
    );

    expect(mutateAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "task-1",
        runId: "run-1",
        idempotencyKey: expect.any(String),
        json: expect.objectContaining({
          decision: "approve",
          action: "none",
          reviewHeadSha: run.commitSha,
          verification: expect.objectContaining({
            verificationProfile: "web",
            changedFiles: [
              "apps/web/src/components/task/task-execution-panel.tsx",
            ],
            commands: ["pnpm --filter @kaneo/web test -- --run"],
            diffWithinScope: true,
            branchValid: true,
            testsPassed: true,
          }),
        }),
      }),
    );
  });

  it("keeps one review key and request body across projection recovery without sending client PR state", async () => {
    const mutateAsync = vi
      .fn()
      .mockRejectedValueOnce(
        new ReviewTaskRunError(
          "projection",
          "Projection work remains.",
          409,
          "{}",
          "projection_backlog",
          { eligible: 1, terminalFailed: 0 },
        ),
      )
      .mockResolvedValueOnce(run);
    reconcileMock.mockResolvedValue({
      displayPending: false,
      eligible: 0,
      terminalFailed: 0,
      drifted: 0,
      applied: 1,
      claimed: 1,
      failed: 0,
      rows: [],
    });
    setupPanel(run, mutateAsync);
    fillApprovalEvidence();
    fireEvent.change(
      screen.getByLabelText("tasks:detail.execution.review.action"),
      { target: { value: "merge" } },
    );
    fireEvent.change(
      screen.getByLabelText("tasks:detail.execution.review.prStatus"),
      { target: { value: "PASS" } },
    );
    fireEvent.change(
      screen.getByLabelText("tasks:detail.execution.review.prNumber"),
      { target: { value: "42" } },
    );
    fireEvent.change(
      screen.getByLabelText("tasks:detail.execution.review.prUrl"),
      { target: { value: "https://github.com/owner/repo/pull/42" } },
    );

    expect(
      screen.queryByLabelText("tasks:detail.execution.review.prState"),
    ).toBeNull();
    fireEvent.click(
      screen.getByRole("button", {
        name: "tasks:detail.execution.review.approve",
      }),
    );

    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(2));
    const firstRequest = mutateAsync.mock.calls[0]?.[0];
    const replayRequest = mutateAsync.mock.calls[1]?.[0];
    expect(firstRequest?.idempotencyKey).toEqual(replayRequest?.idempotencyKey);
    expect(firstRequest?.json).toEqual(replayRequest?.json);
    expect(firstRequest?.json).toMatchObject({
      reviewHeadSha: run.commitSha,
      prResult: {
        status: "PASS",
        operation: "merge",
        prNumber: 42,
        prUrl: "https://github.com/owner/repo/pull/42",
      },
    });
    expect(firstRequest?.json?.prResult).not.toHaveProperty("prState");
    expect(firstRequest?.json?.prResult).not.toHaveProperty("mergeCommitSha");
    expect(reconcileMock).toHaveBeenCalledWith({
      taskId: "task-1",
      resetFailed: false,
      excludeReset: [],
    });
  });

  it("fails closed without sending review when the run has no valid commit SHA", () => {
    const mutateAsync = setupPanel({ ...run, commitSha: null });
    fireEvent.change(
      screen.getByLabelText("tasks:detail.execution.review.reasonLabel"),
      { target: { value: "Please fix the failing test." } },
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: "tasks:detail.execution.review.reject",
      }),
    );

    expect(mutateAsync).not.toHaveBeenCalled();
    expect(
      screen.getByText("tasks:detail.execution.review.commitShaRequired"),
    ).toBeVisible();
  });

  it("stops after two consecutive projection ticks without progress", async () => {
    const mutateAsync = vi
      .fn()
      .mockRejectedValue(
        new ReviewTaskRunError(
          "projection",
          "Projection work remains.",
          409,
          "{}",
          "projection_backlog",
          { eligible: 1, terminalFailed: 0 },
        ),
      );
    reconcileMock.mockResolvedValue({
      displayPending: true,
      eligible: 1,
      terminalFailed: 0,
      drifted: 0,
      applied: 0,
      claimed: 0,
      failed: 0,
      rows: [],
    });
    setupPanel(run, mutateAsync);
    fillApprovalEvidence();
    fireEvent.click(
      screen.getByRole("button", {
        name: "tasks:detail.execution.review.approve",
      }),
    );

    await waitFor(() => expect(reconcileMock).toHaveBeenCalledTimes(2));
    expect(mutateAsync).toHaveBeenCalledTimes(1);
    expect(
      screen.getByText("tasks:detail.execution.review.recoveryStopped"),
    ).toBeVisible();
  });

  it("stops on the third projection 409 before starting another recovery chain", async () => {
    const projectionError = () =>
      new ReviewTaskRunError(
        "projection",
        "Projection work remains.",
        409,
        "{}",
        "projection_backlog",
        { eligible: 1, terminalFailed: 0 },
      );
    const mutateAsync = vi
      .fn()
      .mockRejectedValueOnce(projectionError())
      .mockRejectedValueOnce(projectionError())
      .mockRejectedValueOnce(projectionError());
    reconcileMock.mockResolvedValue({
      displayPending: false,
      eligible: 0,
      terminalFailed: 0,
      drifted: 0,
      applied: 1,
      claimed: 1,
      failed: 0,
      rows: [],
    });
    setupPanel(run, mutateAsync);
    fillApprovalEvidence();
    fireEvent.click(
      screen.getByRole("button", {
        name: "tasks:detail.execution.review.approve",
      }),
    );

    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(3));
    expect(reconcileMock).toHaveBeenCalledTimes(2);
    expect(
      screen.getByText("tasks:detail.execution.review.recoveryStopped"),
    ).toBeVisible();
  });

  it("surfaces worker and evidence query failures instead of hiding them", () => {
    useGetTaskRuns.mockReturnValue({
      data: [run],
      isLoading: false,
      isError: false,
    });
    useGetTaskRunEvidence.mockReturnValue({
      data: [],
      isLoading: false,
      isError: true,
    });
    useGetExecutionAgents.mockReturnValue({
      data: [],
      isError: true,
    });
    useGetExecutionManifest.mockReturnValue({ data: manifest });
    useReviewTaskRun.mockReturnValue({
      mutateAsync: vi.fn(),
      isPending: false,
    });

    render(<TaskExecutionPanel taskId="task-1" projectId="project-1" />);
    fireEvent.click(
      screen.getByRole("button", {
        name: "tasks:detail.execution.toggle",
      }),
    );

    expect(
      screen.getByText("tasks:detail.execution.agentsError"),
    ).toBeVisible();
    expect(
      screen.getByText("tasks:detail.execution.evidenceError"),
    ).toBeVisible();
  });
});
