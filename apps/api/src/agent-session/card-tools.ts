// SPEC-2026-11-10-kaneo-card-agent-collaboration T4: card-focused wrappers
// behind the bound session. Only explicit scoped endpoints are exposed; root
// actions accept no target id, child/asset/comment ids only flow through
// their named helper, and the API rechecks subtree membership per call.
// Every write CASes on contentRevision and returns the fresh revision.
import { createHash } from "node:crypto";
import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db, { schema } from "../database";
import { publishEvent } from "../events";
import {
  hasShareUploadCleanupMarker,
  markShareUploadCleanupPending,
} from "../share/resolve-share-link";
import { resolveTaskSubtreeScope } from "../share/task-share-access";
import {
  assertContentAssetReferencesAvailable,
  assertNoAssetReferencesOnNewOwner,
  deleteS3Keys,
  extractAssetIds,
} from "../storage/cleanup-assets";
import {
  assertContentAssetKeyMatchesContext,
  createContentAssetUploadUrl,
  deleteS3Object,
  getPrivateObjectMeta,
  getPrivateObjectPrefix,
  validateFullLinkUploadInput,
} from "../storage/s3";
import {
  getEffectivelyHiddenTaskIdsInProject,
  isCommentEffectivelyAgentHidden,
  isTaskEffectivelyAgentHidden,
} from "../task/agent-hidden-visibility";
import { assertTaskContentRevision } from "../task/content-revision";
import { claimTaskNumber } from "../task/controllers/claim-task-numbers";
import { lockBindingProjectScope } from "../task/lock-binding-project-scope";
import { lockProjectTaskLanes } from "../task/lock-project-task-lanes";
import {
  assertValidPriority,
  assertValidTaskStatus,
  parseTaskDateInput,
  VIRTUAL_STATUSES,
} from "../task/validate-task-fields";
import { normalizeWorkMarkerCounts } from "../task/work-marker-counts";
import {
  AGENT_ACTOR_EVENT_KEY,
  AGENT_ACTOR_VERSION,
  AGENT_SESSION_SOURCE,
  type AgentActor,
  agentSessionDisplayName,
  clampSessionTitle,
} from "./agent-actor";
import {
  type AgentActorViewer,
  projectAgentActorsForViewer,
} from "./agent-actor-projection";
import {
  type AgentSessionBinding,
  getOwnedAgentPrincipal,
  loadScopedBinding,
} from "./binding-service";
import { enqueueSessionMentions } from "./session-message-service";

const notFound = () => new HTTPException(404, { message: "Not found" });

// Mirrors the share-link image signature check (PNG/JPEG/GIF/WEBP magic
// bytes) without importing share-module internals.
function hasValidImageSignature(contentType: string, prefix: Uint8Array) {
  const ascii = (offset: number, length: number) =>
    String.fromCharCode(...prefix.subarray(offset, offset + length));
  if (contentType === "image/png") {
    return (
      prefix.length >= 8 &&
      [137, 80, 78, 71, 13, 10, 26, 10].every(
        (value, index) => prefix[index] === value,
      )
    );
  }
  if (contentType === "image/jpeg") {
    return prefix.length >= 3 && prefix[0] === 0xff && prefix[1] === 0xd8;
  }
  if (contentType === "image/gif") {
    return prefix.length >= 6 && ascii(0, 3) === "GIF";
  }
  if (contentType === "image/webp") {
    return (
      prefix.length >= 12 && ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP"
    );
  }
  return false;
}

export type BindingScope = Awaited<
  ReturnType<typeof loadScopedBinding>
>["scope"];

type BindingContext = {
  userId: string;
  bindingId: string;
  sessionId: string;
  generation: number;
  // SPEC-2026-11-30: the caller's API-key context rides along so actor
  // projections apply the same workspace-restriction gate as reads.
  apiKey?: { id?: string; permissions?: Record<string, string[]> | null };
};

type ShareTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function assertInScope(scope: BindingScope, taskId: string) {
  const task = scope.tasks.find((candidate) => candidate.id === taskId);
  if (!task) throw notFound();
  return task;
}

// SPEC-2026-12-02-kaneo-agent-hidden-context-items: bound tools serve an
// agent audience. Effectively hidden items inside the bound tree are
// generic 404s — no title, count, relation, or asset reference may leak
// through a binding read/write. The bound ROOT itself can never carry a
// hidden flag (hidden flags are only set on newly created subtasks), so
// root reads/writes stay untouched.
async function assertAgentVisibleBoundTask(taskId: string) {
  if (await isTaskEffectivelyAgentHidden(taskId)) throw notFound();
}

function assertSubtaskInScope(scope: BindingScope, taskId: string) {
  const task = assertInScope(scope, taskId);
  if (task.id === scope.rootTaskId) {
    throw new HTTPException(400, {
      message: "use the root card tools for the bound card itself",
    });
  }
  return task;
}

const staleBinding = () => new HTTPException(409, { message: "stale_binding" });

// Lock the current subtree task rows in stable order, re-resolve scope under
// those locks, then lock/recheck the binding. This shares lock order with the
// formal-run claim (root task -> binding): a race either finishes before the
// run claim or returns stale_binding after the claim/rebind commits.
async function lockBindingScope(
  tx: ShareTransaction,
  ctx: BindingContext,
  expectedBinding: AgentSessionBinding,
  targetTaskId: string,
): Promise<BindingScope> {
  // Every writer touching a bound subtree must take the common project scope
  // lock before task rows. The shared helper also fixes project/FK lock order
  // relative to lane writers and other binding/delivery/relation paths.
  try {
    await lockBindingProjectScope(tx, [expectedBinding.projectId]);
  } catch (error) {
    if (error instanceof HTTPException && error.status === 404) {
      throw staleBinding();
    }
    throw error;
  }
  let initial: BindingScope;
  try {
    initial = await resolveTaskSubtreeScope(
      expectedBinding.taskId,
      expectedBinding.projectId,
      tx,
    );
  } catch (error) {
    if (
      error instanceof HTTPException &&
      [403, 404, 409].includes(error.status)
    ) {
      throw staleBinding();
    }
    throw error;
  }
  await tx
    .select({ id: schema.taskTable.id })
    .from(schema.taskTable)
    .where(
      inArray(
        schema.taskTable.id,
        initial.tasks.map((task) => task.id),
      ),
    )
    .orderBy(asc(schema.taskTable.id))
    .for("update");
  let scope: BindingScope;
  try {
    scope = await resolveTaskSubtreeScope(
      expectedBinding.taskId,
      expectedBinding.projectId,
      tx,
    );
  } catch (error) {
    if (
      error instanceof HTTPException &&
      [403, 404, 409].includes(error.status)
    ) {
      throw staleBinding();
    }
    throw error;
  }
  if (!scope.tasks.some((task) => task.id === targetTaskId))
    throw staleBinding();
  const [current] = await tx
    .select()
    .from(schema.agentSessionBindingTable)
    .where(eq(schema.agentSessionBindingTable.id, expectedBinding.id))
    .for("update")
    .limit(1);
  if (
    !current ||
    current.status !== "active" ||
    current.sessionId !== ctx.sessionId ||
    current.bindingGeneration !== ctx.generation ||
    current.taskId !== expectedBinding.taskId ||
    current.projectId !== expectedBinding.projectId
  ) {
    throw staleBinding();
  }
  return scope;
}

async function assertDescriptionAllowed(
  scope: BindingScope,
  hasDescription: boolean,
) {
  const [manifest] = await db
    .select({ id: schema.executionManifestTable.id })
    .from(schema.executionManifestTable)
    .where(eq(schema.executionManifestTable.projectId, scope.projectId))
    .limit(1);
  if (manifest && hasDescription) {
    throw new HTTPException(403, {
      message:
        "Descriptions are read-only in manifest projects; this binding cannot write them.",
    });
  }
}

// --- reads -----------------------------------------------------------------

