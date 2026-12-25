// SPEC-kaneo-phase-cards-full-run-server-v0-1 (T1): durable projection
// outbox reconciler. Projection state is derived from the phase ledger; a
// bounded row failure is isolated by a savepoint so later rows can proceed.
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import db from "../database";
import {
  activityTable,
  columnTable,
  executionPhaseCardTable,
  executionPhaseProgressTable,
  executionPhaseProjectionTable,
  taskRunTable,
  taskTable,
} from "../database/schema";
import { assertNoAssetReferencesOnNewOwner } from "../storage/cleanup-assets";
import { lockProjectTaskLanes } from "../task/lock-project-task-lanes";
import { PHASE_PROJECTION_KINDS, renderPhaseMarker } from "./phase-progress";
import { stableHash } from "./validation";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Executor = typeof db | Tx;
type ProjectionRow = typeof executionPhaseProjectionTable.$inferSelect;
type PhaseCardRow = typeof executionPhaseCardTable.$inferSelect;
type ChildTaskRow = Pick<
  typeof taskTable.$inferSelect,
  "id" | "projectId" | "status" | "position" | "contentRevision"
>;

const MAX_ATTEMPTS_BEFORE_FAILED = 5;
const RECONCILE_BATCH = 50;
const MAX_DISCOVERY_RETRIES = 3;
const RECOVERABLE_SQL_STATES = new Set([
  "23505", // unique_violation
  "23514", // check_violation
  "23503", // foreign_key_violation
  "23502", // not_null_violation
  "22001", // string_data_right_truncation
  "22P02", // invalid_text_representation
]);

export type ProjectionErrorCode =
  | "projection_drift"
  | "projection_backlog"
  | "projection_terminal_failed";

export type ProjectionSnapshot = {
  eligible: number | null;
  terminalFailed: number | null;
};

/** A typed 409 whose wire code survives the API's global error handler. */
export class ProjectionGateError extends HTTPException {
  readonly code: ProjectionErrorCode;
  readonly snapshot?: ProjectionSnapshot;
  readonly fullTaskId?: string;

  constructor(
    code: ProjectionErrorCode,
    message: string,
    snapshot?: ProjectionSnapshot,
    fullTaskId?: string,
  ) {
    super(409, { message });
    this.name = "ProjectionGateError";
    this.code = code;
    this.snapshot = snapshot;
    this.fullTaskId = fullTaskId;
  }
}

/** Internal signal: no mutation/reservation has happened; the caller may rediscover. */
export class ProjectionDiscoveryDriftError extends Error {
  readonly drifted: number;

  constructor(drifted: number) {
    super(`projection discovery drifted (${drifted})`);
    this.name = "ProjectionDiscoveryDriftError";
    this.drifted = drifted;
  }
}

/** Only this narrowly wrapped asset guard is a recoverable HTTP 409. */
export class ProjectionAssetGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProjectionAssetGuardError";
  }
}

class ProjectionMissingColumnError extends Error {
  constructor(slug: string) {
    super(`display_pending: no column with slug ${slug}`);
    this.name = "ProjectionMissingColumnError";
  }
}

export type ProjectionApplyResult = {
  displayPending: boolean;
  eligible: number;
  terminalFailed: number;
  drifted: number;
  applied: number;
  claimed: number;
  failed: number;
  rows: Array<{
    identity: string;
    state: string;
    attempts: number;
    resetOccurred: boolean;
  }>;
};

export type ProjectionDiscovery = {
  fullTaskId: string;
  fullTaskProjectId: string | null;
  mappingRows: PhaseCardRow[];
  projectionRows: ProjectionRow[];
  taskRows: ChildTaskRow[];
  taskIds: string[];
  includeTerminalRows: boolean;
};

export type ProjectionPreparation = {
  discovery: ProjectionDiscovery;
  current: ProjectionDiscovery;
  drifted: number;
  projectFenceChanged: boolean;
};

export type LockedProjectionPreparation = {
  preparation: ProjectionPreparation;
  mappingRows: PhaseCardRow[];
  projectionRows: ProjectionRow[];
  drifted: number;
  projectFenceChanged: boolean;
};

