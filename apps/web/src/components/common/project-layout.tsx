import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  BookOpen,
  Calendar,
  CalendarDays,
  FileText,
  Network,
  Sheet,
  SquareKanban,
  SquircleDashed,
  Target,
} from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import MobileProjectNav from "@/components/common/header/mobile-project-nav";
import ProjectCrumbSelect from "@/components/common/header/project-crumb-select";
import WorkspaceCrumbSelect from "@/components/common/header/workspace-crumb-select";
import Layout from "@/components/common/layout";
import ProjectNavigationCustomizeMenu from "@/components/common/project-navigation-customize-menu";
import {
  getProjectViewEntries,
  type ProjectViewEntry,
} from "@/components/common/project-view-entries";
import { useAuth } from "@/components/providers/auth-provider/hooks/use-auth";
import CreateProjectModal from "@/components/shared/modals/create-project-modal";
import { Button } from "@/components/ui/button";
import { KbdSequence } from "@/components/ui/kbd";
import { SidebarTrigger } from "@/components/ui/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { shortcuts } from "@/constants/shortcuts";
import useEmbeddedServicesConfig from "@/hooks/queries/embedded-integration/use-embedded-services-config";
import useGetProject from "@/hooks/queries/project/use-get-project";
import { useProjectWebSocket } from "@/hooks/use-project-websocket";
import { cn } from "@/lib/cn";
import {
  type ProjectNavigationViewKey,
  useProjectNavigationPreferences,
} from "@/store/project-navigation-preferences";

// SPEC-2026-12-04 T3: project view union. "docs" is the internal Vault
// (label kept as Vault on every entry point); "sheet" and "docsApp" are the
// embedded external Sheet and Docs apps at /sheet and /docs-app.
type ProjectView =
  | "backlog"
  | "board"
  | "gantt"
  | "docs"
  | "sheet"
  | "docsApp"
  | "mindmap"
  | "goals"
  | "calendar";

// Exact URL path segment -> view. Segment matching is mandatory: substring
// matching made "/docs-app" resolve to the "docs" view, silently landing the
// Vault tab highlight on the wrong route.
const VIEW_BY_PATH_SEGMENT: Record<string, ProjectView> = {
  backlog: "backlog",
  board: "board",
  gantt: "gantt",
  mindmap: "mindmap",
  docs: "docs",
  sheet: "sheet",
  "docs-app": "docsApp",
  goals: "goals",
  calendar: "calendar",
};

// View -> route path suffix. "board" is the default landing route for any
// unknown or hidden view.
const ROUTE_SUFFIX_BY_VIEW: Record<ProjectNavigationViewKey, string> = {
  backlog: "backlog",
  board: "board",
  gantt: "gantt",
  docs: "docs",
  sheet: "sheet",
  docsApp: "docs-app",
  mindmap: "mindmap",
  goals: "goals",
  calendar: "calendar",
};

const VIEW_ICONS: Record<ProjectNavigationViewKey, typeof SquircleDashed> = {
  backlog: SquircleDashed,
  board: SquareKanban,
  gantt: CalendarDays,
  docs: FileText,
  sheet: Sheet,
  docsApp: BookOpen,
  mindmap: Network,
  goals: Target,
  calendar: Calendar,
};

type ProjectLayoutProps = {
  projectId: string;
  workspaceId: string;
  headerActions?: ReactNode;
  children: ReactNode;
  showViewSwitcher?: boolean;
  activeView?: ProjectView;
};

