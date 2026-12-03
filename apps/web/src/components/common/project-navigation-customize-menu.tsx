import { SlidersHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  getProjectViewEntries,
  type ProjectViewEntry,
} from "@/components/common/project-view-entries";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import {
  type ProjectNavigationViewKey,
  useProjectNavigationPreferences,
} from "@/store/project-navigation-preferences";

type ProjectNavigationCustomizeMenuProps = {
  workspaceId: string;
  userId: string | null | undefined;
  /** Mind Map only appears when the workspace integration is enabled. */
  showMindMap: boolean;
};

/**
 * SPEC-2026-12-04 T4: always-reachable customization entry point for the
 * project shell's view shortcuts. Hiding a view removes only its shortcut;
 * this menu itself is never hideable, so a user can always undo.
 */
export default function ProjectNavigationCustomizeMenu({
  workspaceId,
  userId,
  showMindMap,
}: ProjectNavigationCustomizeMenuProps) {
  const { t } = useTranslation("embedded");
  const { t: tGoals } = useTranslation("goals");
  const { isViewHidden, setViewHidden } = useProjectNavigationPreferences(
    userId,
    workspaceId,
  );

  const entries = getProjectViewEntries(t, tGoals).filter(
    (entry) => entry.key !== "mindmap" || showMindMap,
  );

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={t("navCustomize")}
            className="inline-flex h-6 shrink-0 items-center justify-center gap-1 rounded-md px-1.5 text-muted-foreground text-xs outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-11 pointer-coarse:w-11"
          />
        }
      >
        <SlidersHorizontal className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        {entries.map((entry: ProjectViewEntry) => (
          <DropdownMenuCheckboxItem
            key={entry.key}
            closeOnClick={false}
            checked={!isViewHidden(entry.key)}
            onCheckedChange={(checked) =>
              setViewHidden(entry.key as ProjectNavigationViewKey, !checked)
            }
            className="min-h-11 rounded-md text-sm sm:min-h-8"
          >
            {entry.label}
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