export async function bindingCardGet(ctx: BindingContext) {
  const { scope } = await loadScopedBinding(ctx);
  const columns = await loadColumns(scope.projectId);
  const labelMap = new Map(columns.map((column) => [column.slug, column.name]));
  const root = scope.tasks.find((task) => task.id === scope.rootTaskId);
  if (!root) throw notFound();
  const [project] = await db
    .select({
      id: schema.projectTable.id,
      name: schema.projectTable.name,
      slug: schema.projectTable.slug,
      workspaceId: schema.projectTable.workspaceId,
    })
    .from(schema.projectTable)
    .where(eq(schema.projectTable.id, scope.projectId))
    .limit(1);
  if (!project) throw notFound();
  const labels = await db
    .select({
      id: schema.labelTable.id,
      name: schema.labelTable.name,
      color: schema.labelTable.color,
      taskId: schema.labelTable.taskId,
    })
    .from(schema.labelTable)
    .where(
      inArray(
        schema.labelTable.taskId,
        scope.tasks.map((task) => task.id),
      ),
    );
  const directEdges = await db
    .select({ targetTaskId: schema.taskRelationTable.targetTaskId })
    .from(schema.taskRelationTable)
    .where(
      and(
        eq(schema.taskRelationTable.sourceTaskId, root.id),
        eq(schema.taskRelationTable.relationType, "subtask"),
      ),
    )
    .orderBy(asc(schema.taskRelationTable.position));
  // Agent projection: hidden branches disappear from the list and from the
  // count before any DTO is built.
  const hiddenIds = await getEffectivelyHiddenTaskIdsInProject(scope.projectId);
  const directSubtasks = directEdges
    .map((edge) => scope.tasks.find((task) => task.id === edge.targetTaskId))
    .filter((task): task is NonNullable<typeof task> => Boolean(task))
    .filter((task) => !hiddenIds.has(task.id));
  const subtaskCount = directSubtasks.length;
  return {
    project,
    card: {
      id: root.id,
      number: root.number,
      title: root.title,
      description: root.description,
      status: root.status,
      statusLabel: labelMap.get(root.status) ?? null,
      priority: root.priority,
      startDate: root.startDate,
      dueDate: root.dueDate,
      contentRevision: root.contentRevision,
      workMarkerCounts: normalizeWorkMarkerCounts(root.workMarkerCounts),
      labels: labels
        .filter((label) => label.taskId === root.id)
        .map(({ id, name, color }) => ({ id, name, color })),
    },
    statusOptions: columns.map((column) => ({
      slug: column.slug,
      name: column.name,
      isFinal: column.isFinal,
    })),
    subtasks: directSubtasks.map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      statusLabel: labelMap.get(task.status) ?? null,
      contentRevision: task.contentRevision,
      workMarkerCounts: normalizeWorkMarkerCounts(task.workMarkerCounts),
    })),
    subtaskCount,
  };
}

export async function bindingCardGetSubtask(
  ctx: BindingContext,
  subtaskId: string,
) {
  const { binding, scope } = await loadScopedBinding(ctx);
  const task = assertSubtaskInScope(scope, subtaskId);
  await assertAgentVisibleBoundTask(task.id);
  return db.transaction(async (tx) => {
    const freshScope = await lockBindingScope(tx, ctx, binding, task.id);
    const freshTask = assertSubtaskInScope(freshScope, task.id);
    const columns = await loadColumns(freshScope.projectId, tx);
    const labelMap = new Map(
      columns.map((column) => [column.slug, column.name]),
    );
    const directEdges = await tx
      .select({ targetTaskId: schema.taskRelationTable.targetTaskId })
      .from(schema.taskRelationTable)
      .where(
        and(
          eq(schema.taskRelationTable.sourceTaskId, freshTask.id),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      )
      .orderBy(asc(schema.taskRelationTable.position));
    const hiddenIds = await getEffectivelyHiddenTaskIdsInProject(
      freshScope.projectId,
      tx,
    );
    const directSubtasks = directEdges
      .map((edge) =>
        freshScope.tasks.find(
          (candidate) => candidate.id === edge.targetTaskId,
        ),
      )
      .filter((candidate): candidate is NonNullable<typeof candidate> =>
        Boolean(candidate),
      )
      .filter((candidate) => !hiddenIds.has(candidate.id));

    return {
      subtask: {
        id: freshTask.id,
        title: freshTask.title,
        description: freshTask.description,
        status: freshTask.status,
        statusLabel: labelMap.get(freshTask.status) ?? null,
        priority: freshTask.priority,
        startDate: freshTask.startDate,
        dueDate: freshTask.dueDate,
        contentRevision: freshTask.contentRevision,
        workMarkerCounts: normalizeWorkMarkerCounts(freshTask.workMarkerCounts),
      },
      subtasks: directSubtasks.map((child) => ({
        id: child.id,
        title: child.title,
        status: child.status,
        statusLabel: labelMap.get(child.status) ?? null,
        contentRevision: child.contentRevision,
        workMarkerCounts: normalizeWorkMarkerCounts(child.workMarkerCounts),
      })),
      subtaskCount: directSubtasks.length,
    };
  });
}

async function loadColumns(
  projectId: string,
  executor: ShareTransaction | typeof db = db,
) {
  return executor
    .select({
      slug: schema.columnTable.slug,
      name: schema.columnTable.name,
      isFinal: schema.columnTable.isFinal,
    })
    .from(schema.columnTable)
    .where(eq(schema.columnTable.projectId, projectId))
    .orderBy(asc(schema.columnTable.position));
}

// --- writes ----------------------------------------------------------------

function stripCapabilityAssetTokens(content: string) {
  return content.replace(
    /(?:https?:\/\/[^/\s]+)?\/api\/share\/(?:task|project)\/[A-Za-z0-9_-]+\/asset\/([A-Za-z0-9_-]+)/g,
    "/asset/$1",
  );
}

export async function bindingCardUpdate(
  ctx: BindingContext,
  body: {
    patch: {
      title?: string;
      description?: string;
      status?: string;
      priority?: string;
      startDate?: string | null;
      dueDate?: string | null;
    };
    expectedContentRevision: number;
  },
) {
  const { binding, scope } = await loadScopedBinding(ctx);
  const task = assertInScope(scope, scope.rootTaskId);
  await assertDescriptionAllowed(scope, body.patch.description !== undefined);

  const updates: Partial<typeof schema.taskTable.$inferInsert> = {};
  if (body.patch.title !== undefined) updates.title = body.patch.title;
  if (body.patch.description !== undefined) {
    updates.description = stripCapabilityAssetTokens(body.patch.description);
  }
  if (body.patch.priority !== undefined) {
    assertValidPriority(body.patch.priority);
    updates.priority = body.patch.priority;
  }
  if (body.patch.status !== undefined && body.patch.status !== task.status) {
    await assertValidTaskStatus(body.patch.status, scope.projectId);
    if (
      VIRTUAL_STATUSES.includes(
        body.patch.status as (typeof VIRTUAL_STATUSES)[number],
      )
    ) {
      throw new HTTPException(400, {
        message: "Bindings cannot set planned or archived status",
      });
    }
    updates.status = body.patch.status;
  }
  if (body.patch.startDate !== undefined) {
    updates.startDate = body.patch.startDate
      ? parseTaskDateInput("startDate", body.patch.startDate)
      : null;
  }
  if (body.patch.dueDate !== undefined) {
    updates.dueDate = body.patch.dueDate
      ? parseTaskDateInput("dueDate", body.patch.dueDate)
      : null;
  }
  if (Object.keys(updates).length === 0) {
    throw new HTTPException(400, { message: "No valid card fields to update" });
  }

  const result = await db.transaction(async (tx) => {
    await lockProjectTaskLanes(tx, [scope.projectId]);
    await lockBindingScope(tx, ctx, binding, task.id);
    const [locked] = await tx
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, task.id))
      .for("update")
      .limit(1);
    if (!locked) throw notFound();
    await assertTaskContentRevision(tx, task.id, body.expectedContentRevision);
    if (body.patch.description !== undefined) {
      await assertContentAssetReferencesAvailable(
        updates.description,
        { taskId: task.id },
        tx,
      );
    }
    if (updates.status !== undefined) {
      const [column] = await tx
        .select({ id: schema.columnTable.id })
        .from(schema.columnTable)
        .where(
          and(
            eq(schema.columnTable.projectId, scope.projectId),
            eq(schema.columnTable.slug, updates.status),
          ),
        )
        .for("update")
        .limit(1);
      updates.columnId = column?.id ?? null;
    }
    const [row] = await tx
      .update(schema.taskTable)
      .set({ ...updates, contentRevision: locked.contentRevision + 1 })
      .where(eq(schema.taskTable.id, task.id))
      .returning();
    if (!row) throw notFound();
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      contentRevision: row.contentRevision,
    };
  });
  await publishEvent("task.updated", {
    taskId: task.id,
    projectId: scope.projectId,
    userId: ctx.userId,
  });
  return result;
}

async function loadParentRelation(
  tx: ShareTransaction,
  scope: BindingScope,
  childTaskId: string,
) {
  const scopedTaskIds = scope.tasks.map((task) => task.id);
  const [relation] = await tx
    .select()
    .from(schema.taskRelationTable)
    .where(
      and(
        inArray(schema.taskRelationTable.sourceTaskId, scopedTaskIds),
        eq(schema.taskRelationTable.targetTaskId, childTaskId),
        eq(schema.taskRelationTable.relationType, "subtask"),
      ),
    )
    .limit(1);
  if (!relation) throw notFound();
  const parent = scope.tasks.find(
    (candidate) => candidate.id === relation.sourceTaskId,
  );
  if (!parent) throw notFound();
  return { relation, parent };
}