function eligibleProjectionCondition() {
  return or(
    eq(executionPhaseProjectionTable.state, "pending"),
    and(
      eq(executionPhaseProjectionTable.state, "failed"),
      sql`${executionPhaseProjectionTable.attempts} < ${MAX_ATTEMPTS_BEFORE_FAILED}`,
    ),
  );
}

function terminalProjectionCondition() {
  return and(
    eq(executionPhaseProjectionTable.state, "failed"),
    sql`${executionPhaseProjectionTable.attempts} >= ${MAX_ATTEMPTS_BEFORE_FAILED}`,
  );
}

async function resolveColumnIdBySlug(
  executor: Executor,
  projectId: string,
  slug: string,
): Promise<string | null> {
  const [column] = await executor
    .select({ id: columnTable.id })
    .from(columnTable)
    .where(
      and(eq(columnTable.projectId, projectId), eq(columnTable.slug, slug)),
    )
    .limit(1);
  return column?.id ?? null;
}

function mappingFingerprint(row: PhaseCardRow): string {
  return stableHash({
    id: row.id,
    projectId: row.projectId,
    fullTaskId: row.fullTaskId,
    childTaskId: row.childTaskId,
    phaseId: row.phaseId,
    parserTaskId: row.parserTaskId,
    ordinal: row.ordinal,
    required: row.required,
    graphId: row.graphId,
    specSha256: row.specSha256,
    sourcePhaseMapSha256: row.sourcePhaseMapSha256,
    graphMapSha256: row.graphMapSha256,
    planHash: row.planHash,
    changeSetId: row.changeSetId,
  });
}

function mappingFingerprintMap(rows: PhaseCardRow[]): Map<string, string> {
  return new Map(
    rows.map((row) => [
      `${row.fullTaskId}\u0000${row.phaseId}`,
      mappingFingerprint(row),
    ]),
  );
}

function projectionKey(row: ProjectionRow): string {
  return [
    row.fullTaskId,
    row.phaseId,
    row.projectionKind,
    row.ledgerVersion,
  ].join("\u0000");
}

function projectionFingerprint(row: ProjectionRow): string {
  return stableHash({
    id: row.id,
    childTaskId: row.childTaskId,
    desiredColumnSlug: row.desiredColumnSlug,
    markerPayload: row.markerPayload,
  });
}

function projectionFingerprintMap(rows: ProjectionRow[]): Map<string, string> {
  return new Map(
    rows.map((row) => [projectionKey(row), projectionFingerprint(row)]),
  );
}

function childTaskFieldFingerprint(row: ChildTaskRow): string {
  return stableHash({
    position: row.position,
    status: row.status,
    contentRevision: row.contentRevision,
  });
}

function countMapChanges(
  before: Map<string, string>,
  after: Map<string, string>,
): number {
  const keys = new Set([...before.keys(), ...after.keys()]);
  let changes = 0;
  for (const key of keys) {
    if (before.get(key) !== after.get(key)) changes += 1;
  }
  return changes;
}

function countChildChanges(
  before: ChildTaskRow[],
  after: ChildTaskRow[],
): number {
  const beforeById = new Map(before.map((row) => [row.id, row]));
  const afterById = new Map(after.map((row) => [row.id, row]));
  const ids = new Set([...beforeById.keys(), ...afterById.keys()]);
  let changes = 0;
  for (const id of ids) {
    const oldRow = beforeById.get(id);
    const newRow = afterById.get(id);
    if (
      !oldRow ||
      !newRow ||
      childTaskFieldFingerprint(oldRow) !== childTaskFieldFingerprint(newRow)
    ) {
      changes += 1;
    }
  }

  return changes;
}

function fingerprintDrift(
  before: ProjectionDiscovery,
  after: ProjectionDiscovery,
) {
  return (
    countMapChanges(
      mappingFingerprintMap(before.mappingRows),
      mappingFingerprintMap(after.mappingRows),
    ) +
    countMapChanges(
      projectionFingerprintMap(before.projectionRows),
      projectionFingerprintMap(after.projectionRows),
    ) +
    countChildChanges(before.taskRows, after.taskRows)
  );
}

