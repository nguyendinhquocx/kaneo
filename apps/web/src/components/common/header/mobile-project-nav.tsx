import {
  BookOpen,
  Calendar,
  CalendarDays,
  Check,
  FileText,
  Menu,
  Network,
  Plus,
  Sheet,
  SquareKanban,
  Target,
} from "lucide-react";
import { useTranslation } from "react-i18next";
import {
  getProjectViewEntries,
  type ProjectViewEntry,
} from "@/components/common/project-view-entries";
import { useAuth } from "@/components/providers/auth-provider/hooks/use-auth";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import icons from "@/constants/project-icons";
import useGetProjects from "@/hooks/queries/project/use-get-projects";
import { cn } from "@/lib/cn";
import {
  type ProjectNavigationViewKey,
  useProjectNavigationPreferences,
} from "@/store/project-navigation-preferences";

type MobileProjectNavProps = {
  workspaceId: string;
  projectId: string;
  activeView:
    | "backlog"
    | "board"
    | "gantt"
    | "docs"
    | "sheet"
    | "docsApp"
    | "mindmap"
    | "goals"
    | "calendar";
  onSelectBoard: () => void;
  onSelectBacklog: () => void;
  onSelectGantt: () => void;
  onSelectDocs: () => void;
  onSelectSheet: () => void;
  onSelectDocsApp: () => void;
  onSelectMindMap: () => void;
  onSelectGoals: () => void;
  onSelectCalendar: () => void;
  showMindMap: boolean;
  onSelectProject: (projectId: string) => void;
  onAddProject: () => void;
};

// SPEC-2026-10-31: five views now share this picker, laid out on a 2-column
// grid so every item keeps a comfortable hit area down to 320px wide. On
// coarse pointers every target must be at least 44x44px; desktop switcher
// sizes are untouched.
const VIEW_GRID_CLASSES = "grid grid-cols-2 gap-1 pointer-coarse:gap-2";
const VIEW_ITEM_CLASSES =
  "flex w-full min-h-[36px] items-center justify-center gap-1 whitespace-nowrap rounded-md border px-2 text-xs font-medium transition-colors pointer-coarse:min-h-[44px]";

const ICON_BY_VIEW_KEY: Record<
  ProjectNavigationViewKey,
  typeof Menu | undefined
> = {
  backlog: undefined,
  board: SquareKanban,
  gantt: CalendarDays,
  docs: FileText,
  sheet: Sheet,
  docsApp: BookOpen,
  mindmap: Network,
  goals: Target,
  calendar: Calendar,
};

