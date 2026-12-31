import { describe, expect, it } from "vite-plus/test";

import {
  canHibernatePreviewWebview,
  resolvePreviewHibernationUrl,
  type PreviewHibernationSignals,
} from "./previewHibernation";

const IDLE_SIGNALS: PreviewHibernationSignals = {
  active: false,
  pictureInPicture: false,
  backgroundActivity: false,
  recordingActive: false,
  audible: false,
  hasRemoteViewer: false,
  agentControlled: false,
  threadActive: false,
  devToolsOpen: false,
};

const GUARD_SIGNALS: ReadonlyArray<keyof PreviewHibernationSignals> = [
  "active",
  "pictureInPicture",
  "backgroundActivity",
  "recordingActive",
  "audible",
  "hasRemoteViewer",
  "agentControlled",
  "threadActive",
  "devToolsOpen",
];

describe("canHibernatePreviewWebview", () => {
  it("allows hibernation only when every guard signal is false", () => {
    expect(canHibernatePreviewWebview(IDLE_SIGNALS)).toBe(true);
  });

  it("refuses hibernation when any guard signal is true", () => {
    const refused = GUARD_SIGNALS.filter((guard) =>
      canHibernatePreviewWebview({ ...IDLE_SIGNALS, [guard]: true }),
    );
    expect(refused).toEqual([]);
  });
});

describe("resolvePreviewHibernationUrl", () => {
  const overlayNavStatus = {
    _tag: "Success" as const,
    url: "https://overlay.example/page",
    title: "Overlay",
  };
  const snapshotNavStatus = {
    _tag: "Success" as const,
    url: "https://snapshot.example/page",
    title: "Snapshot",
  };

  it("prefers the overlay URL over the snapshot and webview source", () => {
    expect(
      resolvePreviewHibernationUrl({
        overlayNavStatus,
        snapshotNavStatus,
        webviewSrc: "https://webview.example/page",
        fallbackUrl: "https://fallback.example/page",
      }),
    ).toBe("https://overlay.example/page");
  });

  it("falls back to the snapshot when the overlay is Idle", () => {
    expect(
      resolvePreviewHibernationUrl({
        overlayNavStatus: { _tag: "Idle" },
        snapshotNavStatus,
        webviewSrc: "https://webview.example/page",
        fallbackUrl: "https://fallback.example/page",
      }),
    ).toBe("https://snapshot.example/page");
  });

  it("falls back to the webview source when both statuses are Idle or absent", () => {
    expect(
      resolvePreviewHibernationUrl({
        overlayNavStatus: { _tag: "Idle" },
        snapshotNavStatus: null,
        webviewSrc: "https://webview.example/page",
        fallbackUrl: "https://fallback.example/page",
      }),
    ).toBe("https://webview.example/page");
  });

  it("falls back to the fallback URL when no other URL exists", () => {
    expect(
      resolvePreviewHibernationUrl({
        overlayNavStatus: { _tag: "Idle" },
        snapshotNavStatus: { _tag: "Idle" },
        webviewSrc: "",
        fallbackUrl: "about:blank",
      }),
    ).toBe("about:blank");
  });
});
