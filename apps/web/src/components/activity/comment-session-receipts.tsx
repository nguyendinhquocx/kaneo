import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { getShareCapability } from "@/components/share/share-capability";
import { Button } from "@/components/ui/button";
import {
  resendSessionMessage,
  type SessionMessageAttempt,
} from "@/fetchers/agent-session/session-messages";
import { useGetSessionMessageHistory } from "@/hooks/queries/agent-session/use-session-messages";
import { toast } from "@/lib/toast";

// SPEC-2026-12-06 T5: reloadable attempt history by comment ID. Every
// receipt state carries an explicit next action; fetch failure shows a
// retry and NEVER implies unsent/offline. `enqueued` means accepted into
// the recipient Pi process-local queue (may be lost on restart before the
// next prompt, never auto-replayed, not read). Resends after
// enqueued/unknown warn about possible duplicate/loss and use a fresh
// resendActionKey; replaying the same key returns the same attempt.
const STATE_KEYS: Record<string, string> = {
  queued: "sessionMention.receiptQueued",
  claimed: "sessionMention.receiptClaimed",
  enqueued: "sessionMention.receiptEnqueued",
  failed_before_send: "sessionMention.receiptFailedBeforeSend",
  stale: "sessionMention.receiptStale",
  expired: "sessionMention.receiptExpired",
  unknown: "sessionMention.receiptUnknown",
};

// Retry controls belong on the LATEST attempt per recipient only
// (Terra gate-11): an older expired attempt showing one-click retry
// would bypass the duplicate warning that the current enqueued/
// unknown attempt requires — the server decides on the latest row.
export function latestAttemptIdsByRecipient(
  attempts: SessionMessageAttempt[],
): Set<string> {
  const latest = new Map<string, string>();
  for (const attempt of attempts) {
    latest.set(attempt.recipientSessionId, attempt.messageId);
  }
  return new Set(latest.values());
}

