import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  lte,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../../database";
import {
  agentSessionBindingTable,
  agentSessionPresenceTable,
  columnTable,
  externalLinkTable,
  labelTable,
  projectTable,
  taskRelationTable,
  taskTable,
  userTable,
} from "../../database/schema";
import { getEffectivelyHiddenTaskIdsInProject } from "../agent-hidden-visibility";
import { normalizeWorkMarkerCounts } from "../work-marker-counts";

type GetTasksOptions = {
  assigneeId?: string;
  dueAfter?: string;
  dueBefore?: string;
  limit?: number;
  page?: number;
  priority?: string;
  sortBy?:
    | "createdAt"
    | "priority"
    | "dueDate"
    | "position"
    | "title"
    | "number";
  sortOrder?: "asc" | "desc";
  status?: string;
  // SPEC-2026-12-02-kaneo-agent-hidden-context-items: agent audiences pass
  // the project's effectively-hidden task ids so rows, previews AND the
  // pagination total exclude hidden branches (no count leak).
  excludeTaskIds?: string[];
  // SPEC-2026-12-04 T5: human workspace callers may request the per-card
  // agent assignment projection (title/host/online, no identifiers). Agent
  // audiences never receive it — the route never passes this flag for them.
  includeAgentAssignments?: boolean;
};

const priorityCaseExpr = sql<number>`CASE
  WHEN ${taskTable.priority} = 'urgent' THEN 4
  WHEN ${taskTable.priority} = 'high' THEN 3
  WHEN ${taskTable.priority} = 'medium' THEN 2
  WHEN ${taskTable.priority} = 'low' THEN 1
  ELSE 0
END`;

function buildOrderBy(
  sortBy: GetTasksOptions["sortBy"],
  sortOrder: GetTasksOptions["sortOrder"],
): SQL {
  const direction = sortOrder === "desc" ? desc : asc;

  switch (sortBy) {
    case "createdAt":
      return direction(taskTable.createdAt);
    case "priority":
      return direction(priorityCaseExpr);
    case "dueDate":
      return direction(taskTable.dueDate);
    case "title":
      return direction(taskTable.title);
    case "number":
      return direction(taskTable.number);
    default:
      return direction(taskTable.position);
  }
}

// SPEC-2026-12-04 T5: agent assignment projection for board/list rows. The
// view never carries session or principal identifiers — only the session
// title, host and an online flag computed from the presence heartbeat with
// a strict 90s threshold (deliberately tighter than the 5-minute presence
// discovery TTL).
export type AgentAssignmentView = {
  title: string;
  host: string;
  online: boolean;
};

const AGENT_ASSIGNMENT_ONLINE_MS = 90_000;
// Downward inheritance is bounded like the upstream binding BFS (depth 32).
const AGENT_ASSIGNMENT_INHERIT_DEPTH = 32;

