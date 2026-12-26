import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";

import { type LinkedThreadSurface, linkedThreadRouteParams } from "../linkedThreadSurface";
import {
  selectThreadRightPanelState,
  type ThreadSurface,
  unhostRightPanel,
  useRightPanelStore,
} from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readThreadShell } from "../state/entities";
import { readEnvironments } from "../state/environments";
import { environmentThreadDetails } from "../state/threads";
import { isThreadPoppedOut } from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";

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

/**
 * Moves a side thread's tab from `panelRef`'s panel to the main screen. The tab closes, without
 * the cleanup Close does, so the way back does not show the thread beside itself.
 */
export function useOpenSurfaceInMainView(panelRef: ScopedThreadRef | null) {
  const navigate = useNavigate();
  return (surface: ThreadSurface | LinkedThreadSurface) => {
    if (panelRef === null) return;
    useRightPanelStore.getState().closeSurface(panelRef, surface.id);
    if (surface.kind === "linked-thread") {
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: linkedThreadRouteParams(surface),
      });
      return;
    }
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(
        scopeThreadRef(surface.environmentId ?? panelRef.environmentId, surface.threadId),
      ),
    });
  };
}

/**
 * Swaps an interactive thread tab with the thread shown in the main view: closes the tab on the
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
    store.closeSurface(panelRef, surface.id);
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