export async function bindingCardCreateSubtask(
  ctx: BindingContext,
  body: {
    title: string;
    description?: string;
    status?: string;
    priority?: string;
    expectedParentContentRevision: number;
  },
) {
  const { binding, scope } = await loadScopedBinding(ctx);
  const parent = assertInScope(scope, scope.rootTaskId);
  await assertDescriptionAllowed(scope, body.description !== undefined);
  if (body.description !== undefined) {
    assertNoAssetReferencesOnNewOwner(body.description);
  }
  const status = body.status || "to-do";
  const priority = body.priority || "no-priority";
  await assertValidTaskStatus(status, scope.projectId);
  if (VIRTUAL_STATUSES.includes(status as (typeof VIRTUAL_STATUSES)[number])) {
    throw new HTTPException(400, {
      message: "Bindings cannot set planned or archived status",
    });
  }
  assertValidPriority(priority);

  const result = await db.transaction(async (tx) => {
    await lockProjectTaskLanes(tx, [scope.projectId]);
    await lockBindingScope(tx, ctx, binding, parent.id);
    const [lockedParent] = await tx
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, parent.id))
      .for("update")
      .limit(1);
    if (!lockedParent) throw notFound();
    await assertTaskContentRevision(
      tx,
      parent.id,
      body.expectedParentContentRevision,
    );
    const taskNumber = await claimTaskNumber(scope.projectId, tx);
    const [column] = await tx
      .select({ id: schema.columnTable.id })
      .from(schema.columnTable)
      .where(
        and(
          eq(schema.columnTable.projectId, scope.projectId),
          eq(schema.columnTable.slug, status),
        ),
      )
      .limit(1);
    const [child] = await tx
      .insert(schema.taskTable)
      .values({
        projectId: scope.projectId,
        title: body.title,
        description: body.description
          ? stripCapabilityAssetTokens(body.description)
          : null,
        status,
        columnId: column?.id ?? null,
        priority,
        position: 0,
        number: taskNumber,
      })
      .returning();
    if (!child)
      throw new HTTPException(500, { message: "Failed to create subtask" });
    const [relation] = await tx
      .insert(schema.taskRelationTable)
      .values({
        sourceTaskId: parent.id,
        targetTaskId: child.id,
        relationType: "subtask",
        position: 0,
      })
      .returning();
    if (!relation)
      throw new HTTPException(500, { message: "Failed to link subtask" });
    const [updatedParent] = await tx
      .update(schema.taskTable)
      .set({ contentRevision: lockedParent.contentRevision + 1 })
      .where(eq(schema.taskTable.id, parent.id))
      .returning();
    if (!updatedParent) throw notFound();
    return {
      subtask: {
        id: child.id,
        title: child.title,
        status: child.status,
        contentRevision: child.contentRevision,
      },
      relationId: relation.id,
      parentContentRevision: updatedParent.contentRevision,
    };
  });
  await publishEvent("task.created", {
    taskId: result.subtask.id,
    projectId: scope.projectId,
    userId: ctx.userId,
  });
  await publishEvent("task-relation.created", {
    id: result.relationId,
    taskId: parent.id,
    sourceTaskId: parent.id,
    targetTaskId: result.subtask.id,
    projectId: scope.projectId,
    userId: ctx.userId,
  });
  return result;
}

export async function bindingCardUpdateSubtask(
  ctx: BindingContext,
  subtaskId: string,
  body: {
    patch: {
      title?: string;
      description?: string;
      status?: string;
      priority?: string;
      startDate?: string | null;
      dueDate?: string | null;
      workMarkerCounts?: unknown;
    };
    expectedContentRevision: number;
  },
) {
  const { binding, scope } = await loadScopedBinding(ctx);
  const task = assertInScope(scope, subtaskId);
  if (task.id === scope.rootTaskId) {
    throw new HTTPException(400, {
      message: "use the root card update for the bound card itself",
    });
  }
  await assertAgentVisibleBoundTask(task.id);
  await assertDescriptionAllowed(scope, body.patch.description !== undefined);

  const updates: Partial<typeof schema.taskTable.$inferInsert> = {};
  if (body.patch.title !== undefined) updates.title = body.patch.title;
  if (body.patch.description !== undefined) {
    updates.description = stripCapabilityAssetTokens(body.patch.description);
  }
  if (body.patch.priority !== undefined) {
    assertValidPriority(body.patch.priority);
    updates.priority = body.patch.priority;
  }
  if (body.patch.status !== undefined && body.patch.status !== task.status) {
    await assertValidTaskStatus(body.patch.status, scope.projectId);
    if (
      VIRTUAL_STATUSES.includes(
        body.patch.status as (typeof VIRTUAL_STATUSES)[number],
      )
    ) {
      throw new HTTPException(400, {
        message: "Bindings cannot set planned or archived status",
      });
    }
    updates.status = body.patch.status;
  }
  if (body.patch.startDate !== undefined) {
    updates.startDate = body.patch.startDate
      ? parseTaskDateInput("startDate", body.patch.startDate)
      : null;
  }
  if (body.patch.dueDate !== undefined) {
    updates.dueDate = body.patch.dueDate
      ? parseTaskDateInput("dueDate", body.patch.dueDate)
      : null;
  }
  if (body.patch.workMarkerCounts !== undefined) {
    // Same normalized field-only map the root work-markers route accepts;
    // CAS below still guards against stale overwrites.
    updates.workMarkerCounts = normalizeWorkMarkerCounts(
      body.patch.workMarkerCounts,
    );
  }
  if (Object.keys(updates).length === 0) {
    throw new HTTPException(400, {
      message: "No valid subtask fields to update",
    });
  }

  const result = await db.transaction(async (tx) => {
    await lockProjectTaskLanes(tx, [scope.projectId]);
    await lockBindingScope(tx, ctx, binding, task.id);
    const [locked] = await tx
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, task.id))
      .for("update")
      .limit(1);
    if (!locked) throw notFound();
    await assertTaskContentRevision(tx, task.id, body.expectedContentRevision);
    if (body.patch.description !== undefined) {
      await assertContentAssetReferencesAvailable(
        updates.description,
        { taskId: task.id },
        tx,
      );
    }
    if (updates.status !== undefined) {
      const [column] = await tx
        .select({ id: schema.columnTable.id })
        .from(schema.columnTable)
        .where(
          and(
            eq(schema.columnTable.projectId, scope.projectId),
            eq(schema.columnTable.slug, updates.status),
          ),
        )
        .for("update")
        .limit(1);
      updates.columnId = column?.id ?? null;
    }
    const [row] = await tx
      .update(schema.taskTable)
      .set({ ...updates, contentRevision: locked.contentRevision + 1 })
      .where(eq(schema.taskTable.id, task.id))
      .returning();
    if (!row) throw notFound();
    return {
      id: row.id,
      title: row.title,
      status: row.status,
      contentRevision: row.contentRevision,
    };
  });
  await publishEvent("task.updated", {
    taskId: task.id,
    projectId: scope.projectId,
    userId: ctx.userId,
  });
  return result;
}

