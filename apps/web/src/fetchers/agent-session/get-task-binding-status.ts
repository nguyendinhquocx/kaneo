import { resolveApiBaseUrl } from "@kaneo/libs";

const apiBase = resolveApiBaseUrl(import.meta.env.VITE_API_URL as string | undefined);

export type TaskAgentBindingStatus = {
  bound: boolean;
  online: boolean;
  formalRunOwned?: boolean;
  hostId?: string;
  bindingId?: string;
  rootTaskId?: string;
  sessionId?: string;
  bindingGeneration?: number;
  // SPEC-2026-11-30: the bound session's poller capability. Agent
  // Send-to-Pi requires version >= 1; 0/missing means "ask to reload".
  commentDeliveryVersion?: number;
};

export async function getTaskAgentBindingStatus(
  taskId: string,
): Promise<TaskAgentBindingStatus> {
  const response = await fetch(
    `${apiBase}/agent-session/tasks/${encodeURIComponent(taskId)}/binding-status`,
    { credentials: "include" },
  );
  if (!response.ok) throw new Error(await response.text());
  return (await response.json()) as TaskAgentBindingStatus;
}