function newActionKey(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function ReceiptsPanel({ commentId }: { commentId: string }) {
  const { t } = useTranslation("activity");
  const [confirmingKey, setConfirmingKey] = useState<string | null>(null);
  const [resendKeys, setResendKeys] = useState<Record<string, string>>({});
  const queryClient = useQueryClient();
  const { data, isError, isFetching, refetch } = useGetSessionMessageHistory(
    commentId,
    true,
  );

  const attempts = useMemo(() => data?.attempts ?? [], [data]);
  const latestAttemptIds = useMemo(
    () => latestAttemptIdsByRecipient(attempts),
    [attempts],
  );

  const resendMutation = useMutation({
    mutationFn: (input: {
      commentId: string;
      recipientSessionId: string;
      resendActionKey: string;
      expectedLatestAttemptId?: string;
    }) => resendSessionMessage(input),
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["session-message-history", commentId],
      });
    },
    onError: () => {
      toast.error(t("sessionMention.resendFailed"));
    },
  });

  const doResend = (attempt: SessionMessageAttempt) => {
    const key = resendKeys[attempt.messageId] ?? newActionKey();
    setResendKeys((prev) => ({ ...prev, [attempt.messageId]: key }));
    resendMutation.mutate(
      {
        commentId,
        recipientSessionId: attempt.recipientSessionId,
        resendActionKey: key,
        expectedLatestAttemptId: attempt.messageId,
      },
      {
        onSuccess: () => {
          setConfirmingKey(null);
          // Terra wake audit: a successful resend consumed this key;
          // keeping it makes the next explicit resend replay as a
          // duplicate instead of creating a fresh attempt. Transport
          // errors keep the key so retries stay idempotent.
          setResendKeys((prev) => {
            const next = { ...prev };
            delete next[attempt.messageId];
            return next;
          });
        },
      },
    );
  };

  return (
    <div className="mt-1 space-y-2">
      {isError && attempts.length === 0 ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span role="status">{t("sessionMention.loadFailed")}</span>
          <Button
            size="xs"
            variant="ghost"
            className="min-h-11 sm:min-h-8"
            disabled={isFetching}
            onClick={() => {
              void refetch();
            }}
          >
            {t("sessionMention.retry")}
          </Button>
        </div>
      ) : attempts.length === 0 &&
        !isFetching ? // Empty state renders inline beside the toggle button in the
      // parent (owner UAT 2026-12-12) — nothing to show here.
      null : (
        attempts.map((attempt) => {
          const stateKey =
            STATE_KEYS[attempt.state] ?? "sessionMention.receiptUnknown";
          const isLatestForRecipient = latestAttemptIds.has(attempt.messageId);
          const safeRetry =
            isLatestForRecipient &&
            (attempt.state === "failed_before_send" ||
              attempt.state === "expired");
          const warnResend =
            isLatestForRecipient &&
            (attempt.state === "enqueued" || attempt.state === "unknown");
          return (
            <div
              key={attempt.messageId}
              className="space-y-1 text-xs text-muted-foreground"
            >
              <p>
                <span className="font-medium text-foreground">
                  {attempt.recipientTitle ||
                    attempt.recipientSessionId.slice(0, 8)}
                </span>
                {attempt.recipientHost ? ` · ${attempt.recipientHost}` : ""}
                {" — "}
                {t(stateKey)}
              </p>
              <p>{t(`${stateKey}Next`)}</p>
              {safeRetry ? (
                <Button
                  size="xs"
                  variant="ghost"
                  className="min-h-11 sm:min-h-8"
                  disabled={resendMutation.isPending}
                  onClick={() => doResend(attempt)}
                >
                  {t("sessionMention.retrySend")}
                </Button>
              ) : null}
              {warnResend ? (
                confirmingKey === attempt.messageId ? (
                  <span className="flex flex-wrap items-center gap-2">
                    <span role="alert">
                      {t("sessionMention.resendWarning")}
                    </span>
                    <Button
                      size="xs"
                      variant="ghost"
                      className="min-h-11 sm:min-h-8"
                      disabled={resendMutation.isPending}
                      onClick={() => doResend(attempt)}
                    >
                      {t("sessionMention.resendConfirmed")}
                    </Button>
                  </span>
                ) : (
                  <Button
                    size="xs"
                    variant="ghost"
                    className="min-h-11 sm:min-h-8"
                    onClick={() => setConfirmingKey(attempt.messageId)}
                  >
                    {t("sessionMention.resend")}
                  </Button>
                )
              ) : null}
            </div>
          );
        })
      )}
      {isError && attempts.length > 0 ? (
        <div className="flex items-center gap-2 text-xs text-muted-foreground">
          <span role="status">{t("sessionMention.loadFailed")}</span>
          <Button
            size="xs"
            variant="ghost"
            className="min-h-11 sm:min-h-8"
            disabled={isFetching}
            onClick={() => {
              void refetch();
            }}
          >
            {t("sessionMention.retry")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export default function CommentSessionReceipts({
  commentId,
}: {
  commentId: string;
}) {
  const { t } = useTranslation("activity");
  const [open, setOpen] = useState(false);
  const shareCapability = getShareCapability();
  // Same query key as the panel below — react-query dedupes the fetch.
  const { data, isError, isFetching } = useGetSessionMessageHistory(
    commentId,
    open,
  );
  if (shareCapability) return null;
  const attempts = data?.attempts ?? [];
  const showEmptyInline =
    open && !isFetching && !isError && attempts.length === 0;
  return (
    <div className="px-3 pb-2">
      <div className="flex items-center gap-2">
        {showEmptyInline ? (
          <span className="truncate text-xs text-muted-foreground">
            {t("sessionMention.noAttempts")}
          </span>
        ) : null}
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          className="min-h-11 shrink-0 text-muted-foreground sm:min-h-8"
        >
          {t("sessionMention.deliveryStatus")}
        </Button>
      </div>
      {open && (attempts.length > 0 || isError) ? (
        <ReceiptsPanel commentId={commentId} />
      ) : null}
    </div>
  );
}