async function collectDescendantIds(
  tx: ShareTransaction,
  scope: BindingScope,
  rootTaskId: string,
) {
  const allowed = new Set(scope.tasks.map((task) => task.id));
  const result = new Set<string>([rootTaskId]);
  let frontier = [rootTaskId];
  while (frontier.length > 0) {
    const edges = await tx
      .select({ targetTaskId: schema.taskRelationTable.targetTaskId })
      .from(schema.taskRelationTable)
      .where(
        and(
          inArray(schema.taskRelationTable.sourceTaskId, frontier),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      );
    const next: string[] = [];
    for (const edge of edges) {
      if (!allowed.has(edge.targetTaskId)) throw notFound();
      if (result.has(edge.targetTaskId)) throw notFound();
      result.add(edge.targetTaskId);
      next.push(edge.targetTaskId);
    }
    frontier = next;
  }
  return [...result];
}

export async function bindingCardDeleteSubtask(
  ctx: BindingContext,
  subtaskId: string,
  body: { expectedParentContentRevision: number },
) {
  const { binding, scope } = await loadScopedBinding(ctx);
  const task = assertInScope(scope, subtaskId);
  if (task.id === scope.rootTaskId) {
    throw new HTTPException(400, {
      message: "the bound root card cannot be deleted through the binding",
    });
  }
  // SPEC-2026-12-02-kaneo-agent-hidden-context-items: a hidden target is a
  // plain 404 — agents cannot touch hidden branches at all.
  await assertAgentVisibleBoundTask(task.id);
  // Descendant-only: resolve the immediate parent inside the current bound
  // tree, then CAS that parent before deleting the selected descendant and
  // its own descendants atomically (no orphaned subtask rows).
  const result = await db.transaction(async (tx) => {
    const freshScope = await lockBindingScope(tx, ctx, binding, task.id);
    const { parent } = await loadParentRelation(tx, freshScope, task.id);
    const [lockedParent] = await tx
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, parent.id))
      .for("update")
      .limit(1);
    if (!lockedParent) throw notFound();
    await assertTaskContentRevision(
      tx,
      parent.id,
      body.expectedParentContentRevision,
    );
    const descendantIds = await collectDescendantIds(tx, freshScope, task.id);
    // SPEC-2026-12-02-kaneo-agent-hidden-context-items: agent delete of a
    // shared node whose PHYSICAL subtree contains a hidden descendant is a
    // generic conflict — no ids, no counts, no reason, nothing deleted.
    const hiddenIds = await getEffectivelyHiddenTaskIdsInProject(
      freshScope.projectId,
      tx,
    );
    if (descendantIds.some((id) => hiddenIds.has(id))) {
      throw new HTTPException(409, { message: "subtree_delete_conflict" });
    }
    const deletedRelations = await tx
      .select({
        id: schema.taskRelationTable.id,
        sourceTaskId: schema.taskRelationTable.sourceTaskId,
        targetTaskId: schema.taskRelationTable.targetTaskId,
        relationType: schema.taskRelationTable.relationType,
      })
      .from(schema.taskRelationTable)
      .where(
        or(
          inArray(schema.taskRelationTable.sourceTaskId, descendantIds),
          inArray(schema.taskRelationTable.targetTaskId, descendantIds),
        ),
      );
    const assetRows = await tx
      .select({ objectKey: schema.assetTable.objectKey })
      .from(schema.assetTable)
      .where(inArray(schema.assetTable.taskId, descendantIds))
      .for("update");
    await tx
      .delete(schema.taskTable)
      .where(inArray(schema.taskTable.id, descendantIds));
    const [updatedParent] = await tx
      .update(schema.taskTable)
      .set({ contentRevision: lockedParent.contentRevision + 1 })
      .where(eq(schema.taskTable.id, parent.id))
      .returning();
    if (!updatedParent) throw notFound();
    return {
      deletedSubtaskId: task.id,
      deletedDescendantCount: descendantIds.length,
      deletedTaskIds: descendantIds,
      deletedRelations,
      assetKeys: assetRows.map((asset) => asset.objectKey),
      parentTaskId: parent.id,
      parentContentRevision: updatedParent.contentRevision,
    };
  });
  if (result.assetKeys.length > 0) {
    void deleteS3Keys(result.assetKeys).catch(() => {});
  }
  for (const taskId of result.deletedTaskIds) {
    await publishEvent("task.deleted", {
      taskId,
      projectId: scope.projectId,
      userId: ctx.userId,
    });
  }
  for (const relation of result.deletedRelations) {
    await publishEvent("task-relation.deleted", {
      id: relation.id,
      taskId: relation.sourceTaskId,
      sourceTaskId: relation.sourceTaskId,
      targetTaskId: relation.targetTaskId,
      relationType: relation.relationType,
      projectId: scope.projectId,
      userId: ctx.userId,
    });
  }
  return {
    deletedSubtaskId: result.deletedSubtaskId,
    deletedDescendantCount: result.deletedDescendantCount,
    parentTaskId: result.parentTaskId,
    parentContentRevision: result.parentContentRevision,
  };
}

const COMMENTS_DEFAULT_LIMIT = 10;
const COMMENTS_MAX_LIMIT = 50;
const MIN_PG_BIGINT = -(1n << 63n);
const MAX_PG_BIGINT = (1n << 63n) - 1n;

function parseCommentCursor(cursor?: string) {
  if (!cursor || cursor.length > 256) return null;
  const separator = cursor.indexOf("|");
  const rawTimestamp = separator >= 0 ? cursor.slice(0, separator) : cursor;
  const id = separator >= 0 ? cursor.slice(separator + 1) : "";
  if (/^-?\d{1,20}$/.test(rawTimestamp)) {
    const timestampMicros = BigInt(rawTimestamp);
    if (timestampMicros < MIN_PG_BIGINT || timestampMicros > MAX_PG_BIGINT) {
      return null;
    }
    return { timestampMicros: timestampMicros.toString(), id };
  }

  // Accept the previous ISO-millisecond cursor format during rolling upgrades.
  const timestampMs = Date.parse(rawTimestamp);
  if (Number.isNaN(timestampMs)) return null;
  return { timestampMicros: (BigInt(timestampMs) * 1000n).toString(), id };
}

async function listCommentsForTask(
  taskId: string,
  rawLimit?: number,
  cursor?: string,
  executor: ShareTransaction | typeof db = db,
  actorViewer?: AgentActorViewer,
) {
  const limit = Math.min(
    Math.max(Math.floor(rawLimit ?? COMMENTS_DEFAULT_LIMIT), 1),
    COMMENTS_MAX_LIMIT,
  );
  const conditions = [
    eq(schema.activityTable.taskId, taskId),
    eq(schema.activityTable.type, "comment"),
    // SPEC-2026-12-02-kaneo-agent-hidden-context-items: hidden comments are
    // filtered in SQL BEFORE the cursor window so pagination and cursors
    // never expose hidden rows.
    eq(schema.activityTable.agentHidden, false),
  ];
  const parsedCursor = parseCommentCursor(cursor);
  if (parsedCursor) {
    const createdAtMicros = sql`floor(extract(epoch from ${schema.activityTable.createdAt}) * 1000000)::bigint`;
    const cursorMicros = sql`${parsedCursor.timestampMicros}::bigint`;
    const cursorCondition = parsedCursor.id
      ? or(
          lt(createdAtMicros, cursorMicros),
          and(
            eq(createdAtMicros, cursorMicros),
            lt(schema.activityTable.id, parsedCursor.id),
          ),
        )
      : lt(createdAtMicros, cursorMicros);
    if (cursorCondition) conditions.push(cursorCondition);
  }
  const rows = await executor
    .select({
      id: schema.activityTable.id,
      content: schema.activityTable.content,
      createdAt: schema.activityTable.createdAt,
      cursorCreatedAtMicros: sql<string>`floor(extract(epoch from ${schema.activityTable.createdAt}) * 1000000)::bigint`,
      externalSource: schema.activityTable.externalSource,
      eventData: schema.activityTable.eventData,
      authorName: schema.userTable.name,
      externalUserName: schema.activityTable.externalUserName,
    })
    .from(schema.activityTable)
    .leftJoin(
      schema.userTable,
      eq(schema.activityTable.userId, schema.userTable.id),
    )
    .where(and(...conditions))
    .orderBy(
      desc(schema.activityTable.createdAt),
      desc(schema.activityTable.id),
    )
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  // SPEC-2026-11-30: bound comment lists project the same typed actor
  // (session/host/snapshot) so agents see WHO wrote a comment. The viewer
  // is the bound session's own account; the snapshot root lives inside the
  // binding scope verified per call, so its read access is implied.
  const projections = actorViewer
    ? await projectAgentActorsForViewer(page, actorViewer)
    : null;
  return {
    items: page.map((row) => {
      const projection = projections?.get(row.id) ?? null;
      const agentDisplay =
        projection?.actorType === "agent_session" && projection.sessionId
          ? agentSessionDisplayName({
              sessionId: projection.sessionId,
              sessionTitle: projection.sessionTitle,
              hostId: projection.hostId ?? "",
            })
          : null;
      return {
        id: row.id,
        content: row.content ?? "",
        createdAt: row.createdAt,
        authorName: agentDisplay
          ? `${agentDisplay.name} · ${agentDisplay.host}`
          : (row.authorName ?? row.externalUserName ?? "Unknown"),
        agentActor: projection,
      };
    }),
    nextCursor:
      hasMore && last ? `${last.cursorCreatedAtMicros}|${last.id}` : null,
  };
}

export async function bindingCardListComments(
  ctx: BindingContext,
  rawLimit?: number,
  cursor?: string,
) {
  const { scope } = await loadScopedBinding(ctx);
  assertInScope(scope, scope.rootTaskId);
  return listCommentsForTask(scope.rootTaskId, rawLimit, cursor, db, {
    userId: ctx.userId,
    apiKey: ctx.apiKey,
  });
}

export async function bindingCardListSubtaskComments(
  ctx: BindingContext,
  subtaskId: string,
  rawLimit?: number,
  cursor?: string,
) {
  const { binding, scope } = await loadScopedBinding(ctx);
  const task = assertSubtaskInScope(scope, subtaskId);
  await assertAgentVisibleBoundTask(task.id);
  return db.transaction(async (tx) => {
    const freshScope = await lockBindingScope(tx, ctx, binding, task.id);
    const freshTask = assertSubtaskInScope(freshScope, task.id);
    return listCommentsForTask(freshTask.id, rawLimit, cursor, tx, {
      userId: ctx.userId,
      apiKey: ctx.apiKey,
    });
  });
}

