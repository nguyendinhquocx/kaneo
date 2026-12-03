// SPEC-2026-12-02-kaneo-agent-hidden-context-items: effective visibility
// helpers for agent/bearer audiences. `task.agentHidden` / `activity.agentHidden`
// are chosen at creation and immutable in v1; descendants inherit hidden
// status through the subtask ancestry and comments inherit it from their
// parent task. Workspace browser-session humans keep current reads — these
// helpers are only consulted for agent (API-key) and bearer share audiences.
//
// Fail closed: a cycle, depth overflow, or missing ancestry row makes the
// task count as hidden for agent/bearer audiences (never visible). The
// project-wide batch and the single-task ancestor walk share the same
// semantics; the batch is the O(project) form used by list filters.
import { and, eq, inArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";

export type AnyExecutor =
  | typeof db
  | Parameters<Parameters<typeof db.transaction>[0]>[0]
  | Pick<Parameters<Parameters<typeof db.transaction>[0]>[0], "select">;

const MAX_ANCESTOR_DEPTH = 32;

/** Generic not-found used for every agent/bearer touch of a hidden item. */
export function agentHiddenNotFound() {
  return new HTTPException(404, { message: "Not found" });
}

export async function isTaskEffectivelyAgentHidden(
  taskId: string,
  executor: AnyExecutor = db,
): Promise<boolean> {
  const [self] = await executor
    .select({
      id: schema.taskTable.id,
      projectId: schema.taskTable.projectId,
      agentHidden: schema.taskTable.agentHidden,
    })
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, taskId))
    .limit(1);
  // Missing row: fail closed.
  if (!self) return true;
  if (self.agentHidden) return true;
  const ancestors = await loadAncestorChain(taskId, self.projectId, executor);
  if (ancestors === null) return true;
  return ancestors.some((ancestor) => ancestor.agentHidden);
}

export async function isCommentEffectivelyAgentHidden(
  activityId: string,
  executor?: AnyExecutor,
): Promise<boolean>;
export async function isCommentEffectivelyAgentHidden(
  row: { id: string; taskId: string; agentHidden: boolean },
  executor?: AnyExecutor,
): Promise<boolean>;
export async function isCommentEffectivelyAgentHidden(
  activityOrId: string | { id: string; taskId: string; agentHidden: boolean },
  executor: AnyExecutor = db,
): Promise<boolean> {
  const row =
    typeof activityOrId === "string"
      ? (
          await executor
            .select({
              id: schema.activityTable.id,
              taskId: schema.activityTable.taskId,
              agentHidden: schema.activityTable.agentHidden,
            })
            .from(schema.activityTable)
            .where(
              and(
                eq(schema.activityTable.id, activityOrId),
                eq(schema.activityTable.type, "comment"),
              ),
            )
            .limit(1)
        )[0]
      : activityOrId;
  if (!row) return true;
  if (row.agentHidden) return true;
  return isTaskEffectivelyAgentHidden(row.taskId, executor);
}

/**
 * Every effectively-hidden task id in a project: direct-hidden roots plus
 * all their descendants through current same-project subtask edges. Fail
 * closed on depth overflow (unreachable in a healthy tree).
 */