async function getAgentAssignmentsForProject(
  projectId: string,
  pageTaskIds: string[],
): Promise<Map<string, AgentAssignmentView>> {
  const assignments = new Map<string, AgentAssignmentView>();
  if (pageTaskIds.length === 0) {
    return assignments;
  }

  // ONE batch query: every active binding of the project joined with its
  // presence row. Never a per-card binding-status call.
  const bindingRows = await db
    .select({
      taskId: agentSessionBindingTable.taskId,
      sessionId: agentSessionBindingTable.sessionId,
      title: agentSessionPresenceTable.title,
      host: agentSessionPresenceTable.host,
      lastSeenAt: agentSessionPresenceTable.lastSeenAt,
    })
    .from(agentSessionBindingTable)
    .leftJoin(
      agentSessionPresenceTable,
      eq(
        agentSessionPresenceTable.sessionId,
        agentSessionBindingTable.sessionId,
      ),
    )
    .where(
      and(
        eq(agentSessionBindingTable.projectId, projectId),
        eq(agentSessionBindingTable.status, "active"),
      ),
    );
  if (bindingRows.length === 0) {
    return assignments;
  }

  const onlineCutoff = Date.now() - AGENT_ASSIGNMENT_ONLINE_MS;
  const viewByBoundTaskId = new Map<string, AgentAssignmentView>();
  for (const row of bindingRows) {
    viewByBoundTaskId.set(row.taskId, {
      // Offline sessions keep their last known session title while the
      // binding stays active (gray dot, same label). A binding without any
      // announced title falls back to the host — never a raw identifier.
      title: row.title || row.host || "",
      host: row.host ?? "",
      online: row.lastSeenAt ? row.lastSeenAt.getTime() >= onlineCutoff : false,
    });
  }

  // One project-wide relation query for descendant inheritance: children of
  // a bound task (any depth, same project) show the nearest bound
  // ancestor's assignment.
  const projectTaskIdSubquery = db
    .select({ id: taskTable.id })
    .from(taskTable)
    .where(eq(taskTable.projectId, projectId));
  const relations = await db
    .select({
      sourceTaskId: taskRelationTable.sourceTaskId,
      targetTaskId: taskRelationTable.targetTaskId,
    })
    .from(taskRelationTable)
    .where(
      and(
        eq(taskRelationTable.relationType, "subtask"),
        inArray(taskRelationTable.sourceTaskId, projectTaskIdSubquery),
        inArray(taskRelationTable.targetTaskId, projectTaskIdSubquery),
      ),
    );

  const childrenByParentId = new Map<string, string[]>();
  for (const relation of relations) {
    const children = childrenByParentId.get(relation.sourceTaskId) ?? [];
    children.push(relation.targetTaskId);
    childrenByParentId.set(relation.sourceTaskId, children);
  }

  // Level-order BFS from each bound task. A bound descendant keeps its own
  // assignment (nearest bound ancestor wins); BFS never descends past it.
  const decorated = new Map<string, AgentAssignmentView>();
  for (const [boundTaskId, view] of viewByBoundTaskId) {
    let frontier = childrenByParentId.get(boundTaskId) ?? [];
    const visited = new Set<string>([boundTaskId]);
    for (
      let depth = 0;
      frontier.length > 0 && depth < AGENT_ASSIGNMENT_INHERIT_DEPTH;
      depth += 1
    ) {
      const nextFrontier: string[] = [];
      for (const taskId of frontier) {
        if (visited.has(taskId)) continue;
        visited.add(taskId);
        if (!decorated.has(taskId)) {
          decorated.set(taskId, view);
        }
        // A descendant with its own binding is the nearest ancestor for its
        // own subtree — that subtree is covered by its own BFS pass.
        if (viewByBoundTaskId.has(taskId)) continue;
        nextFrontier.push(...(childrenByParentId.get(taskId) ?? []));
      }
      frontier = nextFrontier;
    }
  }

  for (const taskId of pageTaskIds) {
    const direct = viewByBoundTaskId.get(taskId);
    const inherited = decorated.get(taskId);
    const view = direct ?? inherited;
    if (view) {
      assignments.set(taskId, view);
    }
  }
  return assignments;
}

