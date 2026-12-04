import { ExternalLink, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import {
  clearEmbeddedViewUrl,
  getEmbeddedViewUrl,
  httpUrlOrigin,
  isStrictNotFoundUrl,
  normalizeEmbeddedViewUrl,
  setEmbeddedViewUrl,
} from "@/store/embedded-view-preferences";

// If the frame is still loading after this long, surface a hint — browsers
// do not reliably fire iframe error events for DNS/CSP/X-Frame-Options
// failures, so the hint is the dependable recovery path (never a mode switch).
const SLOW_FRAME_HINT_MS = 8000;

// SPEC-2026-12-04 Revision 1 T-r3: postMessage handshake with the embedded
// Sheet/Docs apps so they can tell the shell which document is open. The
// channel is namespaced; every message is validated against the frame's own
// window AND origin before it may touch storage.
export const EMBED_CHANNEL = "kaneo-embed";
export type EmbedBeaconMessage =
  | { channel: typeof EMBED_CHANNEL; type: "hello" }
  | { channel: typeof EMBED_CHANNEL; type: "route"; url: string }
  | { channel: typeof EMBED_CHANNEL; type: "not-found"; url: string };

// Hello cadence: an immediate post plus retries spread over ~3s so the
// embedded app's JS is up by the time one lands; the burst is re-armed on
// every iframe load event, because the Sheet host performs full page
// navigations inside the frame (list → /d/<id>) and each new document needs
// its own handshake.
const HELLO_RETRY_INTERVAL_MS = 700;
const HELLO_RETRY_COUNT = 4;

export type EmbeddedFramePersistence = {
  userId: string;
  workspaceId: string;
  view: "sheet" | "docs-app";
};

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
  /**
   * SPEC-2026-12-04 Revision 1 T-r3: persist the embedded app's current
   * document URL per user + workspace and restore it on mount. Only the
   * Sheet/Docs views pass this; without it the frame behaves exactly as
   * before (no storage access, no message listeners, no hello posts).
   */
  persistence?: EmbeddedFramePersistence;
  className?: string;
  testId?: string;
};

/**
 * Embedded service frame with explicit loading, error and recovery states.
 * A failed load never silently retries and never infers the view mode — the
 * configured mode stays authoritative; this only offers recovery actions.
 */
export default function EmbeddedFrame(props: EmbeddedFrameProps) {
  // A changed identity must never inherit the previous iframe URL. Key the
  // stateful frame instance by the local restore namespace; React discards
  // the old iframe/listener state before the new user/workspace mounts.
  const identity = props.persistence
    ? JSON.stringify([
        props.src,
        props.persistence.userId,
        props.persistence.workspaceId,
        props.persistence.view,
      ])
    : "no-persistence";
  return <EmbeddedFrameInstance key={identity} {...props} />;
}

