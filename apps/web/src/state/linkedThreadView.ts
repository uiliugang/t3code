import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import {
  connectLinkedEnvironment,
  type LinkedThreadOpen,
  resolveLinkedThreadOpen,
} from "@t3tools/client-runtime/linked-thread";
import type {
  EnvironmentId,
  ScopedThreadRef,
  SideThreadOpenTarget,
  ThreadId,
} from "@t3tools/contracts";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { AsyncResult, Atom } from "effect/reactivity";

import type { TurnItemSource } from "../components/chat/timelineRowContext";
import {
  rightPanelHostRef,
  selectActiveRightPanelSurface,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../rightPanelStore";
import { connectPairing, reachesEnvironment } from "../connection/onboarding";
import { openLinkedThreadRead, openSideThread } from "../lib/sideChatPane";
import type { LinkedThreadSurface } from "../linkedThreadSurface";
import { useThreadPopout } from "../threadPopoutStore";
import { buildThreadRouteParams } from "../threadRoutes";
import { useEnvironment, readEnvironment } from "./environments";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { peerLinkEnvironment, useLinkedEnvironments } from "./peerLinks";
import { environmentPresentations } from "./presentation";
import { useEnvironmentQuery } from "./query";
import { useAtomCommand } from "./use-atom-command";
import { waitForAtomValue } from "./waitForAtomValue";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";

/**
 * How a click opens a thread on `environmentId` from `viaEnvironmentId`: in place when this client
 * is connected there, else read-only through `viaEnvironmentId`.
 */
export function useLinkedThreadOpen(
  viaEnvironmentId: EnvironmentId,
  environmentId: EnvironmentId | null,
): Exclude<LinkedThreadOpen, "unavailable"> {
  const own = useEnvironment(environmentId);
  const connected = own?.connection.phase === "connected";
  const links = useLinkedEnvironments(
    environmentId === null || connected ? null : viaEnvironmentId,
    environmentId ?? undefined,
  );
  if (environmentId === null) return "direct";
  const resolved = resolveLinkedThreadOpen({
    environmentId,
    viaEnvironmentId,
    own: own === null ? undefined : { connected },
    linked: links.has(environmentId),
  });
  return resolved === "direct" ? "direct" : "linked";
}

/**
 * How a click opens a thread `panelRef` says is on a linked environment: in the right panel or
 * main screen as the click and setting ask—directly when this client is connected there, else
 * read-only through `panelRef`'s environment. A saved environment whose link is gone opens
 * directly.
 */
export function useLinkedThreadOpener(
  panelRef: ScopedThreadRef,
  thread:
    | {
        readonly environmentId: EnvironmentId;
        readonly threadId: ThreadId;
        readonly label: string;
      }
    | undefined,
  title: string | null,
): {
  readonly mode: Exclude<LinkedThreadOpen, "unavailable">;
  /** False for a disconnected saved environment with no peer link, which opens on the main route to reconnect. */
  readonly panelAvailable: boolean;
  readonly open: (intent: SideThreadOpenIntent) => SideThreadOpenTarget;
} | null {
  const navigate = useNavigate();
  const viaEnvironmentId = panelRef.environmentId;
  const hostPopout = useThreadPopout(rightPanelHostRef(panelRef));
  const own = useEnvironment(thread?.environmentId ?? null);
  const mode = useLinkedThreadOpen(viaEnvironmentId, thread?.environmentId ?? null);
  if (thread === undefined) return null;
  const panelAvailable =
    hostPopout === undefined && (mode === "linked" || own?.connection.phase === "connected");
  return {
    mode,
    panelAvailable,
    open: (intent) => {
      if (mode === "linked") {
        return openLinkedThreadRead({
          panelRef,
          target: {
            viaEnvironmentId,
            environmentId: thread.environmentId,
            threadId: thread.threadId,
            label: own?.label ?? thread.label,
            title,
          },
          intent,
          navigate,
        });
      }
      const targetRef = scopeThreadRef(thread.environmentId, thread.threadId);
      if (!panelAvailable) {
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(targetRef),
        });
        return "main";
      }
      return openSideThread({
        threadRef: targetRef,
        panelRef,
        intent,
        navigate: (ref) =>
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(ref),
          }),
      });
    },
  };
}

