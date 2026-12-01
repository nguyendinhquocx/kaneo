import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { createFileRoute } from "@tanstack/react-router";
import TaskShareReader from "@/components/share/task-share-reader";
import {
  ShareCapabilityProvider,
  setShareCapabilityProjectId,
} from "@/components/share/share-capability";
import ShareLinkState from "@/components/share/share-link-state";
import {
  getTaskShareSubtree,
  type ShareTaskComment,
  type TaskShareSubtreePayload,
} from "@/fetchers/share/share-task-api";
import {
  getShareRequestErrorKind,
  ShareRequestError,
} from "@/fetchers/share/share-request-error";

// SPEC-2026-11-10 T3: guest task subtree route — /share/task/:token/task/:taskId
// opens the root OR any child inside the same capability. Only subtree
// content renders; the parent breadcrumb links back inside the tree and
// out-of-tree ids fail closed with the generic 404 shape.

export const Route = createFileRoute("/share/task/$token/task/$taskId")({
  component: ShareTaskSubtreeRoute,
});

function ShareTaskSubtreeRoute() {
  const { token, taskId } = Route.useParams();
  const [olderComments, setOlderComments] = useState<ShareTaskComment[]>([]);
  const [nextOlderCursor, setNextOlderCursor] = useState<string | null | undefined>(undefined);
  const [olderScanTruncated, setOlderScanTruncated] = useState(false);
  const [olderPageLoaded, setOlderPageLoaded] = useState(false);
  const [loadingOlderComments, setLoadingOlderComments] = useState(false);
  const [olderCommentsFailed, setOlderCommentsFailed] = useState(false);
  const share = useQuery({
    queryKey: ["share-task", token, "task", taskId],
    queryFn: () => getTaskShareSubtree(token, taskId),
    retry: (failureCount, error) =>
      !(error instanceof ShareRequestError && error.kind !== "error") &&
      failureCount < 2,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const dataUpdatedAtRef = useRef(share.dataUpdatedAt);
  dataUpdatedAtRef.current = share.dataUpdatedAt;
  useEffect(() => {
    setOlderComments([]);
    setNextOlderCursor(undefined);
    setOlderScanTruncated(false);
    setOlderPageLoaded(false);
    setOlderCommentsFailed(false);
  }, [share.dataUpdatedAt]);

  const cursorToLoad = nextOlderCursor === undefined
    ? (share.data?.commentsPage.nextCursor ?? null)
    : nextOlderCursor;
  const loadOlderComments = async () => {
    const current = share.data;
    if (!cursorToLoad || !current || loadingOlderComments) return;
    setLoadingOlderComments(true);
    setOlderCommentsFailed(false);
    const requestDataUpdatedAt = dataUpdatedAtRef.current;
    try {
      const page = await getTaskShareSubtree(token, taskId, cursorToLoad);
      if (dataUpdatedAtRef.current !== requestDataUpdatedAt) return;
      setOlderComments((previous) => {
        const knownIds = new Set([
          ...current.commentsPage.items.map((comment) => comment.id),
          ...previous.map((comment) => comment.id),
        ]);
        return [
          ...previous,
          ...page.commentsPage.items.filter((comment) => !knownIds.has(comment.id)),
        ];
      });
      setNextOlderCursor(page.commentsPage.nextCursor);
      setOlderScanTruncated(page.commentsPage.scanTruncated ?? false);
      setOlderPageLoaded(true);
    } catch {
      setOlderCommentsFailed(true);
    } finally {
      setLoadingOlderComments(false);
    }
  };

  // R3: background refetches must not flash the route into a loading screen;
  // only show it before any data exists.
  if (share.isPending) {
    return <ShareLinkState kind="loading" />;
  }
  if (share.isError) {
    return (
      <ShareLinkState
        kind={getShareRequestErrorKind(share.error)}
        onRetry={() => void share.refetch()}
      />
    );
  }
  if (!share.data) {
    return <ShareLinkState kind="invalid" />;
  }

  const payload: TaskShareSubtreePayload = share.data;
  const comments = [
    ...payload.commentsPage.items,
    ...olderComments,
  ];
  const commentsScanTruncated = olderPageLoaded
    ? olderScanTruncated
    : (payload.commentsPage.scanTruncated ?? false);
  setShareCapabilityProjectId(payload.scopeProjectId);

  return (
    <ShareCapabilityProvider
      token={token}
      projectId={payload.scopeProjectId}
      resourceType="task"
      permission={payload.permission}
      rootTaskId={payload.rootTaskId}
    >
      <div className="h-svh overflow-y-auto">
        <meta name="robots" content="noindex, nofollow" />
        <meta name="referrer" content="no-referrer" />
        <TaskShareReader
          token={token}
          projectId={payload.scopeProjectId}
          rootTaskId={payload.rootTaskId}
          permission={payload.permission}
          card={payload.task}
          subtasks={payload.subtasks}
          subtaskRelations={payload.subtaskRelations ?? []}
          comments={comments}
          commentsScanTruncated={commentsScanTruncated}
          commentsHasMore={Boolean(cursorToLoad)}
          loadingOlderComments={loadingOlderComments}
          onLoadOlderComments={() => void loadOlderComments()}
          olderCommentsFailed={olderCommentsFailed}
          parent={payload.parent}
          statusOptions={payload.statusOptions ?? []}
          onRefresh={() => void share.refetch()}
        />
      </div>
    </ShareCapabilityProvider>
  );
}
