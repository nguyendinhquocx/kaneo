import { useLocation, useNavigate } from "@tanstack/react-router";
import {
  Calendar,
  CalendarDays,
  FileText,
  Network,
  SquareKanban,
  SquircleDashed,
  Target,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import MobileProjectNav from "@/components/common/header/mobile-project-nav";
import ProjectCrumbSelect from "@/components/common/header/project-crumb-select";
import WorkspaceCrumbSelect from "@/components/common/header/workspace-crumb-select";
import Layout from "@/components/common/layout";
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

type ProjectLayoutProps = {
  projectId: string;
  workspaceId: string;
  headerActions?: ReactNode;
  children: ReactNode;
  showViewSwitcher?: boolean;
  activeView?:
    | "backlog"
    | "board"
    | "gantt"
    | "docs"
    | "mindmap"
    | "goals"
    | "calendar";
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
  const { data: project } = useGetProject({ id: projectId, workspaceId });
  const { data: embeddedServices, isSuccess: embeddedServicesLoaded } =
    useEmbeddedServicesConfig(workspaceId);
  const showMindMap =
    embeddedServicesLoaded && embeddedServices?.wisemapping?.enabled === true;
  const [isCreateProjectModalOpen, setIsCreateProjectModalOpen] =
    useState(false);
  const activeViewTabRef = useRef<HTMLButtonElement>(null);

  useProjectWebSocket(projectId);

  const resolvedView =
    activeView ??
    (location.pathname.includes("/backlog")
      ? "backlog"
      : location.pathname.includes("/gantt")
        ? "gantt"
        : location.pathname.includes("/mindmap")
          ? "mindmap"
          : location.pathname.includes("/docs")
            ? "docs"
            : location.pathname.includes("/goals")
              ? "goals"
              : location.pathname.includes("/calendar")
                ? "calendar"
                : "board");

  // Project switches can retain the current view, so projectId must also
  // retrigger the reveal even when resolvedView itself stays unchanged.
  // biome-ignore lint/correctness/useExhaustiveDependencies: project changes need to reveal the same active tab again.
  useEffect(() => {
    if (!showViewSwitcher) return;
    activeViewTabRef.current?.scrollIntoView?.({
      block: "nearest",
      inline: "nearest",
    });
  }, [resolvedView, projectId, showViewSwitcher]);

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
    // SPEC-2026-12-02 T3/T4: keep the current view across a project
    // switch. Docs list and detail both land on the new project's Docs
    // LIST — the old document id never leaks into the other project.
    navigate({
      to:
        resolvedView === "backlog"
          ? "/dashboard/workspace/$workspaceId/project/$projectId/backlog"
          : resolvedView === "gantt"
            ? "/dashboard/workspace/$workspaceId/project/$projectId/gantt"
            : resolvedView === "mindmap" && showMindMap
              ? "/dashboard/workspace/$workspaceId/project/$projectId/mindmap"
              : resolvedView === "docs"
                ? "/dashboard/workspace/$workspaceId/project/$projectId/docs"
                : resolvedView === "goals"
                  ? "/dashboard/workspace/$workspaceId/project/$projectId/goals"
                  : resolvedView === "calendar"
                    ? "/dashboard/workspace/$workspaceId/project/$projectId/calendar"
                    : "/dashboard/workspace/$workspaceId/project/$projectId/board",
      params: {
        workspaceId,
        projectId: nextProjectId,
      },
      search: {},
    });
  };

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
                <Button
                  variant={resolvedView === "backlog" ? "secondary" : "ghost"}
                  aria-current={resolvedView === "backlog" ? "true" : undefined}
                  size="xs"
                  onClick={handleNavigateToBacklog}
                  ref={resolvedView === "backlog" ? activeViewTabRef : null}
                  className={cn(
                    "h-6 gap-1.5 rounded-md px-2 text-xs",
                    resolvedView !== "backlog" && "text-muted-foreground",
                  )}
                >
                  <SquircleDashed className="size-3.5" />
                  Backlog
                </Button>
                <Button
                  variant={resolvedView === "board" ? "secondary" : "ghost"}
                  aria-current={resolvedView === "board" ? "true" : undefined}
                  size="xs"
                  onClick={handleNavigateToBoard}
                  ref={resolvedView === "board" ? activeViewTabRef : null}
                  className={cn(
                    "h-6 gap-1.5 rounded-md px-2 text-xs",
                    resolvedView !== "board" && "text-muted-foreground",
                  )}
                >
                  <SquareKanban className="size-3.5" />
                  Tasks
                </Button>
                <Button
                  variant={resolvedView === "gantt" ? "secondary" : "ghost"}
                  aria-current={resolvedView === "gantt" ? "true" : undefined}
                  size="xs"
                  onClick={handleNavigateToGantt}
                  ref={resolvedView === "gantt" ? activeViewTabRef : null}
                  className={cn(
                    "h-6 gap-1.5 rounded-md px-2 text-xs",
                    resolvedView !== "gantt" && "text-muted-foreground",
                  )}
                >
                  <CalendarDays className="size-3.5" />
                  Gantt
                </Button>
                <Button
                  variant={resolvedView === "docs" ? "secondary" : "ghost"}
                  aria-current={resolvedView === "docs" ? "true" : undefined}
                  size="xs"
                  onClick={handleNavigateToDocs}
                  ref={resolvedView === "docs" ? activeViewTabRef : null}
                  className={cn(
                    "h-6 gap-1.5 rounded-md px-2 text-xs",
                    resolvedView !== "docs" && "text-muted-foreground",
                  )}
                >
                  <FileText className="size-3.5" />
                  Docs
                </Button>
                {showMindMap && (
                  <Button
                    variant={resolvedView === "mindmap" ? "secondary" : "ghost"}
                    aria-current={
                      resolvedView === "mindmap" ? "true" : undefined
                    }
                    size="xs"
                    onClick={handleNavigateToMindMap}
                    ref={resolvedView === "mindmap" ? activeViewTabRef : null}
                    className={cn(
                      "h-6 gap-1.5 rounded-md px-2 text-xs",
                      resolvedView !== "mindmap" && "text-muted-foreground",
                    )}
                  >
                    <Network className="size-3.5" />
                    {t("mindMapPageTitle")}
                  </Button>
                )}
                <Button
                  variant={resolvedView === "goals" ? "secondary" : "ghost"}
                  aria-current={resolvedView === "goals" ? "true" : undefined}
                  size="xs"
                  onClick={handleNavigateToGoals}
                  ref={resolvedView === "goals" ? activeViewTabRef : null}
                  className={cn(
                    "h-6 gap-1.5 rounded-md px-2 text-xs",
                    resolvedView !== "goals" && "text-muted-foreground",
                  )}
                >
                  <Target className="size-3.5" />
                  {tGoals("pageTitle")}
                </Button>
                <Button
                  variant={resolvedView === "calendar" ? "secondary" : "ghost"}
                  aria-current={
                    resolvedView === "calendar" ? "true" : undefined
                  }
                  size="xs"
                  onClick={handleNavigateToCalendar}
                  ref={resolvedView === "calendar" ? activeViewTabRef : null}
                  className={cn(
                    "h-6 gap-1.5 rounded-md px-2 text-xs",
                    resolvedView !== "calendar" && "text-muted-foreground",
                  )}
                >
                  <Calendar className="size-3.5" />
                  {t("calendarPageTitle")}
                </Button>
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