// SPEC-2026-11-30: bound-session comments carry the same structured actor
// payload as every other Pi/Li writer. Share classification is server-
// derived from the live binding (bound_agent); the snapshot root card is
// the binding's root task at write time. `userId` becomes the
// authenticated account for audit/edit policy — the legacy display-only
// "Bound session <8>" string moves to a fallback `externalUserName`.
async function buildBoundAgentActor(
  ctx: BindingContext,
  binding: AgentSessionBinding,
  rootTask: {
    id: string;
    number: number | null;
    title: string | null;
  },
  executor: ShareTransaction | typeof db = db,
): Promise<{ actor: AgentActor; fallbackName: string }> {
  const principal = await getOwnedAgentPrincipal(
    ctx.userId,
    binding.agentPrincipalId,
    executor,
  );
  const [presence] = await executor
    .select({ title: schema.agentSessionPresenceTable.title })
    .from(schema.agentSessionPresenceTable)
    .where(eq(schema.agentSessionPresenceTable.sessionId, binding.sessionId))
    .limit(1);
  const sessionTitle = clampSessionTitle(presence?.title);
  const actor: AgentActor = {
    version: AGENT_ACTOR_VERSION,
    actorType: "agent_session",
    agentPrincipalId: principal.id,
    hostId: principal.hostId,
    sessionId: binding.sessionId,
    sessionTitle,
    executionContext: null,
    bindingAtCreation: {
      taskId: rootTask.id,
      taskNumber: rootTask.number,
      taskTitle: rootTask.title,
    },
    shareVisibilityAtCreation: "bound_agent",
  };
  const fallbackName = `${sessionTitle || `Pi session ${binding.sessionId.slice(0, 8)}`} · ${principal.hostId}`;
  return { actor, fallbackName };
}

export async function bindingCardCreateSubtaskComment(
  ctx: BindingContext,
  subtaskId: string,
  content: string,
  mentionSessionIds?: string[],
) {
  const { binding, scope } = await loadScopedBinding(ctx);
  const task = assertSubtaskInScope(scope, subtaskId);
  await assertAgentVisibleBoundTask(task.id);
  const row = await db.transaction(async (tx) => {
    const freshScope = await lockBindingScope(tx, ctx, binding, task.id);
    const scopedTask = assertSubtaskInScope(freshScope, task.id);
    await assertContentAssetReferencesAvailable(
      content,
      { taskId: scopedTask.id },
      tx,
    );
    const rootTask = freshScope.tasks.find(
      (candidate) => candidate.id === freshScope.rootTaskId,
    );
    if (!rootTask) throw notFound();
    const { actor, fallbackName } = await buildBoundAgentActor(
      ctx,
      binding,
      rootTask,
      tx,
    );
    const [inserted] = await tx
      .insert(schema.activityTable)
      .values({
        taskId: scopedTask.id,
        type: "comment",
        userId: ctx.userId,
        content,
        externalSource: AGENT_SESSION_SOURCE,
        externalUserName: fallbackName,
        eventData: { [AGENT_ACTOR_EVENT_KEY]: actor },
      })
      .returning();
    if (!inserted) {
      throw new HTTPException(500, { message: "Failed to create comment" });
    }
    // UAT 2026-12-12: bound-card comments must enqueue session mentions
    // in the same transaction (recipients are explicit tool params, never
    // derived from content tags server-side).
    if (mentionSessionIds && mentionSessionIds.length > 0) {
      await enqueueSessionMentions(tx, {
        commentId: inserted.id,
        taskId: scopedTask.id,
        senderUserId: ctx.userId,
        senderSessionId: ctx.sessionId,
        recipientSessionIds: mentionSessionIds,
      });
    }
    return inserted;
  });
  await publishEvent("comment.created", {
    taskId: task.id,
    projectId: scope.projectId,
    userId: ctx.userId,
    id: row.id,
  });
  // SPEC-2026-11-30 §4.4: create responses rebuild the same typed actor
  // projection as reads — never pass-through raw eventData.agentActor, and
  // the snapshot card surfaces only when this caller can read the source.
  const projections = await projectAgentActorsForViewer([row], {
    userId: ctx.userId,
    apiKey: ctx.apiKey,
  });
  return {
    id: row.id,
    content: row.content ?? "",
    createdAt: row.createdAt,
    agentActor: projections.get(row.id) ?? null,
  };
}

export async function bindingCardCreateComment(
  ctx: BindingContext,
  content: string,
  mentionSessionIds?: string[],
) {
  const { binding, scope } = await loadScopedBinding(ctx);
  assertInScope(scope, scope.rootTaskId);
  const row = await db.transaction(async (tx) => {
    await lockBindingScope(tx, ctx, binding, scope.rootTaskId);
    // Build the snapshot AFTER the task-row locks so a concurrent root
    // rename/rebind cannot store a stale title in the creation snapshot
    // (same discipline as the subtask comment path).
    const rootTask = scope.tasks.find((task) => task.id === scope.rootTaskId);
    if (!rootTask) throw notFound();
    const { actor, fallbackName } = await buildBoundAgentActor(
      ctx,
      binding,
      rootTask,
      tx,
    );
    await assertContentAssetReferencesAvailable(
      content,
      { taskId: scope.rootTaskId },
      tx,
    );
    const [inserted] = await tx
      .insert(schema.activityTable)
      .values({
        taskId: scope.rootTaskId,
        type: "comment",
        userId: ctx.userId,
        content,
        externalSource: AGENT_SESSION_SOURCE,
        externalUserName: fallbackName,
        eventData: { [AGENT_ACTOR_EVENT_KEY]: actor },
      })
      .returning();
    if (!inserted) {
      throw new HTTPException(500, { message: "Failed to create comment" });
    }
    if (mentionSessionIds && mentionSessionIds.length > 0) {
      await enqueueSessionMentions(tx, {
        commentId: inserted.id,
        taskId: scope.rootTaskId,
        senderUserId: ctx.userId,
        senderSessionId: ctx.sessionId,
        recipientSessionIds: mentionSessionIds,
      });
    }
    return inserted;
  });
  await publishEvent("comment.created", {
    taskId: scope.rootTaskId,
    projectId: scope.projectId,
    userId: ctx.userId,
    id: row.id,
  });
  const projections = await projectAgentActorsForViewer([row], {
    userId: ctx.userId,
    apiKey: ctx.apiKey,
  });
  return {
    id: row.id,
    content: row.content ?? "",
    createdAt: row.createdAt,
    agentActor: projections.get(row.id) ?? null,
  };
}

export async function bindingCardUpdateWorkMarkers(
  ctx: BindingContext,
  body: { workMarkerCounts: unknown; expectedContentRevision: number },
) {
  const { binding, scope } = await loadScopedBinding(ctx);
  const task = assertInScope(scope, scope.rootTaskId);
  const result = await db.transaction(async (tx) => {
    await lockBindingScope(tx, ctx, binding, task.id);
    const [locked] = await tx
      .select()
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, task.id))
      .for("update")
      .limit(1);
    if (!locked) throw notFound();
    await assertTaskContentRevision(tx, task.id, body.expectedContentRevision);
    const [row] = await tx
      .update(schema.taskTable)
      .set({
        workMarkerCounts: normalizeWorkMarkerCounts(body.workMarkerCounts),
        contentRevision: locked.contentRevision + 1,
      })
      .where(eq(schema.taskTable.id, task.id))
      .returning();
    if (!row) throw notFound();
    return {
      workMarkerCounts: normalizeWorkMarkerCounts(row.workMarkerCounts),
      contentRevision: row.contentRevision,
    };
  });
  await publishEvent("task.updated", {
    taskId: task.id,
    projectId: scope.projectId,
    userId: ctx.userId,
  });
  return result;
}

// Formal-run claim fence: an ad-hoc binding loses the card to the run.
// Called inside the claim transaction while the run rows are locked.
// A binding rooted at any ANCESTOR of the claimed task also controls this
// card (the same-project subtree), so ancestor bindings are fenced too —
// otherwise a claim on a child would leave a zombie binding that blocks
// later rebinds via the overlap guard while binding-status still says
// bound/online.
const MAX_BINDING_ANCESTOR_DEPTH = 32;

async function taskAncestorChain(
  tx: ShareTransaction,
  taskId: string,
  projectId: string,
): Promise<string[]> {
  const chain: string[] = [];
  let current = taskId;
  for (let depth = 0; depth < MAX_BINDING_ANCESTOR_DEPTH; depth += 1) {
    const [parentEdge] = await tx
      .select({ sourceTaskId: schema.taskRelationTable.sourceTaskId })
      .from(schema.taskRelationTable)
      .where(
        and(
          eq(schema.taskRelationTable.targetTaskId, current),
          eq(schema.taskRelationTable.relationType, "subtask"),
        ),
      )
      .orderBy(asc(schema.taskRelationTable.position))
      .limit(1);
    if (!parentEdge) break;
    if (chain.includes(parentEdge.sourceTaskId)) break;
    const [parent] = await tx
      .select({ projectId: schema.taskTable.projectId })
      .from(schema.taskTable)
      .where(eq(schema.taskTable.id, parentEdge.sourceTaskId))
      .limit(1);
    if (!parent || parent.projectId !== projectId) break;
    chain.push(parentEdge.sourceTaskId);
    current = parentEdge.sourceTaskId;
  }
  return chain;
}

export type PreparedBindingRunClaimFence = {
  taskId: string;
  projectId: string;
  bindings: Array<typeof schema.agentSessionBindingTable.$inferSelect>;
  grantIds: string[];
  deliveryIds: string[];
  messageIds: string[];
};

