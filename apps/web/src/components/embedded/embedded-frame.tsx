import { ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";

// If the frame is still loading after this long, surface a hint — browsers
// do not reliably fire iframe error events for DNS/CSP/X-Frame-Options
// failures, so the hint is the dependable recovery path (never a mode switch).
const SLOW_FRAME_HINT_MS = 8000;

type EmbeddedFrameProps = {
  src: string;
  title: string;
  /** URL for the always-available "open in its own tab" recovery action. */
  externalUrl: string;
  /**
   * Optional iframe permissions policy. SPEC-2026-12-04 T3: only callers
   * whose embedded service genuinely needs clipboard access (Sheet, Docs)
   * pass a value here; the frame never gets a sandbox attribute.
   */
  allow?: string;
  /**
   * SPEC-2026-12-04 T3: render the Open + Reload toolbar above the frame at
   * all times (not only on error). Recovery stays one click away even when
   * the frame silently loads a blank page.
   */
  showToolbar?: boolean;
  className?: string;
  testId?: string;
};

/**
 * Embedded service frame with explicit loading, error and recovery states.
 * A failed load never silently retries and never infers the view mode — the
 * configured mode stays authoritative; this only offers recovery actions.
 */
export default function EmbeddedFrame({
  src,
  title,
  externalUrl,
  allow,
  showToolbar = false,
  className,
  testId,
}: EmbeddedFrameProps) {
  const { t } = useTranslation("embedded");
  const [reloadKey, setReloadKey] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [showSlowHint, setShowSlowHint] = useState(false);

  useEffect(() => {
    if (!isLoading) {
      setShowSlowHint(false);
      return;
    }
    const timer = setTimeout(() => setShowSlowHint(true), SLOW_FRAME_HINT_MS);
    return () => clearTimeout(timer);
  }, [isLoading, reloadKey]);

  const handleReload = () => {
    setHasError(false);
    setIsLoading(true);
    setReloadKey((key) => key + 1);
  };

  if (hasError) {
    return (
      <div
        role="status"
        className="flex h-full w-full flex-col items-center justify-center gap-3 px-4 py-10 text-center"
      >
        <p className="text-sm font-medium text-foreground">{t("frameError")}</p>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            className="pointer-coarse:min-h-11"
            onClick={handleReload}
          >
            <RefreshCw className="size-4" />
            {t("retry")}
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="pointer-coarse:min-h-11"
            render={
              <a href={externalUrl} target="_blank" rel="noopener noreferrer" />
            }
          >
            <ExternalLink className="size-4" />
            {showToolbar ? t("openExternallyForLogin") : t("openExternally")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className={cn("flex h-full w-full flex-col", className)}>
      {showToolbar && (
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-2 gap-y-1 border-b border-border/60 bg-background px-2 py-1">
          <span className="min-w-0 flex-1 basis-full text-[11px] leading-tight text-muted-foreground sm:basis-auto">
            {t("frameAuthHint")}
          </span>
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="ghost"
              size="xs"
              className="gap-1.5 px-2 pointer-coarse:min-h-11"
              onClick={handleReload}
            >
              <RefreshCw className="size-3.5" />
              {t("reload")}
            </Button>
            <Button
              variant="ghost"
              size="xs"
              className="gap-1.5 px-2 pointer-coarse:min-h-11"
              render={
                <a
                  href={externalUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                />
              }
            >
              <ExternalLink className="size-3.5" />
              {t("openExternally")}
            </Button>
          </div>
        </div>
      )}
      <div className="relative min-h-0 flex-1">
        {isLoading && (
          <div
            role="status"
            className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background px-4 text-center"
          >
            <span className="text-sm text-muted-foreground">
              {t("loading")}
            </span>
            {showSlowHint && (
              <span className="max-w-md text-xs text-muted-foreground">
                {t("frameSlowHint")}
              </span>
            )}
          </div>
        )}
        <iframe
          key={reloadKey}
          src={src}
          title={title}
          allow={allow}
          data-testid={testId}
          onLoad={() => setIsLoading(false)}
          onError={() => {
            setIsLoading(false);
            setHasError(true);
          }}
          className="h-full w-full border-0 bg-background"
        />
      </div>
    </div>
  );
}
