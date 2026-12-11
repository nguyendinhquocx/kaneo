import { client } from "@kaneo/libs";
import type { AgentActorView } from "@/components/activity/agent-actor-identity";

// SPEC-2026-12-06 T4: server-derived agent attribution snapshot stored on
// documents/comments (authenticated projections only; share DTOs omit it).
export type DocumentAgentActor = {
  actorType: "agent_session" | "execution_run";
  sessionId?: string;
  sessionTitle?: string;
  hostId?: string;
  executionContext?: {
    runId: string;
    taskRunId: string;
    leaseEpoch: number;
  } | null;
  bindingAtCreation?: {
    taskId: string;
    taskNumber: number | null;
    taskTitle: string | null;
  } | null;
} | null;

/** Normalize the stored actor snapshot for AgentActorIdentity (nulls -> undefined). */
export function toDocumentAgentActorView(
  actor: DocumentAgentActor | undefined,
): AgentActorView | null {
  if (!actor) return null;
  return {
    ...actor,
    executionContext: actor.executionContext ?? undefined,
    bindingAtCreation: actor.bindingAtCreation ?? undefined,
  };
}

export type DocumentSummary = {
  id: string;
  projectId: string;
  title: string;
  revision: number;
  archivedAt: string | null;
  createdByUserId: string | null;
  createdByAgentActor?: DocumentAgentActor;
  lastEditedByAgentActor?: DocumentAgentActor;
  createdAt: string;
  updatedAt: string;
};

export type DocumentFull = DocumentSummary & {
  content: string;
};

export async function listDocuments(
  projectId: string,
  includeArchived = false,
) {
  const response = await client.document.$get({
    query: {
      projectId,
      ...(includeArchived ? { includeArchived: "true" } : {}),
    },
  });

  if (!response.ok) {
    throw new Error(await response.text());
  }
  return (await response.json()) as DocumentSummary[];
}

export async function getDocument(id: string) {
  const response = await client.document[":id"].$get({
    param: { id },
    query: {},
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  return (await response.json()) as DocumentFull;
}

export async function createDocument(input: {
  projectId: string;
  title: string;
  content?: string;
}) {
  const response = await client.document.$post({
    json: input,
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  return (await response.json()) as DocumentFull;
}

export type DocumentUpdateConflictError = { conflict: true };

export async function updateDocument(input: {
  id: string;
  title: string;
  content: string;
  revision: number;
}) {
  const response = await client.document[":id"].$put({
    param: { id: input.id },
    json: {
      title: input.title,
      content: input.content,
      revision: input.revision,
    },
  });
  if (response.status === 409) {
    return { conflict: true as const };
  }
  if (!response.ok) {
    throw new Error(await response.text());
  }
  return (await response.json()) as DocumentFull;
}

export async function archiveDocument(id: string, archived: boolean) {
  const route = archived
    ? client.document[":id"].archive
    : client.document[":id"].unarchive;
  const response = await route.$put({ param: { id } });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  return (await response.json()) as DocumentFull;
}

export async function deleteDocument(id: string) {
  const response = await client.document[":id"].$delete({ param: { id } });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  return (await response.json()) as DocumentFull;
}

export type DocumentComment = {
  id: string;
  documentId: string;
  userId: string;
  userName: string;
  userImage: string | null;
  content: string;
  agentActor?: DocumentAgentActor;
  createdAt: string;
  updatedAt: string;
};

export async function listDocumentComments(documentId: string) {
  const response = await client.document[":id"].comment.$get({
    param: { id: documentId },
    query: {},
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  return (await response.json()) as DocumentComment[];
}

export async function createDocumentComment(input: {
  documentId: string;
  content: string;
  clientActionKey?: string;
}) {
  const response = await client.document[":id"].comment.$post({
    param: { id: input.documentId },
    json: {
      content: input.content,
      ...(input.clientActionKey
        ? { clientActionKey: input.clientActionKey }
        : {}),
    },
  });
  if (!response.ok) {
    // Status rides on the error so the composer can distinguish a
    // definitive rejection (4xx) from an uncertain outcome (5xx/network).
    const error = new Error(await response.text()) as Error & {
      status?: number;
    };
    error.status = response.status;
    throw error;
  }
  return (await response.json()) as unknown as DocumentComment;
}

export async function deleteDocumentComment(commentId: string) {
  const response = await client.document.comment[":id"].$delete({
    param: { id: commentId },
  });
  if (!response.ok) {
    throw new Error(await response.text());
  }
  return (await response.json()) as { success: boolean };
}