export default function MobileProjectNav({
  workspaceId,
  projectId,
  activeView,
  onSelectBoard,
  onSelectBacklog,
  onSelectGantt,
  onSelectDocs,
  onSelectSheet,
  onSelectDocsApp,
  onSelectMindMap,
  onSelectGoals,
  onSelectCalendar,
  showMindMap,
  onSelectProject,
  onAddProject,
}: MobileProjectNavProps) {
  const { t } = useTranslation("embedded");
  const { t: tGoals } = useTranslation("goals");
  const { user } = useAuth();
  const { data: projects = [] } = useGetProjects({ workspaceId });
  const { isViewHidden, setViewHidden } = useProjectNavigationPreferences(
    user?.id ?? null,
    workspaceId,
  );

  // SPEC-2026-12-04 T4: hidden views lose only their picker shortcut; the
  // customize section below always lists every entry so hiding is undoable.
  const allEntries = getProjectViewEntries(t, tGoals).filter(
    (entry: ProjectViewEntry) => entry.key !== "mindmap" || showMindMap,
  );
  const shortcutEntries = allEntries.filter(
    (entry) => !isViewHidden(entry.key),
  );

  const viewShortcuts = shortcutEntries.filter(
    (entry) => entry.group === "views",
  );
  const appShortcuts = shortcutEntries.filter(
    (entry) => entry.group === "apps",
  );

  const renderShortcut = (view: {
    key: ProjectNavigationViewKey;
    label: string;
    icon?: typeof Menu;
    onSelect: () => void;
  }) => {
    const Icon = view.icon;
    return (
      <button
        key={view.key}
        type="button"
        aria-current={activeView === view.key ? "true" : undefined}
        onClick={view.onSelect}
        className={cn(
          VIEW_ITEM_CLASSES,
          activeView === view.key
            ? "border-border bg-secondary text-foreground"
            : "border-transparent text-muted-foreground hover:bg-accent",
        )}
      >
        {Icon ? <Icon className="size-3.5" /> : null}
        {view.label}
      </button>
    );
  };

  const VIEW_SELECTORS: Record<ProjectNavigationViewKey, () => void> = {
    backlog: onSelectBacklog,
    board: onSelectBoard,
    gantt: onSelectGantt,
    docs: onSelectDocs,
    sheet: onSelectSheet,
    docsApp: onSelectDocsApp,
    mindmap: onSelectMindMap,
    goals: onSelectGoals,
    calendar: onSelectCalendar,
  };

  const views: Array<{
    key: typeof activeView;
    label: string;
    icon?: typeof Menu;
    onSelect: () => void;
  }> = viewShortcuts.map((entry) => ({
    key: entry.key,
    label: entry.label,
    icon: ICON_BY_VIEW_KEY[entry.key],
    onSelect: VIEW_SELECTORS[entry.key],
  }));

  const apps = appShortcuts.map((entry) => ({
    key: entry.key,
    label: entry.label,
    icon: ICON_BY_VIEW_KEY[entry.key],
    onSelect: VIEW_SELECTORS[entry.key],
  }));

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            variant="ghost"
            size="icon-xs"
            className="size-7 border border-transparent pointer-coarse:size-11"
            aria-label={t("projectNavigationLabel")}
          />
        }
      >
        <Menu className="size-4" />
      </PopoverTrigger>
      <PopoverContent align="start" className="w-72 p-2">
        <div className="space-y-3">
          <div className="space-y-1">
            <p className="px-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              View
            </p>
            <div className={VIEW_GRID_CLASSES}>{views.map(renderShortcut)}</div>
          </div>

          {/* SPEC-2026-12-04 T4: the customize entry point sits at the end
          of the View group, is always reachable and lists every view,
          including hidden ones — hiding a view removes only its shortcut
          above. */}
          <div className="space-y-1">
            <p className="px-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              {t("navCustomize")}
            </p>
            <div className="space-y-0.5">
              {allEntries.map((entry) => {
                const isVisible = !isViewHidden(entry.key);
                return (
                  <label
                    key={entry.key}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-foreground transition-colors hover:bg-accent pointer-coarse:min-h-[44px]"
                  >
                    <input
                      type="checkbox"
                      className="size-3.5 shrink-0 accent-primary"
                      checked={isVisible}
                      onChange={() => setViewHidden(entry.key, isVisible)}
                    />
                    {entry.label}
                  </label>
                );
              })}
            </div>
          </div>

          <div className="space-y-1">
            <p className="px-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              {t("appGroupApps")}
            </p>
            <div className={VIEW_GRID_CLASSES}>{apps.map(renderShortcut)}</div>
          </div>

          <div className="space-y-1">
            <p className="px-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              Projects
            </p>
            <div className="max-h-56 space-y-0.5 overflow-y-auto">
              {(projects ?? []).map((project) => {
                const Icon =
                  icons[project.icon as keyof typeof icons] || icons.Layout;
                const isCurrentProject = project.id === projectId;

                return (
                  <button
                    key={project.id}
                    type="button"
                    aria-current={isCurrentProject ? "true" : undefined}
                    onClick={() => onSelectProject(project.id)}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm transition-colors pointer-coarse:min-h-[44px]",
                      isCurrentProject
                        ? "bg-accent text-foreground"
                        : "text-muted-foreground hover:bg-accent hover:text-foreground",
                    )}
                  >
                    <Icon className="size-3.5" />
                    <span className="flex-1 truncate">{project.name}</span>
                    {isCurrentProject && <Check className="size-3.5" />}
                  </button>
                );
              })}
            </div>
          </div>

          <button
            type="button"
            onClick={onAddProject}
            className="flex w-full items-center gap-2 rounded-md border border-border px-2 py-1.5 text-left text-sm text-foreground transition-colors hover:bg-accent pointer-coarse:min-h-[44px]"
          >
            <Plus className="size-3.5" />
            Add project
          </button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