export async function getEffectivelyHiddenTaskIdsInProject(
  projectId: string,
  executor: AnyExecutor = db,
): Promise<Set<string>> {
  const hiddenRoots = await executor
    .select({ id: schema.taskTable.id })
    .from(schema.taskTable)
    .where(
      and(
        eq(schema.taskTable.projectId, projectId),
        eq(schema.taskTable.agentHidden, true),
      ),
    );
  const hidden = new Set<string>();
  if (hiddenRoots.length === 0) return hidden;
  let frontier = hiddenRoots.map((row) => row.id);
  for (const id of frontier) hidden.add(id);
  for (let depth = 0; frontier.length > 0 && depth <= MAX_ANCESTOR_DEPTH; depth += 1) {
    const childEdges = await executor
      .select({ targetTaskId: schema.taskRelationTable.targetTaskId })
      .from(schema.taskRelationTable)
      .where(
        and(
          inArray(schema.taskRelationTable.sourceTaskId, frontier),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      );
    const childIds = [
      ...new Set(childEdges.map((edge) => edge.targetTaskId)),
    ].filter((id) => !hidden.has(id));
    if (childIds.length === 0) {
      frontier = [];
      break;
    }
    const children = await executor
      .select({ id: schema.taskTable.id, projectId: schema.taskTable.projectId })
      .from(schema.taskTable)
      .where(inArray(schema.taskTable.id, childIds));
    for (const child of children) {
      // A cross-project child is impossible in a healthy tree; keep it out
      // of this project's set rather than hiding a foreign task.
      if (child.projectId !== projectId) continue;
      hidden.add(child.id);
    }
    frontier = children
      .filter((child) => child.projectId === projectId)
      .map((child) => child.id);
  }
  if (frontier.length > 0) {
    // A hidden chain exceeded the supported tree depth. Hide every task in
    // the project rather than leave deeper descendants visible by accident.
    const allProjectTasks = await executor
      .select({ id: schema.taskTable.id })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.projectId, projectId));
    for (const task of allProjectTasks) hidden.add(task.id);
  }
  return hidden;
}

/**
 * Filter an in-memory task list down to agent-visible rows. Tasks are
 * expected to belong to `projectId`; foreign ids are dropped for safety.
 */
export async function filterAgentVisibleTasks<Row extends { id: string }>(
  projectId: string,
  rows: Row[],
  executor: AnyExecutor = db,
): Promise<Row[]> {
  if (rows.length === 0) return rows;
  const hidden = await getEffectivelyHiddenTaskIdsInProject(projectId, executor);
  if (hidden.size === 0) return rows;
  return rows.filter((row) => !hidden.has(row.id));
}

/**
 * Batch hidden check for task ids spanning potentially several projects
 * (relation endpoint lists). Cheap path when no row in scope is flagged.
 */
export async function getEffectivelyHiddenTaskIds(
  taskIds: string[],
  executor: AnyExecutor = db,
): Promise<Set<string>> {
  if (taskIds.length === 0) return new Set();
  const rows = await executor
    .select({
      id: schema.taskTable.id,
      projectId: schema.taskTable.projectId,
    })
    .from(schema.taskTable)
    .where(inArray(schema.taskTable.id, taskIds));
  const byProject = new Map<string, string[]>();
  for (const row of rows) {
    const list = byProject.get(row.projectId) ?? [];
    list.push(row.id);
    byProject.set(row.projectId, list);
  }
  const hidden = new Set<string>();
  for (const [projectId, ids] of byProject) {
    const projectHidden = await getEffectivelyHiddenTaskIdsInProject(
      projectId,
      executor,
    );
    for (const id of ids) {
      if (projectHidden.has(id)) hidden.add(id);
    }
  }
  return hidden;
}

/** True when any descendant of any hidden root appears in `taskIds`. */
export async function subtreeContainsHiddenTask(
  projectId: string,
  taskIds: string[],
  executor: AnyExecutor = db,
): Promise<boolean> {
  if (taskIds.length === 0) return false;
  const hidden = await getEffectivelyHiddenTaskIdsInProject(projectId, executor);
  if (hidden.size === 0) return false;
  return taskIds.some((id) => hidden.has(id));
}

/**
 * Subtask-creation visibility rule (owner-confirmed decision): a hidden
 * child may only be created directly under the "root card" — the active
 * binding root when one exists on the parent's tree, otherwise the
 * topmost same-project ancestor — or under a parent that is already
 * effectively hidden (inherited). A deep shared parent answers
 * `shared_only`; the route must reject `agentHidden=true` with 422 BEFORE
 * any mutation (no task/relation/receipt rows).
 */
