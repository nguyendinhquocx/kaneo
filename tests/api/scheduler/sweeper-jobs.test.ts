import { describe, expect, it, vi } from "vitest";

// SPEC-2026-12-06 T4/F5: the periodic asset lifecycle job must invoke both
// bounded sweeps even with no new uploads, and one sweep failing must not
// block the other.

const mocks = vi.hoisted(() => ({
  sweepPendingUploadCleanup: vi.fn(async () => ({ processed: 2, deleted: 1 })),
  sweepExpiredPendingDocumentAssets: vi.fn(async () => ({
    processed: 3,
    deleted: 1,
  })),
}));

vi.mock("../../../apps/api/src/storage/document-asset-lifecycle", () => ({
  sweepPendingUploadCleanup: mocks.sweepPendingUploadCleanup,
}));
vi.mock("../../../apps/api/src/storage/cleanup-assets", () => ({
  sweepExpiredPendingDocumentAssets: mocks.sweepExpiredPendingDocumentAssets,
}));
vi.mock("../../../apps/api/src/task/owner-mutation-receipt", () => ({
  sweepExpiredOwnerMutationReceipts: vi.fn(async () => 0),
}));
vi.mock("../../../apps/api/src/scheduler/due-date-reminders", () => ({
  checkDueDateReminders: vi.fn(),
}));
vi.mock("../../../apps/api/src/scheduler/project-webhook-reminders", () => ({
  checkProjectWebhookReminders: vi.fn(),
}));

import { runAssetLifecycleSweeps } from "../../../apps/api/src/scheduler";

describe("runAssetLifecycleSweeps", () => {
  it("runs both sweeps with no upload activity", async () => {
    await runAssetLifecycleSweeps();
    expect(mocks.sweepPendingUploadCleanup).toHaveBeenCalledTimes(1);
    expect(mocks.sweepExpiredPendingDocumentAssets).toHaveBeenCalledTimes(1);
  });

  it("isolates failures: a failing intent sweep does not block the asset sweep", async () => {
    mocks.sweepPendingUploadCleanup.mockRejectedValueOnce(
      new Error("storage down"),
    );
    await expect(runAssetLifecycleSweeps()).resolves.toBeUndefined();
    expect(mocks.sweepExpiredPendingDocumentAssets).toHaveBeenCalledTimes(2);
  });
});