export async function prepareBindingRunClaimFence(
  tx: ShareTransaction,
  taskId: string,
): Promise<PreparedBindingRunClaimFence> {
  const [task] = await tx
    .select({ projectId: schema.taskTable.projectId })
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, taskId))
    .limit(1);
  if (!task) throw notFound();
  const bindingTaskIds = [
    taskId,
    ...(await taskAncestorChain(tx, taskId, task.projectId)),
  ];
  const bindings = await tx
    .select()
    .from(schema.agentSessionBindingTable)
    .where(
      and(
        inArray(schema.agentSessionBindingTable.taskId, bindingTaskIds),
        eq(schema.agentSessionBindingTable.status, "active"),
        eq(schema.agentSessionBindingTable.projectId, task.projectId),
      ),
    )
    .orderBy(asc(schema.agentSessionBindingTable.id))
    .for("update");
  const bindingIds = bindings.map((binding) => binding.id);
  const grants = bindingIds.length
    ? await tx
        .select()
        .from(schema.agentDelegationGrantTable)
        .where(
          and(
            inArray(
              schema.agentDelegationGrantTable.parentBindingId,
              bindingIds,
            ),
            inArray(schema.agentDelegationGrantTable.status, [
              "prepared",
              "active",
              "ready_for_review",
            ]),
          ),
        )
        .orderBy(asc(schema.agentDelegationGrantTable.id))
        .for("update")
    : [];
  const recipients = [
    ...new Set([
      ...bindings.map((binding) => binding.sessionId),
      ...grants
        .map((grant) => grant.claimedSessionId ?? grant.targetSessionId)
        .filter((sessionId): sessionId is string => Boolean(sessionId)),
    ]),
  ];
  const deliveries = bindingIds.length
    ? await tx
        .select({
          id: schema.agentSessionDeliveryTable.id,
          state: schema.agentSessionDeliveryTable.state,
          claimedLeaseExpiresAt:
            schema.agentSessionDeliveryTable.claimedLeaseExpiresAt,
        })
        .from(schema.agentSessionDeliveryTable)
        .where(
          and(
            inArray(schema.agentSessionDeliveryTable.bindingId, bindingIds),
            inArray(schema.agentSessionDeliveryTable.state, [
              "queued",
              "claimed",
            ]),
          ),
        )
        .orderBy(asc(schema.agentSessionDeliveryTable.id))
        .for("update")
    : [];
  if (
    deliveries.some(
      (delivery) =>
        delivery.state === "claimed" &&
        delivery.claimedLeaseExpiresAt !== null &&
        delivery.claimedLeaseExpiresAt > new Date(),
    )
  ) {
    throw new HTTPException(409, { message: "ad-hoc-delivery-in-flight" });
  }
  const messages = recipients.length
    ? await tx
        .select({ id: schema.agentSessionMessageTable.id })
        .from(schema.agentSessionMessageTable)
        .where(
          and(
            inArray(
              schema.agentSessionMessageTable.recipientSessionId,
              recipients,
            ),
            inArray(schema.agentSessionMessageTable.state, [
              "queued",
              "claimed",
            ]),
          ),
        )
        .orderBy(asc(schema.agentSessionMessageTable.id))
        .for("update")
    : [];
  return {
    taskId,
    projectId: task.projectId,
    bindings,
    grantIds: grants.map((grant) => grant.id),
    deliveryIds: deliveries.map((delivery) => delivery.id),
    messageIds: messages.map((message) => message.id),
  };
}

export async function fenceBindingForRunClaim(
  tx: ShareTransaction,
  taskId: string,
  prepared?: PreparedBindingRunClaimFence,
) {
  const [claimedTask] = await tx
    .select({ projectId: schema.taskTable.projectId })
    .from(schema.taskTable)
    .where(eq(schema.taskTable.id, taskId))
    .limit(1);
  if (!claimedTask) return;

  const bindings = prepared
    ? prepared.taskId === taskId && prepared.projectId === claimedTask.projectId
      ? prepared.bindings
      : []
    : await tx
        .select()
        .from(schema.agentSessionBindingTable)
        .where(
          and(
            inArray(schema.agentSessionBindingTable.taskId, [
              taskId,
              ...(await taskAncestorChain(tx, taskId, claimedTask.projectId)),
            ]),
            eq(schema.agentSessionBindingTable.status, "active"),
            eq(
              schema.agentSessionBindingTable.projectId,
              claimedTask.projectId,
            ),
          ),
        )
        .for("update");
  if (bindings.length === 0) return;

  if (!prepared) {
    // Check every candidate binding for an in-flight delivery BEFORE staling
    // anything, so a 409 never leaves a half-fenced set.
    for (const binding of bindings) {
      const [inFlight] = await tx
        .select({ id: schema.agentSessionDeliveryTable.id })
        .from(schema.agentSessionDeliveryTable)
        .where(
          and(
            eq(schema.agentSessionDeliveryTable.bindingId, binding.id),
            eq(schema.agentSessionDeliveryTable.state, "claimed"),
            gt(
              schema.agentSessionDeliveryTable.claimedLeaseExpiresAt,
              new Date(),
            ),
          ),
        )
        .limit(1);
      if (inFlight) {
        throw new HTTPException(409, { message: "ad-hoc-delivery-in-flight" });
      }
    }
  }

  // Queue/claimed deliveries beyond the lease die with the binding.
  const bindingIds = bindings.map((binding) => binding.id);
  if (prepared) {
    const deliveries = prepared.deliveryIds;
    if (deliveries.length > 0) {
      await tx
        .update(schema.agentSessionDeliveryTable)
        .set({ state: "stale", updatedAt: new Date() })
        .where(
          and(
            inArray(schema.agentSessionDeliveryTable.id, deliveries),
            eq(schema.agentSessionDeliveryTable.state, "queued"),
          ),
        );
      await tx
        .update(schema.agentSessionDeliveryTable)
        .set({ state: "unknown", updatedAt: new Date() })
        .where(
          and(
            inArray(schema.agentSessionDeliveryTable.id, deliveries),
            eq(schema.agentSessionDeliveryTable.state, "claimed"),
          ),
        );
    }
  } else {
    await tx
      .update(schema.agentSessionDeliveryTable)
      .set({ state: "stale", updatedAt: new Date() })
      .where(
        and(
          inArray(schema.agentSessionDeliveryTable.bindingId, bindingIds),
          eq(schema.agentSessionDeliveryTable.state, "queued"),
        ),
      );
    await tx
      .update(schema.agentSessionDeliveryTable)
      .set({ state: "unknown", updatedAt: new Date() })
      .where(
        and(
          inArray(schema.agentSessionDeliveryTable.bindingId, bindingIds),
          eq(schema.agentSessionDeliveryTable.state, "claimed"),
          or(
            isNull(schema.agentSessionDeliveryTable.claimedLeaseExpiresAt),
            lte(
              schema.agentSessionDeliveryTable.claimedLeaseExpiresAt,
              new Date(),
            ),
          ),
        ),
      );
  }
  // SPEC-2026-12-06 H2: fence delegation grants and session messages tied
  // to the revoked bindings, or zombie grants would poison the scope.
  // Owner UAT 2026-12-12: the session-message fence is RECIPIENT-scoped —
  // only mail addressed to the revoked binding's own session or to a
  // claimed child session of its grants dies here. Mentions addressed to
  // independent sessions survive a binding revoke (claim-time hidden /
  // scope / permission re-checks still apply); the old sourceBinding-wide
  // fence killed them collaterally.
  for (const binding of bindings) {
    const childGrantSessions = (
      await tx
        .select({
          claimedSessionId: schema.agentDelegationGrantTable.claimedSessionId,
          targetSessionId: schema.agentDelegationGrantTable.targetSessionId,
        })
        .from(schema.agentDelegationGrantTable)
        .where(
          prepared
            ? inArray(schema.agentDelegationGrantTable.id, prepared.grantIds)
            : and(
                eq(
                  schema.agentDelegationGrantTable.parentBindingId,
                  binding.id,
                ),
                inArray(schema.agentDelegationGrantTable.status, [
                  "prepared",
                  "active",
                  "ready_for_review",
                ]),
              ),
        )
    )
      .map((row) => row.claimedSessionId ?? row.targetSessionId)
      .filter((sessionId): sessionId is string => Boolean(sessionId));
    const fencedRecipientIds = [
      ...new Set([binding.sessionId, ...childGrantSessions]),
    ];
    const grantFilter = prepared
      ? inArray(schema.agentDelegationGrantTable.id, prepared.grantIds)
      : and(
          eq(schema.agentDelegationGrantTable.parentBindingId, binding.id),
          inArray(schema.agentDelegationGrantTable.status, [
            "prepared",
            "active",
            "ready_for_review",
          ]),
        );
    if (!prepared || prepared.grantIds.length > 0) {
      await tx
        .update(schema.agentDelegationGrantTable)
        .set({
          status: "stale",
          capabilityHash: null,
          inviteHash: null,
          generation: sql`${schema.agentDelegationGrantTable.generation} + 1`,
          revision: sql`${schema.agentDelegationGrantTable.revision} + 1`,
          updatedAt: new Date(),
        })
        .where(grantFilter);
    }
    const messageFilter = prepared
      ? inArray(schema.agentSessionMessageTable.id, prepared.messageIds)
      : inArray(
          schema.agentSessionMessageTable.recipientSessionId,
          fencedRecipientIds,
        );
    if (!prepared || prepared.messageIds.length > 0) {
      await tx
        .update(schema.agentSessionMessageTable)
        .set({ state: "stale", updatedAt: new Date() })
        .where(
          and(
            messageFilter,
            eq(schema.agentSessionMessageTable.state, "queued"),
          ),
        );
      await tx
        .update(schema.agentSessionMessageTable)
        .set({ state: "unknown", updatedAt: new Date() })
        .where(
          and(
            messageFilter,
            eq(schema.agentSessionMessageTable.state, "claimed"),
          ),
        );
    }
  }
  for (const binding of bindings) {
    await tx
      .update(schema.agentSessionBindingTable)
      .set({
        status: "revoked",
        revokedAt: new Date(),
        revokedReason: "formal_run_claim",
        bindingGeneration: binding.bindingGeneration + 1,
        updatedAt: new Date(),
      })
      .where(eq(schema.agentSessionBindingTable.id, binding.id));
  }
}

