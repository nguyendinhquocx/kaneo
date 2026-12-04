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
 * SPEC-2026-12-04 T6: board/list agent indicator. Green dot = online
 * heartbeat within the API's 90s threshold; gray dot = offline (binding
 * still active). The label shows the bound session's title — never an
 * agent/session identifier.
 */
export default function AgentAssignmentIndicator({
  assignment,
  className,
}: AgentAssignmentIndicatorProps) {
  const { t } = useTranslation("tasks");
  // Revision 1 T-r2: owner wants dot + name only — no background pill and
  // no online/offline text (the old label also leaked a raw i18n key since
  // the real strings live under tasks:detail.agentBinding.*).
  const label = assignment.title || assignment.host;
  const hostHint = assignment.host
    ? t("detail.agentBinding.host", { host: assignment.host })
    : null;

  if (!label) {
    return null;
  }

  return (
    <span
      role="img"
      aria-label={label}
      tabIndex={0}
      title={hostHint ? `${label} · ${hostHint}` : label}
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
    </span>
  );
}