function projectFenceChanged(
  before: ProjectionDiscovery,
  after: ProjectionDiscovery,
): boolean {
  if (before.fullTaskProjectId !== after.fullTaskProjectId) return true;
  const beforeById = new Map(
    before.taskRows.map((row) => [row.id, row.projectId]),
  );
  const afterById = new Map(
    after.taskRows.map((row) => [row.id, row.projectId]),
  );
  for (const [taskId, projectId] of beforeById) {
    const currentProjectId = afterById.get(taskId);
    if (currentProjectId !== undefined && currentProjectId !== projectId)
      return true;
  }
  return false;
}

async function readDiscovery(
  executor: Executor,
  fullTaskId: string,
  includeTerminalRows: boolean,
): Promise<ProjectionDiscovery> {
  const mappingRows = await executor
    .select()
    .from(executionPhaseCardTable)
    .where(eq(executionPhaseCardTable.fullTaskId, fullTaskId))
    .orderBy(
      asc(executionPhaseCardTable.ordinal),
      asc(executionPhaseCardTable.id),
    );

  const candidateCondition = includeTerminalRows
    ? or(eligibleProjectionCondition(), terminalProjectionCondition())
    : eligibleProjectionCondition();
  const projectionRows = await executor
    .select()
    .from(executionPhaseProjectionTable)
    .where(
      and(
        eq(executionPhaseProjectionTable.fullTaskId, fullTaskId),
        candidateCondition,
      ),
    )
    .orderBy(
      asc(executionPhaseProjectionTable.ledgerVersion),
      asc(executionPhaseProjectionTable.id),
    );

  const taskIds = [
    ...new Set([
      fullTaskId,
      ...mappingRows.map((row) => row.childTaskId),
      ...projectionRows.map((row) => row.childTaskId),
    ]),
  ].sort();
  const taskRows = taskIds.length
    ? await executor
        .select({
          id: taskTable.id,
          projectId: taskTable.projectId,
          status: taskTable.status,
          position: taskTable.position,
          contentRevision: taskTable.contentRevision,
        })
        .from(taskTable)
        .where(inArray(taskTable.id, taskIds))
    : [];

  const fullTask = taskRows.find((row) => row.id === fullTaskId);
  return {
    fullTaskId,
    fullTaskProjectId: fullTask?.projectId ?? null,
    mappingRows,
    projectionRows,
    taskRows: taskRows.filter((row) => row.id !== fullTaskId),
    taskIds,
    includeTerminalRows,
  };
}

/** External-only snapshot. Call before opening the caller transaction. */
export async function discoverPhaseProjectionSet(
  fullTaskId: string,
  includeTerminalRows = false,
): Promise<ProjectionDiscovery> {
  return readDiscovery(db, fullTaskId, includeTerminalRows);
}

/**
 * Lock FULL/child projects then task rows in stable order, and compare the
 * complete mapping/projection/child candidate set against its external snapshot.
 */
export async function lockProjectionProjectsAndTasks(
  tx: Tx,
  discovery: ProjectionDiscovery,
): Promise<ProjectionPreparation> {
  if (!discovery.fullTaskProjectId) {
    throw new HTTPException(404, { message: "FULL task not found" });
  }

  const projectIds = [
    ...new Set([
      discovery.fullTaskProjectId,
      ...discovery.taskRows.map((row) => row.projectId),
    ]),
  ].sort();
  await lockProjectTaskLanes(tx, projectIds);
  for (const taskId of discovery.taskIds) {
    await tx
      .select({ id: taskTable.id })
      .from(taskTable)
      .where(eq(taskTable.id, taskId))
      .limit(1)
      .for("update");
  }

  const current = await readDiscovery(
    tx,
    discovery.fullTaskId,
    discovery.includeTerminalRows,
  );
  return {
    discovery,
    current,
    drifted: fingerprintDrift(discovery, current),
    projectFenceChanged: projectFenceChanged(discovery, current),
  };
}

/**
 * After run + ledger locks, lock mapping/projection rows and revalidate once
 * more. No reservation may be inserted until this returns drifted=0.
 */
