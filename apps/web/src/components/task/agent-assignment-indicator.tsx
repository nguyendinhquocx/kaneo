import { useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/cn";

export type AgentAssignmentView = {
  title: string;
  host: string;
  online: boolean;
};

type AgentAssignmentIndicatorProps = {
  assignment: AgentAssignmentView;
  className?: string;
};

/**
 * SPEC-2026-12-04 T6 + SPEC-2026-12-06 T1: board/list/backlog agent
 * indicator. Resting visual stays dot + session title (owner Revision 1);
 * online/offline state is carried by the accessible name (never color or
 * hover only) and shown as text while focused or toggled open via
 * Enter/Space/click/tap. Interactions on the indicator never activate or
 * drag the host row.
 */
export default function AgentAssignmentIndicator({
  assignment,
  className,
}: AgentAssignmentIndicatorProps) {
  const { t } = useTranslation("tasks");
  const [pinnedOpen, setPinnedOpen] = useState(false);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const label = assignment.title || assignment.host;
  const hostHint = assignment.host
    ? t("detail.agentBinding.host", { host: assignment.host })
    : null;
  const statusText = assignment.online
    ? t("detail.agentBinding.online")
    : t("detail.agentBinding.offline");

  if (!label) {
    return null;
  }

  const accessibleName = hostHint
    ? `${label} · ${statusText} · ${hostHint}`
    : `${label} · ${statusText}`;
  const statusVisible = !dismissed && (pinnedOpen || focused);

  return (
    // biome-ignore lint/a11y/useSemanticElements: inline disclosure inside draggable task rows; a native button would inherit button chrome and break row layouts across board/list/backlog
    <span
      role="button"
      tabIndex={0}
      aria-expanded={statusVisible}
      aria-label={accessibleName}
      data-agent-assignment-indicator=""
      title={hostHint ? `${label} · ${hostHint}` : label}
      onFocus={() => {
        setFocused(true);
        setDismissed(false);
      }}
      onBlur={() => {
        setFocused(false);
        setDismissed(false);
      }}
      onClick={(e) => {
        e.stopPropagation();
        setDismissed(false);
        setPinnedOpen((value) => !value);
      }}
      onPointerDown={(e) => {
        e.stopPropagation();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          e.stopPropagation();
          setDismissed(false);
          setPinnedOpen((value) => !value);
        } else if (e.key === "Escape") {
          e.stopPropagation();
          setPinnedOpen(false);
          setDismissed(true);
        }
      }}
      className={cn(
        "inline-flex max-w-40 min-w-0 items-center gap-1.5 text-[10px] font-medium text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1 focus-visible:ring-offset-background",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn(
          "size-1.5 shrink-0 rounded-full",
          assignment.online ? "bg-emerald-500" : "bg-muted-foreground/60",
        )}
      />
      <span aria-hidden="true" className="truncate">
        {label}
      </span>
      {statusVisible && (
        <span aria-hidden="true" className="shrink-0 whitespace-nowrap">
          {statusText}
        </span>
      )}
    </span>
  );
}
