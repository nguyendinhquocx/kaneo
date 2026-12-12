import { windowId } from "@kaneo/libs";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { getApiUrl } from "@/fetchers/get-api-url";
import { authClient } from "@/lib/auth-client";
import { PROJECT_TASK_REORDER_MUTATION_KEY } from "@/lib/task-reorder";

export function getWsUrl(projectId: string) {
  const base = getApiUrl("ws");
  const wsBase = base.replace(/^http/, "ws");
  return `${wsBase}/${encodeURIComponent(projectId)}?windowId=${encodeURIComponent(windowId)}`;
}

const MAX_RETRIES = 5;
const BASE_DELAY = 1000; // 1 second

// Cloudflare closes idle WebSocket connections after 100 seconds of no traffic.
// We send a lightweight ping every 30 seconds to keep the connection alive.
const WS_PING_INTERVAL_MS = 30_000;

export function useProjectWebSocket(projectId: string) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  // The socket effect intentionally does not re-run on navigation; the
  // message handler must read the LATEST location via ref, not the
  // search params captured when the socket was created (Terra gate).
  const locationRef = useRef(location);
  locationRef.current = location;
  const { data: session } = authClient.useSession();
  const wsRef = useRef<WebSocket | null>(null);
  const retriesRef = useRef(0);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pingIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!projectId || !session?.user?.id) return;

    retriesRef.current = 0;

    function clearPing() {
      if (pingIntervalRef.current) {
        clearInterval(pingIntervalRef.current);
        pingIntervalRef.current = null;
      }
    }

    function connect() {
      const url = getWsUrl(projectId);
      const ws = new WebSocket(url);
      wsRef.current = ws;

      ws.onopen = () => {
        retriesRef.current = 0; // Reset retries on successful connection
        // Start keepalive pings to prevent Cloudflare idle timeout (100s)
        clearPing();
        pingIntervalRef.current = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "ping" }));
          }
        }, WS_PING_INTERVAL_MS);
      };

      ws.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data);
          // Vault realtime: another session/member changed a document
          // or its comments; refetch through authorized queries. A dirty
          // editor keeps its draft and surfaces the existing conflict
          // banner from the revision check instead of losing keystrokes.
          if (message.type === "DOCUMENT_DELETED") {
            if (message.documentId) {
              // Drop cached copies entirely: invalidating would refetch
              // into a 404 and React Query keeps serving the stale doc.
              queryClient.removeQueries({
                queryKey: ["document", message.documentId],
              });
              queryClient.removeQueries({
                queryKey: ["document-comments", message.documentId],
              });
              const search = locationRef.current.search as Record<string, unknown>;
              if (search.doc === message.documentId) {
                void navigate({
                  search: (prev) => ({
                    ...(prev as Record<string, unknown>),
                    doc: undefined,
                  }),
                  replace: true,
                });
              }
            }
            if (message.projectId) {
              queryClient.invalidateQueries({
                queryKey: ["documents", message.projectId],
              });
            }
            return;
          }

          if (
            message.type === "DOCUMENT_CREATED" ||
            message.type === "DOCUMENT_UPDATED"
          ) {
            if (message.documentId) {
              queryClient.invalidateQueries({
                queryKey: ["document", message.documentId],
              });
              queryClient.invalidateQueries({
                queryKey: ["document-comments", message.documentId],
              });
            }
            if (message.projectId) {
              queryClient.invalidateQueries({
                queryKey: ["documents", message.projectId],
              });
            }
            return;
          }

          if (message.type === "DOCUMENT_COMMENT_UPDATED") {
            if (message.documentId) {
              queryClient.invalidateQueries({
                queryKey: ["document-comments", message.documentId],
              });
              queryClient.invalidateQueries({
                queryKey: ["document", message.documentId],
              });
            }
            return;
          }

          if (message.type === "TASK_RUN_UPDATED") {
            queryClient.invalidateQueries({
              queryKey: ["execution-runs", message.taskId],
            });
            if (message.runId) {
              queryClient.invalidateQueries({
                queryKey: [
                  "execution-run-evidence",
                  message.taskId,
                  message.runId,
                ],
              });
            }
            return;
          }

          if (
            message.type === "TASK_UPDATED" ||
            message.type === "TASK_CREATED" ||
            message.type === "TASK_DELETED" ||
            message.type === "TASK_LABEL_UPDATED" ||
            message.type === "TASK_MOVED" ||
            message.type === "TASK_RELATION_UPDATED" ||
            message.type === "COMMENT_UPDATED"
          ) {
            const projectReorderPending =
              queryClient.isMutating({
                predicate: (mutation) => {
                  if (
                    mutation.options.mutationKey?.[0] !==
                    PROJECT_TASK_REORDER_MUTATION_KEY[0]
                  ) {
                    return false;
                  }
                  const variables = mutation.state.variables as
                    | { projectId?: unknown }
                    | undefined;
                  return variables?.projectId === message.projectId;
                },
              }) > 0;
            // Reorder mutations own the full lane projection. A websocket
            // event arriving mid-write must not refetch the pre-commit lane
            // over the optimistic move; the reorder's onSettled invalidation
            // refetches all task events after the batch finishes.
            if (!projectReorderPending) {
              queryClient.invalidateQueries({
                queryKey: ["tasks", message.projectId],
              });
            }

            if (message.type === "TASK_RELATION_UPDATED") {
              if (message.sourceTaskId) {
                queryClient.invalidateQueries({
                  queryKey: ["task", message.sourceTaskId],
                });
                queryClient.invalidateQueries({
                  queryKey: ["task-relations", message.sourceTaskId],
                });
              }
              if (message.targetTaskId) {
                queryClient.invalidateQueries({
                  queryKey: ["task", message.targetTaskId],
                });
                queryClient.invalidateQueries({
                  queryKey: ["task-relations", message.targetTaskId],
                });
              }
              if (!message.sourceTaskId && !message.targetTaskId) {
                queryClient.invalidateQueries({
                  queryKey: ["task-relations"],
                });
              }
            } else {
              queryClient.invalidateQueries({
                queryKey: ["task", message.taskId],
              });
            }

            if (message.type === "TASK_LABEL_UPDATED") {
              queryClient.invalidateQueries({
                queryKey: ["labels", message.taskId],
              });
            }

            if (message.type === "COMMENT_UPDATED") {
              queryClient.invalidateQueries({
                queryKey: ["activities", message.taskId],
              });
              queryClient.invalidateQueries({
                queryKey: ["comments", message.taskId],
              });
            }
          }
        } catch {
          // Ignore malformed messages
        }
      };

      ws.onclose = () => {
        clearPing();
        wsRef.current = null;

        if (retriesRef.current < MAX_RETRIES) {
          const delay = BASE_DELAY * 2 ** retriesRef.current; // 1s, 2s, 4s, 8s, 16s
          retriesRef.current += 1;
          timeoutRef.current = setTimeout(connect, delay);
        }
      };
    }
    connect();

    return () => {
      retriesRef.current = MAX_RETRIES; // Prevent reconnect after unmount
      clearPing();
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
      wsRef.current?.close();
    };
  }, [projectId, session?.user?.id, queryClient]);
}
