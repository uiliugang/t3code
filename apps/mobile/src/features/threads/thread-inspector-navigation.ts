import {
  StackActions,
  useNavigation,
  useNavigationState,
  type NavigationState,
} from "@react-navigation/native";
import { createContext, use } from "react";

import { resolveMobileSideThreadPresentation } from "@t3tools/client-runtime/side-thread";

import { usePaneRole } from "../../components/ui/Pane";
import { useWorkspacePaneState } from "../layout/adaptive-workspace-context";
import { workspaceRoutesOf } from "../layout/workspace-overlay-routes";

export type ThreadInspectorMode = "route" | "git" | "files" | "agents" | "preview";

export type ThreadInspectorTarget = {
  /** "linkedThread" is a thread on a linked environment, read through `linked.viaEnvironmentId`. */
  readonly type: "thread" | "linkedThread" | "device" | "localPreview";
  readonly environmentId: string;
  readonly threadId: string;
  /** Opened from the Agents inspector pane, so the preview header offers a Back button to Agents. */
  readonly fromAgents?: boolean;
  readonly linked?: {
    readonly viaEnvironmentId: string;
    readonly label: string;
    readonly title?: string;
  };
  readonly deviceKey?: string;
  /** The environment's localhost page a "localPreview" shows. */
  readonly url?: string;
};

export const ThreadInspectorNavigationContext = createContext<
  ((target: ThreadInspectorTarget) => void) | null
>(null);

export function useOpenThreadInspector() {
  const navigation = useNavigation();
  const { fileInspector } = useWorkspacePaneState();
  const openInInspector = use(ThreadInspectorNavigationContext);
  return (
    source: { readonly environmentId: string; readonly threadId: string },
    target: ThreadInspectorTarget,
  ) => {
    const presentation = resolveMobileSideThreadPresentation({
      inspectorAvailable: fileInspector.supported,
    });
    if (presentation === "full-screen") return false;
    if (openInInspector) openInInspector(target);
    else {
      if (!isNearestThreadRoute(navigation.getState(), source)) return false;
      navigation.dispatch(
        StackActions.popTo("Thread", { ...source, inspector: target }, { merge: true }),
      );
    }
    return true;
  };
}

export interface MainThreadRouteTarget {
  readonly environmentId: string;
  readonly threadId: string;
}

/**
 * The live thread currently shown in the workspace's main column, or null when the main column
 * shows a draft, list, or another screen.
 */
export function activeMainThreadRoute(
  state:
    | {
        readonly index?: number | undefined;
        readonly routes: ReadonlyArray<{ readonly name: string; readonly params?: object }>;
      }
    | undefined,
): MainThreadRouteTarget | null {
  if (!state) return null;
  const liveRoutes =
    state.index === undefined ? state.routes : state.routes.slice(0, state.index + 1);
  const topWorkspace = workspaceRoutesOf(liveRoutes).workspace.at(-1);
  if (topWorkspace?.name !== "Thread") return null;
  const params = topWorkspace.params as
    | {
        readonly environmentId?: unknown;
        readonly threadId?: unknown;
        readonly draft?: unknown;
      }
    | undefined;
  if (
    !params ||
    params.draft !== undefined ||
    typeof params.environmentId !== "string" ||
    params.environmentId.length === 0 ||
    typeof params.threadId !== "string" ||
    params.threadId.length === 0
  ) {
    return null;
  }
  return { environmentId: params.environmentId, threadId: params.threadId };
}

function activeMainThreadRouteKey(
  state:
    | {
        readonly index?: number | undefined;
        readonly routes: ReadonlyArray<{ readonly name: string; readonly params?: object }>;
      }
    | undefined,
): string | null {
  const target = activeMainThreadRoute(state);
  return target === null ? null : `${target.environmentId}\0${target.threadId}`;
}

export interface OpenThreadBesideMain {
  readonly canOpen: (thread: MainThreadRouteTarget) => boolean;
  readonly open: (thread: MainThreadRouteTarget) => boolean;
}

/**
 * Opens a sidebar thread in the current main thread's inspector column when this list renders in
 * the sidebar pane beside a live thread and the inspector column is available.
 */
export function useOpenThreadBesideMain(): OpenThreadBesideMain | null {
  const paneRole = usePaneRole();
  const { fileInspector } = useWorkspacePaneState();
  const openInspector = useOpenThreadInspector();
  const mainThreadKey = useNavigationState(activeMainThreadRouteKey);
  if (paneRole !== "sidebar" || !fileInspector.supported || mainThreadKey === null) {
    return null;
  }
  const separator = mainThreadKey.indexOf("\0");
  const mainThread: MainThreadRouteTarget = {
    environmentId: mainThreadKey.slice(0, separator),
    threadId: mainThreadKey.slice(separator + 1),
  };
  const canOpen = (target: MainThreadRouteTarget) =>
    target.environmentId !== mainThread.environmentId || target.threadId !== mainThread.threadId;
  return {
    canOpen,
    open: (target) =>
      canOpen(target) &&
      openInspector(mainThread, {
        type: "thread",
        environmentId: target.environmentId,
        threadId: target.threadId,
      }),
  };
}

/** A file opened from a thread preview belongs to the split already under the file stack. */
export function fileReturnToThreadAction(
  state: NavigationState | undefined,
  thread: { readonly environmentId: string; readonly threadId: string },
) {
  if (state) {
    let index = state.index;
    while (state.routes[index]?.name === "ThreadFile") index--;
    const host = state.routes[index];
    if (host?.name === "Thread" && index < state.index) {
      const { inspector } = (host.params ?? {}) as { inspector?: ThreadInspectorTarget };
      if (
        inspector?.type === "thread" &&
        inspector.environmentId === thread.environmentId &&
        inspector.threadId === thread.threadId
      ) {
        // Not `pop`: the file screen's text-selection guard re-dispatches only non-back actions.
        return StackActions.popTo("Thread", undefined, { merge: true });
      }
    }
  }
  return StackActions.replace("Thread", thread);
}

/** Closes the screens above `thread`, or opens it when the nearest thread route is another one. */
export function useReturnToThread() {
  const navigation = useNavigation();
  return (thread: { readonly environmentId: string; readonly threadId: string }) =>
    navigation.dispatch(
      isNearestThreadRoute(navigation.getState(), thread)
        ? StackActions.popTo("Thread", thread, { merge: true })
        : StackActions.replace("Thread", thread),
    );
}

/** Goes back to `thread` when it is the nearest thread route, so it is not stacked twice. */
export function useOpenThread() {
  const navigation = useNavigation();
  return (thread: { readonly environmentId: string; readonly threadId: string }) =>
    navigation.dispatch(
      isNearestThreadRoute(navigation.getState(), thread)
        ? StackActions.popTo("Thread", thread, { merge: true })
        : StackActions.push("Thread", thread),
    );
}

// `Thread` has no `getId`, so `popTo("Thread")` lands on the nearest one whatever thread it shows.
function isNearestThreadRoute(
  state:
    | { readonly routes: ReadonlyArray<{ readonly name: string; readonly params?: object }> }
    | undefined,
  thread: { readonly environmentId: string; readonly threadId: string },
) {
  const params = state?.routes.findLast((route) => route.name === "Thread")?.params;
  return (
    params !== undefined &&
    "environmentId" in params &&
    params.environmentId === thread.environmentId &&
    "threadId" in params &&
    params.threadId === thread.threadId
  );
}