export default function ProjectLayout({
  projectId,
  workspaceId,
  headerActions,
  children,
  showViewSwitcher = true,
  activeView,
}: ProjectLayoutProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const { t } = useTranslation("embedded");
  const { t: tGoals } = useTranslation("goals");
  const { user } = useAuth();
  const userId = user?.id ?? null;
  const { isViewHidden } = useProjectNavigationPreferences(userId, workspaceId);
  const { data: project } = useGetProject({ id: projectId, workspaceId });
  const { data: embeddedServices, isSuccess: embeddedServicesLoaded } =
    useEmbeddedServicesConfig(workspaceId);
  const showMindMap =
    embeddedServicesLoaded && embeddedServices?.wisemapping?.enabled === true;
  const [isCreateProjectModalOpen, setIsCreateProjectModalOpen] =
    useState(false);
  const activeViewTabRef = useRef<HTMLButtonElement>(null);

  useProjectWebSocket(projectId);

  const segments = location.pathname.split("/").filter(Boolean);
  const resolvedView =
    activeView ?? VIEW_BY_PATH_SEGMENT[segments.at(-1) ?? ""] ?? "board";

  // Project switches can retain the current view, and a direct Mind Map
  // route can load before embedded config reveals its active tab.
  useEffect(() => {
    if (!showViewSwitcher) return;
    activeViewTabRef.current?.scrollIntoView?.({
      block: "nearest",
      inline: "nearest",
    });
  }, [resolvedView, projectId, showMindMap, showViewSwitcher]);

  const handleNavigateToBacklog = () => {
    navigate({
      to: "/dashboard/workspace/$workspaceId/project/$projectId/backlog",
      params: { workspaceId, projectId },
    });
  };

  const handleNavigateToBoard = () => {
    navigate({
      to: "/dashboard/workspace/$workspaceId/project/$projectId/board",
      params: { workspaceId, projectId },
    });
  };

  const handleNavigateToGantt = () => {
    navigate({
      to: "/dashboard/workspace/$workspaceId/project/$projectId/gantt",
      params: { workspaceId, projectId },
    });
  };

  const handleNavigateToDocs = () => {
    navigate({
      to: "/dashboard/workspace/$workspaceId/project/$projectId/docs",
      params: { workspaceId, projectId },
    });
  };

  const handleNavigateToView = (view: ProjectNavigationViewKey) => {
    navigate({
      to: `/dashboard/workspace/$workspaceId/project/$projectId/${ROUTE_SUFFIX_BY_VIEW[view]}`,
      params: { workspaceId, projectId },
    });
  };

  const handleNavigateToSheet = () => handleNavigateToView("sheet");

  const handleNavigateToDocsApp = () => handleNavigateToView("docsApp");

  const handleNavigateToMindMap = () => {
    navigate({
      to: "/dashboard/workspace/$workspaceId/project/$projectId/mindmap",
      params: { workspaceId, projectId },
    });
  };

  const handleNavigateToGoals = () => {
    navigate({
      to: "/dashboard/workspace/$workspaceId/project/$projectId/goals",
      params: { workspaceId, projectId },
    });
  };

  const handleNavigateToCalendar = () => {
    navigate({
      to: "/dashboard/workspace/$workspaceId/project/$projectId/calendar",
      params: { workspaceId, projectId },
    });
  };

  const handleProjectSwitch = (nextProjectId: string) => {
    // SPEC-2026-12-02 T3/T4 + SPEC-2026-12-04 T3: keep the current view
    // across a project switch even when its shortcut is hidden on the next
    // project — hiding removes only the shortcut, never the route. Vault
    // list lands on the new project's Vault LIST; no stale id ever leaks.
    const routeSuffix = ROUTE_SUFFIX_BY_VIEW[resolvedView] ?? "board";
    navigate({
      to: `/dashboard/workspace/$workspaceId/project/$projectId/${routeSuffix}`,
      params: {
        workspaceId,
        projectId: nextProjectId,
      },
      search: {},
    });
  };

  // SPEC-2026-12-04 T4: local per-user/per-workspace visibility prefs.
  // Hidden views lose only their shortcut; Mind Map additionally requires
  // the workspace integration to be enabled.
  const visibleViewEntries = useMemo(
    () =>
      getProjectViewEntries(t, tGoals).filter(
        (entry: ProjectViewEntry) =>
          !isViewHidden(entry.key) && (entry.key !== "mindmap" || showMindMap),
      ),
    [t, tGoals, isViewHidden, showMindMap],
  );

  return (
    <Layout>
      <Layout.Header className="h-11 border-border/80 px-2">
        <div className="flex w-full items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <SidebarTrigger className="-ml-1 h-7 w-7 cursor-pointer text-foreground/85 hover:text-foreground pointer-coarse:h-11 pointer-coarse:w-11" />
                </TooltipTrigger>
                <TooltipContent>
                  <p className="flex items-center gap-2 text-[10px]">
                    Toggle sidebar
                    <KbdSequence
                      keys={[
                        shortcuts.sidebar.prefix,
                        shortcuts.sidebar.toggle,
                      ]}
                    />
                  </p>
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>

            <div className="h-4 w-px shrink-0 bg-border/80" />

            <div className="hidden min-w-0 items-center gap-1 md:flex [&>*]:min-w-0 [&>*]:shrink [&_span.truncate]:min-w-0">
              <WorkspaceCrumbSelect />
              <span className="text-foreground/30 text-xs">/</span>
              <ProjectCrumbSelect
                workspaceId={workspaceId}
                projectId={projectId}
                projectName={project?.name}
                onSelectProject={handleProjectSwitch}
                onAddProject={() => setIsCreateProjectModalOpen(true)}
              />
            </div>

            <div className="md:hidden">
              <MobileProjectNav
                workspaceId={workspaceId}
                projectId={projectId}
                activeView={resolvedView}
                onSelectBacklog={handleNavigateToBacklog}
                onSelectBoard={handleNavigateToBoard}
                onSelectGantt={handleNavigateToGantt}
                onSelectDocs={handleNavigateToDocs}
                onSelectSheet={handleNavigateToSheet}
                onSelectDocsApp={handleNavigateToDocsApp}
                onSelectMindMap={handleNavigateToMindMap}
                onSelectGoals={handleNavigateToGoals}
                onSelectCalendar={handleNavigateToCalendar}
                showMindMap={showMindMap}
                onSelectProject={handleProjectSwitch}
                onAddProject={() => setIsCreateProjectModalOpen(true)}
              />
            </div>

            {showViewSwitcher && (
              // SPEC-2026-12-02 T3: only this view-navigation area scrolls
              // horizontally when the tabs outgrow the header. The active tab
              // scrolls into view on direct URL/reload/project switch too;
              // breadcrumb/headerActions never overlap the view strip.
              <div className="hidden h-8 max-w-full min-w-0 items-center gap-0.5 overflow-x-auto overflow-y-hidden rounded-lg border border-border/80 bg-background p-0.5 md:inline-flex">
                {visibleViewEntries.map((entry) => {
                  const Icon = VIEW_ICONS[entry.key];
                  const isActive = resolvedView === entry.key;
                  return (
                    <Button
                      key={entry.key}
                      variant={isActive ? "secondary" : "ghost"}
                      aria-current={isActive ? "true" : undefined}
                      size="xs"
                      onClick={() => handleNavigateToView(entry.key)}
                      ref={isActive ? activeViewTabRef : null}
                      className={cn(
                        "h-6 gap-1.5 rounded-md px-2 text-xs",
                        !isActive && "text-muted-foreground",
                      )}
                    >
                      <Icon className="size-3.5" />
                      {entry.label}
                    </Button>
                  );
                })}
                {/* SPEC-2026-12-04 T4: the customize entry point is never
                hideable — hiding removes only view shortcuts. */}
                <ProjectNavigationCustomizeMenu
                  workspaceId={workspaceId}
                  userId={userId}
                  showMindMap={showMindMap}
                />
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {headerActions}
          </div>
        </div>
      </Layout.Header>

      <Layout.Content>{children}</Layout.Content>

      <CreateProjectModal
        open={isCreateProjectModalOpen}
        onClose={() => setIsCreateProjectModalOpen(false)}
      />
    </Layout>
  );
}
