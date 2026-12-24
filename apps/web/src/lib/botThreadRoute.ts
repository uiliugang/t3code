import {
  botLaneTargetThreadId,
  type BotSupervisionLaneSummary,
  type EnvironmentId,
  type ScopedThreadRef,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations, environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { environmentThreadShells, environmentThreadStateAtom } from "../state/threads";
import { buildThreadRouteParams } from "../threadRoutes";

export type BotThreadRoute =
  | {
      readonly to: "/bot";
      readonly search: { readonly env: EnvironmentId };
    }
  | {
      readonly to: "/bot";
      readonly search: {
        readonly env: EnvironmentId;
        readonly view: "lanes";
        readonly lane: ThreadId;
      };
    };

export type ThreadNavigationRoute =
  | BotThreadRoute
  | {
      readonly to: "/$environmentId/$threadId";
      readonly params: ReturnType<typeof buildThreadRouteParams>;
    };

export interface EnvironmentBotRoutingState {
  readonly connected: boolean;
  readonly botEnabled: boolean;
  readonly botThreadId: ThreadId | null;
}

type BotThreadRouteServerConfig = {
  readonly settings: Pick<ServerSettings, "botEnabled" | "botThreadId">;
};

type BotThreadRouteThreadState = {
  readonly archivedAt?: unknown;
  readonly deletedAt?: unknown;
};

const NO_BOT_ROUTING_STATE: EnvironmentBotRoutingState = {
  connected: false,
  botEnabled: false,
  botThreadId: null,
};

const NO_BOT_ROUTING_ATOM = Atom.make<EnvironmentBotRoutingState>(NO_BOT_ROUTING_STATE).pipe(
  Atom.withLabel("web-bot-thread-routing:empty"),
);

const environmentBotRoutingAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): EnvironmentBotRoutingState => {
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    const settings = presentation?.serverConfig?.settings;
    const next: EnvironmentBotRoutingState = {
      connected: presentation?.connection.phase === "connected",
      botEnabled: settings?.botEnabled === true,
      botThreadId: settings?.botThreadId ?? null,
    };
    const previous = Option.getOrNull(get.self<EnvironmentBotRoutingState>());
    return previous !== null &&
      previous.connected === next.connected &&
      previous.botEnabled === next.botEnabled &&
      previous.botThreadId === next.botThreadId
      ? previous
      : next;
  }).pipe(Atom.withLabel(`web-bot-thread-routing:${environmentId}`)),
);

/** Scoped per-environment Bot routing state; ignores unrelated settings and other environments. */
export function environmentBotRoutingAtom(
  environmentId: EnvironmentId | null,
): Atom.Atom<EnvironmentBotRoutingState> {
  return environmentId === null
    ? NO_BOT_ROUTING_ATOM
    : environmentBotRoutingAtomFamily(environmentId);
}

/**
 * Resolves the canonical `/bot` route for an active Bot router or supervision lane thread.
 * Returns null when the thread is archived or deleted, Bot is off, the environment is not
 * connected, or the thread is an ordinary or superseded `bot:` session.
 */
export function resolveBotThreadRouteForState(input: {
  readonly threadRef: ScopedThreadRef;
  readonly thread?: BotThreadRouteThreadState | null | undefined;
  readonly routing: EnvironmentBotRoutingState;
}): BotThreadRoute | null {
  if (input.thread?.archivedAt != null || input.thread?.deletedAt != null) return null;
  if (!input.routing.connected || !input.routing.botEnabled) return null;

  const laneTargetThreadId = botLaneTargetThreadId(input.threadRef.threadId);
  if (laneTargetThreadId !== null) {
    return {
      to: "/bot",
      search: {
        env: input.threadRef.environmentId,
        view: "lanes",
        lane: laneTargetThreadId,
      },
    };
  }
  if (
    input.routing.botThreadId !== null &&
    input.routing.botThreadId === input.threadRef.threadId
  ) {
    return {
      to: "/bot",
      search: { env: input.threadRef.environmentId },
    };
  }
  return null;
}

