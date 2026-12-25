import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";

import { type LinkedThreadSurface, linkedThreadRouteParams } from "../linkedThreadSurface";
import { type ThreadSurface, unhostRightPanel, useRightPanelStore } from "../rightPanelStore";
import { buildThreadRouteParams } from "../threadRoutes";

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
    if (panelRef === null) return;
    const targetRef = scopeThreadRef(
      surface.environmentId ?? panelRef.environmentId,
      surface.threadId,
    );
    if (scopedThreadKey(targetRef) === scopedThreadKey(panelRef)) return;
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
