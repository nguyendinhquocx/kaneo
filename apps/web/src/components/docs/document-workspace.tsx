import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  FileText,
  Trash2,
} from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import AgentActorIdentity from "@/components/activity/agent-actor-identity";
import CommentEditor from "@/components/activity/comment-editor";
import { MarkdownRenderer } from "@/components/public-project/markdown-renderer";
import { getShareCapability } from "@/components/share/share-capability";
import ShareDialog from "@/components/share/share-dialog";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toDocumentAgentActorView } from "@/fetchers/document/document-api";
import {
  useArchiveDocument,
  useCreateDocumentComment,
  useDeleteDocument,
  useDeleteDocumentComment,
  useGetDocument,
  useGetDocumentComments,
  useUpdateDocument,
} from "@/hooks/queries/document/use-documents";
import { useWorkspacePermission } from "@/hooks/use-workspace-permission";
import { cn } from "@/lib/cn";
import { toast } from "@/lib/toast";

type SaveState = "saved" | "saving" | "error" | "conflict";

type DocumentWorkspaceProps = {
  documentId: string;
  onBack: () => void;
};

type PendingCommentSnapshot = { content: string; clientActionKey: string };

function newClientActionKey(): string {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

function DocumentComments({ documentId }: { documentId: string }) {
  const { t } = useTranslation("documents");
  const {
    data: comments = [],
    isLoading,
    isError,
    refetch,
  } = useGetDocumentComments(documentId);
  const createComment = useCreateDocumentComment();
  const deleteComment = useDeleteDocumentComment();
  const [draft, setDraft] = useState("");
  const [uploadPending, setUploadPending] = useState(false);
  // SPEC-2026-12-06 T4: submit freezes the composer on an immutable
  // text+key snapshot. Definitive failures and uncertain outcomes
  // (timeout/network/5xx) both retain the exact snapshot; retry reuses
  // the same clientActionKey so a server-committed-but-lost response can
  // never duplicate the comment or reclaim its attachments.
  const [inFlight, setInFlight] = useState<PendingCommentSnapshot | null>(null);
  const [retrySnapshot, setRetrySnapshot] =
    useState<PendingCommentSnapshot | null>(null);
  const [uncertain, setUncertain] = useState(false);
  const submitting = inFlight !== null || createComment.isPending;

  const handleDraftChange = (next: string) => {
    // C4: while uncertain, the draft is frozen with its key — editing here
    // would mint a new submission and could duplicate a comment the server
    // already committed (or lose the attachment claim to it). A definitive
    // failure (4xx) may be edited freely; that clears the retry snapshot.
    if (uncertain) return;
    setDraft(next);
    if (retrySnapshot && next !== retrySnapshot.content) {
      setRetrySnapshot(null);
    }
  };

  const handleSubmit = async () => {
    if (submitting || uploadPending || !draft.trim()) return;
    const snapshot: PendingCommentSnapshot =
      retrySnapshot && retrySnapshot.content === draft
        ? retrySnapshot
        : { content: draft, clientActionKey: newClientActionKey() };
    setInFlight(snapshot);
    setUncertain(false);
    try {
      await createComment.mutateAsync({
        documentId,
        content: snapshot.content,
        clientActionKey: snapshot.clientActionKey,
      });
      setDraft("");
      setRetrySnapshot(null);
      setUncertain(false);
    } catch (error) {
      setRetrySnapshot(snapshot);
      const status = (error as { status?: number }).status;
      if (status === undefined || status >= 500) {
        setUncertain(true);
      } else {
        toast.error(t("comments.error"));
      }
    } finally {
      setInFlight(null);
    }
  };

  return (
    // mt-auto pushes comments to the bottom edge for short documents while
    // long documents simply flow and the page scrolls.
    <section className="mx-auto mt-auto w-full max-w-3xl space-y-3 px-4 pb-16">
      <h2 className="text-sm font-semibold text-foreground">
        {t("comments.title")}{" "}
        <span className="font-normal text-muted-foreground">
          ({comments.length})
        </span>
      </h2>

      {isLoading ? (
        <div className="h-16 animate-pulse rounded-lg bg-muted" />
      ) : isError ? (
        <div className="flex flex-wrap items-center gap-2">
          <p className="text-xs text-muted-foreground">
            {t("comments.loadError")}
          </p>
          <Button size="xs" variant="outline" onClick={() => void refetch()}>
            {t("comments.retry")}
          </Button>
        </div>
      ) : (
        <div className="space-y-2">
          {comments.map((comment) => {
            const commentActorView = toDocumentAgentActorView(
              comment.agentActor,
            );
            return (
              <div
                key={comment.id}
                className="group rounded-lg border border-border/80 bg-card p-3"
              >
                <div className="mb-1 flex min-w-0 flex-wrap items-center gap-2">
                  {commentActorView ? (
                    <AgentActorIdentity actor={commentActorView} />
                  ) : (
                    <span className="max-w-full break-words text-xs font-medium text-foreground">
                      {comment.userName}
                    </span>
                  )}
                  <span className="text-[11px] text-muted-foreground">
                    {new Date(comment.createdAt).toLocaleString(undefined, {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                  </span>
                  <div className="flex-1" />
                  <Button
                    variant="ghost"
                    size="xs"
                    className="text-muted-foreground"
                    onClick={() => deleteComment.mutate(comment.id)}
                  >
                    {t("comments.delete")}
                  </Button>
                </div>
                <MarkdownRenderer content={comment.content} />
              </div>
            );
          })}
          {comments.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              {t("comments.empty")}
            </p>
          ) : null}
        </div>
      )}

      <div
        className="rounded-xl border border-border/80 bg-card/70 transition-colors focus-within:border-ring/60 focus-within:shadow-[0_0_0_2px_color-mix(in_srgb,var(--ring)_20%,transparent)]"
        aria-busy={submitting || undefined}
      >
        <CommentEditor
          value={draft}
          onChange={handleDraftChange}
          placeholder={t("comments.placeholder")}
          onSubmitShortcut={handleSubmit}
          onUploadPendingChange={setUploadPending}
          disabled={submitting || uncertain}
          uploadOwner={{ ownerType: "document_comment", ownerId: documentId }}
          className="[&_.kaneo-comment-editor-content_.ProseMirror]:min-h-[3rem] [&_.kaneo-comment-editor-content_.ProseMirror]:max-h-none [&_.kaneo-comment-editor-content_.ProseMirror]:overflow-visible [&_.kaneo-comment-editor-content_.ProseMirror]:px-3 [&_.kaneo-comment-editor-content_.ProseMirror]:pt-3 [&_.kaneo-comment-editor-content_.ProseMirror]:pb-2"
        />
        {uncertain ? (
          <p role="status" className="px-3 pb-2 text-xs text-warning-foreground">
            {t("comments.uncertain")}
          </p>
        ) : null}
        {uploadPending ? (
          <p role="status" className="px-3 pb-2 text-xs text-muted-foreground">
            {t("comments.pendingUpload")}
          </p>
        ) : null}
        <span role="status" aria-live="polite" className="sr-only">
          {submitting ? t("comments.submitting") : ""}
        </span>
        <div className="flex flex-wrap items-center justify-end gap-2 border-border/70 border-t px-2 py-2">
          {uncertain ? (
            <Button
              size="xs"
              variant="outline"
              className="min-h-11 sm:min-h-6"
              disabled={submitting || uploadPending}
              onClick={handleSubmit}
            >
              {t("comments.retrySubmit")}
            </Button>
          ) : null}
          <Button
            size="xs"
            className="min-h-11 sm:min-h-6"
            aria-busy={submitting}
            disabled={!draft.trim() || submitting || uploadPending}
            onClick={handleSubmit}
          >
            {submitting ? t("comments.submitting") : t("comments.submit")}
          </Button>
        </div>
      </div>
    </section>
  );
}

export default function DocumentWorkspace({
  documentId,
  onBack,
}: DocumentWorkspaceProps) {
  const { t } = useTranslation("documents");
  const { data: document, isLoading, refetch } = useGetDocument(documentId);
  const updateDocument = useUpdateDocument();
  const archiveDocument = useArchiveDocument();
  const { canWriteDocuments, canDeleteDocuments } = useWorkspacePermission();
  const canWrite = canWriteDocuments();
  const canDelete = canDeleteDocuments();
  const deleteDocument = useDeleteDocument();
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);

  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const [revision, setRevision] = useState(0);
  const [saveState, setSaveState] = useState<SaveState>("saved");

  const loadedDocId = useRef<string | null>(null);
  const dirtyRef = useRef(false);
  const saveInFlightRef = useRef(false);
  const pendingSaveRef = useRef<{ title: string; content: string } | null>(
    null,
  );
  const titleRef = useRef("");
  const contentRef = useRef("");

  useEffect(() => {
    if (!document) return;
    // UAT fix: navigating away and back served a stale cached copy (empty
    // content) and the id-only guard never re-initialized from the fresh
    // fetch. Re-init on a new id, or on fresh server data while not dirty —
    // a local unsaved draft always wins.
    const isNewDocument = loadedDocId.current !== document.id;
    // Reviewer P2: react-query invalidation refetches AFTER the save resolves,
    // so a stale cached copy (revision < local) must never overwrite state.
    // Only a strictly newer server revision re-initializes a clean editor.
    const hasFreshServerData =
      !dirtyRef.current &&
      saveState !== "conflict" &&
      document.revision > revision;
    if (isNewDocument || hasFreshServerData) {
      loadedDocId.current = document.id;
      titleRef.current = document.title;
      contentRef.current = document.content;
      setTitle(document.title);
      setContent(document.content);
      setRevision(document.revision);
      setSaveState("saved");
      dirtyRef.current = false;
    }
  }, [document, revision, saveState]);

  const save = useCallback(
    async (nextTitle: string, nextContent: string) => {
      if (!document) return;
      if (saveInFlightRef.current) {
        pendingSaveRef.current = { title: nextTitle, content: nextContent };
        return;
      }

      saveInFlightRef.current = true;
      let snapshot = { title: nextTitle, content: nextContent };
      let expectedRevision = revision;
      setSaveState("saving");
      try {
        while (true) {
          const result = await updateDocument.mutateAsync({
            id: document.id,
            title: snapshot.title,
            content: snapshot.content,
            revision: expectedRevision,
          });
          if ("conflict" in result) {
            setSaveState("conflict");
            pendingSaveRef.current = null;
            return;
          }

          expectedRevision = result.revision;
          setRevision(result.revision);
          const draftMatchesSavedSnapshot =
            titleRef.current === snapshot.title &&
            contentRef.current === snapshot.content;
          if (draftMatchesSavedSnapshot) {
            dirtyRef.current = false;
            setSaveState("saved");
            pendingSaveRef.current = null;
            return;
          }

          dirtyRef.current = true;
          setSaveState("saving");
          const pending = pendingSaveRef.current;
          if (!pending) return;
          snapshot = pending;
          pendingSaveRef.current = null;
        }
      } catch {
        // P1-1 fix: network/server failures surface as a visible error state
        // instead of an unhandled rejection stuck on "saving".
        setSaveState("error");
      } finally {
        saveInFlightRef.current = false;
      }
    },
    [document, revision, updateDocument],
  );

  // Debounced autosave while typing.
  useEffect(() => {
    if (!document || !dirtyRef.current) return;
    if (saveState === "conflict" || saveState === "error") return;
    const timer = window.setTimeout(() => {
      if (!document || !dirtyRef.current) return;
      void save(title, content);
    }, 1200);
    return () => window.clearTimeout(timer);
  }, [title, content, document, save, saveState]);

  const handleContentChange = useCallback(
    (next: string) => {
      contentRef.current = next;
      if (saveInFlightRef.current) {
        pendingSaveRef.current = { title: titleRef.current, content: next };
      }
      setContent(next);
      dirtyRef.current = true;
      if (saveState !== "conflict") {
        setSaveState("saving");
      }
    },
    [saveState],
  );

  const handleTitleChange = (next: string) => {
    titleRef.current = next;
    if (saveInFlightRef.current) {
      pendingSaveRef.current = { title: next, content: contentRef.current };
    }
    setTitle(next);
    dirtyRef.current = true;
    if (saveState !== "conflict") {
      setSaveState("saving");
    }
  };

  const handleReloadServerVersion = useCallback(async () => {
    if (!document) return;
    // P1-2 fix: the cache holds our stale copy (conflict skips invalidation
    // and refetchOnMount is off), so reset must come from a fresh fetch.
    const result = await refetch();
    if (!result.isSuccess || !result.data) {
      toast.error(t("errors.loadFailed"));
      return;
    }
    titleRef.current = result.data.title;
    contentRef.current = result.data.content;
    setTitle(result.data.title);
    setContent(result.data.content);
    setRevision(result.data.revision);
    setSaveState("saved");
    dirtyRef.current = false;
  }, [document, refetch, t]);

  const flushDraft = useCallback(() => {
    if (dirtyRef.current) {
      void save(titleRef.current, contentRef.current);
    }
  }, [save]);

  const handleBack = async () => {
    if (dirtyRef.current) {
      await save(titleRef.current, contentRef.current);
      if (dirtyRef.current) return;
    }
    onBack();
  };

  const handleCopyDraft = async () => {
    // Copy the CURRENT draft from refs (title + latest content), never a
    // snapshot frozen at conflict time: the user may keep editing after
    // the conflict, and those edits must not be lost on reload.
    try {
      await navigator.clipboard.writeText(
        `${titleRef.current}\n\n${contentRef.current}`,
      );
      toast.success(t("conflict.copied"));
    } catch {
      toast.error(t("conflict.copyFailed"));
    }
  };

  const createdByActorView = toDocumentAgentActorView(
    document?.createdByAgentActor,
  );
  const lastEditedByActorView = toDocumentAgentActorView(
    document?.lastEditedByAgentActor,
  );

  // Deleted remotely while open (Terra gate-12): the query data is gone
  // (cache removed on DOCUMENT_DELETED) but the local draft in refs/
  // state must stay reachable for copy-out instead of a blank skeleton.
  if (!isLoading && !document && loadedDocId.current === documentId) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex flex-wrap items-center gap-2 border-b border-destructive/40 bg-destructive/10 px-4 py-2">
          <FileText className="size-4 text-warning-foreground" />
          <p className="text-xs text-foreground">{t("deletedMessage")}</p>
          <div className="flex-1" />
          <Button size="xs" variant="secondary" onClick={() => void handleCopyDraft()}>
            {t("conflict.copyDraft")}
          </Button>
          <Button size="xs" variant="secondary" onClick={onBack}>
            {t("backToDocs")}
          </Button>
        </div>
        <div className="scrollbar-none min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-3xl flex-col px-4 py-4">
            <Input
              value={title}
              onChange={(event) => handleTitleChange(event.target.value)}
              placeholder={t("titlePlaceholder")}
              aria-label={t("titlePlaceholder")}
              className="border-none bg-transparent px-0 text-xl font-semibold shadow-none focus-visible:ring-0 [&_[data-slot=input]]:truncate"
            />
            <CommentEditor
              value={content}
              onChange={handleContentChange}
              placeholder={t("contentPlaceholder")}
              contentClassName="kaneo-comment-editor-fill"
            />
          </div>
        </div>
      </div>
    );
  }

  if (isLoading || !document) {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-3 px-4 py-6">
        <div className="h-8 w-1/2 animate-pulse rounded bg-muted" />
        <div className="h-64 animate-pulse rounded-lg bg-muted" />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex items-center gap-2 border-b border-border/80 px-4 py-2">
        <Button
          variant="ghost"
          size="sm"
          className="h-11 min-h-11 gap-1.5 text-xs sm:h-7 sm:min-h-0"
          disabled={updateDocument.isPending}
          onClick={() => void handleBack()}
        >
          <ArrowLeft className="size-3.5" />
          {t("backToDocs")}
        </Button>
        <div className="flex-1" />
        <span
          aria-live="polite"
          className={cn(
            "shrink-0 whitespace-nowrap text-[11px]",
            saveState === "saved" && "text-muted-foreground",
            saveState === "saving" && "text-muted-foreground",
            saveState === "error" && "text-destructive",
            saveState === "conflict" && "text-warning-foreground",
          )}
        >
          {saveState === "saving" && t("saveState.saving")}
          {saveState === "saved" && t("saveState.saved")}
          {saveState === "error" && t("saveState.error")}
          {saveState === "conflict" && t("saveState.conflict")}
        </span>
        {canWrite ? (
          <Button
            variant="ghost"
            size="sm"
            className="h-11 min-h-11 gap-1.5 text-xs sm:h-7 sm:min-h-0"
            disabled={archiveDocument.isPending || updateDocument.isPending}
            onClick={async () => {
              if (dirtyRef.current) {
                await save(titleRef.current, contentRef.current);
                if (dirtyRef.current) return;
              }
              await archiveDocument.mutateAsync({
                id: document.id,
                archived: document.archivedAt === null,
                projectId: document.projectId,
              });
              onBack();
            }}
          >
            {document.archivedAt === null ? (
              <>
                <Archive className="size-3.5" />
                {t("archive")}
              </>
            ) : (
              <>
                <ArchiveRestore className="size-3.5" />
                {t("unarchive")}
              </>
            )}
          </Button>
        ) : null}
        {canDelete ? (
          <Button
            variant="ghost"
            size="sm"
            className="h-11 min-h-11 gap-1.5 text-xs text-muted-foreground hover:text-destructive sm:h-7 sm:min-h-0"
            disabled={deleteDocument.isPending}
            onClick={() => setDeleteDialogOpen(true)}
          >
            <Trash2 className="size-3.5" />
            {t("deleteButton")}
          </Button>
        ) : null}
        {getShareCapability() ? null : (
          <ShareDialog
            resourceType="document"
            resourceId={document.id}
            canShare={canWrite}
          />
        )}
      </div>

      {saveState === "conflict" ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-warning/40 bg-warning/10 px-4 py-2">
          <FileText className="size-4 text-warning-foreground" />
          <p className="text-xs text-foreground">{t("conflict.message")}</p>
          <div className="flex-1" />
          <Button size="xs" variant="secondary" onClick={handleCopyDraft}>
            {t("conflict.copyDraft")}
          </Button>
          <Button
            size="xs"
            variant="secondary"
            onClick={() => void handleReloadServerVersion()}
          >
            {t("conflict.reload")}
          </Button>
        </div>
      ) : null}

      <div className="scrollbar-none flex min-h-0 flex-1 flex-col overflow-y-auto">
        {/* UAT: comments sit at the lower edge for short content and follow
        below the content once it grows. R3-T1: the editor wrapper is natural
        flow (no flex clamping) — content defines its own height, so it can
        never paint over the comments section. */}
        <div className="mx-auto flex w-full max-w-3xl flex-col px-4 py-4">
          <Input
            value={title}
            onChange={(event) => handleTitleChange(event.target.value)}
            onBlur={flushDraft}
            disabled={!canWrite}
            placeholder={t("titlePlaceholder")}
            aria-label={t("titlePlaceholder")}
            title={title}
            className="border-none bg-transparent px-0 text-xl font-semibold shadow-none focus-visible:ring-0 [&_[data-slot=input]]:truncate"
          />
          {/* SPEC-2026-12-06 T4: agent attribution (authenticated surface
              only; share readers never reach this workspace). */}
          {!getShareCapability() &&
          (createdByActorView || lastEditedByActorView) ? (
            <div className="mb-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
              {createdByActorView ? (
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="italic">{t("agentCreated")}</span>
                  <AgentActorIdentity actor={createdByActorView} compact />
                </span>
              ) : null}
              {createdByActorView && lastEditedByActorView ? (
                <span aria-hidden="true">·</span>
              ) : null}
              {lastEditedByActorView ? (
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="italic">{t("agentEdited")}</span>
                  <AgentActorIdentity actor={lastEditedByActorView} compact />
                </span>
              ) : null}
            </div>
          ) : null}
          <div
            className={cn(
              "flex flex-col",
              !canWrite && "pointer-events-none opacity-80",
            )}
            onBlurCapture={(event) => {
              const nextTarget = event.relatedTarget;
              if (
                nextTarget instanceof Node &&
                event.currentTarget.contains(nextTarget)
              ) {
                return;
              }
              flushDraft();
            }}
          >
            <CommentEditor
              value={content}
              onChange={handleContentChange}
              placeholder={t("contentPlaceholder")}
              contentClassName="kaneo-comment-editor-fill"
              uploadOwner={{ ownerType: "document", ownerId: document.id }}
            />
          </div>
        </div>

        {getShareCapability() ? null : (
          <DocumentComments documentId={document.id} />
        )}
      </div>

      <AlertDialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("delete.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("delete.description", { name: document.title })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose>
              <Button variant="outline" size="sm">
                {t("delete.cancel")}
              </Button>
            </AlertDialogClose>
            <AlertDialogClose
              onClick={() => {
                deleteDocument.mutate(document.id, {
                  onSuccess: () => {
                    toast.success(t("delete.success"));
                    onBack();
                  },
                  onError: () => toast.error(t("delete.error")),
                });
              }}
            >
              <Button
                variant="destructive"
                size="sm"
                disabled={deleteDocument.isPending}
              >
                {t("delete.action")}
              </Button>
            </AlertDialogClose>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
