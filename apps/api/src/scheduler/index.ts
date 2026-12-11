import { Cron } from "croner";
import { sweepExpiredPendingDocumentAssets } from "../storage/cleanup-assets";
import { sweepPendingUploadCleanup } from "../storage/document-asset-lifecycle";
import { sweepExpiredOwnerMutationReceipts } from "../task/owner-mutation-receipt";
import { checkDueDateReminders } from "./due-date-reminders";
import { checkProjectWebhookReminders } from "./project-webhook-reminders";

const jobs: Cron[] = [];

/**
 * SPEC-2026-12-06 T4 (self-review F5): periodic durable cleanup for the
 * document asset lifecycle. Bounded sweeps run even when no upload has
 * succeeded recently (abandoned drafts, crash-after-copy); each sweep is
 * isolated so one failure never blocks the other. Logs carry counts only.
 */
export async function runAssetLifecycleSweeps(): Promise<void> {
  try {
    const intents = await sweepPendingUploadCleanup();
    if (intents.processed > 0) {
      console.info(
        `🧹 Upload cleanup sweep processed ${intents.processed} intents, deleted ${intents.deleted} objects`,
      );
    }
  } catch (error) {
    console.error("Upload cleanup sweep failed", error);
  }
  try {
    const assets = await sweepExpiredPendingDocumentAssets();
    if (assets.processed > 0) {
      console.info(
        `🧹 Pending document asset sweep processed ${assets.processed} assets, deleted ${assets.deleted}`,
      );
    }
  } catch (error) {
    console.error("Pending document asset sweep failed", error);
  }
}

export function initializeScheduler(): void {
  jobs.push(new Cron("*/5 * * * *", checkDueDateReminders));
  jobs.push(new Cron("*/5 * * * *", checkProjectWebhookReminders));
  jobs.push(
    new Cron("*/5 * * * *", async () => {
      try {
        const compacted = await sweepExpiredOwnerMutationReceipts();
        if (compacted > 0) {
          console.info(
            `🧹 Compacted ${compacted} expired owner mutation receipts`,
          );
        }
      } catch (error) {
        console.error("Owner mutation receipt retention sweep failed", error);
      }
    }),
  );
  jobs.push(new Cron("*/5 * * * *", runAssetLifecycleSweeps));
  console.log(
    "⏰ Scheduler started (due date and project webhook reminders every 5 minutes)",
  );
}

export function shutdownScheduler(): void {
  for (const job of jobs) {
    job.stop();
  }
  jobs.length = 0;
}
