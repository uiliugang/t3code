import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";

import { type LinkedThreadSurface, linkedThreadRouteParams } from "../linkedThreadSurface";
import {
  selectThreadRightPanelState,
  type ThreadSurface,
  unhostRightPanel,
  useRightPanelStore,
} from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell, useQuietThreadShellSelector } from "../state/entities";
import { readEnvironments } from "../state/environments";
import { environmentSummaries } from "../state/presentation";
import { environmentThreadDetails } from "../state/threads";
import { isThreadPoppedOut, useThreadPopout } from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";

type ShellPresence = "missing" | "active" | "deleted";

const NO_THREAD_DETAIL_ATOM = Atom.make(null);
const NO_THREAD_STATUS_ATOM = Atom.make(null);

const selectShellPresence = (shell: ReturnType<typeof readThreadShell>): ShellPresence =>
  shell === null ? "missing" : shell.deletedAt == null ? "active" : "deleted";

/**
 * Checks whether `surface` can safely swap places with the active main thread `panelRef`.
 * Keeps header buttons, tab context menus, and the swap handler aligned on eligibility.
 */
export function canSwapThreadSurfaceWithMainView(
  panelRef: ScopedThreadRef | null,
  surface: ThreadSurface,
): boolean {
  if (panelRef === null) return false;
  const targetRef = scopeThreadRef(
    surface.environmentId ?? panelRef.environmentId,
    surface.threadId,
  );
  if (scopedThreadKey(targetRef) === scopedThreadKey(panelRef)) return false;
  if (isThreadPoppedOut(panelRef) || isThreadPoppedOut(targetRef)) return false;
  const panelState = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    panelRef,
  );
  if (!panelState.surfaces.some((entry) => entry.id === surface.id)) return false;
  const environments = readEnvironments();
  if (environments.length > 0) {
    const targetEnvironment = environments.find(
      (entry) => entry.environmentId === targetRef.environmentId,
    );
    if (targetEnvironment !== undefined && targetEnvironment.connectionState !== "connected") {
      return false;
    }
  }
  const shell = readThreadShell(targetRef);
  if (shell !== null) {
    return shell.deletedAt == null;
  }
  const detail = appAtomRegistry.get(environmentThreadDetails.quietThreadAtom(targetRef));
  if (detail?.projection.thread.deletedAt != null) return false;
  const detailStatus = appAtomRegistry.get(environmentThreadDetails.statusAtom(targetRef));
  if (detailStatus === "deleted") return false;
  return true;
}

/** Reactive counterpart to `canSwapThreadSurfaceWithMainView` for rendered header controls. */
export function useCanSwapThreadSurfaceWithMainView(
  panelRef: ScopedThreadRef | null,
  surface: ThreadSurface,
): boolean {
  const targetRef =
    panelRef === null
      ? null
      : scopeThreadRef(surface.environmentId ?? panelRef.environmentId, surface.threadId);
  const panelPopout = useThreadPopout(panelRef);
  const targetPopout = useThreadPopout(targetRef);
  const surfacePresent = useRightPanelStore((state) =>
    panelRef === null
      ? false
      : selectThreadRightPanelState(state.byThreadKey, panelRef).surfaces.some(
          (entry) => entry.id === surface.id,
        ),
  );
  const targetEnvironmentId = targetRef?.environmentId ?? null;
  const targetEnvironmentConnected = useAtomValue(
    environmentSummaries.environmentsAtom,
    (environments) => {
      if (targetEnvironmentId === null || environments.length === 0) return true;
      const entry = environments.find((item) => item.environmentId === targetEnvironmentId);
      return entry === undefined || entry.connectionState === "connected";
    },
  );
  const shellPresence = useQuietThreadShellSelector(targetRef, selectShellPresence);
  const detailRef = targetRef !== null && shellPresence === "missing" ? targetRef : null;
  const detailDeleted = useAtomValue(
    detailRef === null
      ? NO_THREAD_DETAIL_ATOM
      : environmentThreadDetails.quietThreadAtom(detailRef),
    (detail) => detail?.projection.thread.deletedAt != null,
  );
  const detailStatusDeleted = useAtomValue(
    detailRef === null ? NO_THREAD_STATUS_ATOM : environmentThreadDetails.statusAtom(detailRef),
    (status) => status === "deleted",
  );
  if (panelRef === null || targetRef === null) return false;
  if (scopedThreadKey(targetRef) === scopedThreadKey(panelRef)) return false;
  if (panelPopout !== undefined || targetPopout !== undefined) return false;
  if (!surfacePresent) return false;
  if (!targetEnvironmentConnected) return false;
  if (shellPresence === "deleted") return false;
  if (shellPresence === "missing" && (detailDeleted || detailStatusDeleted)) return false;
  return true;
}

/**
 * Moves a side thread's tab from `panelRef`'s panel to the main screen. The tab is detached
 * without recording a close or deleting a side chat, so Reopen does not bring a moved thread back.
 */
export function useOpenSurfaceInMainView(panelRef: ScopedThreadRef | null) {
  const navigate = useNavigate();
  return (surface: ThreadSurface | LinkedThreadSurface) => {
    if (panelRef === null) return;
    if (surface.kind === "linked-thread") {
      useRightPanelStore.getState().removeSurface(panelRef, surface.id);
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: linkedThreadRouteParams(surface),
      });
      return;
    }
    const targetRef = scopeThreadRef(
      surface.environmentId ?? panelRef.environmentId,
      surface.threadId,
    );
    if (isThreadPoppedOut(targetRef)) return;
    useRightPanelStore.getState().removeSurface(panelRef, surface.id);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(targetRef),
    });
  };
}

/**
 * Swaps an interactive thread tab with the thread shown in the main view: detaches the tab on the
 * current main thread, opens the current main thread in the target thread's panel, and navigates
 * the main view to the target thread.
 */
export function useSwapSurfaceWithMainView(panelRef: ScopedThreadRef | null) {
  const navigate = useNavigate();
  return (surface: ThreadSurface) => {
    if (!canSwapThreadSurfaceWithMainView(panelRef, surface) || panelRef === null) return;
    const targetRef = scopeThreadRef(
      surface.environmentId ?? panelRef.environmentId,
      surface.threadId,
    );
    const store = useRightPanelStore.getState();
    store.removeSurface(panelRef, surface.id);
    // The mounted side pane holds its host registration until unmount; release it so openThread writes to `targetRef`.
    unhostRightPanel(targetRef, panelRef);
    store.setMaximized(targetRef, false);
    store.openThread(targetRef, panelRef.threadId, panelRef.environmentId);
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(targetRef),
    });
  };
}
