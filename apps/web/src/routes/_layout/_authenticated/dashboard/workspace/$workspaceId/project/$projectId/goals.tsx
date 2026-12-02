import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import GoalsMatrix from "@/components/goals/goals-matrix";
import ProjectLayout from "@/components/common/project-layout";
import PageTitle from "@/components/page-title";

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/workspace/$workspaceId/project/$projectId/goals",
)({
  component: RouteComponent,
});

// SPEC-2026-12-02 T3: project-shell entry point for the workspace-wide
// Goals matrix. The data scope stays the whole workspace — the route is
// only navigation context, so the scope label says so explicitly.
function RouteComponent() {
  const { t } = useTranslation("goals");
  const { projectId, workspaceId } = Route.useParams();

  return (
    <ProjectLayout
      projectId={projectId}
      workspaceId={workspaceId}
      activeView="goals"
    >
      <PageTitle title={t("pageTitle")} hideAppName />
      <div className="flex h-full min-h-0 flex-col overflow-hidden">
        <p className="px-4 pt-2 text-xs text-muted-foreground">
          {t("workspaceScopeLabel")}
        </p>
        <div className="min-h-0 flex-1 overflow-y-auto">
          <GoalsMatrix workspaceId={workspaceId} />
        </div>
      </div>
    </ProjectLayout>
  );
}
