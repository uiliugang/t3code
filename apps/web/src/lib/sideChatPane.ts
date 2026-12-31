import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  resolveSideThreadOpenTarget,
  type SideThreadOpenIntent,
} from "@t3tools/client-runtime/side-thread";
import type {
  EnvironmentId,
  OrchestrationV2AppThread,
  OrchestrationV2Subagent,
  OrchestrationV2ThreadShell,
  ScopedThreadRef,
  SideThreadOpenTarget,
  ThreadId,
} from "@t3tools/contracts";

import type { ToolCallDiffTarget } from "../diffPanelStore";
import type { LinkedThreadTarget } from "@t3tools/client-runtime/linked-thread";
import type { useNavigate } from "@tanstack/react-router";

import { getClientSettings } from "../hooks/useSettings";
import { linkedThreadRouteParams } from "../linkedThreadSurface";
import { isElementOfAnyWindow } from "./ownerWindow";
import { openPanelInPlace, rightPanelHostRef, useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations } from "../state/presentation";
import { isThreadPoppedOut } from "../threadPopoutStore";

/** Whether an event started in the side chat pane (`data-side-chat-pane`), which the main chat ignores. */
export function isInSideChatPane(target: EventTarget | null): boolean {
  return isElementOfAnyWindow(target) && target.closest("[data-side-chat-pane]") !== null;
}

/**
 * Opens an embedded side thread's tool diffs in its parent's diff panel and runs its shell commands
 * in the parent's terminal drawer, since the embedded view hides its own. Other panel actions reach
 * the parent through `hostRightPanel`; diff selection and the drawer are not panel state.
 */
export interface SideChatParentPanel {
  /** The thread whose panel shows the embedded one. */
  readonly hostRef: ScopedThreadRef;
  readonly openToolDiff: (target: ToolCallDiffTarget) => void;
  readonly runShellCommand: (command: string) => void;
}

/**
 * Where opening `threadRef` should route. A side chat opens as a tab of its parent and returns the
 * parent; any other thread returns `threadRef`. So does the side chat of a parent in a thread
 * pop-out, which shows no such tab, and for a click in a pop-out (`fromPopout`) a side chat in
 * its own window, which the pop-out's router raises. The main window keeps the parent.
 */
export function resolveThreadOpenRoute(
  threadRef: ScopedThreadRef,
  thread: Pick<OrchestrationV2ThreadShell, "lineage"> | null,
  fromPopout: boolean,
): ScopedThreadRef {
  const parentThreadId = thread?.lineage.sideChat === true ? thread.lineage.parentThreadId : null;
  if (parentThreadId === null) return threadRef;
  const parentRef = scopeThreadRef(threadRef.environmentId, parentThreadId);
  if (isThreadPoppedOut(parentRef) || (fromPopout && isThreadPoppedOut(threadRef))) {
    return threadRef;
  }
  // The caller goes to the parent itself.
  openPanelInPlace(() => useRightPanelStore.getState().openThread(parentRef, threadRef.threadId));
  return parentRef;
}

/** Whether `targetRef` is the direct local or delegated parent of `panelRef`. */
export function isDirectParentThread(
  targetRef: ScopedThreadRef,
  panelRef: ScopedThreadRef,
  panelThread:
    | (Partial<Pick<OrchestrationV2AppThread, "lineage">> & {
        readonly delegatedFrom?: OrchestrationV2AppThread["delegatedFrom"] | null;
      })
    | null
    | undefined,
): boolean {
  if (!panelThread) return false;
  return (
    (panelThread.lineage?.parentThreadId === targetRef.threadId &&
      panelRef.environmentId === targetRef.environmentId) ||
    (panelThread.delegatedFrom?.environmentId === targetRef.environmentId &&
      panelThread.delegatedFrom?.threadId === targetRef.threadId)
  );
}

/** Whether `targetRef` is listed among `panelRef`'s projected subagents (local, workflow, or remote). */
export function matchesPanelSubagent(
  targetRef: ScopedThreadRef,
  panelRef: ScopedThreadRef,
  subagents: ReadonlyArray<
    Pick<OrchestrationV2Subagent, "childThreadId" | "remoteChild" | "workflow">
  >,
): boolean {
  return subagents.some(
    (agent) =>
      (targetRef.environmentId === panelRef.environmentId &&
        (agent.childThreadId === targetRef.threadId ||
          agent.workflow?.agents.some((member) => member.childThreadId === targetRef.threadId))) ||
      (agent.remoteChild?.environmentId === targetRef.environmentId &&
        agent.remoteChild?.threadId === targetRef.threadId),
  );
}

