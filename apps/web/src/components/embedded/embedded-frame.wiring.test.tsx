// @vitest-environment jsdom
// Revision 1 T-r3 wiring: only the Sheet and Docs-app views hand EmbeddedFrame
// a persistence config (user + workspace + view key); Calendar and Mind Map
// keep instantiating it exactly as before — no persistence prop, unchanged
// behavior. Capturing the props through a stub keeps this a contract test on
// the call sites instead of a full shell render.
import { cleanup, render } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const embeddedFrameProps = vi.hoisted(() => {
  return { calls: [] as Array<Record<string, unknown>> };
});
const embeddedConfig = vi.hoisted(() => vi.fn());

vi.mock("@/components/embedded/embedded-frame", () => ({
  default: (props: Record<string, unknown>) => {
    embeddedFrameProps.calls.push(props);
    return (
      <iframe
        title={String(props.title ?? "frame")}
        data-testid={String(props.testId ?? "frame")}
      />
    );
  },
}));

vi.mock("@/hooks/queries/embedded-integration/use-embedded-services-config", () => ({
  default: embeddedConfig,
}));

vi.mock("@/hooks/queries/embedded-integration/use-mind-map-binding", () => ({
  default: () => ({
    data: { mapId: "map-1" },
    isLoading: false,
    isError: false,
    refetch: vi.fn(),
  }),
}));

vi.mock("@/hooks/queries/embedded-integration/use-mind-map-mutations", () => ({
  useLinkMindMap: () => ({ mutate: vi.fn(), isPending: false }),
  useUnlinkMindMap: () => ({ mutate: vi.fn(), isPending: false }),
}));

vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({
    canManageWorkspace: () => true,
    canManageEmbeddedIntegrations: () => true,
    isCheckingPermissions: false,
  }),
}));

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: ComponentType }) => ({
    options,
    useParams: () => ({ projectId: "p-1", workspaceId: "w-1" }),
  }),
}));

vi.mock("@/components/common/project-layout", () => ({
  default: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/page-title", () => ({
  default: () => null,
}));

vi.mock("@/components/providers/auth-provider/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: "u-1" } }),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

beforeEach(() => {
  embeddedFrameProps.calls = [];
  embeddedConfig.mockReturnValue({
    data: {
      mitra: {
        enabled: true,
        baseUrl: "https://calendar.example/",
        viewMode: "embed",
      },
      wisemapping: {
        enabled: true,
        baseUrl: "https://mindmap.example/",
        viewMode: "embed",
      },
    },
    isLoading: false,
    isError: false,
    isSuccess: true,
    refetch: vi.fn(),
  });
});

afterEach(cleanup);

async function renderSheetRoute() {
  const { Route } = await import(
    "@/routes/_layout/_authenticated/dashboard/workspace/$workspaceId/project/$projectId/sheet"
  );
  const Component = Route.options.component as ComponentType;
  render(<Component />);
}

async function renderDocsAppRoute() {
  const { Route } = await import(
    "@/routes/_layout/_authenticated/dashboard/workspace/$workspaceId/project/$projectId/docs-app"
  );
  const Component = Route.options.component as ComponentType;
  render(<Component />);
}

describe("embedded frame persistence wiring (Revision 1 T-r3)", () => {
  it("sheet route passes persistence with the active user and workspace", async () => {
    await renderSheetRoute();
    expect(embeddedFrameProps.calls).toHaveLength(1);
    expect(embeddedFrameProps.calls[0]).toMatchObject({
      src: "https://sheet.quoc.app/",
      persistence: { userId: "u-1", workspaceId: "w-1", view: "sheet" },
    });
  });

  it("docs-app route passes persistence under its own view key", async () => {
    await renderDocsAppRoute();
    expect(embeddedFrameProps.calls).toHaveLength(1);
    expect(embeddedFrameProps.calls[0]).toMatchObject({
      src: "https://docs.quoc.app/",
      persistence: { userId: "u-1", workspaceId: "w-1", view: "docs-app" },
    });
  });

  it("calendar view never passes persistence", async () => {
    const { default: CalendarView } = await import("@/components/calendar/calendar-view");
    render(<CalendarView workspaceId="w-1" />);
    expect(embeddedFrameProps.calls).toHaveLength(1);
    expect(embeddedFrameProps.calls[0].persistence).toBeUndefined();
    expect(embeddedFrameProps.calls[0]).toMatchObject({
      src: "https://calendar.example/",
    });
  });

  it("mind map view never passes persistence", async () => {
    const { default: MindMapView } = await import("@/components/mindmap/mind-map-view");
    render(<MindMapView projectId="p-1" workspaceId="w-1" />);
    expect(embeddedFrameProps.calls).toHaveLength(1);
    expect(embeddedFrameProps.calls[0].persistence).toBeUndefined();
    expect(embeddedFrameProps.calls[0].src).toContain("https://mindmap.example/");
  });
});
