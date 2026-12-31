import type { PreviewSessionSnapshot } from "@t3tools/contracts";

export const HIDDEN_PREVIEW_HIBERNATE_MS = 30 * 60_000;

export interface PreviewHibernationSignals {
  readonly active: boolean;
  readonly pictureInPicture: boolean;
  readonly backgroundActivity: boolean;
  readonly recordingActive: boolean;
  readonly audible: boolean;
  readonly hasRemoteViewer: boolean;
  readonly agentControlled: boolean;
  readonly threadActive: boolean;
  readonly devToolsOpen: boolean;
}

export function canHibernatePreviewWebview(signals: PreviewHibernationSignals): boolean {
  return !(
    signals.active ||
    signals.pictureInPicture ||
    signals.backgroundActivity ||
    signals.recordingActive ||
    signals.audible ||
    signals.hasRemoteViewer ||
    signals.agentControlled ||
    signals.threadActive ||
    signals.devToolsOpen
  );
}

function navStatusUrl(
  status: PreviewSessionSnapshot["navStatus"] | null | undefined,
): string | null {
  return status && status._tag !== "Idle" ? status.url : null;
}

export function resolvePreviewHibernationUrl(input: {
  readonly overlayNavStatus?: PreviewSessionSnapshot["navStatus"] | null | undefined;
  readonly snapshotNavStatus?: PreviewSessionSnapshot["navStatus"] | null | undefined;
  readonly webviewSrc?: string | null | undefined;
  readonly fallbackUrl: string;
}): string {
  return (
    navStatusUrl(input.overlayNavStatus) ??
    navStatusUrl(input.snapshotNavStatus) ??
    (input.webviewSrc ? input.webviewSrc : null) ??
    input.fallbackUrl
  );
}
