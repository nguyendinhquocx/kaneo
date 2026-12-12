import { resolveApiBaseUrl } from "@kaneo/libs";

const apiBase = resolveApiBaseUrl(
  import.meta.env.VITE_API_URL as string | undefined,
);

// SPEC-2026-12-06 T4/T5: session-mention delivery receipts + candidates.
export type SessionMessageAttempt = {
  messageId: string;
  commentId: string;
  recipientSessionId: string;
  recipientTitle: string;
  recipientHost: string;
  recipientCwd: string;
  attemptId: string;
  clientActionKey: string | null;
  resendActionKey: string | null;
  state: string;
  createdAt: string;
  claimedAt: string | null;
  enqueuedAt: string | null;
  expiresAt: string;
};

export type SessionMessageHistory = {
  commentId: string;
  attempts: SessionMessageAttempt[];
};

export type SessionMentionCandidate = {
  sessionId: string;
  title: string;
  host: string;
  cwd: string;
  online: boolean;
  commentDeliveryVersion: number;
  source: string;
};

export type TaskDelegationView = {
  grantId: string;
  parentBindingId: string;
  parentBindingGeneration: number;
  projectId: string;
  parentTaskId: string;
  rootTaskId: string;
  targetSessionId: string | null;
  claimedSessionId: string | null;
  status: string;
  generation: number;
  checkpointSummary: string | null;
  checkpointAt: string | null;
  expiresAt: string;
  released: boolean;
  sessionTitle?: string;
  sessionHost?: string;
  online?: boolean;
};

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${apiBase}${path}`, {
    credentials: "include",
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });
  if (!response.ok) {
    let message = await response.text();
    try {
      const body = JSON.parse(message) as { message?: unknown; error?: unknown };
      if (typeof body.message === "string") message = body.message;
      else if (typeof body.error === "string") message = body.error;
    } catch {
      // Keep the response text as the bounded error message.
    }
    throw new Error(message || `HTTP ${response.status}`);
  }
  return (await response.json()) as T;
}

export async function getSessionMessageHistory(
  commentId: string,
): Promise<SessionMessageHistory> {
  return request<SessionMessageHistory>(
    `/agent-session/session-messages/by-comment/${encodeURIComponent(commentId)}`,
  );
}

export async function resendSessionMessage(input: {
  commentId: string;
  recipientSessionId: string;
  resendActionKey: string;
  expectedLatestAttemptId?: string;
}): Promise<{ duplicate: boolean; receipt: SessionMessageAttempt }> {
  return request<{
    duplicate: boolean;
    receipt: SessionMessageAttempt;
  }>("/agent-session/session-messages/resend", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function getSessionMentionCandidates(
  taskId: string,
): Promise<{ candidates: SessionMentionCandidate[] }> {
  return request<{ candidates: SessionMentionCandidate[] }>(
    `/agent-session/tasks/${encodeURIComponent(taskId)}/session-mention-candidates`,
  );
}

export async function getTaskDelegations(
  taskId: string,
): Promise<{ delegations: TaskDelegationView[] }> {
  return request<{ delegations: TaskDelegationView[] }>(
    `/agent-session/tasks/${encodeURIComponent(taskId)}/delegations`,
  );
}

export async function getChildTaskDelegations(
  taskId: string,
): Promise<{ delegations: TaskDelegationView[] }> {
  return request<{ delegations: TaskDelegationView[] }>(
    `/agent-session/tasks/${encodeURIComponent(taskId)}/delegations/children`,
  );
}
