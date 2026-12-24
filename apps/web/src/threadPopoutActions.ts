import type { ScopedThreadRef } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { type M, msg } from "gt-react";

import { toastManager } from "./components/ui/toast";

import { readLoadedBotThreadState, resolveThreadNavigationRouteNow } from "./lib/botThreadRoute";
import { useOwnerWindow } from "./lib/ownerWindow";
import { closeThreadPopout, openThreadPopout, useThreadPopoutStore } from "./threadPopoutStore";

/** Opens the thread in its own window. A failure leaves the thread where it is and says so. */
export function popOutThread(threadRef: ScopedThreadRef, m: M): void {
  const reportFailure = (error?: unknown) => {
    toastManager.add({
      type: "error",
      title: m(msg("Could not open the thread window")),
      ...(error instanceof Error ? { description: error.message } : {}),
    });
  };
  void openThreadPopout(threadRef, () => import("./components/threadPopoutChat")).then((opened) => {
    if (!opened) reportFailure();
  }, reportFailure);
}

/** Navigates the main window back to the returned thread (preserving /bot and lane routes). */
export function navigateReturnedThread(
  navigate: ReturnType<typeof useNavigate>,
  threadRef: ScopedThreadRef,
): void {
  const thread = readLoadedBotThreadState(threadRef);
  void navigate(resolveThreadNavigationRouteNow(threadRef, thread));
}

/**
 * For the chat a thread pop-out shows: closes the window and shows its thread in the main window,
 * which comes to the front. Null in the main window, which has nowhere to return to.
 */
export function useReturnToMainWindow(): (() => void) | null {
  const view = useOwnerWindow();
  // In a pop-out this is the pop-out's router, which brings the main window forward.
  const navigate = useNavigate();
  const threadRef = useThreadPopoutStore(
    (state) => state.popouts.find((popout) => popout.window === view)?.threadRef,
  );
  if (threadRef === undefined) return null;
  return () => {
    const thread = readLoadedBotThreadState(threadRef);
    closeThreadPopout(threadRef);
    void navigate(resolveThreadNavigationRouteNow(threadRef, thread));
  };
}