// --- assets ----------------------------------------------------------------

const BINDING_MAX_BYTES_PER_FILE = 10 * 1024 * 1024;
const BINDING_MAX_FILES_PER_RESOURCE = 20;

async function resolveUploadOwner(
  ownerType: "task_description" | "task_comment",
  ownerId: string,
  executor: typeof db | ShareTransaction = db,
) {
  if (ownerType === "task_comment") {
    // UAT bug iss_20261116113109: a comment-scoped upload carries the comment
    // (activity) id, not the task id. Resolve the owning task from the comment
    // first; fall back to the raw task id for the established task-level form.
    const [comment] = await executor
      .select({
        commentId: schema.activityTable.id,
        taskId: schema.activityTable.taskId,
        projectId: schema.taskTable.projectId,
        workspaceId: schema.projectTable.workspaceId,
      })
      .from(schema.activityTable)
      .innerJoin(
        schema.taskTable,
        eq(schema.activityTable.taskId, schema.taskTable.id),
      )
      .innerJoin(
        schema.projectTable,
        eq(schema.taskTable.projectId, schema.projectTable.id),
      )
      .where(
        and(
          eq(schema.activityTable.id, ownerId),
          eq(schema.activityTable.type, "comment"),
        ),
      )
      .limit(1);
    if (comment) {
      return {
        workspaceId: comment.workspaceId,
        projectId: comment.projectId,
        taskId: comment.taskId,
        ownerType,
        ownerId: comment.commentId,
        surface: "comment",
      };
    }
  }
  const [task] = await executor
    .select({
      id: schema.taskTable.id,
      projectId: schema.taskTable.projectId,
      workspaceId: schema.projectTable.workspaceId,
    })
    .from(schema.taskTable)
    .innerJoin(
      schema.projectTable,
      eq(schema.taskTable.projectId, schema.projectTable.id),
    )
    .where(eq(schema.taskTable.id, ownerId))
    .limit(1);
  if (!task) {
    throw new HTTPException(404, {
      message:
        ownerType === "task_comment"
          ? "No comment or task matches the provided ownerId."
          : "Task not found for the provided ownerId.",
    });
  }
  return {
    workspaceId: task.workspaceId,
    projectId: task.projectId,
    taskId: task.id,
    ownerType,
    ownerId,
    surface: ownerType === "task_comment" ? "comment" : "description",
  };
}

async function cleanupUnfinalizedBindingUpload(
  ctx: BindingContext,
  binding: AgentSessionBinding,
  owner: Awaited<ReturnType<typeof resolveUploadOwner>>,
  key: string,
) {
  let shouldDelete = false;
  try {
    shouldDelete = await db.transaction(async (tx) => {
      const freshScope = await lockBindingScope(tx, ctx, binding, owner.taskId);
      if (!freshScope.tasks.some((task) => task.id === owner.taskId)) {
        return false;
      }
      if (
        owner.ownerType === "task_description" &&
        freshScope.manifestProject
      ) {
        return false;
      }
      const freshOwner = await resolveUploadOwner(
        owner.ownerType,
        owner.ownerId,
        tx,
      );
      if (
        freshOwner.projectId !== freshScope.projectId ||
        freshOwner.taskId !== owner.taskId ||
        !assertContentAssetKeyMatchesContext(key, {
          workspaceId: freshOwner.workspaceId,
          ownerType: freshOwner.ownerType,
          ownerId: freshOwner.ownerId,
        })
      ) {
        return false;
      }
      return markShareUploadCleanupPending(tx, key);
    });
  } catch {
    // Stale/revoked bindings and owner changes fail closed.
  }
  if (shouldDelete) {
    void deleteS3Object(key).catch(() => {
      console.error("Failed to delete staged agent-session upload object");
    });
  }
}

export async function bindingCardCreateUploadTicket(
  ctx: BindingContext,
  input: {
    ownerType: "task_description" | "task_comment";
    ownerId: string;
    filename: string;
    contentType: string;
    size: number;
  },
) {
  const { scope } = await loadScopedBinding(ctx);
  const owner = await resolveUploadOwner(input.ownerType, input.ownerId);
  assertInScope(scope, owner.taskId);
  await assertAgentVisibleBoundTask(owner.taskId);
  if (
    input.ownerType === "task_comment" &&
    owner.ownerId !== owner.taskId &&
    (await isCommentEffectivelyAgentHidden(owner.ownerId))
  ) {
    throw notFound();
  }
  const [manifest] = await db
    .select({ id: schema.executionManifestTable.id })
    .from(schema.executionManifestTable)
    .where(eq(schema.executionManifestTable.projectId, scope.projectId))
    .limit(1);
  if (manifest && input.ownerType === "task_description") {
    throw new HTTPException(403, {
      message: "Descriptions are read-only in manifest projects.",
    });
  }
  try {
    validateFullLinkUploadInput(input.contentType, input.size);
  } catch (error) {
    throw new HTTPException(400, {
      message: error instanceof Error ? error.message : "Invalid upload",
    });
  }
  if (input.size > BINDING_MAX_BYTES_PER_FILE) {
    throw new HTTPException(400, {
      message: "Upload exceeds the 10MB per-file binding limit.",
    });
  }
  const [row] = await db
    .select({ fileCount: count() })
    .from(schema.assetTable)
    .where(
      and(
        eq(schema.assetTable.taskId, owner.taskId),
        inArray(schema.assetTable.surface, ["description", "comment"]),
      ),
    );
  if (Number(row?.fileCount ?? 0) >= BINDING_MAX_FILES_PER_RESOURCE) {
    throw new HTTPException(400, {
      message: "This resource already has the maximum number of files.",
    });
  }
  return createContentAssetUploadUrl({
    workspaceId: owner.workspaceId,
    ownerType: owner.ownerType,
    ownerId: owner.ownerId,
    filename: input.filename,
    contentType: input.contentType,
  });
}

