import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import CalendarView from "@/components/calendar/calendar-view";
import ProjectLayout from "@/components/common/project-layout";
import PageTitle from "@/components/page-title";

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/workspace/$workspaceId/project/$projectId/calendar",
)({
  component: RouteComponent,
});

// SPEC-2026-12-02 T3: project-shell entry point for the workspace Calendar.
// The workspaceId only selects the Mitra integration configuration;
// embedded content and its authorization stay Mitra-controlled, so this
// route grants no permission and carries no workspace-scope label.
function RouteComponent() {
  const { t } = useTranslation("embedded");
  const { projectId, workspaceId } = Route.useParams();

  return (
    <ProjectLayout
      projectId={projectId}
      workspaceId={workspaceId}
      activeView="calendar"
    >
      <PageTitle title={t("calendarPageTitle")} hideAppName />
      <div className="h-full min-h-0 overflow-hidden">
        <CalendarView workspaceId={workspaceId} />
      </div>
    </ProjectLayout>
  );
}
