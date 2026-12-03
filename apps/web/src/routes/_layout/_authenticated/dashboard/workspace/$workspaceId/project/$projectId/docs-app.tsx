import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import ProjectLayout from "@/components/common/project-layout";
import EmbeddedFrame from "@/components/embedded/embedded-frame";
import PageTitle from "@/components/page-title";

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/workspace/$workspaceId/project/$projectId/docs-app",
)({
  component: RouteComponent,
});

// SPEC-2026-12-04 T3: project-shell entry point for the external Docs app.
// Exact route segment "docs-app" — never a substring of "/docs" — so the
// internal Vault view and this external app cannot bleed into each other.
// Clipboard read/write is allowed inside the frame; no project or task
// identifier is ever forwarded into the iframe, and the frame carries no
// sandbox attribute.
function RouteComponent() {
  const { t } = useTranslation("embedded");
  const { projectId, workspaceId } = Route.useParams();

  return (
    <ProjectLayout
      projectId={projectId}
      workspaceId={workspaceId}
      activeView="docsApp"
    >
      <PageTitle title={t("docsAppPageTitle")} hideAppName />
      <div className="h-full min-h-0 overflow-hidden">
        <EmbeddedFrame
          src="https://docs.quoc.app/"
          externalUrl="https://docs.quoc.app/"
          title={t("docsAppFrameTitle")}
          allow="clipboard-read; clipboard-write"
          showToolbar
        />
      </div>
    </ProjectLayout>
  );
}