export async function bindingCardFinalizeUpload(
  ctx: BindingContext,
  input: {
    ownerType: "task_description" | "task_comment";
    ownerId: string;
    key: string;
    filename: string;
    contentType: string;
    size: number;
  },
) {
  const { binding, scope } = await loadScopedBinding(ctx);
  const owner = await resolveUploadOwner(input.ownerType, input.ownerId);
  assertInScope(scope, owner.taskId);
  await assertAgentVisibleBoundTask(owner.taskId);
  if (
    input.ownerType === "task_comment" &&
    owner.ownerId !== owner.taskId &&
    (await isCommentEffectivelyAgentHidden(owner.ownerId))
  ) {
    throw notFound();
  }
  const [manifest] = await db
    .select({ id: schema.executionManifestTable.id })
    .from(schema.executionManifestTable)
    .where(eq(schema.executionManifestTable.projectId, scope.projectId))
    .limit(1);
  if (manifest && input.ownerType === "task_description") {
    throw new HTTPException(403, {
      message: "Descriptions are read-only in manifest projects.",
    });
  }

  const normalizedKey = input.key.trim();
  if (
    !assertContentAssetKeyMatchesContext(normalizedKey, {
      workspaceId: owner.workspaceId,
      ownerType: owner.ownerType,
      ownerId: owner.ownerId,
    })
  ) {
    throw new HTTPException(400, {
      message: "Upload key does not match the content resource.",
    });
  }
  try {
    validateFullLinkUploadInput(input.contentType, input.size);
  } catch (error) {
    await cleanupUnfinalizedBindingUpload(ctx, binding, owner, normalizedKey);
    throw new HTTPException(400, {
      message: error instanceof Error ? error.message : "Invalid upload",
    });
  }
  if (input.size > BINDING_MAX_BYTES_PER_FILE) {
    await cleanupUnfinalizedBindingUpload(ctx, binding, owner, normalizedKey);
    throw new HTTPException(400, {
      message: "Upload exceeds the 10MB per-file binding limit.",
    });
  }

  let actual: { contentType?: string; contentLength?: number };
  try {
    actual = await getPrivateObjectMeta(normalizedKey);
  } catch {
    throw new HTTPException(404, {
      message: "Staged upload not found. Upload the file first.",
    });
  }
  const actualLength = actual.contentLength ?? 0;
  const actualType =
    (actual.contentType ?? "").toLowerCase().split(";")[0]?.trim() ?? "";
  if (actualLength <= 0 || actualLength !== input.size) {
    await cleanupUnfinalizedBindingUpload(ctx, binding, owner, normalizedKey);
    throw new HTTPException(400, {
      message: "Uploaded file size does not match the finalized metadata.",
    });
  }
  if (actualType !== input.contentType.toLowerCase().split(";")[0]?.trim()) {
    await cleanupUnfinalizedBindingUpload(ctx, binding, owner, normalizedKey);
    throw new HTTPException(400, {
      message: "Uploaded file type does not match the finalized metadata.",
    });
  }
  if (actualType.startsWith("image/")) {
    let prefix: Uint8Array;
    try {
      prefix = await getPrivateObjectPrefix(normalizedKey);
    } catch {
      await cleanupUnfinalizedBindingUpload(ctx, binding, owner, normalizedKey);
      throw new HTTPException(503, {
        message: "Could not verify the uploaded image. Try uploading it again.",
      });
    }
    if (!hasValidImageSignature(actualType, prefix)) {
      await cleanupUnfinalizedBindingUpload(ctx, binding, owner, normalizedKey);
      throw new HTTPException(400, {
        message: "Uploaded image bytes do not match the declared image type.",
      });
    }
  }

  let asset: { id: string };
  try {
    asset = await db.transaction(async (tx) => {
      const freshScope = await lockBindingScope(tx, ctx, binding, owner.taskId);
      if (
        !freshScope.tasks.some((candidate) => candidate.id === owner.taskId)
      ) {
        throw notFound();
      }
      const freshOwner = await resolveUploadOwner(
        input.ownerType,
        input.ownerId,
        tx,
      );
      if (
        freshOwner.taskId !== owner.taskId ||
        freshOwner.projectId !== freshScope.projectId
      ) {
        throw notFound();
      }
      if (
        input.ownerType === "task_comment" &&
        freshOwner.ownerId !== freshOwner.taskId &&
        (await isCommentEffectivelyAgentHidden(freshOwner.ownerId, tx))
      ) {
        throw notFound();
      }
      if (
        freshScope.manifestProject &&
        input.ownerType === "task_description"
      ) {
        throw new HTTPException(403, {
          message: "Descriptions are read-only in manifest projects.",
        });
      }
      const [duplicateKey] = await tx
        .select({ id: schema.assetTable.id })
        .from(schema.assetTable)
        .where(eq(schema.assetTable.objectKey, normalizedKey))
        .limit(1);
      if (duplicateKey) {
        throw new HTTPException(409, {
          message: "This upload key has already been finalized.",
        });
      }
      if (await hasShareUploadCleanupMarker(tx, normalizedKey)) {
        throw new HTTPException(409, {
          message: "This upload key is no longer available.",
        });
      }
      const [usage] = await tx
        .select({ fileCount: count() })
        .from(schema.assetTable)
        .where(
          and(
            eq(schema.assetTable.taskId, owner.taskId),
            inArray(schema.assetTable.surface, ["description", "comment"]),
          ),
        );
      if (Number(usage?.fileCount ?? 0) >= BINDING_MAX_FILES_PER_RESOURCE) {
        throw new HTTPException(400, {
          message: "This resource already has the maximum number of files.",
        });
      }
      const [row] = await tx
        .insert(schema.assetTable)
        .values({
          workspaceId: freshOwner.workspaceId,
          projectId: freshOwner.projectId,
          taskId: freshOwner.taskId,
          documentId: null,
          goalCheckinId: null,
          filename: input.filename,
          mimeType: actualType,
          size: actualLength,
          kind: actualType.startsWith("image/") ? "image" : "attachment",
          surface: freshOwner.surface,
          createdBy: null,
          objectKey: normalizedKey,
        })
        .returning({ id: schema.assetTable.id });
      if (!row) {
        throw new HTTPException(500, { message: "Failed to persist asset" });
      }
      return row;
    });
  } catch (error) {
    await cleanupUnfinalizedBindingUpload(ctx, binding, owner, normalizedKey);
    throw error;
  }
  await publishEvent("asset.created", {
    taskId: owner.taskId,
    projectId: owner.projectId,
    userId: ctx.userId,
    assetId: asset.id,
  });
  return {
    id: asset.id,
    filename: input.filename,
    mimeType: actualType,
    size: actualLength,
  };
}

// Asset reads re-check the asset's task is STILL in the current subtree —
// and, SPEC-2026-12-02, that neither the task nor a comment-bound owner is
// effectively hidden. Comment-scoped uploads live under a visible task but
// inherit hidden state from their comment.
export async function canBindingReadAsset(
  scope: BindingScope,
  asset: {
    taskId: string | null;
    surface: string;
    activityId?: string | null;
  },
) {
  if (!asset.taskId) return false;
  if (!["description", "comment"].includes(asset.surface)) return false;
  if (!scope.tasks.some((candidate) => candidate.id === asset.taskId)) {
    return false;
  }
  if (await isTaskEffectivelyAgentHidden(asset.taskId)) return false;
  if (asset.activityId) {
    if (await isCommentEffectivelyAgentHidden(asset.activityId)) return false;
  }
  return true;
}

/**
 * Narrow exception for the one explicit owner-selected hidden comment
 * delivery. It authorizes only an asset whose ID is actually referenced by
 * the exact pinned comment, for the active binding generation, while that
 * delivery is claimed under its live 60s lease or enqueued within one hour.
 * It cannot enumerate sibling hidden content and never relaxes list reads.
 */
export async function canBindingReadDeliveredHiddenCommentAsset(input: {
  scope: BindingScope;
  bindingId: string;
  sessionId: string;
  generation: number;
  assetId: string;
  assetTaskId: string | null;
  assetActivityId: string | null;
}): Promise<boolean> {
  if (
    !input.assetTaskId ||
    !input.assetActivityId ||
    !input.scope.tasks.some((task) => task.id === input.assetTaskId)
  ) {
    return false;
  }
  const now = new Date();
  const [binding] = await db
    .select({
      id: schema.agentSessionBindingTable.id,
      sessionId: schema.agentSessionBindingTable.sessionId,
      status: schema.agentSessionBindingTable.status,
      bindingGeneration: schema.agentSessionBindingTable.bindingGeneration,
    })
    .from(schema.agentSessionBindingTable)
    .where(eq(schema.agentSessionBindingTable.id, input.bindingId))
    .limit(1);
  if (
    !binding ||
    binding.status !== "active" ||
    binding.sessionId !== input.sessionId ||
    binding.bindingGeneration !== input.generation
  ) {
    return false;
  }
  const [comment] = await db
    .select({
      id: schema.activityTable.id,
      taskId: schema.activityTable.taskId,
      content: schema.activityTable.content,
      updatedAt: schema.activityTable.updatedAt,
      type: schema.activityTable.type,
      externalSource: schema.activityTable.externalSource,
    })
    .from(schema.activityTable)
    .where(eq(schema.activityTable.id, input.assetActivityId))
    .limit(1);
  if (
    !comment ||
    comment.type !== "comment" ||
    comment.taskId !== input.assetTaskId ||
    comment.externalSource === "share-link" ||
    !extractAssetIds(comment.content).has(input.assetId)
  ) {
    return false;
  }
  const commentHash = createHash("sha256")
    .update(comment.content ?? "", "utf8")
    .digest("hex");
  const deliveries = await db
    .select()
    .from(schema.agentSessionDeliveryTable)
    .where(
      and(
        eq(schema.agentSessionDeliveryTable.bindingId, input.bindingId),
        eq(
          schema.agentSessionDeliveryTable.bindingGeneration,
          input.generation,
        ),
        eq(schema.agentSessionDeliveryTable.commentId, comment.id),
      ),
    );
  return deliveries.some((delivery) => {
    const pinned =
      delivery.commentUpdatedAt?.getTime() === comment.updatedAt.getTime() &&
      delivery.commentContentHash === commentHash;
    if (!pinned) return false;
    if (delivery.state === "claimed") {
      return Boolean(
        delivery.claimedLeaseExpiresAt &&
          delivery.claimedLeaseExpiresAt.getTime() > now.getTime(),
      );
    }
    if (delivery.state === "enqueued") {
      return Boolean(
        delivery.enqueuedAt &&
          delivery.enqueuedAt.getTime() + 60 * 60 * 1000 > now.getTime(),
      );
    }
    return false;
  });
}
