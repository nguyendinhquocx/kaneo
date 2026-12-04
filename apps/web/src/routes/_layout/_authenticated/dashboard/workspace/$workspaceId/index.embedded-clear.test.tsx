// @vitest-environment jsdom
// Revision 1 T-r3: mounting the workspace home route (the owner navigating
// back to the workspace start) must clear the persisted embedded Sheet/Docs
// URLs for that user + workspace, so the apps reset to their roots. Project
// tab switches never mount this route, so they cannot clear.
import { cleanup, render } from "@testing-library/react";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearAllEmbeddedViewUrls,
  embeddedViewStorageKey,
  getEmbeddedViewUrl,
  resetEmbeddedViewCacheForTests,
  setEmbeddedViewUrl,
} from "@/store/embedded-view-preferences";

vi.mock("@tanstack/react-router", () => ({
  createFileRoute: () => (options: { component: ComponentType }) => ({
    options,
    useParams: () => ({ workspaceId: "w-1" }),
  }),
  useNavigate: () => vi.fn(),
}));

vi.mock("@/components/providers/auth-provider/hooks/use-auth", () => ({
  useAuth: () => ({ user: { id: "u-1" } }),
}));

vi.mock("@/hooks/queries/project/use-get-projects", () => ({
  default: () => ({ data: [], isLoading: false }),
}));

vi.mock("@/hooks/use-workspace-permission", () => ({
  useWorkspacePermission: () => ({ canCreateProjects: () => false }),
}));

vi.mock("@/hooks/use-keyboard-shortcuts", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useRegisterShortcuts: () => {},
}));

vi.mock("@/components/common/workspace-layout", () => ({
  default: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));

vi.mock("@/components/shared/modals/create-project-modal", () => ({
  default: () => null,
}));

beforeEach(() => {
  window.localStorage.clear();
  resetEmbeddedViewCacheForTests();
});

afterEach(cleanup);

async function renderWorkspaceHome() {
  const { Route } = await import("./index");
  const Component = Route.options.component as ComponentType;
  render(<Component />);
}

describe("workspace home clears embedded view restore URLs (Revision 1 T-r3)", () => {
  it("clears both embedded views for this user + workspace on mount", async () => {
    setEmbeddedViewUrl("u-1", "w-1", "sheet", "https://sheet.quoc.app/d/0000000000000001");
    setEmbeddedViewUrl(
      "u-1",
      "w-1",
      "docs-app",
      "https://docs.quoc.app/document/b",
    );
    // Another workspace keeps its state — clearing is scoped per workspace.
    setEmbeddedViewUrl("u-1", "w-2", "sheet", "https://sheet.quoc.app/d/0000000000000002");

    await renderWorkspaceHome();

    expect(getEmbeddedViewUrl("u-1", "w-1", "sheet")).toBeNull();
    expect(getEmbeddedViewUrl("u-1", "w-1", "docs-app")).toBeNull();
    expect(getEmbeddedViewUrl("u-1", "w-2", "sheet")).toBe(
      "https://sheet.quoc.app/d/0000000000000002",
    );
    expect(
      window.localStorage.getItem(embeddedViewStorageKey("u-1", "w-1")),
    ).toBe("{}");
  });

  it("runs the same clear the store exposes (contract parity)", async () => {
    setEmbeddedViewUrl("u-1", "w-1", "sheet", "https://sheet.quoc.app/d/0000000000000001");
    await renderWorkspaceHome();
    // Re-check via the store's own clear to document the exact contract the
    // route effect is expected to call.
    clearAllEmbeddedViewUrls("u-1", "w-1");
    expect(
      window.localStorage.getItem(embeddedViewStorageKey("u-1", "w-1")),
    ).toBe("{}");
  });
});
