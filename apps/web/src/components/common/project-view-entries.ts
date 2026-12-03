import type { ProjectNavigationViewKey } from "@/store/project-navigation-preferences";

// SPEC-2026-12-04 T3/T4: single source of truth for the project shell view
// shortcuts. Order matters: the desktop tab strip and the mobile View group
// both follow it. "docs" is the internal Vault; "sheet"/"docsApp" are the
// embedded external apps. Labels are product names (kept literal like the
// existing Backlog/Tasks/Gantt tabs) or existing i18n keys resolved by the
// caller's translators.

export type ProjectViewGroup = "views" | "apps";

export type ProjectViewEntry = {
  key: ProjectNavigationViewKey;
  label: string;
  group: ProjectViewGroup;
};

type EmbeddedTranslator = (key: string) => string;
type GoalsTranslator = (key: string) => string;

export function getProjectViewEntries(
  tEmbedded: EmbeddedTranslator,
  tGoals: GoalsTranslator,
): ProjectViewEntry[] {
  return [
    { key: "backlog", label: "Backlog", group: "views" },
    { key: "board", label: "Tasks", group: "views" },
    { key: "gantt", label: "Gantt", group: "views" },
    { key: "docs", label: "Vault", group: "views" },
    {
      key: "mindmap",
      label: tEmbedded("mindMapPageTitle"),
      group: "views",
    },
    { key: "goals", label: tGoals("pageTitle"), group: "views" },
    {
      key: "calendar",
      label: tEmbedded("calendarPageTitle"),
      group: "views",
    },
    { key: "sheet", label: "Sheet", group: "apps" },
    { key: "docsApp", label: "Docs", group: "apps" },
  ];
}
