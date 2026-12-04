import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import ProjectLayout from "@/components/common/project-layout";
import EmbeddedFrame from "@/components/embedded/embedded-frame";
import { useAuth } from "@/components/providers/auth-provider/hooks/use-auth";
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
// Revision 1 T-r3: persistence keeps the open document across tab switches
// and reloads; the userId only namespaces the local restore key.
function RouteComponent() {
  const { t } = useTranslation("embedded");
  const { projectId, workspaceId } = Route.useParams();
  const { user } = useAuth();
  const userId = user?.id;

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
          persistence={
            userId ? { userId, workspaceId, view: "docs-app" } : undefined
          }
        />
      </div>
    </ProjectLayout>
  );
}