async function getTasks(projectId: string, options: GetTasksOptions = {}) {
  const project = await db.query.projectTable.findFirst({
    where: eq(projectTable.id, projectId),
  });

  if (!project) {
    throw new HTTPException(404, {
      message: "Project not found",
    });
  }

  const conditions = [eq(taskTable.projectId, projectId)];

  if (options.status) {
    conditions.push(eq(taskTable.status, options.status));
  }

  if (options.priority) {
    conditions.push(eq(taskTable.priority, options.priority));
  }

  if (options.assigneeId) {
    conditions.push(eq(taskTable.userId, options.assigneeId));
  }

  if (options.dueBefore) {
    conditions.push(lte(taskTable.dueDate, new Date(options.dueBefore)));
  }

  if (options.dueAfter) {
    conditions.push(gte(taskTable.dueDate, new Date(options.dueAfter)));
  }

  if (options.excludeTaskIds && options.excludeTaskIds.length > 0) {
    conditions.push(notInArray(taskTable.id, options.excludeTaskIds));
  }

  const whereClause = and(...conditions);
  const usePagination = options.page != null || options.limit != null;
  const page = options.page && options.page > 0 ? options.page : 1;
  const pageSize =
    options.limit && options.limit > 0 ? Math.min(options.limit, 100) : 50;
  const offset = (page - 1) * pageSize;

  const orderByClause = buildOrderBy(
    options.sortBy ?? "position",
    options.sortOrder ?? "asc",
  );

  const [taskCount] = await db
    .select({ count: sql<number>`count(*)` })
    .from(taskTable)
    .where(whereClause);

  const total = Number(taskCount?.count ?? 0);

  const taskSelection = {
    id: taskTable.id,
    title: taskTable.title,
    number: taskTable.number,
    description: taskTable.description,
    status: taskTable.status,
    priority: taskTable.priority,
    startDate: taskTable.startDate,
    dueDate: taskTable.dueDate,
    position: taskTable.position,
    createdAt: taskTable.createdAt,
    userId: taskTable.userId,
    workMarkerCounts: taskTable.workMarkerCounts,
    // Optimistic concurrency token for card-field writes.
    contentRevision: taskTable.contentRevision,
    // SPEC-2026-12-02-kaneo-agent-hidden-context-items: visibility flags are
    // projected for workspace-human callers only; agent routes strip them.
    agentHidden: taskTable.agentHidden,
    assigneeName: userTable.name,
    assigneeId: userTable.id,
    assigneeImage: userTable.image,
    projectId: taskTable.projectId,
  };

  const query = db
    .select(taskSelection)
    .from(taskTable)
    .leftJoin(userTable, eq(taskTable.userId, userTable.id))
    .leftJoin(projectTable, eq(taskTable.projectId, projectTable.id))
    .where(whereClause)
    .orderBy(orderByClause);

  const paginatedTasks = usePagination
    ? await query.limit(pageSize).offset(offset)
    : await query;

  const taskIds = paginatedTasks.map((task) => task.id);

  // SPEC-2026-12-04 T5: optional batch agent assignment projection for the
  // page's task ids (constant query count — never N+1).
  const agentAssignmentByTaskId = options.includeAgentAssignments
    ? await getAgentAssignmentsForProject(projectId, taskIds)
    : null;

  const labelsData =
    taskIds.length > 0
      ? await db
          .select({
            id: labelTable.id,
            name: labelTable.name,
            color: labelTable.color,
            taskId: labelTable.taskId,
          })
          .from(labelTable)
          .where(inArray(labelTable.taskId, taskIds))
      : [];

  const externalLinksData =
    taskIds.length > 0
      ? await db
          .select()
          .from(externalLinkTable)
          .where(inArray(externalLinkTable.taskId, taskIds))
      : [];

  const taskLabelsMap = new Map<
    string,
    Array<{ id: string; name: string; color: string }>
  >();
  for (const label of labelsData) {
    if (label.taskId) {
      if (!taskLabelsMap.has(label.taskId)) {
        taskLabelsMap.set(label.taskId, []);
      }
      taskLabelsMap.get(label.taskId)?.push({
        id: label.id,
        name: label.name,
        color: label.color,
      });
    }
  }

  const taskExternalLinksMap = new Map<
    string,
    Array<{
      id: string;
      taskId: string;
      integrationId: string;
      resourceType: string;
      externalId: string;
      url: string;
      title: string | null;
      metadata: Record<string, unknown> | null;
    }>
  >();
  for (const externalLink of externalLinksData) {
    if (!taskExternalLinksMap.has(externalLink.taskId)) {
      taskExternalLinksMap.set(externalLink.taskId, []);
    }
    taskExternalLinksMap.get(externalLink.taskId)?.push({
      ...externalLink,
      metadata: externalLink.metadata
        ? JSON.parse(externalLink.metadata)
        : null,
    });
  }

  const projectColumns = await db
    .select()
    .from(columnTable)
    .where(eq(columnTable.projectId, projectId))
    .orderBy(asc(columnTable.position));

  const columnBySlug = new Map(
    projectColumns.map((column) => [column.slug, column]),
  );
  const isBoardVisibleStatus = (status: string) => columnBySlug.has(status);
  const isFinalStatus = (status: string) =>
    columnBySlug.get(status)?.isFinal === true;

  // SPEC-2026-10-27-kaneo-subtask-board-focus-markers: batch subtask
  // projection. One relation query + one related-task query regardless of how
  // many parents/children the project has (no per-card fetch).
  const subtaskRelationsOfProject =
    taskIds.length > 0
      ? await db
          .select({
            id: taskRelationTable.id,
            sourceTaskId: taskRelationTable.sourceTaskId,
            targetTaskId: taskRelationTable.targetTaskId,
            position: taskRelationTable.position,
            createdAt: taskRelationTable.createdAt,
          })
          .from(taskRelationTable)
          .where(
            and(
              eq(taskRelationTable.relationType, "subtask"),
              or(
                inArray(taskRelationTable.sourceTaskId, taskIds),
                inArray(taskRelationTable.targetTaskId, taskIds),
              ),
            ),
          )
          .orderBy(
            asc(taskRelationTable.position),
            asc(taskRelationTable.createdAt),
          )
      : [];

  const relatedTaskIds = new Set<string>();
  for (const relation of subtaskRelationsOfProject) {
    relatedTaskIds.add(relation.sourceTaskId);
    relatedTaskIds.add(relation.targetTaskId);
  }

  const relatedTaskRows =
    relatedTaskIds.size > 0
      ? await db
          .select({
            id: taskTable.id,
            title: taskTable.title,
            projectId: taskTable.projectId,
            status: taskTable.status,
            workMarkerCounts: taskTable.workMarkerCounts,
          })
          .from(taskTable)
          .where(
            and(
              inArray(taskTable.id, [...relatedTaskIds]),
              ...(options.excludeTaskIds && options.excludeTaskIds.length > 0
                ? [notInArray(taskTable.id, options.excludeTaskIds)]
                : []),
            ),
          )
      : [];

  const relatedTaskById = new Map(
    relatedTaskRows.map((task) => [task.id, task]),
  );

  // A task is a subtask card whenever it is a same-project child of any
  // parent, regardless of the parent's status — planned/archived parents
  // hide their children together with themselves (SPEC-2026-12-02 owner
  // decision; reverses the SPEC-2026-10-27 board-visible-parent rule).
  const childRelationByTaskId = new Map<string, boolean>();
  const subtaskChildrenByParentId = new Map<
    string,
    Array<{
      targetTaskId: string;
    }>
  >();

  for (const relation of subtaskRelationsOfProject) {
    const child = relatedTaskById.get(relation.targetTaskId);
    const parent = relatedTaskById.get(relation.sourceTaskId);
    if (!child || !parent) {
      continue;
    }
    if (child.projectId !== projectId || parent.projectId !== projectId) {
      continue;
    }

    childRelationByTaskId.set(child.id, true);
    // Preview data stays anchored to board-visible parents so the
    // "next work" row keeps its existing semantics.
    if (isBoardVisibleStatus(parent.status)) {
      const children = subtaskChildrenByParentId.get(parent.id) ?? [];
      children.push({ targetTaskId: child.id });
      subtaskChildrenByParentId.set(parent.id, children);
    }
  }

  // First same-project, board-visible, non-final child in relation order is
  // the "next work" preview. planned/archived and final-column children are
  // never selected. Relations were ordered by position, createdAt already.
  const buildNextSubtaskPreview = (parentId: string) => {
    const children = subtaskChildrenByParentId.get(parentId);
    if (!children || children.length === 0) {
      return null;
    }

    for (const child of children) {
      const full = relatedTaskById.get(child.targetTaskId);
      if (!full) {
        continue;
      }
      if (
        full.projectId === projectId &&
        isBoardVisibleStatus(full.status) &&
        !isFinalStatus(full.status)
      ) {
        return {
          id: full.id,
          title: full.title,
          workMarkerCounts: normalizeWorkMarkerCounts(full.workMarkerCounts),
        };
      }
    }
    return null;
  };

  const hiddenTaskIds = await getEffectivelyHiddenTaskIdsInProject(projectId);
  const decorateTask = (task: (typeof paginatedTasks)[number]) => {
    const base = {
      ...task,
      effectiveAgentHidden: task.agentHidden || hiddenTaskIds.has(task.id),
      workMarkerCounts: normalizeWorkMarkerCounts(task.workMarkerCounts),
      isSubtask: childRelationByTaskId.has(task.id),
      nextSubtaskPreview: buildNextSubtaskPreview(task.id),
    };
    // SPEC-2026-12-04 T5: flag off = no field at all, not just a null.
    if (!agentAssignmentByTaskId) {
      return base;
    }
    return {
      ...base,
      agentAssignment: agentAssignmentByTaskId.get(task.id) ?? null,
    };
  };

  const columns = projectColumns.map((column) => ({
    id: column.slug,
    slug: column.slug,
    name: column.name,
    icon: column.icon,
    isFinal: column.isFinal,
    tasks: paginatedTasks
      .filter((task) => task.status === column.slug)
      .map(decorateTask)
      .map((task) => ({
        ...task,
        labels: taskLabelsMap.get(task.id) || [],
        externalLinks: taskExternalLinksMap.get(task.id) || [],
      })),
  }));

  const archivedTasks = paginatedTasks
    .filter((task) => task.status === "archived")
    .map(decorateTask)
    .map((task) => ({
      ...task,
      labels: taskLabelsMap.get(task.id) || [],
      externalLinks: taskExternalLinksMap.get(task.id) || [],
    }));

  const plannedTasks = paginatedTasks
    .filter((task) => task.status === "planned")
    .map(decorateTask)
    .map((task) => ({
      ...task,
      labels: taskLabelsMap.get(task.id) || [],
      externalLinks: taskExternalLinksMap.get(task.id) || [],
    }));

  return {
    data: {
      id: project.id,
      name: project.name,
      slug: project.slug,
      icon: project.icon,
      description: project.description,
      isPublic: project.isPublic,
      workspaceId: project.workspaceId,
      showSubtaskCardsByDefault: project.showSubtaskCardsByDefault,
      showAssigneesByDefault: project.showAssigneesByDefault,
      showPriorityByDefault: project.showPriorityByDefault,
      columns,
      archivedTasks,
      plannedTasks,
    },
    pagination: usePagination
      ? {
          total,
          page,
          pageSize,
          totalPages: Math.max(1, Math.ceil(total / pageSize)),
        }
      : {
          total,
          page: 1,
          pageSize: total,
          totalPages: 1,
        },
  };
}

export default getTasks;