/** Reads the cached peer-link label from `viaEnvironmentId` to `environmentId`, or null if absent. */
export function readPeerLinkLabel(
  viaEnvironmentId: EnvironmentId,
  environmentId: EnvironmentId,
): string | null {
  if (typeof peerLinkEnvironment?.names !== "function") return null;
  const names = AsyncResult.getOrElse(
    appAtomRegistry.get(peerLinkEnvironment.names({ environmentId: viaEnvironmentId, input: {} })),
    () => null,
  );
  return names?.links.find((link) => link.environmentId === environmentId)?.label ?? null;
}

/** Whether `targetRef` lives on another environment this client is not directly connected to. */
export function isUnconnectedCrossEnvTarget(
  targetRef: ScopedThreadRef,
  panelRef: ScopedThreadRef | null | undefined,
): panelRef is ScopedThreadRef {
  if (panelRef == null || targetRef.environmentId === panelRef.environmentId) return false;
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  if (presentations.size > 0) {
    return presentations.get(targetRef.environmentId)?.connection.phase !== "connected";
  }
  return readPeerLinkLabel(panelRef.environmentId, targetRef.environmentId) !== null;
}

/** Reads the cached label of a linked environment without triggering a network request. */
export function readLinkedEnvironmentLabel(
  viaEnvironmentId: EnvironmentId,
  environmentId: EnvironmentId,
): string | null {
  const own = readEnvironment(environmentId);
  if (own?.label) return own.label;
  return readPeerLinkLabel(viaEnvironmentId, environmentId);
}

/**
 * `useLinkedThreadOpen` for a link that never asked whether `viaEnvironmentId` links to the thread's
 * environment, such as the name of a message's sender: it asks when the link is clicked.
 * "unavailable" does not say a link was removed: a thread that came from there needed none back.
 */
export async function readLinkedThreadOpen(
  viaEnvironmentId: EnvironmentId,
  environmentId: EnvironmentId,
): Promise<LinkedThreadOpen> {
  if (environmentId === viaEnvironmentId) return "direct";
  const own = readEnvironment(environmentId);
  if (own?.connection.phase === "connected") return "direct";
  // Unanswered, the read-only view says why.
  if (own === null && readEnvironment(viaEnvironmentId)?.connection.phase !== "connected") {
    return "linked";
  }
  peerLinkEnvironment.refreshNamesLacking(appAtomRegistry, viaEnvironmentId, [environmentId]);
  const names = await executeAtomQuery(
    appAtomRegistry,
    peerLinkEnvironment.names({ environmentId: viaEnvironmentId, input: {} }),
    { label: "linked thread open", reportFailure: false },
  );
  if (names._tag !== "Success") return own === null ? "linked" : "direct";
  return resolveLinkedThreadOpen({
    environmentId,
    viaEnvironmentId,
    own: own === null ? undefined : { connected: false },
    linked: names.value.links.some((link) => link.environmentId === environmentId),
  });
}

type TabKey = readonly [
  /** Null on the main screen, where no tab shows the title. */
  panelEnvironmentId: EnvironmentId | null,
  panelThreadId: ThreadId | null,
  surfaceId: string,
  viaEnvironmentId: EnvironmentId,
  environmentId: EnvironmentId,
  threadId: ThreadId,
];

const targetOf = (
  surface: Pick<LinkedThreadSurface, "viaEnvironmentId" | "environmentId" | "threadId">,
) => ({
  environmentId: surface.viaEnvironmentId,
  input: { environmentId: surface.environmentId, threadId: surface.threadId },
});

/** One tab's subscription, which also keeps the tab's title to the thread's own. */
const tabViewAtom = Atom.family((key: string) => {
  const [panelEnvironmentId, panelThreadId, surfaceId, viaEnvironmentId, environmentId, threadId] =
    JSON.parse(key) as TabKey;
  const panelRef =
    panelEnvironmentId === null || panelThreadId === null
      ? null
      : scopeThreadRef(panelEnvironmentId, panelThreadId);
  const view = peerLinkEnvironment.threadView(
    targetOf({ viaEnvironmentId, environmentId, threadId }),
  );
  return Atom.readable(
    (get) => {
      const live = get(view);
      const title = AsyncResult.getOrElse(live, () => null)?.thread.projection?.thread.title;
      if (title && panelRef !== null) {
        useRightPanelStore.getState().setLinkedThreadTitle(panelRef, surfaceId, title);
      }
      return live;
    },
    (refresh) => refresh(view),
  ).pipe(Atom.setIdleTTL(0), Atom.withLabel(`linked-thread-tab-view:${key}`));
});

