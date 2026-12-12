import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

type McpAuthMode = "bearer" | "x-api-key" | "delegated";

class ApiClient {
  constructor(
    private baseUrl: string,
    private token: string,
    private authMode: McpAuthMode = "bearer",
    private piSessionId: string | null = null,
  ) {}

  get isDelegated(): boolean {
    return this.authMode === "delegated";
  }

  async json<T = unknown>(path: string, init?: RequestInit): Promise<T> {
    const headers = new Headers(init?.headers);
    if (this.authMode === "x-api-key") {
      headers.set("x-api-key", this.token);
    } else {
      headers.set("Authorization", `Bearer ${this.token}`);
    }
    // SPEC-2026-12-06 T2: the Pi session identity rides every internal
    // REST call so the delegated guard can scope-check generic tools.
    if (this.piSessionId) {
      headers.set("X-Kaneo-Pi-Session-Id", this.piSessionId);
    }
    if (init?.body != null && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }

    const url = `${this.baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    const res = await fetch(url, {
      ...init,
      headers,
      signal: AbortSignal.timeout(10_000),
    });

    const text = await res.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (!res.ok) {
      const detail =
        typeof body === "object" && body !== null && "message" in body
          ? (body as { message: string }).message
          : typeof body === "string" && body.length > 0
            ? body.slice(0, 500)
            : `HTTP ${res.status}`;
      throw new Error(`${path}: ${detail}`);
    }
    return body as T;
  }
}

function textResult(data: unknown, isError = false): CallToolResult {
  const text =
    typeof data === "string" ? data : (JSON.stringify(data, null, 2) ?? "");
  return { content: [{ type: "text", text }], isError };
}

function errorResult(message: string): CallToolResult {
  return textResult({ error: message }, true);
}

function run(fn: () => Promise<unknown>): Promise<CallToolResult> {
  return fn()
    .then((data) => textResult(data))
    .catch((e: unknown) =>
      errorResult(e instanceof Error ? e.message : String(e)),
    );
}

const PRIORITIES = ["no-priority", "low", "medium", "high", "urgent"] as const;

function isTaskPriority(v: string): v is (typeof PRIORITIES)[number] {
  return (PRIORITIES as readonly string[]).includes(v);
}

function formatOptionalIso(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  return undefined;
}

function buildFullTaskUpdateBody(
  existing: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, string | number | undefined> {
  const positionRaw = patch.position ?? existing.position;
  const position =
    typeof positionRaw === "number"
      ? positionRaw
      : typeof positionRaw === "string"
        ? Number(positionRaw)
        : Number.NaN;
  if (!Number.isFinite(position))
    throw new Error(
      "Cannot update task: missing numeric `position` on existing task.",
    );

  const title =
    (patch.title as string) ??
    (typeof existing.title === "string" ? existing.title : undefined);
  if (!title) throw new Error("Cannot update task: missing title.");

  const description =
    patch.description !== undefined
      ? patch.description === null
        ? ""
        : String(patch.description)
      : existing.description == null
        ? ""
        : String(existing.description);

  const status =
    (patch.status as string) ??
    (typeof existing.status === "string" ? existing.status : undefined);
  if (!status) throw new Error("Cannot update task: missing status.");

  const priorityRaw =
    (patch.priority as string) ??
    (typeof existing.priority === "string" ? existing.priority : undefined);
  if (!priorityRaw || !isTaskPriority(priorityRaw))
    throw new Error("Cannot update task: invalid or missing priority.");

  const projectId =
    (patch.projectId as string) ??
    (typeof existing.projectId === "string" ? existing.projectId : undefined);
  if (!projectId) throw new Error("Cannot update task: missing projectId.");

  const userId =
    patch.userId !== undefined
      ? patch.userId === null
        ? ""
        : (patch.userId as string)
      : typeof existing.userId === "string"
        ? existing.userId
        : undefined;

  const startDate = formatOptionalIso(
    patch.startDate !== undefined ? patch.startDate : existing.startDate,
  );
  const dueDate = formatOptionalIso(
    patch.dueDate !== undefined ? patch.dueDate : existing.dueDate,
  );

  const body: Record<string, string | number | undefined> = {
    title,
    description,
    status,
    priority: priorityRaw,
    projectId,
    position,
  };
  if (startDate !== undefined) body.startDate = startDate;
  if (dueDate !== undefined) body.dueDate = dueDate;
  if (userId !== undefined) body.userId = userId;
  return body;
}

const prioritySchema = z.enum([
  "no-priority",
  "low",
  "medium",
  "high",
  "urgent",
]);
const nonEmptyString = z.string().trim().min(1);
const optionalNonEmptyString = nonEmptyString.optional();
const nullableOptionalNonEmptyString = nonEmptyString.nullable().optional();
const isoDateTimeSchema = z.string().datetime({ offset: true });
const optionalIsoDateTimeSchema = isoDateTimeSchema.optional();
const nullableOptionalIsoDateTimeSchema = isoDateTimeSchema
  .nullable()
  .optional();
const hexColorSchema = z
  .string()
  .regex(
    /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/,
    "Expected a hex color like #FF6600",
  );

// --- SPEC-2026-12-06 Vault document tool helpers ----------------------------
// Every document tool response is an allowlisted DTO whose compact JSON
// serialization must fit a 32 KiB envelope. Chunks/lists shrink here (never
// silently at the REST layer) so offsets and cursors stay truthful.

export const DOCUMENT_TOOL_ENVELOPE_LIMIT_BYTES = 32 * 1024;

/**
 * Measure the REAL MCP wire envelope (C3): the inner DTO JSON is embedded
 * as text content, so the outer JSON-RPC serialization escapes quotes,
 * backslashes and newlines a second time. Backslash-heavy chunks must
 * shrink against this measure, not the inner payload alone.
 */
export function serializedEnvelopeBytes(value: unknown): number {
  const text = JSON.stringify(value) ?? "";
  return Buffer.byteLength(
    JSON.stringify({ content: [{ type: "text", text }] }),
    "utf8",
  );
}

function serializedBytes(value: unknown): number {
  return serializedEnvelopeBytes(value);
}

export function boundedTitle(value: unknown): string {
  const text = typeof value === "string" ? value : "";
  return [...text].slice(0, 240).join("");
}

export function documentMetadataDto(row: Record<string, unknown>) {
  return {
    id: row.id,
    projectId: row.projectId,
    title: boundedTitle(row.title),
    revision: row.revision,
    archivedAt: row.archivedAt ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function projectDocumentCommentActor(actor: unknown): {
  actorType: string;
  sessionTitle: string;
  hostId: string;
} | null {
  if (!actor || typeof actor !== "object" || Array.isArray(actor)) return null;
  const record = actor as Record<string, unknown>;
  if (record.actorType !== "agent_session") return null;
  return {
    actorType: "agent_session",
    sessionTitle:
      typeof record.sessionTitle === "string" ? record.sessionTitle : "",
    hostId: typeof record.hostId === "string" ? record.hostId : "",
  };
}

async function fetchDocumentRows(
  client: ApiClient,
  projectId: string,
  includeArchived?: boolean,
): Promise<Array<Record<string, unknown>>> {
  const qs = new URLSearchParams({ projectId });
  if (includeArchived === true) qs.set("includeArchived", "true");
  // Hono mounts the document router's GET "/" at /api/document (no trailing
  // slash); `/api/document/?...` 404s in production. Regression: UAT 2026-12-11.
  const rows = await client.json(`/api/document?${qs.toString()}`);
  return Array.isArray(rows) ? (rows as Array<Record<string, unknown>>) : [];
}

export function fitListWithinEnvelope<T, R>(
  items: T[],
  build: (items: T[]) => R,
): R {
  let slice = items;
  while (
    slice.length > 1 &&
    serializedBytes(build(slice)) > DOCUMENT_TOOL_ENVELOPE_LIMIT_BYTES
  ) {
    slice = slice.slice(0, Math.floor(slice.length / 2));
  }
  if (serializedBytes(build(slice)) > DOCUMENT_TOOL_ENVELOPE_LIMIT_BYTES) {
    slice = slice.slice(0, 1);
  }
  return build(slice);
}

export function paginateMetadata<T>(
  items: T[],
  pageValue?: number,
  limitValue?: number,
  offsetValue?: number,
): {
  items: T[];
  page: number;
  limit: number;
  offset: number;
  nextOffset: number;
  total: number;
} {
  const limit = Math.min(50, Math.max(1, limitValue ?? 20));
  const page = Math.max(1, pageValue ?? 1);
  // C1: offset (usually the previous response's nextOffset) is the source
  // of truth for the start index; page is a compatibility shorthand.
  // When the envelope shrinks a page, nextOffset points right after the
  // last RETURNED item so nothing is skipped or duplicated.
  const start =
    offsetValue !== undefined ? Math.max(0, offsetValue) : (page - 1) * limit;
  const slice = items.slice(start, start + limit);
  return fitListWithinEnvelope(slice, (pageItems) => ({
    items: pageItems,
    page,
    limit,
    offset: start,
    nextOffset: start + pageItems.length,
    total: items.length,
  }));
}

export function excerptUtf8ByBytes(
  content: string,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const bytes = Buffer.from(content, "utf8");
  if (bytes.length <= maxBytes) return { text: content, truncated: false };
  const ellipsis = "…";
  const budget = Math.max(0, maxBytes - Buffer.byteLength(ellipsis, "utf8"));
  let end = Math.min(bytes.length, budget);
  while (end > 0 && end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return {
    text: `${bytes.subarray(0, end).toString("utf8")}${ellipsis}`,
    truncated: true,
  };
}

export function shrinkChunkDto<
  T extends { contentChunk: string; nextOffset: unknown; totalBytes: unknown },
>(dto: T): T {
  let current = dto;
  while (
    serializedBytes(current) > DOCUMENT_TOOL_ENVELOPE_LIMIT_BYTES &&
    current.contentChunk.length > 0
  ) {
    const startOffset =
      Number(current.nextOffset ?? 0) -
      Buffer.byteLength(current.contentChunk, "utf8");
    const points = [...current.contentChunk];
    const kept = points
      .slice(0, Math.max(1, Math.floor(points.length / 2)))
      .join("");
    current = {
      ...current,
      contentChunk: kept,
      nextOffset: startOffset + Buffer.byteLength(kept, "utf8"),
      truncated: true,
    };
  }
  if (serializedBytes(current) > DOCUMENT_TOOL_ENVELOPE_LIMIT_BYTES) {
    throw new Error("Document chunk exceeds the 32KiB envelope bound");
  }
  return current;
}

async function runDocument(
  fn: () => Promise<unknown>,
): Promise<CallToolResult> {
  try {
    const data = await fn();
    const text = JSON.stringify(data) ?? "";
    if (serializedBytes(data) > DOCUMENT_TOOL_ENVELOPE_LIMIT_BYTES) {
      return errorResult(
        "Document tool result exceeds the 32KiB envelope bound",
      );
    }
    return { content: [{ type: "text", text }] };
  } catch (e: unknown) {
    const message = e instanceof Error ? e.message : String(e);
    const isConflict =
      /409|modified by someone else|changed since|already used with a different payload|already claimed/i.test(
        message,
      );
    return errorResult(
      isConflict && !/reread/i.test(message)
        ? `${message} — reread with get_document/get_document_comment from offset 0, reapply your changes, then retry (never write blind).`
        : message,
    );
  }
}

// UAT 2026-12-11: get-session echoes the raw session token; MCP tool
// results are model-visible, so credential-shaped fields never leave here.
const CREDENTIAL_FIELD_NAMES = new Set([
  "token",
  "accessToken",
  "refreshToken",
  "idToken",
  "password",
  "secret",
  "apiKey",
  "api_key",
  "authorization",
  "cookie",
]);

export function stripCredentialFields<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripCredentialFields(item)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      if (CREDENTIAL_FIELD_NAMES.has(key)) continue;
      out[key] = stripCredentialFields(entry);
    }
    return out as T;
  }
  return value;
}

export function registerMcpTools(
  server: McpServer,
  baseUrl: string,
  token: string,
  authMode: McpAuthMode = "bearer",
  options?: { piSessionId?: string | null },
): void {
  const client = new ApiClient(
    baseUrl,
    token,
    authMode,
    options?.piSessionId ?? null,
  );

  server.registerTool(
    "whoami",
    {
      description: "Return the current Kaneo session and user.",
      inputSchema: z.object({}),
    },
    async () =>
      run(async () =>
        stripCredentialFields(
          await client.json("/api/auth/get-session", { method: "GET" }),
        ),
      ),
  );

  server.registerTool(
    "list_workspaces",
    {
      description: "List workspaces the signed-in user can access.",
      inputSchema: z.object({}),
    },
    async () =>
      run(() => client.json("/api/auth/organization/list", { method: "GET" })),
  );

  server.registerTool(
    "list_projects",
    {
      description: "List projects in a workspace.",
      inputSchema: z.object({
        workspaceId: nonEmptyString.describe("Workspace ID"),
        includeArchived: z
          .boolean()
          .optional()
          .describe("Include archived projects"),
      }),
    },
    async (args) => {
      const qs = new URLSearchParams({ workspaceId: args.workspaceId });
      if (args.includeArchived === true) qs.set("includeArchived", "true");
      return run(() =>
        client.json(`/api/project?${qs.toString()}`, { method: "GET" }),
      );
    },
  );

  server.registerTool(
    "get_project",
    {
      description: "Get a single project by ID.",
      inputSchema: z.object({ id: nonEmptyString }),
    },
    async (args) =>
      run(() => client.json(`/api/project/${encodeURIComponent(args.id)}`)),
  );

  server.registerTool(
    "create_project",
    {
      description: "Create a project in a workspace.",
      inputSchema: z.object({
        name: nonEmptyString,
        workspaceId: nonEmptyString,
        icon: nonEmptyString,
        slug: nonEmptyString,
      }),
    },
    async (args) =>
      run(() =>
        client.json("/api/project", {
          method: "POST",
          body: JSON.stringify({
            name: args.name,
            workspaceId: args.workspaceId,
            icon: args.icon,
            slug: args.slug,
          }),
        }),
      ),
  );

  server.registerTool(
    "update_project",
    {
      description:
        "Update project metadata (PATCH-style: only provided fields are changed).",
      inputSchema: z.object({
        id: nonEmptyString,
        name: optionalNonEmptyString,
        icon: z.string().optional(),
        slug: optionalNonEmptyString,
        description: z.string().optional(),
        isPublic: z.boolean().optional(),
      }),
    },
    async (args) => {
      const { id, ...patch } = args;
      return run(async () => {
        const existing = (await client.json(
          `/api/project/${encodeURIComponent(id)}`,
          { method: "GET" },
        )) as Record<string, unknown>;
        const name =
          patch.name ??
          (typeof existing.name === "string" ? existing.name : "");
        if (!name) throw new Error("Cannot update project: missing name.");
        const icon =
          patch.icon !== undefined
            ? patch.icon
            : typeof existing.icon === "string"
              ? existing.icon
              : "Layout";
        const slug =
          patch.slug ??
          (typeof existing.slug === "string" ? existing.slug : "");
        if (!slug) throw new Error("Cannot update project: missing slug.");
        const description =
          patch.description !== undefined
            ? patch.description
            : typeof existing.description === "string"
              ? existing.description
              : "";
        const isPublic =
          patch.isPublic !== undefined
            ? patch.isPublic
            : typeof existing.isPublic === "boolean"
              ? existing.isPublic
              : false;
        return client.json(`/api/project/${encodeURIComponent(id)}`, {
          method: "PUT",
          body: JSON.stringify({ name, icon, slug, description, isPublic }),
        });
      });
    },
  );

  server.registerTool(
    "list_tasks",
    {
      description: "List tasks for a project (optionally filtered/sorted).",
      inputSchema: z.object({
        projectId: nonEmptyString,
        status: optionalNonEmptyString,
        priority: prioritySchema.optional(),
        assigneeId: optionalNonEmptyString,
        page: z.number().int().positive().optional(),
        limit: z.number().int().positive().optional(),
        sortBy: z
          .enum([
            "createdAt",
            "priority",
            "dueDate",
            "position",
            "title",
            "number",
          ])
          .optional(),
        sortOrder: z.enum(["asc", "desc"]).optional(),
        dueBefore: optionalIsoDateTimeSchema,
        dueAfter: optionalIsoDateTimeSchema,
      }),
    },
    async (args) => {
      const { projectId, ...rest } = args;
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(rest)) {
        if (v !== undefined && v !== null) qs.set(k, String(v));
      }
      const q = qs.toString();
      return run(() =>
        client.json(
          `/api/task/tasks/${encodeURIComponent(projectId)}${q ? `?${q}` : ""}`,
          { method: "GET" },
        ),
      );
    },
  );

  server.registerTool(
    "get_task",
    {
      description: "Get a task by ID.",
      inputSchema: z.object({ taskId: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/task/${encodeURIComponent(args.taskId)}`, {
          method: "GET",
        }),
      ),
  );

  server.registerTool(
    "create_task",
    {
      description: "Create a task in a project.",
      inputSchema: z.object({
        projectId: nonEmptyString,
        title: nonEmptyString,
        description: z.string(),
        priority: prioritySchema,
        status: nonEmptyString,
        startDate: optionalIsoDateTimeSchema,
        dueDate: optionalIsoDateTimeSchema,
        userId: optionalNonEmptyString,
      }),
    },
    async (args) => {
      const body: Record<string, string | undefined> = {
        title: args.title,
        description: args.description,
        priority: args.priority,
        status: args.status,
      };
      if (args.startDate !== undefined) body.startDate = args.startDate;
      if (args.dueDate !== undefined) body.dueDate = args.dueDate;
      if (args.userId !== undefined) body.userId = args.userId;
      return run(() =>
        client.json(`/api/task/${encodeURIComponent(args.projectId)}`, {
          method: "POST",
          body: JSON.stringify(body),
        }),
      );
    },
  );

  server.registerTool(
    "update_task",
    {
      description:
        "Update a task (fetches current task, merges fields, then full update).",
      inputSchema: z.object({
        taskId: nonEmptyString,
        title: optionalNonEmptyString,
        description: z.string().nullable().optional(),
        status: optionalNonEmptyString,
        priority: prioritySchema.optional(),
        projectId: optionalNonEmptyString,
        position: z.number().optional(),
        startDate: nullableOptionalIsoDateTimeSchema,
        dueDate: nullableOptionalIsoDateTimeSchema,
        userId: nullableOptionalNonEmptyString,
        // Content CAS token: omit to use the freshly fetched card's revision.
        expectedContentRevision: z.number().int().min(1).optional(),
      }),
    },
    async (args) => {
      const { taskId, ...patch } = args;
      return run(async () => {
        // SPEC-2026-12-06 T2: delegated update_task must carry the caller's
        // own expected revision — never substitute a just-fetched one.
        if (client.isDelegated && patch.expectedContentRevision === undefined) {
          throw new Error(
            "Cannot update task: delegated sessions must pass expectedContentRevision read by the caller; reread the task and retry",
          );
        }
        const existing = (await client.json(
          `/api/task/${encodeURIComponent(taskId)}`,
          { method: "GET" },
        )) as Record<string, unknown>;
        const body = buildFullTaskUpdateBody(existing, patch);
        const expectedContentRevision =
          patch.expectedContentRevision ??
          (typeof existing.contentRevision === "number"
            ? existing.contentRevision
            : undefined);
        if (expectedContentRevision === undefined) {
          throw new Error(
            "Cannot update task: missing contentRevision on existing task.",
          );
        }
        body.expectedContentRevision = expectedContentRevision;
        return client.json(`/api/task/${encodeURIComponent(taskId)}`, {
          method: "PUT",
          body: JSON.stringify(body),
        });
      });
    },
  );

  server.registerTool(
    "move_task",
    {
      description:
        "Move a task to another project (and optional column status).",
      inputSchema: z.object({
        taskId: nonEmptyString,
        destinationProjectId: nonEmptyString,
        destinationStatus: optionalNonEmptyString,
        expectedContentRevision: z.number().int().min(1),
      }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/task/move/${encodeURIComponent(args.taskId)}`, {
          method: "PUT",
          body: JSON.stringify({
            destinationProjectId: args.destinationProjectId,
            expectedContentRevision: args.expectedContentRevision,
            ...(args.destinationStatus !== undefined
              ? { destinationStatus: args.destinationStatus }
              : {}),
          }),
        }),
      ),
  );

  server.registerTool(
    "update_task_status",
    {
      description: "Update only the status (column) of a task.",
      inputSchema: z.object({
        taskId: nonEmptyString,
        status: nonEmptyString,
        expectedContentRevision: z.number().int().min(1),
      }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/task/status/${encodeURIComponent(args.taskId)}`, {
          method: "PUT",
          body: JSON.stringify({
            status: args.status,
            expectedContentRevision: args.expectedContentRevision,
          }),
        }),
      ),
  );

  server.registerTool(
    "list_task_comments",
    {
      description: "List comments on a task.",
      inputSchema: z.object({ taskId: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/comment/${encodeURIComponent(args.taskId)}`, {
          method: "GET",
        }),
      ),
  );

  server.registerTool(
    "get_task_execution_runs",
    {
      description:
        "SPEC-kaneo-wavefix-v0-2 (T10): sanitized execution runs for a task — id, state, leaseActive, leaseEpoch, branch, scheduleId. Lets the Telegram bridge route replies to the live worker run.",
      inputSchema: z.object({
        taskId: nonEmptyString,
      }),
    },
    async (args) =>
      run(async () => {
        const runs = (await client.json(
          `/api/execution/task/${encodeURIComponent(args.taskId)}/runs`,
          { method: "GET" },
        )) as Array<Record<string, unknown>>;
        const list = Array.isArray(runs) ? runs : [];
        return {
          runs: list.map((item) => ({
            id: item.id,
            state: item.state,
            leaseActive: item.leaseActive,
            leaseEpoch: item.leaseEpoch,
            branch: item.branchName,
            scheduleId: item.scheduleId,
          })),
        };
      }),
  );

  server.registerTool(
    "create_task_comment",
    {
      description: "Add a comment to a task.",
      inputSchema: z.object({
        taskId: nonEmptyString,
        content: nonEmptyString,
        mentionSessionIds: z
          .array(nonEmptyString)
          .max(20)
          .optional()
          .describe("Explicit Pi session recipients selected from the roster (session mention delivery)"),
        clientActionKey: z
          .string()
          .min(1)
          .max(128)
          .optional()
          .describe("Stable idempotency key; replay returns the same comment and initial attempts"),
      }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/comment/${encodeURIComponent(args.taskId)}`, {
          method: "POST",
          body: JSON.stringify({
            content: args.content,
            ...(args.mentionSessionIds?.length
              ? { mentionSessionIds: args.mentionSessionIds }
              : {}),
            ...(args.clientActionKey
              ? { clientActionKey: args.clientActionKey }
              : {}),
          }),
        }),
      ),
  );

  server.registerTool(
    "update_task_comment",
    {
      description: "Update one of your comments on a task.",
      inputSchema: z.object({
        commentId: nonEmptyString,
        content: nonEmptyString,
      }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/comment/${encodeURIComponent(args.commentId)}`, {
          method: "PUT",
          body: JSON.stringify({ content: args.content }),
        }),
      ),
  );

  server.registerTool(
    "delete_task_comment",
    {
      description: "Delete one of your comments from a task.",
      inputSchema: z.object({ commentId: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/comment/${encodeURIComponent(args.commentId)}`, {
          method: "DELETE",
        }),
      ),
  );

  server.registerTool(
    "list_workspace_labels",
    {
      description: "List labels defined in a workspace.",
      inputSchema: z.object({ workspaceId: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(
          `/api/label/workspace/${encodeURIComponent(args.workspaceId)}`,
          { method: "GET" },
        ),
      ),
  );

  server.registerTool(
    "create_label",
    {
      description:
        "Create a label in a workspace (optionally attach to a task).",
      inputSchema: z.object({
        name: nonEmptyString,
        color: hexColorSchema,
        workspaceId: nonEmptyString,
        taskId: optionalNonEmptyString,
      }),
    },
    async (args) =>
      run(() =>
        client.json("/api/label", {
          method: "POST",
          body: JSON.stringify({
            name: args.name,
            color: args.color,
            workspaceId: args.workspaceId,
            ...(args.taskId !== undefined ? { taskId: args.taskId } : {}),
          }),
        }),
      ),
  );

  server.registerTool(
    "attach_label_to_task",
    {
      description: "Attach an existing label to a task.",
      inputSchema: z.object({
        labelId: nonEmptyString,
        taskId: nonEmptyString,
      }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/label/${encodeURIComponent(args.labelId)}/task`, {
          method: "PUT",
          body: JSON.stringify({ taskId: args.taskId }),
        }),
      ),
  );

  server.registerTool(
    "detach_label_from_task",
    {
      description: "Detach a label from its current task.",
      inputSchema: z.object({ labelId: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/label/${encodeURIComponent(args.labelId)}/task`, {
          method: "DELETE",
        }),
      ),
  );

  server.registerTool(
    "create_task_relation",
    {
      description:
        "Create a relation between two tasks. relationType: 'subtask' (sourceTaskId is the parent, targetTaskId the child), 'blocks' (sourceTaskId blocks targetTaskId), or 'related' (bidirectional).",
      inputSchema: z.object({
        sourceTaskId: nonEmptyString,
        targetTaskId: nonEmptyString,
        relationType: z.enum(["subtask", "blocks", "related"]),
        // Required for subtask edges: the parent card's content CAS token.
        expectedParentContentRevision: z.number().int().min(1).optional(),
      }),
    },
    async (args) =>
      run(() =>
        client.json("/api/task-relation", {
          method: "POST",
          body: JSON.stringify({
            sourceTaskId: args.sourceTaskId,
            targetTaskId: args.targetTaskId,
            relationType: args.relationType,
            ...(args.expectedParentContentRevision !== undefined
              ? {
                  expectedParentContentRevision:
                    args.expectedParentContentRevision,
                }
              : {}),
          }),
        }),
      ),
  );

  server.registerTool(
    "get_task_relations",
    {
      description:
        "List all relations (subtask/blocks/related) involving a task.",
      inputSchema: z.object({ taskId: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/task-relation/${encodeURIComponent(args.taskId)}`, {
          method: "GET",
        }),
      ),
  );

  server.registerTool(
    "delete_task_relation",
    {
      description: "Delete a task relation by its relation ID.",
      inputSchema: z.object({ id: nonEmptyString }),
    },
    async (args) =>
      run(() =>
        client.json(`/api/task-relation/${encodeURIComponent(args.id)}`, {
          method: "DELETE",
        }),
      ),
  );

  server.registerTool(
    "delete_label",
    {
      description:
        "Delete a label by ID. Only task-associated labels can be deleted; workspace-level labels (taskId null) are rejected by the API.",
      inputSchema: z.object({ id: nonEmptyString }),
    },
    async (args) =>
      run(async () => {
        const label = (await client.json(
          `/api/label/${encodeURIComponent(args.id)}`,
          { method: "GET" },
        )) as { taskId?: string | null };
        if (!label?.taskId) {
          throw new Error(
            "Label is not associated with a task and cannot be deleted (workspace-level labels are not deletable via this endpoint).",
          );
        }
        return client.json(`/api/label/${encodeURIComponent(args.id)}`, {
          method: "DELETE",
        });
      }),
  );
  // --- SPEC-2026-12-06 Vault document tools (T3/T5) -------------------------
  // Thin adapters over the REST document/share APIs. Every response is an
  // allowlisted DTO serialized within a 32 KiB envelope; list/find never
  // carry bodies, mutations never echo content, and there is deliberately
  // no delete_document tool (owners hard-delete via the web/API only).

  server.registerTool(
    "list_documents",
    {
      description:
        "List Vault documents in a project (metadata only, paged via nextOffset; no bodies).",
      inputSchema: z.object({
        projectId: nonEmptyString,
        includeArchived: z.boolean().optional(),
        page: z.number().int().min(1).optional(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
    },
    async (args) =>
      runDocument(async () => {
        const rows = await fetchDocumentRows(
          client,
          args.projectId,
          args.includeArchived,
        );
        return paginateMetadata(
          rows.map(documentMetadataDto),
          args.page,
          args.limit,
          args.offset,
        );
      }),
  );

  server.registerTool(
    "find_documents",
    {
      description:
        "Find Vault documents by exact ID or case-insensitive title substring (metadata only). Duplicate titles return all candidates; pick an ID, never guess.",
      inputSchema: z.object({
        projectId: nonEmptyString,
        documentId: optionalNonEmptyString,
        query: optionalNonEmptyString,
        includeArchived: z.boolean().optional(),
        page: z.number().int().min(1).optional(),
        offset: z.number().int().min(0).optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
    },
    async (args) =>
      runDocument(async () => {
        if (!args.documentId && !args.query) {
          throw new Error("find_documents requires documentId or query.");
        }
        const rows = await fetchDocumentRows(
          client,
          args.projectId,
          args.includeArchived,
        );
        const query = args.query?.toLowerCase() ?? "";
        const filtered = args.documentId
          ? rows.filter((row) => row.id === args.documentId)
          : rows.filter((row) =>
              (typeof row.title === "string" ? row.title : "")
                .toLowerCase()
                .includes(query),
            );
        const page = paginateMetadata(
          filtered.map(documentMetadataDto),
          args.page,
          args.limit,
          args.offset,
        );
        return { ...page, matchCount: filtered.length };
      }),
  );

  server.registerTool(
    "get_document",
    {
      description:
        "Read one Vault document as UTF-8 byte chunks (<=32KiB serialized). First call offset=0; continuations must pass the observed revision — a changed document returns 409 and must be reread from 0. Concatenate contentChunk pages from the same revision before full-replace updates.",
      inputSchema: z.object({
        documentId: nonEmptyString,
        offset: z.number().int().min(0).optional(),
        revision: z.number().int().min(1).optional(),
      }),
    },
    async (args) =>
      runDocument(async () => {
        if ((args.offset ?? 0) > 0 && args.revision === undefined) {
          throw new Error(
            "get_document continuation requires the revision observed on the first page.",
          );
        }
        const qs = new URLSearchParams({ offset: String(args.offset ?? 0) });
        if (args.revision !== undefined)
          qs.set("revision", String(args.revision));
        const page = (await client.json(
          `/api/document/${encodeURIComponent(args.documentId)}?${qs.toString()}`,
        )) as Record<string, unknown>;
        return shrinkChunkDto({
          id: page.id,
          projectId: page.projectId,
          title: boundedTitle(page.title),
          revision: page.revision,
          archivedAt: page.archivedAt ?? null,
          createdAt: page.createdAt,
          updatedAt: page.updatedAt,
          contentChunk:
            typeof page.contentChunk === "string" ? page.contentChunk : "",
          nextOffset: page.nextOffset,
          truncated: page.truncated,
          totalBytes: page.totalBytes,
        });
      }),
  );

  server.registerTool(
    "create_document",
    {
      description:
        "Create a Vault document (account-authored via generic MCP; Pi session-aware writes use the extension override). Returns metadata only.",
      inputSchema: z.object({
        projectId: nonEmptyString,
        title: nonEmptyString,
        content: z.string().optional(),
      }),
    },
    async (args) =>
      runDocument(async () => {
        const created = (await client.json("/api/document/", {
          method: "POST",
          body: JSON.stringify({
            projectId: args.projectId,
            title: args.title,
            content: args.content ?? "",
          }),
        })) as Record<string, unknown>;
        return documentMetadataDto(created);
      }),
  );

  server.registerTool(
    "update_document",
    {
      description:
        "Full-replace a Vault document; expectedRevision is REQUIRED and must be the revision you read (never auto-fetched). Stale revisions return 409: reread with get_document and reapply your changes.",
      inputSchema: z.object({
        documentId: nonEmptyString,
        title: nonEmptyString,
        content: z.string(),
        expectedRevision: z.number().int().min(1),
      }),
    },
    async (args) =>
      runDocument(async () => {
        const updated = (await client.json(
          `/api/document/${encodeURIComponent(args.documentId)}`,
          {
            method: "PUT",
            body: JSON.stringify({
              title: args.title,
              content: args.content,
              revision: args.expectedRevision,
            }),
          },
        )) as Record<string, unknown>;
        return documentMetadataDto(updated);
      }),
  );

  server.registerTool(
    "archive_document",
    {
      description:
        "Archive a Vault document (the agent-safe way to withdraw a document; hard delete is owner-only and not exposed). Returns metadata only.",
      inputSchema: z.object({ documentId: nonEmptyString }),
    },
    async (args) =>
      runDocument(async () => {
        const archived = (await client.json(
          `/api/document/${encodeURIComponent(args.documentId)}/archive`,
          { method: "PUT" },
        )) as Record<string, unknown>;
        return documentMetadataDto(archived);
      }),
  );

  server.registerTool(
    "unarchive_document",
    {
      description: "Restore an archived Vault document. Returns metadata only.",
      inputSchema: z.object({ documentId: nonEmptyString }),
    },
    async (args) =>
      runDocument(async () => {
        const restored = (await client.json(
          `/api/document/${encodeURIComponent(args.documentId)}/unarchive`,
          { method: "PUT" },
        )) as Record<string, unknown>;
        return documentMetadataDto(restored);
      }),
  );

  server.registerTool(
    "create_document_comment",
    {
      description:
        "Add a comment to a Vault document (account-authored via generic MCP; Pi session-aware writes use the extension override). clientActionKey makes retries after timeouts idempotent. Returns metadata only, no body.",
      inputSchema: z.object({
        documentId: nonEmptyString,
        content: nonEmptyString,
        clientActionKey: z.string().min(1).max(256).optional(),
      }),
    },
    async (args) =>
      runDocument(async () => {
        const comment = (await client.json(
          `/api/document/${encodeURIComponent(args.documentId)}/comment`,
          {
            method: "POST",
            body: JSON.stringify({
              content: args.content,
              ...(args.clientActionKey
                ? { clientActionKey: args.clientActionKey }
                : {}),
            }),
          },
        )) as Record<string, unknown>;
        return {
          id: comment.id,
          documentId: comment.documentId,
          createdAt: comment.createdAt,
          updatedAt: comment.updatedAt,
        };
      }),
  );

  server.registerTool(
    "list_document_comments",
    {
      description:
        "List comments on a Vault document with a stable (createdAt,id) cursor; excerpts are capped at 512 UTF-8 bytes. Read full text via get_document_comment chunks.",
      inputSchema: z.object({
        documentId: nonEmptyString,
        cursor: optionalNonEmptyString,
        limit: z.number().int().min(1).max(50).optional(),
      }),
    },
    async (args) =>
      runDocument(async () => {
        const qs = new URLSearchParams({ limit: String(args.limit ?? 20) });
        if (args.cursor) qs.set("cursor", args.cursor);
        const page = (await client.json(
          `/api/document/${encodeURIComponent(args.documentId)}/comment?${qs.toString()}`,
        )) as {
          comments: Array<Record<string, unknown>>;
          nextCursor: string | null;
        };
        const comments = (page.comments ?? []).map((comment) => {
          const excerpt = excerptUtf8ByBytes(
            typeof comment.content === "string" ? comment.content : "",
            512,
          );
          return {
            id: comment.id,
            documentId: comment.documentId,
            userId: comment.userId,
            userName: comment.userName,
            excerpt: excerpt.text,
            truncated: excerpt.truncated,
            agentActor: projectDocumentCommentActor(comment.agentActor),
            createdAt: comment.createdAt,
            updatedAt: comment.updatedAt,
          };
        });
        // If the envelope shrank the page, the cursor must point after the
        // last RETURNED comment (same opaque format the REST layer mints),
        // never past comments the caller never saw.
        return fitListWithinEnvelope(comments, (items) => {
          const last = items[items.length - 1];
          const shrunk = items.length < comments.length;
          return {
            comments: items,
            nextCursor:
              shrunk && last
                ? Buffer.from(
                    JSON.stringify({
                      createdAt: String(last.createdAt),
                      id: String(last.id),
                    }),
                    "utf8",
                  ).toString("base64url")
                : (page.nextCursor ?? null),
          };
        });
      }),
  );

  server.registerTool(
    "get_document_comment",
    {
      description:
        "Read one Vault document comment as UTF-8 byte chunks (<=32KiB serialized). First call offset=0 returns a snapshotToken; continuations must pass it back — a changed comment returns 409 and must be reread from 0.",
      inputSchema: z.object({
        documentId: nonEmptyString,
        commentId: nonEmptyString,
        offset: z.number().int().min(0).optional(),
        snapshotToken: optionalNonEmptyString,
      }),
    },
    async (args) =>
      runDocument(async () => {
        if ((args.offset ?? 0) > 0 && !args.snapshotToken) {
          throw new Error(
            "get_document_comment continuation requires the snapshotToken from the first page.",
          );
        }
        const qs = new URLSearchParams({ offset: String(args.offset ?? 0) });
        if (args.snapshotToken) qs.set("snapshotToken", args.snapshotToken);
        const page = (await client.json(
          `/api/document/${encodeURIComponent(args.documentId)}/comment/${encodeURIComponent(args.commentId)}?${qs.toString()}`,
        )) as Record<string, unknown>;
        return shrinkChunkDto({
          id: page.id,
          documentId: page.documentId,
          userId: page.userId,
          userName: page.userName,
          agentActor: projectDocumentCommentActor(page.agentActor),
          createdAt: page.createdAt,
          updatedAt: page.updatedAt,
          snapshotToken: page.snapshotToken,
          contentChunk:
            typeof page.contentChunk === "string" ? page.contentChunk : "",
          nextOffset: page.nextOffset,
          truncated: page.truncated,
          totalBytes: page.totalBytes,
        });
      }),
  );

  server.registerTool(
    "create_document_share_link",
    {
      description:
        "Create a bearer VIEW link for exactly one Vault document (never edit/full/project). expiresInDays defaults to 7 and is bounded 1..30. Returns the one-time URL plus expiresAt; treat the URL as a credential.",
      inputSchema: z.object({
        documentId: nonEmptyString,
        expiresInDays: z.number().int().min(1).max(30).optional(),
      }),
    },
    async (args) =>
      runDocument(async () => {
        const created = (await client.json("/api/share-manage", {
          method: "POST",
          body: JSON.stringify({
            resourceType: "document",
            resourceId: args.documentId,
            permission: "view",
            expiresInDays: args.expiresInDays ?? 7,
          }),
        })) as Record<string, unknown>;
        return {
          shareLinkId: created.id,
          resourceType: created.resourceType,
          resourceId: created.resourceId,
          permission: created.permission,
          expiresAt: created.expiresAt ?? null,
          url: created.url,
        };
      }),
  );

  server.registerTool(
    "list_document_share_links",
    {
      description:
        "List share-link metadata for one Vault document. Response NEVER contains url/token fields (allowlisted DTO); creating a link is the only way to receive its URL.",
      inputSchema: z.object({
        documentId: nonEmptyString,
        includeRevoked: z.boolean().optional(),
      }),
    },
    async (args) =>
      runDocument(async () => {
        const qs = new URLSearchParams({
          resourceType: "document",
          resourceId: args.documentId,
        });
        if (args.includeRevoked === true) qs.set("includeRevoked", "true");
        const links = (await client.json(
          `/api/share-manage?${qs.toString()}`,
        )) as Array<Record<string, unknown>>;
        const items = (Array.isArray(links) ? links : []).map((link) => ({
          id: link.id,
          resourceType: link.resourceType,
          resourceId: link.resourceId,
          permission: link.permission,
          expiresAt: link.expiresAt ?? null,
          revokedAt: link.revokedAt ?? null,
          createdAt: link.createdAt,
        }));
        return fitListWithinEnvelope(items, (slice) => ({ shareLinks: slice }));
      }),
  );

  server.registerTool(
    "revoke_document_share_link",
    {
      description:
        "Revoke one document VIEW share link by shareLinkId. Wrong document/type/permission returns a generic 404 and revokes nothing (edit/full/task/project links are unreachable here).",
      inputSchema: z.object({
        documentId: nonEmptyString,
        shareLinkId: nonEmptyString,
      }),
    },
    async (args) =>
      runDocument(async () => {
        const qs = new URLSearchParams({
          resourceType: "document",
          resourceId: args.documentId,
          permission: "view",
        });
        await client.json(
          `/api/share-manage/${encodeURIComponent(args.shareLinkId)}?${qs.toString()}`,
          { method: "DELETE" },
        );
        return {
          success: true,
          shareLinkId: args.shareLinkId,
          documentId: args.documentId,
        };
      }),
  );
}
