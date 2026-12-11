import { useQuery } from "@tanstack/react-query";
import { getShareCapability } from "@/components/share/share-capability";
import {
  getChildTaskDelegations,
  getSessionMentionCandidates,
  getSessionMessageHistory,
  getTaskDelegations,
} from "@/fetchers/agent-session/session-messages";

// SPEC-2026-12-06 T5: receipt history is fetched by comment ID when the
// card opens/remounts (survives reload/navigation, covers agent-authored
// comments). Share/public routes never fetch picker or receipt data.
export function useGetSessionMessageHistory(
  commentId: string,
  enabled = true,
) {
  const shareCapability = getShareCapability();
  return useQuery({
    queryKey: ["session-message-history", commentId],
    queryFn: () => getSessionMessageHistory(commentId),
    enabled: Boolean(commentId && enabled && !shareCapability),
    staleTime: 10_000,
    retry: false,
  });
}

export function useGetSessionMentionCandidates(taskId: string, enabled = true) {
  const shareCapability = getShareCapability();
  return useQuery({
    queryKey: ["session-mention-candidates", taskId],
    queryFn: () => getSessionMentionCandidates(taskId),
    enabled: Boolean(taskId && enabled && !shareCapability),
    staleTime: 15_000,
    retry: false,
  });
}

export function useGetTaskDelegations(taskId: string, enabled = true) {
  const shareCapability = getShareCapability();
  return useQuery({
    queryKey: ["task-delegations", taskId],
    queryFn: () => getTaskDelegations(taskId),
    enabled: Boolean(taskId && enabled && !shareCapability),
    staleTime: 15_000,
    retry: false,
  });
}

export function useGetChildTaskDelegations(taskId: string, enabled = true) {
  const shareCapability = getShareCapability();
  return useQuery({
    queryKey: ["task-child-delegations", taskId],
    queryFn: () => getChildTaskDelegations(taskId),
    enabled: Boolean(taskId && enabled && !shareCapability),
    staleTime: 15_000,
    retry: false,
  });
}