export interface OpenRelatedThreadOptions {
  /**
   * When true, `intent` carries only the user's click/menu preference without declaring the target
   * to be a known subagent, so linked/missing/side-target checks still run.
   */
  readonly verifyTarget?: boolean;
}

export type OpenRelatedThreadFn = (
  threadId: ThreadId,
  environmentId?: EnvironmentId,
  intent?: SideThreadOpenIntent,
  options?: OpenRelatedThreadOptions,
) => void;

/** Calls a generic related-thread opener while preserving modifier/menu intent without skipping checks. */
export function openRelatedThreadWithIntent(
  onOpenThread: OpenRelatedThreadFn,
  ref: ScopedThreadRef,
  intent: SideThreadOpenIntent,
): void {
  if (intent === "primary") {
    onOpenThread(ref.threadId, ref.environmentId);
    return;
  }
  onOpenThread(ref.threadId, ref.environmentId, intent, { verifyTarget: true });
}

/** Whether `panelRef`'s right panel can host a linked read-only tab for `targetRef`. */
export function canOpenLinkedThreadInPanel(
  targetRef: ScopedThreadRef,
  panelRef: ScopedThreadRef | null,
): panelRef is ScopedThreadRef {
  if (panelRef === null) return false;
  const host = rightPanelHostRef(panelRef);
  return (
    (host.environmentId !== targetRef.environmentId || host.threadId !== targetRef.threadId) &&
    !isThreadPoppedOut(host)
  );
}

/**
 * Whether `panelRef`'s right panel can show `threadRef` as a tab: any connected thread other than
 * the one the panel belongs to. A thread pop-out shows one conversation, so its panel takes none.
 */
export function canOpenThreadInPanel(
  threadRef: ScopedThreadRef,
  panelRef: ScopedThreadRef | null,
): panelRef is ScopedThreadRef {
  if (!canOpenLinkedThreadInPanel(threadRef, panelRef)) return false;
  const host = rightPanelHostRef(panelRef);
  if (host.environmentId !== threadRef.environmentId) {
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    if (
      presentations.size > 0 &&
      presentations.get(threadRef.environmentId)?.connection.phase !== "connected"
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Opens a side chat or subagent where the click asked: as a tab beside `panelRef`, the thread the
 * click happened in, or on the main screen through `navigate`. Returns where it went.
 */
export function openSideThread(input: {
  readonly threadRef: ScopedThreadRef;
  readonly panelRef: ScopedThreadRef | null;
  readonly intent: SideThreadOpenIntent;
  readonly navigate: (threadRef: ScopedThreadRef) => void;
}): SideThreadOpenTarget {
  const { threadRef, panelRef } = input;
  const target = resolveSideThreadOpenTarget({
    preference: getClientSettings().sideThreadOpenTarget,
    intent: input.intent,
    panelAvailable: canOpenThreadInPanel(threadRef, panelRef),
  });
  if (target === "panel" && panelRef !== null) {
    useRightPanelStore.getState().openThread(panelRef, threadRef.threadId, threadRef.environmentId);
  } else {
    input.navigate(threadRef);
  }
  return target;
}

/**
 * Opens the read-only view of a linked environment's thread where the click asked: as a tab in
 * `panelRef`'s right panel, or on the main screen, which is also where it goes without a panel.
 */
export function openLinkedThreadRead(input: {
  readonly panelRef: ScopedThreadRef | null;
  readonly target: LinkedThreadTarget;
  readonly intent: SideThreadOpenIntent;
  readonly navigate: ReturnType<typeof useNavigate>;
}): SideThreadOpenTarget {
  const { panelRef, target } = input;
  const place = resolveSideThreadOpenTarget({
    preference: getClientSettings().sideThreadOpenTarget,
    intent: input.intent,
    panelAvailable: canOpenLinkedThreadInPanel(target, panelRef),
  });
  if (place === "panel" && panelRef !== null) {
    useRightPanelStore.getState().openLinkedThread(panelRef, target);
    return place;
  }
  void input.navigate({
    to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
    params: linkedThreadRouteParams(target),
  });
  return place;
}
