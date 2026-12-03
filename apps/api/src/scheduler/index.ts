import { Cron } from "croner";
import { sweepExpiredOwnerMutationReceipts } from "../task/owner-mutation-receipt";
import { checkDueDateReminders } from "./due-date-reminders";
import { checkProjectWebhookReminders } from "./project-webhook-reminders";

const jobs: Cron[] = [];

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
