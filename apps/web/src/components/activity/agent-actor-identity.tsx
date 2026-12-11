// SPEC-2026-11-30: agent comment identity row + snapshot context chip.
// Inline attribution for the existing Activity comment card: identity +
// host inline, at most ONE context chip (the author's root-card snapshot at
// comment time), progressive disclosure via a click-triggered popover with
// a copyable session ID. Account-scoped labels only — never a "verified"
// badge. Human/GitHub/legacy rendering is untouched.

import { useNavigate } from "@tanstack/react-router";
import { Check, Copy, GitBranch, Link2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/cn";
import { toast } from "@/lib/toast";

export type AgentActorView = {
  actorType: "agent_session" | "execution_run";
  sessionId?: string;
  sessionTitle?: string;
  hostId?: string;
  executionContext?: {
    runId: string;
    taskRunId: string;
    leaseEpoch: number;
  };
  bindingAtCreation?: {
    taskId: string;
    taskNumber: number | null;
    taskTitle: string | null;
    projectId?: string;
    workspaceId?: string;
  };
};

function sessionDisplayName(actor: AgentActorView, fallbackName: string) {
  const title = (actor.sessionTitle ?? "").trim();
  return { name: title || fallbackName, host: actor.hostId ?? "" };
}

function AgentSessionPopover({
  actor,
  displayName,
  compact = false,
}: {
  actor: AgentActorView;
  displayName: { name: string; host: string };
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const sessionId = actor.sessionId ?? "";

  const copySessionId = async () => {
    setCopyFailed(false);
    try {
      await navigator.clipboard.writeText(sessionId);
      setCopied(true);
      toast.success(t("activity:comment.sessionIdCopied"));
      // Reset only after the promise resolved; a failure keeps the retryable
      // state instead of a false success flash.
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopyFailed(true);
      toast.error(t("activity:comment.copySessionIdFailed"));
    }
  };

  return (
    <Popover>
      <PopoverTrigger
        aria-label={`${displayName.name}${displayName.host ? ` · ${displayName.host}` : ""} — ${t("activity:comment.agentSessionDetails")}`}
        className={
          compact
            ? "flex min-h-7 min-w-0 max-w-full cursor-pointer items-center gap-x-1 rounded-sm text-left text-[11px] leading-4 font-medium text-muted-foreground outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70"
            : "flex min-h-[44px] w-full max-w-full min-w-0 cursor-pointer flex-wrap items-center gap-x-1 rounded-sm text-left text-sm font-medium text-foreground/92 outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-offset-2 focus-visible:ring-offset-background sm:w-auto"
        }
      >
        {/* Title truncates first; the host keeps its own visible spot so a
        long session title can never push the host out of the identity row.
        The full host also lives in the popover and the accessible name. */}
        <span className="min-w-0 max-w-full truncate">{displayName.name}</span>
        {displayName.host ? (
          <span
            className={
              compact
                ? "min-w-0 shrink-0 truncate text-muted-foreground/70"
                : "min-w-0 max-w-full shrink-0 basis-full break-all whitespace-normal text-muted-foreground/62 sm:max-w-[14rem] sm:basis-auto sm:truncate sm:whitespace-nowrap"
            }
          >
            · {displayName.host}
          </span>
        ) : null}
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-3">
        <p className="text-sm font-medium text-foreground leading-snug break-words whitespace-normal">
          {displayName.name}
        </p>
        {displayName.host ? (
          <p className="mt-1.5 break-all whitespace-normal text-xs text-muted-foreground">
            {displayName.host}
          </p>
        ) : null}
        <div className="mt-3 border-border border-t pt-3">
          <p className="text-xs text-muted-foreground">
            {t("activity:comment.fullSessionId")}
          </p>
          <p className="mt-1 max-h-20 overflow-y-auto font-mono text-xs break-all whitespace-pre-wrap text-foreground select-all">
            {sessionId}
          </p>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={copySessionId}
          className="mt-3 h-11 w-full gap-1.5 text-xs"
        >
          {copied ? (
            <Check className="size-3.5" aria-hidden />
          ) : (
            <Copy className="size-3.5" aria-hidden />
          )}
          {/* Owner UI contract: the button label itself flips to the
          translated success state after the clipboard promise resolves. */}
          {copied
            ? t("activity:comment.sessionIdCopied")
            : t("activity:comment.copySessionId")}
        </Button>
        {/* Success AND failure both announce through the live region so
        screen-reader users get feedback on every clipboard outcome. */}
        <p aria-live="polite" className="sr-only">
          {copied
            ? t("activity:comment.sessionIdCopied")
            : copyFailed
              ? t("activity:comment.copySessionIdFailed")
              : ""}
        </p>
      </PopoverContent>
    </Popover>
  );
}

function SnapshotCardChip({
  actor,
  compact = false,
}: {
  actor: AgentActorView;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const snapshot = actor.bindingAtCreation;
  if (!snapshot) return null;
  const label = t("activity:comment.atCommentTime", {
    number: snapshot.taskNumber ?? "?",
    title: snapshot.taskTitle ?? snapshot.taskId.slice(0, 8),
  });

  const openSnapshot = () => {
    // Open the SNAPSHOT card, never a re-resolved binding. Cross-project
    // navigation needs the projected workspace/project ids; without them
    // the chip degrades to a non-navigating label.
    if (!snapshot.projectId || !snapshot.workspaceId) return;
    void navigate({
      to: "/dashboard/workspace/$workspaceId/project/$projectId/task/$taskId",
      params: {
        workspaceId: snapshot.workspaceId,
        projectId: snapshot.projectId,
        taskId: snapshot.taskId,
      },
    });
  };

  const canNavigate = Boolean(snapshot.projectId && snapshot.workspaceId);

  return (
    // SPEC-2026-12-02 T2: the chip is metadata, not a pill control — no
    // background fill, pill radius or padding. The outer comment card
    // surface, the icon, the label and the snapshot navigation stay.
    <span className="inline-flex max-w-full min-w-0 items-center gap-1 text-xs text-muted-foreground">
      <Link2 className="size-3 shrink-0" aria-hidden />
      {canNavigate ? (
        <button
          type="button"
          onClick={openSnapshot}
          aria-label={label}
          className={
            compact
              ? "flex min-h-7 max-w-[16rem] min-w-0 cursor-pointer items-center truncate rounded-sm text-left text-[11px] outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70"
              : "flex min-h-[44px] max-w-[16rem] min-w-0 cursor-pointer items-center truncate rounded-sm text-left outline-none transition-colors hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-offset-2 focus-visible:ring-offset-background"
          }
          title={label}
        >
          {label}
        </button>
      ) : (
        <span className="max-w-[16rem] truncate" title={label}>
          {label}
        </span>
      )}
    </span>
  );
}

export default function AgentActorIdentity({
  actor,
  className,
  compact = false,
}: {
  actor: AgentActorView;
  className?: string;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  if (actor.actorType === "execution_run") {
    // Execution markers are account-scoped run labels, not interactive
    // identities: run id + host, session title appended when verified.
    const shortRunId = (actor.executionContext?.runId ?? "").slice(0, 8);
    const verifiedTitle = (actor.sessionTitle ?? "").trim();
    return (
      <span
        className={cn(
          "flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5",
          className,
        )}
      >
        <span
          className={cn(
            "inline-flex min-w-0 items-center gap-1 font-medium",
            compact ? "text-[11px] text-muted-foreground" : "text-sm text-foreground/92",
          )}
        >
          <GitBranch
            className="size-3.5 shrink-0 text-muted-foreground/70"
            aria-hidden
          />
          <span className="truncate">
            {t("activity:comment.executionRunLabel", { id: shortRunId })}
            {verifiedTitle ? (
              <span className="text-muted-foreground"> — {verifiedTitle}</span>
            ) : null}
            {actor.hostId ? (
              <span className="text-muted-foreground/62">
                {" "}
                · {actor.hostId}
              </span>
            ) : null}
          </span>
        </span>
      </span>
    );
  }

  const displayName = sessionDisplayName(
    actor,
    t("activity:comment.agentSessionFallback", {
      id: (actor.sessionId ?? "").slice(0, 8),
    }),
  );
  return (
    <span
      className={cn(
        "flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5",
        className,
      )}
    >
      <AgentSessionPopover actor={actor} displayName={displayName} compact={compact} />
      <SnapshotCardChip actor={actor} compact={compact} />
    </span>
  );
}