/**
 * The thread of `surface`, streamed through the environment that links to it, for the tab in
 * `panelRef`'s panel or, with null, the main screen. The stream runs only while `visible`; what
 * it last showed stays.
 */
export function useLinkedThreadView(
  panelRef: ScopedThreadRef | null,
  surface: Pick<LinkedThreadSurface, "id" | "viaEnvironmentId" | "environmentId" | "threadId">,
  visible: boolean,
) {
  const key: TabKey = [
    panelRef?.environmentId ?? null,
    panelRef?.threadId ?? null,
    surface.id,
    surface.viaEnvironmentId,
    surface.environmentId,
    surface.threadId,
  ];
  const live = useEnvironmentQuery(visible ? tabViewAtom(JSON.stringify(key)) : null);
  const view = useAtomValue(peerLinkEnvironment.lastThreadView(targetOf(surface)));
  return {
    view,
    /** Why the stream is not running: it ended, or it waits to ask again. */
    error: live.failure ?? view?.error ?? null,
    /** Asks again now. */
    retry: live.refresh,
  };
}

/** A linked environment the add-environment dialog opens for, with what is known about it filled in. */
export interface AddEnvironmentPrefill {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly host: string | null;
  readonly noisePin?: string;
}

export const addEnvironmentPrefillAtom = Atom.make<AddEnvironmentPrefill | null>(null).pipe(
  Atom.withLabel("add-environment-prefill"),
);

export type LinkedEnvironmentConnectState =
  | { readonly phase: "idle" | "connecting" }
  | { readonly phase: "unreachable"; readonly label: string }
  /** The user pairs with a code of their own; `prefill` reopens the dialog for it. */
  | { readonly phase: "manual"; readonly prefill: AddEnvironmentPrefill };

// Kept like the tab's reads, so the tab still says what happened after a visit to Settings.
const linkedEnvironmentConnectAtom = Atom.family((key: string) =>
  Atom.make<LinkedEnvironmentConnectState>({ phase: "idle" }).pipe(
    Atom.setIdleTTL(5 * 60_000),
    Atom.withLabel(`linked-environment-connect:${key}`),
  ),
);

const LINKED_ENVIRONMENT_CONNECT_WAIT_MS = 5_000;

function waitForEnvironmentConnected(
  environmentId: EnvironmentId,
  timeoutMs = LINKED_ENVIRONMENT_CONNECT_WAIT_MS,
): Promise<boolean> {
  return waitForAtomValue({
    registry: appAtomRegistry,
    atom: environmentPresentations.presentationsAtom,
    predicate: (presentations) => {
      if (presentations.size === 0) return true;
      const phase = presentations.get(environmentId)?.connection.phase;
      return (
        phase === "connected" || phase === "error" || phase === "unsupported" || phase === "offline"
      );
    },
    timeoutMs,
  });
}

function isEnvironmentConnected(environmentId: EnvironmentId): boolean {
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  return (
    presentations.size === 0 || presentations.get(environmentId)?.connection.phase === "connected"
  );
}

/**
 * Connects this client to the environment `surface`'s thread lives in. One step when the linking
 * environment can get a pairing for this client: the thread then opens there, in place of the
 * read-only view. Otherwise the add-environment dialog opens for that machine. `panelRef` is the
 * thread whose panel shows the read, or null on the main screen.
 */