export function resolveBotThreadRoute(input: {
  readonly threadRef: ScopedThreadRef;
  readonly thread?: BotThreadRouteThreadState | null | undefined;
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly serverConfigs: ReadonlyMap<EnvironmentId, BotThreadRouteServerConfig>;
}): BotThreadRoute | null {
  const settings = input.serverConfigs.get(input.threadRef.environmentId)?.settings;
  return resolveBotThreadRouteForState({
    threadRef: input.threadRef,
    thread: input.thread,
    routing: {
      connected: input.connectedEnvironmentIds.includes(input.threadRef.environmentId),
      botEnabled: settings?.botEnabled === true,
      botThreadId: settings?.botThreadId ?? null,
    },
  });
}

export function resolveBotThreadRouteNow(
  threadRef: ScopedThreadRef,
  thread?: BotThreadRouteThreadState | null,
): BotThreadRoute | null {
  return resolveBotThreadRoute({
    threadRef,
    thread,
    connectedEnvironmentIds: appAtomRegistry.get(environmentSummaries.connectedEnvironmentIdsAtom),
    serverConfigs: appAtomRegistry.get(environmentServerConfigsAtom),
  });
}

/**
 * Reads thread archive/deletion state from the live shell or an already-mounted detail stream
 * without waking an unmounted subscription.
 */
export function readLoadedBotThreadState(
  threadRef: ScopedThreadRef,
): BotThreadRouteThreadState | null {
  const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(threadRef));
  if (shell !== null) return shell;
  const stateAtom = environmentThreadStateAtom(threadRef.environmentId, threadRef.threadId);
  if (!appAtomRegistry.getNodes().has(stateAtom)) return null;
  const state = AsyncResult.getOrElse(appAtomRegistry.get(stateAtom), () => null);
  return state === null ? null : (Option.getOrNull(state.data)?.thread ?? null);
}

export function resolveThreadNavigationRouteNow(
  threadRef: ScopedThreadRef,
  thread: BotThreadRouteThreadState | null,
): ThreadNavigationRoute {
  return (
    (thread !== null ? resolveBotThreadRouteNow(threadRef, thread) : null) ?? {
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(threadRef),
    }
  );
}

/**
 * Picks which supervision lane `/bot?view=lanes` should render. Keeps a requested lane while the
 * overview or off-shell lane family is still loading, or while its lane thread exists; otherwise
 * falls back to the first active lane.
 */
export function resolveBotRouteLaneTarget(input: {
  readonly normalizedLane: ThreadId | null;
  readonly overviewLoaded: boolean;
  readonly lanes: ReadonlyArray<Pick<BotSupervisionLaneSummary, "targetThreadId">>;
  readonly requestedLaneExists: boolean;
  readonly requestedLanePending: boolean;
}): ThreadId | null {
  if (!input.overviewLoaded) return input.normalizedLane;
  if (input.normalizedLane !== null) {
    const laneInList = input.lanes.some(
      (candidate) => String(candidate.targetThreadId) === String(input.normalizedLane),
    );
    if (laneInList || input.requestedLaneExists || input.requestedLanePending) {
      return input.normalizedLane;
    }
  }
  return input.lanes[0]?.targetThreadId ?? null;
}

export function isBotRouteLocationForThread(
  location: {
    readonly pathname: string;
    readonly search: unknown;
  },
  botRoute: BotThreadRoute | null,
): boolean {
  if (botRoute === null || location.pathname !== "/bot") return false;
  if (typeof location.search !== "object" || location.search === null) return false;
  const search = location.search as {
    readonly env?: unknown;
    readonly view?: unknown;
    readonly lane?: unknown;
  };
  if (search.env !== botRoute.search.env) return false;
  if ("lane" in botRoute.search) {
    if (search.view !== "lanes" || typeof search.lane !== "string") return false;
    return (botLaneTargetThreadId(search.lane) ?? search.lane) === botRoute.search.lane;
  }
  return search.view === undefined || search.view === "router";
}