export async function lockPreparedProjectionRows(
  tx: Tx,
  preparation: ProjectionPreparation,
): Promise<LockedProjectionPreparation> {
  if (preparation.drifted > 0 || preparation.projectFenceChanged) {
    return {
      preparation,
      mappingRows: preparation.current.mappingRows,
      projectionRows: preparation.current.projectionRows,
      drifted: preparation.drifted,
      projectFenceChanged: preparation.projectFenceChanged,
    };
  }

  for (const row of [...preparation.current.mappingRows].sort(
    (left, right) =>
      left.ordinal - right.ordinal || left.id.localeCompare(right.id),
  )) {
    await tx
      .select({ id: executionPhaseCardTable.id })
      .from(executionPhaseCardTable)
      .where(eq(executionPhaseCardTable.id, row.id))
      .limit(1)
      .for("update");
  }
  for (const row of [...preparation.current.projectionRows].sort(
    (left, right) =>
      left.ledgerVersion - right.ledgerVersion ||
      left.id.localeCompare(right.id),
  )) {
    await tx
      .select({ id: executionPhaseProjectionTable.id })
      .from(executionPhaseProjectionTable)
      .where(eq(executionPhaseProjectionTable.id, row.id))
      .limit(1)
      .for("update");
  }

  const current = await readDiscovery(
    tx,
    preparation.discovery.fullTaskId,
    preparation.discovery.includeTerminalRows,
  );
  const drifted = fingerprintDrift(preparation.discovery, current);
  const projectFenceHasChanged = projectFenceChanged(
    preparation.discovery,
    current,
  );
  return {
    preparation: {
      ...preparation,
      current,
      drifted,
      projectFenceChanged: projectFenceHasChanged,
    },
    mappingRows: current.mappingRows,
    projectionRows: current.projectionRows,
    drifted,
    projectFenceChanged: projectFenceHasChanged,
  };
}

function sqlState(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = error as { code?: unknown; cause?: unknown };
  const directCode = typeof value.code === "string" ? value.code : undefined;
  if (directCode && RECOVERABLE_SQL_STATES.has(directCode)) return directCode;
  if (value.cause && typeof value.cause === "object") {
    const causeCode = (value.cause as { code?: unknown }).code;
    if (typeof causeCode === "string") return causeCode;
  }
  return directCode;
}

/** The classifier is intentionally used only around a projection row apply. */
export function isRecoverableProjectionRowError(error: unknown): boolean {
  if (
    error instanceof ProjectionAssetGuardError ||
    error instanceof ProjectionMissingColumnError
  ) {
    return true;
  }
  const code = sqlState(error);
  return code !== undefined && RECOVERABLE_SQL_STATES.has(code);
}

