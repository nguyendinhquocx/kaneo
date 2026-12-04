import { createFileRoute } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import ProjectLayout from "@/components/common/project-layout";
import EmbeddedFrame from "@/components/embedded/embedded-frame";
import { useAuth } from "@/components/providers/auth-provider/hooks/use-auth";
import PageTitle from "@/components/page-title";

export const Route = createFileRoute(
  "/_layout/_authenticated/dashboard/workspace/$workspaceId/project/$projectId/sheet",
)({
  component: RouteComponent,
});

// SPEC-2026-12-04 T3: project-shell entry point for the external Sheet app.
// Same trust model as Calendar/Mind Map: the workspaceId only selects the
// shell; embedded content and its authorization stay sheet.quoc.app-owned,
// so this route grants no permission. Clipboard read/write is allowed
// inside the frame because the spreadsheet is useless without it; no
// project or task identifier is ever forwarded into the iframe.
// Revision 1 T-r3: persistence keeps the open workbook across tab switches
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
      activeView="sheet"
    >
      <PageTitle title={t("sheetPageTitle")} hideAppName />
      <div className="h-full min-h-0 overflow-hidden">
        <EmbeddedFrame
          src="https://sheet.quoc.app/"
          externalUrl="https://sheet.quoc.app/"
          title={t("sheetFrameTitle")}
          allow="clipboard-read; clipboard-write"
          showToolbar
          persistence={
            userId ? { userId, workspaceId, view: "sheet" } : undefined
          }
        />
      </div>
    </ProjectLayout>
  );
}
