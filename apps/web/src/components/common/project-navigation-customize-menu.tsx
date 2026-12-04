import { SlidersHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/menu";
import {
  getProjectViewEntries,
  type ProjectViewEntry,
} from "@/components/common/project-view-entries";
import { cn } from "@/lib/cn";
import { useProjectNavigationPreferences } from "@/store/project-navigation-preferences";

type ProjectNavigationCustomizeMenuProps = {
  workspaceId: string;
  userId: string | null | undefined;
  /** Mind Map only appears when the workspace integration is enabled. */
  showMindMap: boolean;
  variant?: "desktop" | "mobile";
};

/**
 * T4: always-reachable navigation visibility control. Desktop uses a compact
 * icon in the tab strip; mobile gets a named action at the end of the View
 * group. The checklist is grouped by Views and Apps and always offers reset.
 */
export default function ProjectNavigationCustomizeMenu({
  workspaceId,
  userId,
  showMindMap,
  variant = "desktop",
}: ProjectNavigationCustomizeMenuProps) {
  const { t } = useTranslation("embedded");
  const { t: tGoals } = useTranslation("goals");
  const { isViewHidden, setViewHidden, resetToDefaults } =
    useProjectNavigationPreferences(userId, workspaceId);

  const entries = getProjectViewEntries(t, tGoals).filter(
    (entry) => entry.key !== "mindmap" || showMindMap,
  );
  const viewEntries = entries.filter((entry) => entry.group === "views");
  const appEntries = entries.filter((entry) => entry.group === "apps");
  const triggerLabel =
    variant === "mobile" ? t("navCustomizeAction") : t("navCustomize");

  const renderEntries = (groupEntries: ProjectViewEntry[]) =>
    groupEntries.map((entry) => (
      <DropdownMenuCheckboxItem
        key={entry.key}
        closeOnClick={false}
        checked={!isViewHidden(entry.key)}
        onCheckedChange={(checked) => setViewHidden(entry.key, !checked)}
        className="min-h-11 rounded-md text-sm sm:min-h-8"
      >
        {entry.label}
      </DropdownMenuCheckboxItem>
    ));

  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            aria-label={triggerLabel}
            className={cn(
              "inline-flex items-center rounded-md outline-none hover:bg-accent hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
              variant === "mobile"
                ? "min-h-11 w-full justify-start gap-2 px-2 text-left text-sm text-foreground"
                : "h-6 shrink-0 justify-center gap-1 whitespace-nowrap px-1.5 text-xs text-muted-foreground pointer-coarse:h-11 pointer-coarse:w-11",
            )}
          />
        }
      >
        <SlidersHorizontal className="size-3.5" />
        {variant === "mobile" ? triggerLabel : t("navCustomize")}
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={variant === "mobile" ? "start" : "end"}
        className={variant === "mobile" ? "w-64" : "w-56"}
      >
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t("navGroupViews")}</DropdownMenuLabel>
          {renderEntries(viewEntries)}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuGroup>
          <DropdownMenuLabel>{t("appGroupApps")}</DropdownMenuLabel>
          {renderEntries(appEntries)}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem
          className="min-h-11 rounded-md text-sm sm:min-h-8"
          onClick={() => resetToDefaults()}
        >
          {t("navRestoreDefaults")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