function EmbeddedFrameInstance({
  src,
  title,
  externalUrl,
  allow,
  showToolbar = false,
  persistence,
  className,
  testId,
}: EmbeddedFrameProps) {
  const { t } = useTranslation("embedded");
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [showSlowHint, setShowSlowHint] = useState(false);
  // Counts iframe load events while persistence is on. Each full-page
  // navigation inside the frame re-arms the hello burst (see HELLO comment).
  const [loadCount, setLoadCount] = useState(0);

  const persistenceUserId = persistence?.userId;
  const persistenceWorkspaceId = persistence?.workspaceId;
  const persistenceView = persistence?.view;
  // Restore target: the persisted URL wins when it is present and passes the
  // same-origin guard against the configured root; otherwise the root itself.
  const rootOrigin = persistence ? httpUrlOrigin(src) : null;
  const restoredUrl =
    persistence && rootOrigin
      ? getEmbeddedViewUrl(
          persistence.userId,
          persistence.workspaceId,
          persistence.view,
          rootOrigin,
        )
      : null;
  // Pin the frame src for the lifetime of this mount (per reloadKey).
  // Recomputing live from storage would rewrite the src attribute right after
  // every in-frame navigation (the beacon lands, storage updates, React rewrites
  // src) and force a redundant second page load per document switch. Storage
  // stays the source of truth for the NEXT mount instead; not-found is the only
  // runtime path that swaps the pinned src (back to the root).
  const [mountSrc, setMountSrc] = useState(restoredUrl ?? src);
  const resolvedOrigin = httpUrlOrigin(mountSrc);
  // Latest URL the frame actually reported via "route" beacons. Storage is
  // the source of truth for the NEXT mount only (see pinning note above);
  // this state tracks the document ON SCREEN so Reload and Open-in-new-tab
  // target what the user is looking at, not the stale mount URL.
  const [latestFrameUrl, setLatestFrameUrl] = useState<string | null>(null);
  const openExternallyHref =
    persistence && resolvedOrigin ? (latestFrameUrl ?? mountSrc) : externalUrl;

  // Post { hello } into the frame until it answers. Re-armed per load event
  // (reloadKey + loadCount) and per pinned mount src so a restored URL and every
  // subsequent in-frame navigation each get a fresh handshake.
  const helloArmKey = persistenceUserId
    ? `${persistenceUserId}|${persistenceWorkspaceId}|${persistenceView}|${mountSrc}|${reloadKey}|${loadCount}`
    : null;
  useEffect(() => {
    if (!helloArmKey || !resolvedOrigin) return;
    let ticks = 0;
    const postHello = () => {
      const frameWindow = iframeRef.current?.contentWindow;
      if (!frameWindow) return;
      try {
        frameWindow.postMessage(
          {
            channel: EMBED_CHANNEL,
            type: "hello",
          } satisfies EmbedBeaconMessage,
          resolvedOrigin,
        );
      } catch {
        // Frame mid-navigation — the next tick retries.
      }
    };
    postHello();
    const timer = window.setInterval(() => {
      ticks += 1;
      if (ticks > HELLO_RETRY_COUNT) {
        window.clearInterval(timer);
        return;
      }
      postHello();
    }, HELLO_RETRY_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [helloArmKey, resolvedOrigin]);

  // Beacon listener: accept ONLY same-window, same-origin, same-channel
  // messages. "route" persists the frame's current document URL after it
  // parses to the frame's own origin over http(s); "not-found" clears the
  // stored URL and remounts the frame at the configured root. Everything
  // else — other windows, foreign origins, unknown shapes — is ignored.
  useEffect(() => {
    if (
      !persistenceUserId ||
      !persistenceWorkspaceId ||
      !persistenceView ||
      !resolvedOrigin
    ) {
      return;
    }
    const userId = persistenceUserId;
    const workspaceId = persistenceWorkspaceId;
    const view = persistenceView;
    const handleBeacon = (event: MessageEvent) => {
      const frame = iframeRef.current;
      if (!frame || event.source !== frame.contentWindow) return;
      if (event.origin !== resolvedOrigin) return;
      const data = event.data as Partial<EmbedBeaconMessage> | null;
      if (!data || typeof data !== "object") return;
      if (data.channel !== EMBED_CHANNEL) return;
      if (data.type === "route") {
        const rawUrl = typeof data.url === "string" ? data.url : "";
        const url = normalizeEmbeddedViewUrl(rawUrl, view, resolvedOrigin);
        if (url) {
          setEmbeddedViewUrl(userId, workspaceId, view, url);
          setLatestFrameUrl(url);
        }
        return;
      }
      if (data.type === "not-found") {
        // Same origin proof as "route", but stricter (round-8 review): only a
        // canonical file route (Sheet /d/<id>, Docs /document/<id> or room+file)
        // whose identity equals the stored restore URL proves that the saved
        // document was deleted. A root/home not-found, a different file's 404,
        // or any malformed/spoofed shape must not wipe the stored URL.
        const rawUrl = typeof data.url === "string" ? data.url : "";
        const normalized = normalizeEmbeddedViewUrl(
          rawUrl,
          view,
          resolvedOrigin,
        );
        if (!isStrictNotFoundUrl(rawUrl, view, resolvedOrigin)) return;
        if (
          normalized !==
          getEmbeddedViewUrl(userId, workspaceId, view, resolvedOrigin)
        ) {
          return;
        }
        clearEmbeddedViewUrl(userId, workspaceId, view);
        // Back to the root: storage is cleared, the pinned src is reset to the
        // configured root, and the key bump remounts the iframe there.
        setHasError(false);
        setIsLoading(true);
        setLatestFrameUrl(null);
        setMountSrc(src);
        setReloadKey((key) => key + 1);
      }
    };
    window.addEventListener("message", handleBeacon);
    return () => window.removeEventListener("message", handleBeacon);
  }, [
    persistenceUserId,
    persistenceWorkspaceId,
    persistenceView,
    resolvedOrigin,
    src,
  ]);

  // reloadKey intentionally restarts the timer when Reload is clicked while
  // the previous frame attempt is still loading.
  // biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey is a timer reset trigger.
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
    // Reload what is on screen (Revision 1 review B4): adopt the latest
    // reported document URL before remounting, not the stale mount URL.
    if (persistence && latestFrameUrl && latestFrameUrl !== mountSrc) {
      setMountSrc(latestFrameUrl);
    }
    setReloadKey((key) => key + 1);
  };

  const handleFrameLoad = () => {
    setIsLoading(false);
    if (persistence) {
      // A fresh document inside the frame — re-arm the hello handshake.
      setLoadCount((count) => count + 1);
    }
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
              <a
                href={openExternallyHref}
                target="_blank"
                rel="noopener noreferrer"
              />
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
        <div className="flex shrink-0 items-center justify-end gap-1 border-b border-border/60 bg-background px-2 py-1">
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
                href={openExternallyHref}
                target="_blank"
                rel="noopener noreferrer"
              />
            }
          >
            <ExternalLink className="size-3.5" />
            {t("openExternally")}
          </Button>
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
          ref={iframeRef}
          src={mountSrc}
          title={title}
          allow={allow}
          data-testid={testId}
          onLoad={handleFrameLoad}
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
