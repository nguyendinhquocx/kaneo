import { useQueryClient } from "@tanstack/react-query";
import { ArrowUp, Eye, EyeOff, Paperclip } from "lucide-react";
import { getShareCapability } from "@/components/share/share-capability";
import { useCallback, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import CommentEditor from "@/components/activity/comment-editor";
import { Button } from "@/components/ui/button";
import { KbdSequence } from "@/components/ui/kbd";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import useCreateComment from "@/hooks/mutations/comment/use-create-comment";
import useGetTask from "@/hooks/queries/task/use-get-task";
import { getModifierKeyText } from "@/hooks/use-keyboard-shortcuts";
import { cn } from "@/lib/cn";
import { toast } from "@/lib/toast";

type CommentInputProps = {
  taskId: string;
};

export default function CommentInput({ taskId }: CommentInputProps) {
  const { t } = useTranslation();
  const [content, setContent] = useState("");
  const [agentHidden, setAgentHidden] = useState(false);
  const [hasUncertainCreate, setHasUncertainCreate] = useState(false);
  const actionKey = useRef<string | null>(null);
  const [attachAction, setAttachAction] = useState<(() => void) | null>(null);
  const { mutateAsync: createComment, isPending } = useCreateComment();
  const { data: task } = useGetTask(taskId);
  const parentEffectivelyHidden = task?.effectiveAgentHidden === true;
  const queryClient = useQueryClient();

  const handleSubmit = useCallback(async () => {
    if (!content.trim()) {
      toast.error(t("activity:comment.cannotBeEmpty"));
      return;
    }

    try {
      actionKey.current ??=
        typeof crypto !== "undefined" && "randomUUID" in crypto
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
      await createComment({
        taskId,
        comment: content,
        agentHidden: parentEffectivelyHidden || agentHidden,
        clientActionKey: actionKey.current,
      });

      setContent("");
      setAgentHidden(parentEffectivelyHidden);
      setHasUncertainCreate(false);
      actionKey.current = null;
      await queryClient.invalidateQueries({ queryKey: ["activities", taskId] });

      toast.success(t("activity:comment.added"));
    } catch (error) {
      console.error("Failed to create comment:", error);
      const status =
        typeof error === "object" && error !== null && "status" in error
          ? Number((error as { status?: unknown }).status)
          : undefined;
      // Unknown transport/5xx outcome locks the exact draft + key. Retry is
      // an idempotent receipt reconciliation; it must not mint a new key.
      const uncertain = status === undefined || status >= 500;
      setHasUncertainCreate(uncertain);
      if (uncertain) return;
      toast.error(t("activity:comment.failedToAdd"));
    }
  }, [
    agentHidden,
    content,
    createComment,
    parentEffectivelyHidden,
    queryClient,
    t,
    taskId,
  ]);

  const handleAttachActionChange = useCallback(
    (nextAttachAction: (() => void) | null) => {
      setAttachAction(() => nextAttachAction);
    },
    [],
  );

  return (
    <div className="w-full">
      <div className="rounded-xl border border-border/80 bg-card/70 transition-colors focus-within:border-ring/60 focus-within:shadow-[0_0_0_2px_color-mix(in_srgb,var(--ring)_20%,transparent)]">
        <CommentEditor
          value={content}
          onChange={(nextContent) => {
            setContent(nextContent);
            if (!hasUncertainCreate) actionKey.current = null;
          }}
          disabled={isPending || hasUncertainCreate}
          placeholder={t("activity:comment.leavePlaceholder")}
          taskId={taskId}
          uploadSurface="comment"
          showQuickAttachButton={false}
          onAttachActionChange={handleAttachActionChange}
          className="[&_.kaneo-comment-editor-content_.ProseMirror]:min-h-[3rem] [&_.kaneo-comment-editor-content_.ProseMirror]:max-h-none [&_.kaneo-comment-editor-content_.ProseMirror]:overflow-visible [&_.kaneo-comment-editor-content_.ProseMirror]:px-3 [&_.kaneo-comment-editor-content_.ProseMirror]:pt-3 [&_.kaneo-comment-editor-content_.ProseMirror]:pb-2"
          onSubmitShortcut={handleSubmit}
        />
        {hasUncertainCreate ? (
          <p
            role="status"
            className="px-3 pb-2 text-xs text-muted-foreground"
          >
            {t("tasks:subtasks.uncertainCreate")}
          </p>
        ) : null}
        <div className="flex flex-wrap items-center justify-end gap-1 border-border/70 border-t px-2 py-2">
          {!getShareCapability() ? (
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label={
                      parentEffectivelyHidden
                        ? t("tasks:subtasks.hiddenByParent")
                        : t("tasks:subtasks.hideFromAgent")
                    }
                    aria-pressed={parentEffectivelyHidden || agentHidden}
                    disabled={
                      isPending || hasUncertainCreate || parentEffectivelyHidden
                    }
                    onClick={() => {
                      setAgentHidden((value) => !value);
                      actionKey.current = null;
                    }}
                    className={
                      parentEffectivelyHidden || agentHidden
                        ? "text-foreground"
                        : "text-muted-foreground"
                    }
                  >
                    {parentEffectivelyHidden || agentHidden ? (
                      <EyeOff className="size-3.5" aria-hidden="true" />
                    ) : (
                      <Eye className="size-3.5" aria-hidden="true" />
                    )}
                  </Button>
                </TooltipTrigger>
                <TooltipContent>
                  {parentEffectivelyHidden
                    ? t("tasks:subtasks.hiddenByParent")
                    : t("tasks:subtasks.hideFromAgent")}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : null}
          <Button
            size="xs"
            variant="ghost"
            onClick={() => attachAction?.()}
            disabled={!attachAction || isPending || hasUncertainCreate}
            className="min-h-11 text-muted-foreground sm:min-h-8"
            aria-label={t("activity:comment.attachFile")}
          >
            <Paperclip className="size-3.5" />
          </Button>
          <TooltipProvider>
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="xs"
                  variant="default"
                  onClick={handleSubmit}
                  disabled={isPending || !content.trim()}
                  aria-label={
                    hasUncertainCreate
                      ? t("tasks:subtasks.retryCreate")
                      : t("activity:comment.submitShortcut")
                  }
                  className={cn(
                    isPending ||
                      (!content.trim() && "opacity-50 cursor-not-allowed"),
                    content.trim().length > 0 &&
                      "bg-primary text-primary-foreground",
                  )}
                >
                  <ArrowUp className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {hasUncertainCreate ? (
                  t("tasks:subtasks.retryCreate")
                ) : (
                  <KbdSequence
                    keys={[getModifierKeyText(), "Enter"]}
                    description={t("activity:comment.submitShortcut")}
                  />
                )}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </div>
    </div>
  );
}