async function applyProjectionRow(
  executor: Executor,
  row: ProjectionRow,
): Promise<void> {
  if (row.projectionKind === PHASE_PROJECTION_KINDS.kanban) {
    const slug = row.desiredColumnSlug;
    if (!slug) throw new Error("kanban projection missing desiredColumnSlug");
    const [child] = await executor
      .select({
        id: taskTable.id,
        projectId: taskTable.projectId,
        status: taskTable.status,
        columnId: taskTable.columnId,
      })
      .from(taskTable)
      .where(eq(taskTable.id, row.childTaskId))
      .limit(1);
    if (!child) return;
    const columnId = await resolveColumnIdBySlug(
      executor,
      child.projectId,
      slug,
    );
    if (!columnId) throw new ProjectionMissingColumnError(slug);
    if (child.status !== slug || child.columnId !== columnId) {
      const [updatedTask] = await executor
        .update(taskTable)
        .set({
          columnId,
          status: slug,
          contentRevision: sql`${taskTable.contentRevision} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(taskTable.id, row.childTaskId))
        .returning({ id: taskTable.id });
      if (!updatedTask) return;
    }
    return;
  }
  if (row.projectionKind === PHASE_PROJECTION_KINDS.marker) {
    const payload = row.markerPayload as Record<string, unknown>;
    const text = renderPhaseMarker({
      marker: typeof payload.marker === "string" ? payload.marker : "⭕",
      phaseId: row.phaseId,
      title: typeof payload.title === "string" ? payload.title : row.phaseId,
      commitSha:
        typeof payload.commitSha === "string" ? payload.commitSha : null,
      checkpointId:
        typeof payload.checkpointId === "string" ? payload.checkpointId : null,
    });
    const [child] = await executor
      .select({ projectId: taskTable.projectId })
      .from(taskTable)
      .where(eq(taskTable.id, row.childTaskId))
      .limit(1);
    if (!child) return;
    const [existing] = await executor
      .select({ id: activityTable.id })
      .from(activityTable)
      .where(
        and(
          eq(activityTable.taskId, row.childTaskId),
          eq(activityTable.content, text),
        ),
      )
      .limit(1);
    if (existing) return;
    try {
      assertNoAssetReferencesOnNewOwner(text);
    } catch (error) {
      if (error instanceof HTTPException && error.status === 409) {
        throw new ProjectionAssetGuardError(error.message);
      }
      throw error;
    }
    await executor.insert(activityTable).values({
      taskId: row.childTaskId,
      type: "comment",
      userId: null,
      content: text,
      externalSource: "kaneo-phase-projection",
    });
    return;
  }
  throw new Error(`unknown projection kind ${row.projectionKind}`);
}

async function readProjectionCounts(
  executor: Executor,
  fullTaskId: string,
): Promise<{ eligible: number; terminalFailed: number }> {
  const [eligibleRow] = await executor
    .select({ count: sql<number>`count(*)::int` })
    .from(executionPhaseProjectionTable)
    .where(
      and(
        eq(executionPhaseProjectionTable.fullTaskId, fullTaskId),
        eligibleProjectionCondition(),
      ),
    );
  const [terminalRow] = await executor
    .select({ count: sql<number>`count(*)::int` })
    .from(executionPhaseProjectionTable)
    .where(
      and(
        eq(executionPhaseProjectionTable.fullTaskId, fullTaskId),
        terminalProjectionCondition(),
      ),
    );
  return {
    eligible: Number(eligibleRow?.count ?? 0),
    terminalFailed: Number(terminalRow?.count ?? 0),
  };
}

const PROJECTION_SNAPSHOT_TIMEOUT_MS = 5_000;

export async function getProjectionSnapshot(
  fullTaskId: string,
): Promise<ProjectionSnapshot> {
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(
        () => reject(new Error("Projection snapshot query timed out")),
        PROJECTION_SNAPSHOT_TIMEOUT_MS,
      );
    });
    return await Promise.race([readProjectionCounts(db, fullTaskId), timeout]);
  } catch {
    return { eligible: null, terminalFailed: null };
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

async function applyProjectionBatch(
  tx: Tx,
  input: {
    fullTaskId: string;
    limit: number;
    preparation: ProjectionPreparation;
    locked: LockedProjectionPreparation;
    resetFailed: boolean;
    excludeReset: Set<string>;
  },
): Promise<ProjectionApplyResult> {
  if (input.locked.drifted > 0 || input.locked.projectFenceChanged) {
    throw new ProjectionGateError(
      "projection_drift",
      `Projection discovery changed while locking (${input.locked.drifted} changes)`,
      undefined,
      input.fullTaskId,
    );
  }

  const mappedChildIds = new Set(
    input.locked.mappingRows.map((row) => row.childTaskId),
  );
  const rowReceipts = new Map<
    string,
    {
      identity: string;
      state: string;
      attempts: number;
      resetOccurred: boolean;
    }
  >();

  if (input.resetFailed) {
    for (const row of input.locked.projectionRows) {
      if (
        row.state !== "failed" ||
        row.attempts < MAX_ATTEMPTS_BEFORE_FAILED ||
        input.excludeReset.has(row.id) ||
        !mappedChildIds.has(row.childTaskId)
      ) {
        continue;
      }
      const [reset] = await tx
        .update(executionPhaseProjectionTable)
        .set({
          state: "pending",
          attempts: 0,
          lastError: null,
          appliedAt: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(executionPhaseProjectionTable.id, row.id),
            eq(executionPhaseProjectionTable.state, "failed"),
            sql`${executionPhaseProjectionTable.attempts} >= ${MAX_ATTEMPTS_BEFORE_FAILED}`,
          ),
        )
        .returning({ id: executionPhaseProjectionTable.id });
      if (reset) {
        rowReceipts.set(row.id, {
          identity: row.id,
          state: "pending",
          attempts: 0,
          resetOccurred: true,
        });
      }
    }
  }

  const candidates = await tx
    .select()
    .from(executionPhaseProjectionTable)
    .where(
      and(
        eq(executionPhaseProjectionTable.fullTaskId, input.fullTaskId),
        eligibleProjectionCondition(),
      ),
    )
    .orderBy(
      asc(executionPhaseProjectionTable.ledgerVersion),
      asc(executionPhaseProjectionTable.id),
    )
    .limit(input.limit);

  let applied = 0;
  let failed = 0;
  for (const [index, row] of candidates.entries()) {
    const savepoint = `phase_projection_row_${index}`;
    await tx.execute(sql.raw(`SAVEPOINT ${savepoint}`));
    try {
      await applyProjectionRow(tx, row);
    } catch (error) {
      if (!isRecoverableProjectionRowError(error)) throw error;
      // Failure to rollback/release a savepoint is fatal: the outer tx can no
      // longer safely continue and must roll back the entire operation.
      await tx.execute(sql.raw(`ROLLBACK TO SAVEPOINT ${savepoint}`));
      await tx.execute(sql.raw(`RELEASE SAVEPOINT ${savepoint}`));
      const nextAttempts = row.attempts + 1;
      const message =
        error instanceof Error
          ? error.message.slice(0, 500)
          : "projection_row_failed";
      const [updated] = await tx
        .update(executionPhaseProjectionTable)
        .set({
          state:
            nextAttempts >= MAX_ATTEMPTS_BEFORE_FAILED ? "failed" : "pending",
          attempts: nextAttempts,
          lastError: message,
          updatedAt: new Date(),
        })
        .where(eq(executionPhaseProjectionTable.id, row.id))
        .returning({ id: executionPhaseProjectionTable.id });
      if (!updated)
        throw new Error("projection failure bookkeeping did not persist");
      rowReceipts.set(row.id, {
        identity: row.id,
        state:
          nextAttempts >= MAX_ATTEMPTS_BEFORE_FAILED ? "failed" : "pending",
        attempts: nextAttempts,
        resetOccurred: rowReceipts.get(row.id)?.resetOccurred ?? false,
      });
      failed += 1;
      continue;
    }

    const [updated] = await tx
      .update(executionPhaseProjectionTable)
      .set({
        state: "applied",
        appliedAt: new Date(),
        lastError: null,
        attempts: row.attempts + 1,
        updatedAt: new Date(),
      })
      .where(eq(executionPhaseProjectionTable.id, row.id))
      .returning({ id: executionPhaseProjectionTable.id });
    if (!updated)
      throw new Error("projection apply bookkeeping did not persist");
    await tx.execute(sql.raw(`RELEASE SAVEPOINT ${savepoint}`));
    rowReceipts.set(row.id, {
      identity: row.id,
      state: "applied",
      attempts: row.attempts + 1,
      resetOccurred: rowReceipts.get(row.id)?.resetOccurred ?? false,
    });
    applied += 1;
  }

  for (const row of input.locked.projectionRows) {
    if (
      row.state === "failed" &&
      row.attempts >= MAX_ATTEMPTS_BEFORE_FAILED &&
      !rowReceipts.has(row.id)
    ) {
      rowReceipts.set(row.id, {
        identity: row.id,
        state: "failed",
        attempts: row.attempts,
        resetOccurred: false,
      });
    }
  }

  const counts = await readProjectionCounts(tx, input.fullTaskId);
  const rows = [...rowReceipts.values()].sort((left, right) =>
    left.identity.localeCompare(right.identity),
  );
  return {
    displayPending: counts.eligible > 0,
    eligible: counts.eligible,
    terminalFailed: counts.terminalFailed,
    drifted: 0,
    applied,
    claimed: candidates.length,
    failed,
    rows,
  };
}

async function reconcileStandalone(input: {
  fullTaskId: string;
  limit: number;
  resetFailed: boolean;
  excludeReset: Set<string>;
}): Promise<ProjectionApplyResult> {
  let lastDrifted = 0;
  for (let attempt = 0; attempt < MAX_DISCOVERY_RETRIES; attempt += 1) {
    const discovery = await discoverPhaseProjectionSet(input.fullTaskId, true);
    const result = await db.transaction(async (tx) => {
      const preparation = await lockProjectionProjectsAndTasks(tx, discovery);
      if (preparation.drifted > 0 || preparation.projectFenceChanged) {
        return { kind: "drift" as const, drifted: preparation.drifted };
      }
      // Standalone reconcile has no one caller run, so lock the FULL task's
      // runs and ledger rows before mapping/projection rows.
      await tx
        .select({ id: taskRunTable.id })
        .from(taskRunTable)
        .where(eq(taskRunTable.taskId, input.fullTaskId))
        .orderBy(asc(taskRunTable.id))
        .for("update");
      await tx
        .select({ id: executionPhaseProgressTable.id })
        .from(executionPhaseProgressTable)
        .where(eq(executionPhaseProgressTable.fullTaskId, input.fullTaskId))
        .orderBy(asc(executionPhaseProgressTable.ordinal))
        .for("update");
      const locked = await lockPreparedProjectionRows(tx, preparation);
      if (locked.drifted > 0 || locked.projectFenceChanged) {
        return { kind: "drift" as const, drifted: locked.drifted };
      }
      return {
        kind: "result" as const,
        value: await applyProjectionBatch(tx, {
          fullTaskId: input.fullTaskId,
          limit: input.limit,
          preparation,
          locked,
          resetFailed: input.resetFailed,
          excludeReset: input.excludeReset,
        }),
      };
    });
    if (result.kind === "drift") {
      lastDrifted = result.drifted;
      continue;
    }
    return result.value;
  }

  const counts = await readProjectionCounts(db, input.fullTaskId);
  return {
    displayPending: counts.eligible > 0,
    eligible: counts.eligible,
    terminalFailed: counts.terminalFailed,
    drifted: lastDrifted,
    applied: 0,
    claimed: 0,
    failed: 0,
    rows: [],
  };
}

/**
 * Reconcile one bounded batch. Direct/standalone calls create the full lock
 * prelude; in-transaction callers must pass the pre-discovered and locked set.
 */
export async function reconcilePhaseProjections(input: {
  fullTaskId: string;
  limit?: number;
  executor?: Executor;
  preparation?: ProjectionPreparation;
  locked?: LockedProjectionPreparation;
  resetFailed?: boolean;
  excludeReset?: string[];
}): Promise<ProjectionApplyResult> {
  const limit = Math.min(Math.max(input.limit ?? RECONCILE_BATCH, 1), 200);
  const resetFailed = input.resetFailed === true;
  const excludeReset = new Set(input.excludeReset ?? []);
  if (!input.executor || input.executor === db) {
    return reconcileStandalone({
      fullTaskId: input.fullTaskId,
      limit,
      resetFailed,
      excludeReset,
    });
  }
  if (!input.preparation || !input.locked) {
    throw new Error(
      "transactional projection caller must provide a locked projection prelude",
    );
  }
  return applyProjectionBatch(input.executor as Tx, {
    fullTaskId: input.fullTaskId,
    limit,
    preparation: input.preparation,
    locked: input.locked,
    resetFailed,
    excludeReset,
  });
}

/**
 * Finalization applies projections in the parent transaction. Any remaining
 * backlog/terminal row becomes a typed 409 so the caller can reconcile after
 * rollback; a plain review retry cannot make progress by itself.
 */
export async function repairProjectionsForFinalization(
  tx: Tx,
  fullTaskId: string,
  preparation: ProjectionPreparation,
  locked: LockedProjectionPreparation,
): Promise<void> {
  const result = await reconcilePhaseProjections({
    fullTaskId,
    executor: tx,
    preparation,
    locked,
  });
  if (result.drifted > 0) {
    throw new ProjectionGateError(
      "projection_drift",
      `Projection discovery changed while finalizing (${result.drifted} changes)`,
      undefined,
      fullTaskId,
    );
  }
  if (result.eligible > 0) {
    throw new ProjectionGateError(
      "projection_backlog",
      `Projection backlog remains after bounded finalization apply (${result.eligible} eligible rows)`,
      undefined,
      fullTaskId,
    );
  }
  if (result.terminalFailed > 0) {
    throw new ProjectionGateError(
      "projection_terminal_failed",
      `Projection has ${result.terminalFailed} terminal failed rows`,
      undefined,
      fullTaskId,
    );
  }
}