export type HiddenChildPlacement =
  | "allowed_hidden"
  | "inherited_hidden"
  | "shared_only";

export async function classifyHiddenChildPlacement(
  parentTaskId: string,
  executor: AnyExecutor = db,
): Promise<HiddenChildPlacement> {
  const [parent] = await executor
    .select({
      id: schema.taskTable.id,
      projectId: schema.taskTable.projectId,
      agentHidden: schema.taskTable.agentHidden,
    })
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, parentTaskId))
    .limit(1);
  if (!parent) throw agentHiddenNotFound();
  const ancestors = await loadAncestorChain(parent.id, parent.projectId, executor);
  if (ancestors === null) {
    // Fail closed: ancestry that cannot be proven visible is treated as
    // inherited-hidden, so a child cannot accidentally become agent-visible.
    return "inherited_hidden";
  }
  if (parent.agentHidden || ancestors.some((row) => row.agentHidden)) {
    return "inherited_hidden";
  }
  // "Card gốc": the active binding root when a binding exists on the
  // parent's tree; otherwise the topmost same-project ancestor (parent
  // itself when it has no parent).
  const [binding] = await executor
    .select({ taskId: schema.agentSessionBindingTable.taskId })
    .from(schema.agentSessionBindingTable)
    .where(
      and(
        eq(schema.agentSessionBindingTable.projectId, parent.projectId),
        eq(schema.agentSessionBindingTable.status, "active"),
        inArray(
          schema.agentSessionBindingTable.taskId,
          ancestors.length > 0
            ? [...ancestors.map((row) => row.id), parent.id]
            : [parent.id],
        ),
      ),
    )
    .limit(1);
  const rootCardId = binding
    ? binding.taskId
    : ancestors.length > 0
      ? ancestors[ancestors.length - 1]!.id
      : parent.id;
  return parent.id === rootCardId ? "allowed_hidden" : "shared_only";
}

/**
 * Ancestor chain from `taskId` up to the topmost same-project ancestor.
 * Returns null on missing ancestry/depth overflow (fail closed); rows are
 * ordered nearest-first (last element = tree root).
 */
async function loadAncestorChain(
  taskId: string,
  projectId: string,
  executor: AnyExecutor,
): Promise<
  Array<{ id: string; agentHidden: boolean }> | null
> {
  const chain: Array<{ id: string; agentHidden: boolean }> = [];
  const visited = new Set<string>([taskId]);
  let current = taskId;
  for (let depth = 0; depth <= MAX_ANCESTOR_DEPTH; depth += 1) {
    const parentEdges = await executor
      .select({ sourceTaskId: schema.taskRelationTable.sourceTaskId })
      .from(schema.taskRelationTable)
      .where(
        and(
          eq(schema.taskRelationTable.targetTaskId, current),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      );
    if (parentEdges.length === 0) return chain;
    // The data contract is a tree. Multiple parents make ancestry ambiguous;
    // fail closed instead of selecting whichever row PostgreSQL returns.
    if (parentEdges.length !== 1) return null;
    const parentId = parentEdges[0]?.sourceTaskId;
    if (!parentId || visited.has(parentId)) return null;
    const [parent] = await executor
      .select({
        id: schema.taskTable.id,
        projectId: schema.taskTable.projectId,
        agentHidden: schema.taskTable.agentHidden,
      })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, parentId))
      .limit(1);
    if (!parent) return null;
    // Effective ancestry is defined within a project. A valid cross-project
    // relation terminates this project's chain; it is not missing/corrupt
    // ancestry and must not hide a visible foreign-project child.
    if (parent.projectId !== projectId) return chain;
    visited.add(parent.id);
    chain.push({ id: parent.id, agentHidden: parent.agentHidden });
    current = parent.id;
    if (depth === MAX_ANCESTOR_DEPTH) return null;
  }
  return null;
}
