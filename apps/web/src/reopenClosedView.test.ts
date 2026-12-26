import {
  DEFAULT_CLIENT_SETTINGS,
  type PreviewSessionSnapshot,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import * as previewRuntime from "./browser/previewRuntime";
import { type ClosedViewEntry, useClosedViewStore } from "./closedViewStore";
import { __setClientSettingsForTests } from "./hooks/useSettings";
import { readThreadPreviewState, resetPreviewStateForTests } from "./previewStateStore";
import { planNextReopen, type ReopenOwnerState, reopenClosedView } from "./reopenClosedView";
import {
  selectThreadRightPanelState,
  showPanelOnPage,
  type ThreadRightPanelState,
  useRightPanelStore,
} from "./rightPanelStore";
import { hostRightPanel } from "./rightPanelStore";

const threadRef = {
  environmentId: "local" as ScopedThreadRef["environmentId"],
  threadId: "thread-1" as ScopedThreadRef["threadId"],
};
const snapshot: PreviewSessionSnapshot = {
  threadId: threadRef.threadId,
  tabId: "old-tab",
  navStatus: { _tag: "Success", url: "https://example.com", title: "Example" },
  canGoBack: false,
  canGoForward: false,
  viewport: { _tag: "freeform", width: 1200, height: 800 },
  profileId: "work",
  zoomFactor: 1.5,
  colorScheme: "dark",
  updatedAt: "2026-09-22T12:00:00.000Z",
};

beforeEach(() => {
  __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
  resetPreviewStateForTests();
  useClosedViewStore.setState({ entries: [] });
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
});

describe("reopenClosedView", () => {
  it.each([{ relativePath: "src/app.ts", line: 18, folderTrail: undefined }])(
    "restores the captured file or folder tab at '$relativePath'",
    async ({ relativePath, line, folderTrail }) => {
      const panels = useRightPanelStore.getState();
      if (folderTrail === undefined) panels.openFile(threadRef, relativePath, line ?? undefined);
      else {
        panels.openFile(threadRef, folderTrail);
        panels.navigateFolder(threadRef, `file:${folderTrail}`, relativePath, folderTrail);
      }
      const expected =
        relativePath === ""
          ? { kind: "files", id: "files", folderTrail }
          : {
              kind: "file",
              id: `file:${relativePath}`,
              relativePath,
              revealLine: line,
              revealRequestId: expect.any(Number),
              ...(folderTrail === undefined ? {} : { folderTrail }),
            };
      const before = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        threadRef,
      );
      expect(before.surfaces).toEqual([expected]);
      panels.closeSurface(threadRef, expected.id);
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
      ).toEqual([]);
      const entries = useClosedViewStore.getState().entries;
      expect(entries).toEqual([
        { id: expect.any(String), kind: "panel-tab", threadRef, surface: expected },
      ]);
      const openPreview = vi.fn();
      const reopened = await reopenClosedView(entries[0]!, {
        openPreview,
        workspaceAvailable: true,
      });
      expect(reopened).toBe(true);
      const state = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        threadRef,
      );
      expect(state.isOpen).toBe(true);
      expect(state.activeSurfaceId).toBe(expected.id);
      expect(state.surfaces).toEqual([expected]);
      expect(openPreview).not.toHaveBeenCalled();
    },
  );

  it("leaves going to the reopened view's thread to its caller, also from a workflow run", async () => {
    let shown = 0;
    using _page = {
      [Symbol.dispose]: showPanelOnPage(threadRef, () => (shown += 1)),
    };
    const reopen = (view: Parameters<typeof reopenClosedView>[0]) =>
      reopenClosedView(view, {
        openPreview: vi.fn(async () => AsyncResult.success({ ...snapshot, tabId: "new-tab" })),
        workspaceAvailable: true,
      });
    await reopen({ kind: "panel-tab", threadRef, surface: { id: "diff", kind: "diff" } });
    await reopen({ kind: "browser", threadRef, snapshot });
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
    ).toHaveLength(2);
    expect(shown).toBe(0);
  });

  it.each([
    { hosted: false, folderTrail: "packages/contracts/src" },
    { hosted: false, folderTrail: undefined },
    { hosted: true, folderTrail: "packages/contracts/src" },
    { hosted: true, folderTrail: undefined },
  ])(
    "preserves a hidden root tab with trail $folderTrail (hosted: $hosted)",
    async ({ hosted, folderTrail }) => {
      const panels = useRightPanelStore.getState();
      panels.openFile(threadRef, "apps/web/src");
      panels.navigateFolder(threadRef, "file:apps/web/src", "", "apps/web/src");
      panels.closeSurface(threadRef, "files");
      const entry = useClosedViewStore.getState().entries[0]!;
      const hostRef = hosted
        ? { ...threadRef, threadId: "host" as ScopedThreadRef["threadId"] }
        : threadRef;
      const unhost = hosted ? hostRightPanel(threadRef, hostRef) : undefined;
      try {
        if (folderTrail === undefined) panels.open(threadRef, "files");
        else {
          panels.openFile(threadRef, folderTrail);
          panels.navigateFolder(threadRef, `file:${folderTrail}`, "", folderTrail);
        }
        panels.close(threadRef);
        const before = selectThreadRightPanelState(
          useRightPanelStore.getState().byThreadKey,
          hostRef,
        );
        expect(before.isOpen).toBe(false);
        const plan = planNextReopen([entry], () => ({
          environmentKnown: true,
          catalogReady: true,
          ownerExists: true,
          sideChatExists: true,
          shellLive: true,
          panel: before,
        }));
        expect(plan.restore).toBe(entry);
        const openPreview = vi.fn();
        expect(
          await reopenClosedView(plan.restore!, { openPreview, workspaceAvailable: true }),
        ).toBe(true);
        const after = selectThreadRightPanelState(
          useRightPanelStore.getState().byThreadKey,
          hostRef,
        );
        expect(after.isOpen).toBe(true);
        expect(after.activeSurfaceId).toBe("files");
        expect(after.surfaces).toEqual([
          { kind: "files", id: "files", ...(folderTrail === undefined ? {} : { folderTrail }) },
        ]);
        expect(openPreview).not.toHaveBeenCalled();
      } finally {
        unhost?.();
      }
    },
  );

  it("does not reopen workspace tabs without an available project", async () => {
    const options = {
      openPreview: vi.fn(),
      workspaceAvailable: false,
    };
    for (const surface of [
      { kind: "files", id: "files", folderTrail: "apps/web/src" },
      {
        kind: "file",
        id: "file:src/app.ts",
        relativePath: "src/app.ts",
        revealLine: null,
        revealRequestId: 0,
      },
      {
        kind: "file",
        id: "file:apps",
        relativePath: "apps",
        revealLine: null,
        revealRequestId: 1,
        folderTrail: "apps/web/src",
      },
    ] as const) {
      expect(await reopenClosedView({ kind: "panel-tab", threadRef, surface }, options)).toBe(
        false,
      );
    }
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).surfaces,
    ).toEqual([]);
  });

  it("skips a closed Linear issue without a workspace URL", async () => {
    const stale = {
      id: "stale",
      kind: "panel-tab",
      threadRef,
      surface: {
        kind: "issue",
        id: "issue:project:linear:ENG:ENG-42",
        projectId: "project",
        tracker: "linear",
        scope: "ENG",
        key: "ENG-42",
      },
    } as const;
    const pinned = {
      ...stale,
      id: "pinned",
      surface: { ...stale.surface, url: "https://linear.app/globex/issue/ENG-42" },
    } as const;
    const owner = {
      environmentKnown: true,
      catalogReady: true,
      ownerExists: true,
      sideChatExists: true,
      shellLive: true,
      panel: { isOpen: false, activeSurfaceId: null, surfaces: [] },
    };
    expect(planNextReopen([stale, pinned], () => owner)).toEqual({
      drop: [stale],
      restore: pinned,
    });
    expect(await reopenClosedView(stale, { openPreview: vi.fn(), workspaceAvailable: true })).toBe(
      false,
    );
  });

  it("recreates a server browser tab with its saved URL, viewport, profile, zoom and appearance, then selects its new ID", async () => {
    using _runtime = vi.spyOn(previewRuntime, "previewRuntimeFor").mockReturnValue("server");
    const openPreview = vi.fn(async () => AsyncResult.success({ ...snapshot, tabId: "new-tab" }));
    const result = await reopenClosedView(
      { kind: "browser", threadRef, snapshot },
      { openPreview, workspaceAvailable: false },
    );
    expect(result).toBe(true);
    expect(openPreview).toHaveBeenCalledWith({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        url: "https://example.com",
        viewport: snapshot.viewport,
        profileId: "work",
        runtime: "server",
        zoomFactor: 1.5,
        colorScheme: "dark",
      },
    });
    expect(readThreadPreviewState(threadRef).snapshot?.tabId).toBe("new-tab");
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef)
        .activeSurfaceId,
    ).toBe("browser:new-tab");
  });

  it("reopens a closed peer diff and peer file tab preserving sourceThreadRef", async () => {
    const peerRef: ScopedThreadRef = {
      environmentId: "remote" as ScopedThreadRef["environmentId"],
      threadId: "thread-peer" as ScopedThreadRef["threadId"],
    };
    const panels = useRightPanelStore.getState();
    panels.openThreadDiff(threadRef, peerRef);
    panels.openFile(threadRef, "src/peer.ts", 12, "kept", peerRef);
    const openSurfaces = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      threadRef,
    ).surfaces;
    const openDiffSurface = openSurfaces.find((surface) => surface.kind === "diff");
    const openFileSurface = openSurfaces.find((surface) => surface.kind === "file");
    expect(openDiffSurface).toBeDefined();
    expect(openFileSurface).toBeDefined();

    panels.closeSurface(threadRef, openDiffSurface!.id);
    panels.closeSurface(threadRef, openFileSurface!.id);

    const [closedFile, closedDiff] = useClosedViewStore.getState().entries;
    expect(closedDiff?.kind).toBe("panel-tab");
    expect(closedFile?.kind).toBe("panel-tab");

    expect(
      await reopenClosedView(closedDiff!, { openPreview: vi.fn(), workspaceAvailable: true }),
    ).toBe(true);
    expect(
      await reopenClosedView(closedFile!, { openPreview: vi.fn(), workspaceAvailable: true }),
    ).toBe(true);

    const restored = selectThreadRightPanelState(
      useRightPanelStore.getState().byThreadKey,
      threadRef,
    );
    expect(restored.surfaces).toContainEqual({
      kind: "diff",
      id: openDiffSurface!.id,
      sourceThreadRef: peerRef,
    });
    expect(restored.surfaces).toContainEqual(
      expect.objectContaining({
        kind: "file",
        id: openFileSurface!.id,
        relativePath: "src/peer.ts",
        revealLine: 12,
        sourceThreadRef: peerRef,
      }),
    );
  });
});