export function useConnectLinkedEnvironment(
  panelRef: ScopedThreadRef | null,
  surface: LinkedThreadSurface,
) {
  const navigate = useNavigate();
  const router = useRouter();
  const setPrefill = useAtomSet(addEnvironmentPrefillAtom);
  const mayPair = useAtomValue(
    peerLinkEnvironment.pairClient.permissionAtom(surface.viaEnvironmentId),
  );
  const quiet = { reportFailure: false, reportDefect: false } as const;
  const requestPairing = useAtomCommand(peerLinkEnvironment.pairClient, quiet);
  const reaches = useAtomCommand(reachesEnvironment, quiet);
  const pair = useAtomCommand(connectPairing, quiet);
  const [state, setState] = useAtom(
    linkedEnvironmentConnectAtom(
      `${panelRef === null ? "main" : scopedThreadKey(panelRef)}:${surface.id}`,
    ),
  );
  const addWithCode = (prefill: AddEnvironmentPrefill) => {
    setPrefill(prefill);
    void navigate({ to: "/settings/connections" });
  };
  /** `unasked` leaves a pairing code to the notice's button instead of opening Settings. */
  const connect = async (options?: {
    readonly unasked?: boolean;
    /** Let the main page choose a destination once the paired host advertises its capabilities. */
    readonly stayOnPage?: boolean;
  }) => {
    setState({ phase: "connecting" });
    const waitForSocket = panelRef !== null || options?.stayOnPage === true;
    const startedOn = router.state.location.href;
    let tabClosed = false;
    // A tab can close and reopen with the same ID while pairing is in flight.
    const stopWatchingTab =
      panelRef === null
        ? undefined
        : useRightPanelStore.subscribe((state) => {
            const { surfaces } = selectThreadRightPanelState(state.byThreadKey, panelRef);
            if (!surfaces.some((tab) => tab.id === surface.id)) tabClosed = true;
          });
    // Pairing takes a moment; a user who has gone elsewhere since is not moved again.
    const stayed = () =>
      !tabClosed &&
      router.state.location.href === startedOn &&
      (panelRef === null ||
        selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, panelRef)?.id ===
          surface.id);
    const outcome = await connectLinkedEnvironment({
      expectedEnvironmentId: surface.environmentId,
      label: surface.label,
      requestPairing: async () => {
        // Without it the linking environment refuses; the user can still pair by hand.
        if (!mayPair) return null;
        const result = await requestPairing({
          environmentId: surface.viaEnvironmentId,
          input: { environmentId: surface.environmentId },
        });
        return result._tag === "Success" ? result.value : null;
      },
      reaches: async (host) => {
        const result = await reaches({ host, environmentId: surface.environmentId });
        return result._tag === "Success" && result.value;
      },
      pair: async ({ host, pairingCode }) => {
        const result = await pair({
          host,
          pairingCode,
          expectedEnvironmentId: surface.environmentId,
        });
        return result._tag === "Success";
      },
    })
      .then(async (result) => {
        // Pairing registers the host before the socket is ready for an in-place upgrade.
        if (result.type === "connected" && waitForSocket && !tabClosed) {
          await waitForEnvironmentConnected(surface.environmentId);
        }
        return result;
      })
      .finally(stopWatchingTab);
    if (outcome.type === "unreachable") {
      setState({ phase: "unreachable", label: outcome.label });
      return outcome;
    }
    if (outcome.type === "connected") {
      if (waitForSocket) {
        if (!isEnvironmentConnected(surface.environmentId)) {
          setState(tabClosed ? { phase: "idle" } : { phase: "unreachable", label: surface.label });
          return { type: "unreachable", label: surface.label };
        }
        if (tabClosed) {
          setState({ phase: "idle" });
          return outcome;
        }
      }
      setState({ phase: "idle" });
      if (tabClosed) return outcome;
      const shouldUpgrade = stayed();
      const targetRef = scopeThreadRef(surface.environmentId, surface.threadId);
      // Drop the dead read-only tab without pushing it to recently closed history.
      if (panelRef !== null) useRightPanelStore.getState().removeSurface(panelRef, surface.id);
      if (!shouldUpgrade) return outcome;
      if (panelRef !== null) {
        openSideThread({
          threadRef: targetRef,
          panelRef,
          intent: "panel",
          navigate: (ref) =>
            void navigate({
              to: "/$environmentId/$threadId",
              params: buildThreadRouteParams(ref),
            }),
        });
        return outcome;
      }
      if (options?.stayOnPage) return outcome;
      void navigate({
        to: "/$environmentId/$threadId",
        params: buildThreadRouteParams(targetRef),
        // The read-only page has nothing left to go back to.
        replace: true,
      });
      return outcome;
    }
    const prefill = {
      environmentId: surface.environmentId,
      label: outcome.label,
      host: outcome.host,
      ...(outcome.noisePin && { noisePin: outcome.noisePin }),
    };
    setState({ phase: "manual", prefill });
    if (stayed() && options?.unasked !== true) addWithCode(prefill);
    return outcome;
  };
  return { state, connect, addWithCode };
}

/** Where a linked thread's expanded rows read an item in full: through the linking environment. */
export const linkedThreadItemSource = (
  target: Pick<LinkedThreadSurface, "viaEnvironmentId" | "environmentId">,
): TurnItemSource => ({
  detail: (input) =>
    peerLinkEnvironment.threadItem({
      environmentId: target.viaEnvironmentId,
      input: { environmentId: target.environmentId, ...input },
    }),
});