describe("planNextReopen", () => {
  const entries: ClosedViewEntry[] = [
    { id: "a", kind: "panel-tab", threadRef, surface: { kind: "diff", id: "diff" } },
    { id: "b", kind: "panel-tab", threadRef, surface: { kind: "files", id: "files" } },
  ];
  const known: ReopenOwnerState = {
    environmentKnown: true,
    catalogReady: true,
    ownerExists: true,
    sideChatExists: true,
    shellLive: true,
    panel: { isOpen: false, activeSurfaceId: null, surfaces: [] },
  };
  const openDiff: ThreadRightPanelState = {
    isOpen: true,
    activeSurfaceId: "diff",
    surfaces: [{ kind: "diff", id: "diff" }],
  };

  it.each([
    ["restores the newest entry", [known, known], [], "a"],
    ["drops a tab that is already open", [{ ...known, panel: openDiff }, known], ["a"], "b"],
  ] as const)("%s", (_name, owners, dropped, restored) => {
    const plan = planNextReopen(
      entries.slice(0, owners.length),
      (e) => owners[entries.indexOf(e)]!,
    );
    expect(plan.drop.map((e) => e.id)).toEqual(dropped);
    expect(plan.restore?.id ?? null).toBe(restored);
  });

  it.each(["issue", "requirement-issue"] as const)(
    "skips a legacy Linear %s entry when its workspace-scoped tab is already open",
    (kind) => {
      const panels = useRightPanelStore.getState();
      const target = {
        projectId: "project",
        scope: "ENG",
        url: "https://linear.app/acme/issue/ENG-42",
      };
      const surface =
        kind === "issue"
          ? ({
              ...target,
              kind,
              id: "issue:project:linear:eng:ENG-42",
              tracker: "linear",
              key: "ENG-42",
            } as const)
          : ({
              ...target,
              kind,
              id: "requirement-issue:project:linear:ENG:ENG-42",
              provider: "linear",
              issueId: "ENG-42",
            } as const);
      if (surface.kind === "issue") panels.openIssue(threadRef, surface);
      else panels.openRequirementIssue(threadRef, surface);
      const panel = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        threadRef,
      );
      const legacy: ClosedViewEntry = {
        id: "legacy",
        kind: "panel-tab",
        threadRef,
        surface,
      };
      const next = entries[1]!;
      expect(planNextReopen([legacy, next], () => ({ ...known, panel }))).toEqual({
        drop: [legacy],
        restore: next,
      });
    },
  );
});
