import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { translatableDetail } from "../errors/translatable.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";

import type { ConnectionCatalogEntry, ConnectionRoute } from "./catalog.ts";
import type {
  ConnectionAttemptError,
  ConnectionAttemptStage,
  ConnectionTarget,
  PreparedConnection,
} from "./model.ts";
import {
  NoiseConnections,
  type ApprovedNoiseConnection,
  type NoiseDirectEndpointProbe,
  type NoiseEndpointOverride,
} from "../platform/capabilities.ts";
import { ConnectionTransientError, RelayConnectionTarget } from "./model.ts";
import { isHostCredentialRefusal, mapRemoteEnvironmentError } from "./errors.ts";
import * as ConnectionResolver from "./resolver.ts";
import { connectionRouteKind } from "./routes.ts";
import {
  connectionRouteId,
  connectionRoutes,
  entryWithRoutes,
  hasRelayRoute,
  isLearned,
  isOrdinaryConnectRoute,
  isRelayEncryptionRestrictedRoute,
  routeEntry,
  routeHttpBaseUrl,
  routeKeepsItsHost,
  sendsTokenInClear,
  usableRoutes,
} from "./routes.ts";
import { DpopTicketIssued, issueRemoteWebSocketTicket } from "../authorization/remote.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import { makeNoiseHttpClient } from "../rpc/noiseHttp.ts";
import * as RpcSession from "../rpc/session.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionWakeups from "./wakeups.ts";
import { probeRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";

export type ConnectionDriverProgress =
  | {
      readonly stage: "preparing";
      readonly target?: ConnectionTarget;
    }
  | {
      readonly stage: Exclude<ConnectionAttemptStage, "preparing">;
      readonly prepared: PreparedConnection;
      readonly session?: RpcSession.RpcSession;
    };

export interface RouteConnection {
  readonly prepared: PreparedConnection;
  readonly session: RpcSession.RpcSession;
}

export interface EnvironmentConnectionLease extends RouteConnection {
  /** Saved routes whose host refused this device's credential before another route connected. */
  readonly refusedRouteIds: ReadonlyArray<string>;
}

export type RouteCheck = "answered" | "silent" | "unchecked";
/**
 * "unprepared" means the route answered its check but could not be prepared;
 * "refused" means its host refused this device's credential.
 */
export type RoutePreflight = "ready" | "refused" | "unprepared" | "silent" | "unchecked";

export type RouteOrder = "responsive" | "saved";

/**
 * "saved" waits for each route's check in saved order instead of giving direct
 * routes a shared head start, trading slower relay fallback for saved priority.
 */
export const ConnectionRouteOrder = Context.Reference<RouteOrder>(
  "@t3tools/client-runtime/connection/driver/ConnectionRouteOrder",
  { defaultValue: () => "responsive" },
);

const ROUTE_CHECK_TIMEOUT_MS = 2_500;
// Preferred direct routes share one head start, so a relay connection does not
// wait the full probe timeout for a LAN the device has already left. A route
// that misses it connects over relay, then upgrades beside the live session.
const ROUTE_CHECK_HEAD_START_MS = 500;
// A reachable LAN answers about as soon as a farther route does, so once a
// farther direct route has answered, a LAN still silent gets only this long,
// even the one used last: a better-route check moves back to it if it answers.
const NEARBY_ROUTE_GRACE_MS = 100;

const TICKET_ADDRESS_TTL_NANOS = Duration.toNanosUnsafe("1 hour");
// How long a socket with headers has to open, and then to become ready, before a socket with a
// ticket opens beside it. This is the most that a host which cannot handle one adds to a connect.
const HEADER_SOCKET_PATIENCE = "1 second";

export interface ConnectionDriverOptions {
  /** Set for an explicit user retry, so a stale SSH unreachable breaker is skipped. */
  readonly bypassSshUnreachableBackoff?: boolean;
  /** Route IDs recently seen silent, deferred behind un-cooled routes during connect. */
  readonly silentRouteIds?: ReadonlySet<string>;
  /** SSH routes whose preparation used up the last setup go last, even after cooled-down routes. */
  readonly stalledSshRouteIds?: ReadonlySet<string>;
  /** Reports route probe outcomes so the supervisor shares silent-route backoff with preflight. */
  readonly onRouteChecked?: (routeId: string, result: RouteCheck) => Effect.Effect<void>;
  readonly onRouteFailure?: (error: ConnectionAttemptError) => void;
  /** Dials this route alone; the others stay in the entry for a credential it borrows. */
  readonly onlyRouteId?: string;
}

export class ConnectionDriver extends Context.Service<
  ConnectionDriver,
  {
    readonly connect: (
      entry: ConnectionCatalogEntry,
      reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
      options?: ConnectionDriverOptions,
    ) => Effect.Effect<EnvironmentConnectionLease, ConnectionAttemptError, Scope.Scope>;
    readonly preflight: (
      entry: ConnectionCatalogEntry,
      route: ConnectionRoute,
    ) => Effect.Effect<RoutePreflight>;
    /** Asks the host behind a live session to answer a fresh request on the session's own origin. */
    readonly checkHost: (prepared: PreparedConnection) => Effect.Effect<RouteCheck>;
  }
>()("@t3tools/client-runtime/connection/driver/ConnectionDriver") {}

const isAutoLearnedLanRoute = (route: ConnectionRoute): boolean =>
  isLearned(route) && connectionRouteKind(route) === "lan";

const connectOverRoutes = Effect.fn("ConnectionDriver.connectOverRoutes")(function* <R>(
  entry: ConnectionCatalogEntry,
  checkRoute: (route: ConnectionRoute) => Effect.Effect<RouteCheck>,
  connectRoute: (
    route: ConnectionRoute,
  ) => Effect.Effect<RouteConnection, ConnectionAttemptError, R | Scope.Scope>,
  routeOrder: RouteOrder = "responsive",
  options?: ConnectionDriverOptions,
) {
  const allRoutes = usableRoutes(entry).filter(
    (route) =>
      options?.onlyRouteId === undefined || connectionRouteId(route.target) === options.onlyRouteId,
  );
  const attemptScope = yield* Scope.Scope;
  let transient: ConnectionAttemptError | undefined;
  // Kept when `transient` is set aside below, so a relay refusal never ends retries.
  let firstTransient: ConnectionAttemptError | undefined;
  let blocked: ConnectionAttemptError | undefined;
  let relayRefused: ConnectionAttemptError | undefined;
  const refusedRouteIds: Array<string> = [];
  // Each route gets its own scope so a half-open session closes before the next try.
  const attempt = Effect.fnUntraced(function* (route: ConnectionRoute) {
    const routeScope = yield* Scope.fork(attemptScope);
    const result = yield* connectRoute(route).pipe(
      Scope.provide(routeScope),
      Effect.onError((cause) => Scope.close(routeScope, Exit.failCause(cause))),
      Effect.result,
    );
    if (result._tag === "Failure") {
      options?.onRouteFailure?.(result.failure);
      if (result.failure._tag === "ConnectionTransientError") {
        transient ??= result.failure;
        firstTransient ??= result.failure;
      }
      // A T3 Connect refusal cannot explain why a direct route failed.
      else if (result.failure.hop === "relay" || result.failure.hop === "tunnel")
        relayRefused ??= result.failure;
      else blocked ??= result.failure;
      if (isHostCredentialRefusal(result.failure))
        refusedRouteIds.push(connectionRouteId(route.target));
    }
    return result;
  });
  const tryTier = Effect.fnUntraced(function* (routes: ReadonlyArray<ConnectionRoute>) {
    if (routes.length === 1) {
      const result = yield* attempt(routes[0]!);
      if (result._tag === "Success") return { ...result.success, refusedRouteIds };
      if (result.failure.reason === "unsupported") return yield* result.failure;
      return undefined;
    }
    const hasUnmutedRoute =
      options?.silentRouteIds !== undefined &&
      options.silentRouteIds.size > 0 &&
      routes.some((route) => !options.silentRouteIds!.has(connectionRouteId(route.target)));
    const isDeferredSilent = (route: ConnectionRoute) =>
      hasUnmutedRoute && options!.silentRouteIds!.has(connectionRouteId(route.target));
    const checks = yield* Effect.forEach(routes, (route) =>
      isDeferredSilent(route) ? Effect.undefined : Effect.forkChild(checkRoute(route)),
    );
    const hasAutoLearnedFallback =
      routeOrder === "saved" &&
      routes.some(isAutoLearnedLanRoute) &&
      routes.some((route) => !isAutoLearnedLanRoute(route));
    const headStart =
      routeOrder === "responsive" || hasAutoLearnedFallback
        ? yield* Effect.forkChild(Effect.sleep(ROUTE_CHECK_HEAD_START_MS))
        : undefined;
    const isNearby = routes.map((route) => {
      const kind = connectionRouteKind(route);
      return kind === "loopback" || kind === "lan";
    });
    const nearbyHeadStart =
      headStart === undefined || !isNearby.includes(false)
        ? headStart
        : yield* Effect.raceAll(
            checks
              .filter(
                (check, index): check is NonNullable<typeof check> =>
                  check !== undefined && !isNearby[index],
              )
              .map((check) =>
                Fiber.join(check).pipe(Effect.filterOrFail((answer) => answer === "answered")),
              ),
          ).pipe(
            Effect.andThen(Effect.sleep(NEARBY_ROUTE_GRACE_MS)),
            Effect.catch(() => Effect.never),
            Effect.raceFirst(Fiber.join(headStart)),
            Effect.forkChild,
          );
    const silent: Array<{ readonly route: ConnectionRoute; readonly index: number }> = [];
    const stillSilent: typeof silent = [];
    for (const [index, route] of routes.entries()) {
      const checkFiber = checks[index];
      if (checkFiber === undefined) {
        stillSilent.push({ route, index });
        continue;
      }
      const checked = Fiber.join(checkFiber);
      const boundedRoute = routeOrder === "responsive" || isAutoLearnedLanRoute(route);
      const patience = boundedRoute ? (isNearby[index] ? nearbyHeadStart : headStart) : undefined;
      const check = yield* patience === undefined
        ? checked
        : Effect.raceFirst(checked, Fiber.join(patience).pipe(Effect.as<RouteCheck>("silent")));
      if (check === "silent") {
        (patience === undefined ? stillSilent : silent).push({ route, index });
        continue;
      }
      const result = yield* attempt(route);
      if (result._tag === "Success") return { ...result.success, refusedRouteIds };
      // An incompatible server is the same server on every route.
      if (result.failure.reason === "unsupported") return yield* result.failure;
    }
    while (silent.length > 0) {
      const { candidate, position, check } = yield* Effect.raceAllFirst(
        silent.map((candidate, position) =>
          Fiber.join(checks[candidate.index]!).pipe(
            Effect.map((check) => ({ candidate, position, check })),
          ),
        ),
      );
      silent.splice(position, 1);
      if (check === "silent") {
        stillSilent.push(candidate);
        continue;
      }
      const result = yield* attempt(candidate.route);
      if (result._tag === "Success") return { ...result.success, refusedRouteIds };
      if (result.failure.reason === "unsupported") return yield* result.failure;
    }
    stillSilent.sort((left, right) => left.index - right.index);
    for (const { route } of stillSilent) {
      // A route still silent after its whole check can hold the attempt open far
      // longer than the check did. Once another route failed in a way that
      // retries, the retry reaches it sooner than waiting here would.
      if (transient !== undefined) break;
      const result = yield* attempt(route);
      if (result._tag === "Success") return { ...result.success, refusedRouteIds };
      if (result.failure.reason === "unsupported") return yield* result.failure;
      // A route that never answered cannot explain why a host that answered refused.
      if ((blocked ?? relayRefused) !== undefined) transient = undefined;
    }
    return undefined;
  });

  const ready: Array<ConnectionRoute> = [];
  const stalled: Array<ConnectionRoute> = [];
  for (const route of allRoutes) {
    if (options?.stalledSshRouteIds?.has(connectionRouteId(route.target))) stalled.push(route);
    else ready.push(route);
  }
  for (const tier of [ready, stalled]) {
    if (tier.length === 0) continue;
    const connected = yield* tryTier(tier);
    if (connected !== undefined) return connected;
  }
  return yield* (
    transient ??
    blocked ??
    firstTransient ??
    relayRefused ??
    new ConnectionTransientError({
      reason: "endpoint-unavailable",
      ...translatableDetail(
        msg`${{ host: entry.target.label }} did not answer on any saved route.`,
      ),
    })
  );
});

const preflightRoute = (
  check: Effect.Effect<RouteCheck>,
  prepare: Effect.Effect<unknown, ConnectionAttemptError>,
): Effect.Effect<RoutePreflight> =>
  check.pipe(
    Effect.filterOrElse(
      (check): check is Exclude<RouteCheck, "answered"> => check !== "answered",
      () =>
        prepare.pipe(
          Effect.as<RoutePreflight>("ready"),
          Effect.catch((error) =>
            Effect.succeed<RoutePreflight>(
              isHostCredentialRefusal(error) ? "refused" : "unprepared",
            ),
          ),
        ),
    ),
  );

/** @public */
export const make = Effect.gen(function* () {
  const resolver = yield* ConnectionResolver.ConnectionResolver;
  const sessions = yield* RpcSession.RpcSessionFactory;
  const noise = Option.getOrNull(yield* Effect.serviceOption(NoiseConnections));
  const remote = yield* RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization;
  const routeOrder = yield* ConnectionRouteOrder;
  const httpClient = yield* HttpClient.HttpClient;
  const connectivity = yield* Connectivity.Connectivity;
  const { appState, changes: wakeups } = yield* ConnectionWakeups.ConnectionWakeups;

  // One subscription for as long as the driver lives: a new one first has to learn which network
  // the device is on, and misses a change until then.
  const CHECKED_DESCRIPTOR_TTL_NANOS = 5_000_000_000n;
  const checkedDescriptors = new Map<
    string,
    { readonly descriptor: ExecutionEnvironmentDescriptor; readonly at: bigint }
  >();
  let networkChange = yield* Deferred.make<void>();
  const leaveNetwork = () => {
    checkedDescriptors.clear();
    const changed = networkChange;
    networkChange = Deferred.makeUnsafe();
    return Deferred.succeed(changed, undefined);
  };
  yield* wakeups.pipe(
    Stream.filter((wakeup) => wakeup === "network-changed"),
    Stream.runForEach(leaveNetwork),
    Effect.forkScoped,
  );
  // Some connects go on while the device is offline, and it can come back on another network.
  yield* connectivity.changes.pipe(
    Stream.filter((status) => status === "offline"),
    Stream.runForEach(leaveNetwork),
    Effect.forkScoped,
  );

  const appClosed =
    appState === undefined
      ? Effect.never
      : Effect.callback<void>((resume) => {
          const check = (current: string | null | undefined) => {
            if (current !== "background") return;
            stop();
            resume(Effect.void);
          };
          const stop = appState.onChange(check);
          check(appState.current());
          return Effect.sync(stop);
        });

  // The descriptor is public, so this sends no credential to whatever
  // answers at a saved LAN address on a different network.
  const checkDescriptor = (
    httpBaseUrl: string,
    environmentId: string,
    keepsItsHost: boolean,
    client: HttpClient.HttpClient = httpClient,
  ) =>
    probeRemoteEnvironmentDescriptor({
      httpBaseUrl,
      timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
    }).pipe(
      // The connect this check leads to skips its own read. Every answer, even a
      // failure, replaces what an older check remembered.
      Effect.tap((descriptor) =>
        Effect.gen(function* () {
          if (Option.isSome(descriptor) && descriptor.value.environmentId === environmentId) {
            checkedDescriptors.set(httpBaseUrl, {
              descriptor: descriptor.value,
              at: yield* Clock.monotonicTimeNanos,
            });
          } else {
            checkedDescriptors.delete(httpBaseUrl);
          }
          yield* remote.rememberCheckedDescriptor(httpBaseUrl, descriptor, keepsItsHost);
        }),
      ),
      Effect.map((descriptor): RouteCheck =>
        Option.exists(descriptor, (value) => value.environmentId === environmentId)
          ? "answered"
          : "silent",
      ),
      // A cached descriptor would answer for a host that cannot be reached.
      Effect.provideService(FetchHttpClient.RequestInit, { cache: "no-store" }),
      Effect.provideService(HttpClient.HttpClient, client),
    );

  const checkRoute = (entry: ConnectionCatalogEntry, route: ConnectionRoute) => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    if (httpBaseUrl === null) return Effect.succeed<RouteCheck>("unchecked");
    return checkDescriptor(httpBaseUrl, entry.target.environmentId, routeKeepsItsHost(route)).pipe(
      Effect.withSpan("ConnectionDriver.checkRoute", {
        attributes: { "connection.target.kind": route.target._tag },
      }),
    );
  };

  const checkHost = (prepared: PreparedConnection) => {
    const probeUrl =
      prepared.transport === "noise" ? prepared.probeHttpBaseUrl : prepared.httpBaseUrl;
    if (probeUrl === undefined) return Effect.succeed<RouteCheck>("unchecked");
    return checkDescriptor(
      probeUrl,
      prepared.environmentId,
      probeUrl.startsWith("https:"),
      prepared.bridgeAuth?.httpClient ?? httpClient,
    ).pipe(
      Effect.withSpan("ConnectionDriver.checkHost", {
        attributes: { "connection.target.kind": prepared.target._tag },
      }),
    );
  };

  const connectNoise = Effect.fn("ConnectionDriver.connectNoise")(function* (
    target: ConnectionTarget,
    authorize: Effect.Effect<
      { readonly key: Uint8Array; readonly connection: ApprovedNoiseConnection } | null,
      ConnectionAttemptError,
      Scope.Scope
    >,
    reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
    endpoint?: NoiseEndpointOverride,
  ) {
    const checked =
      endpoint !== undefined ? checkedDescriptors.get(endpoint.httpBaseUrl) : undefined;
    if (endpoint !== undefined) checkedDescriptors.delete(endpoint.httpBaseUrl);
    const descriptor =
      checked !== undefined &&
      checked.descriptor.environmentId === target.environmentId &&
      (yield* Clock.monotonicTimeNanos) - checked.at <= CHECKED_DESCRIPTOR_TTL_NANOS
        ? checked.descriptor
        : undefined;
    const prepared: PreparedConnection = {
      environmentId: target.environmentId,
      label: target.label,
      target,
      transport: "noise",
      httpBaseUrl: "t3noise://environment",
      ...(endpoint !== undefined ? { probeHttpBaseUrl: endpoint.httpBaseUrl } : {}),
      ...(descriptor !== undefined ? { descriptor } : {}),
      socketUrl: "t3noise://environment",
      httpAuthorization: null,
    };
    yield* reportProgress({ stage: "opening", prepared });
    const authorized = yield* authorize;
    if (authorized === null) return null;
    const { key, connection } = authorized;
    const session = yield* sessions.connect(prepared, connection);
    const mediaOrigins = yield* (
      noise?.openMediaOrigins?.(target.environmentId, key, endpoint) ?? Effect.undefined
    );
    const browserMedia = yield* (
      noise?.openBrowserMedia?.(target.environmentId, key, endpoint) ?? Effect.undefined
    );
    const connected = {
      ...prepared,
      ...(browserMedia ? { browserMedia } : {}),
      ...(mediaOrigins ? { mediaOrigins } : {}),
      noiseHttpClient: makeNoiseHttpClient(session.client),
    };
    yield* reportProgress({ stage: "synchronizing", prepared: connected, session });
    yield* session.ready;
    return { prepared: connected, session } satisfies RouteConnection;
  });

  // Addresses where a DPoP upgrade with headers did not connect, such as behind a proxy that drops
  // them. Later connects use a ticket at once. The reason can pass, so each address expires.
  const ticketAddresses = new Map<string, bigint>();
  const needsTicket = Effect.fnUntraced(function* (address: string) {
    const since = ticketAddresses.get(address);
    if (since === undefined) return false;
    if ((yield* Clock.monotonicTimeNanos) - since < TICKET_ADDRESS_TTL_NANOS) return true;
    ticketAddresses.delete(address);
    return false;
  });

  const dpopToken = ({ httpAuthorization }: PreparedConnection) =>
    httpAuthorization?._tag === "Dpop" ? httpAuthorization.accessToken : undefined;

  const probeDirectBearerHandshakeFailure = (
    prepared: PreparedConnection,
    bearerToken: string,
    transportError: ConnectionAttemptError,
  ) =>
    // Direct-header WebSockets skip /api/auth/websocket-ticket on the happy path, so
    // an HTTP 401/403 upgrade rejection surfaces as a generic transport error until probed.
    issueRemoteWebSocketTicket({
      httpBaseUrl: prepared.httpBaseUrl,
      bearerToken,
      use: "rpc",
      timeoutMs: ROUTE_CHECK_TIMEOUT_MS,
    }).pipe(
      Effect.mapError((error) =>
        mapRemoteEnvironmentError(
          error,
          prepared.target._tag === "SshConnectionTarget" ? "ssh" : "direct",
        ),
      ),
      Effect.provideService(HttpClient.HttpClient, prepared.bridgeAuth?.httpClient ?? httpClient),
      Effect.matchEffect({
        onSuccess: () => Effect.fail(transportError),
        onFailure: (mapped) =>
          Effect.fail(
            mapped._tag === "ConnectionBlockedError" &&
              (mapped.reason === "authentication" || mapped.reason === "permission")
              ? mapped
              : transportError,
          ),
      }),
    );

  type ReportProgress = (progress: ConnectionDriverProgress) => Effect.Effect<void>;

  // A LAN address can change owners while a credential is renewed or a proof is signed.
  // A ticket already issued can still be used without sending the access token again.
  const prepareRoute = Effect.fnUntraced(function* (
    entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
    options?: ConnectionDriverOptions,
  ) {
    const prepare = resolver.prepare(routeEntry(entry, route), options);
    if (routeHttpBaseUrl(route) === null || routeKeepsItsHost(route)) return yield* prepare;
    const network = networkChange;
    let issued = false;
    const moved = Effect.fail(
      new ConnectionTransientError({
        reason: "transport",
        ...translatableDetail(msg("The network changed during connection setup.")),
      }),
    );
    const onNetwork = <A, R>(effect: Effect.Effect<A, ConnectionAttemptError, R>) =>
      Effect.suspend(() =>
        Deferred.isDoneUnsafe(network)
          ? moved
          : Effect.raceFirst(
              effect.pipe(
                Effect.provideService(DpopTicketIssued, () => {
                  issued = true;
                }),
              ),
              Deferred.await(network).pipe(Effect.flatMap(() => (issued ? Effect.never : moved))),
            ),
      );
    const socket = yield* onNetwork(prepare);
    return "withHeaders" in socket
      ? { ...socket, withTicket: onNetwork(socket.withTicket) }
      : socket;
  });

  const open = Effect.fnUntraced(function* (
    reportProgress: ReportProgress,
    prepared: PreparedConnection,
  ) {
    const directBearerToken =
      prepared.socketHeaders !== undefined && prepared.httpAuthorization?._tag === "Bearer"
        ? prepared.httpAuthorization.token
        : undefined;
    const session = yield* Effect.gen(function* () {
      yield* reportProgress({ stage: "opening", prepared });
      const opened = yield* sessions.connect(prepared);
      yield* reportProgress({ stage: "synchronizing", prepared, session: opened });
      yield* opened.ready;
      const refreshBridgeTickets = prepared.bridgeAuth?.refreshTickets;
      if (refreshBridgeTickets !== undefined) {
        // Proactively rotate bridge asset tickets before their 1-hour TTL expires;
        // retry shortly on transient failure instead of waiting another 45 minutes.
        let nextDelay = Duration.minutes(45);
        yield* Effect.suspend(() => Effect.sleep(nextDelay)).pipe(
          Effect.andThen(
            refreshBridgeTickets().pipe(
              Effect.match({
                onFailure: () => {
                  nextDelay = Duration.minutes(1);
                },
                onSuccess: () => {
                  nextDelay = Duration.minutes(45);
                },
              }),
            ),
          ),
          Effect.forever,
          Effect.forkScoped,
        );
      }
      return opened;
    }).pipe(
      Effect.catchIf(
        (error) =>
          directBearerToken !== undefined &&
          error._tag === "ConnectionTransientError" &&
          error.reason === "transport",
        (transportError) =>
          probeDirectBearerHandshakeFailure(prepared, directBearerToken!, transportError),
      ),
    );
    return { prepared, session } satisfies RouteConnection;
  });

  // No request has shown that the host accepts a DPoP credential before an upgrade carries it, and
  // a refused upgrade does not say why. So the ticket path runs as it does without headers, and
  // only its socket waits, until the one with headers has failed or is slow.
  const openWithHeadersOrTicket = Effect.fnUntraced(function* (
    reportProgress: ReportProgress,
    address: string,
    network: Deferred.Deferred<void>,
    { withHeaders, withTicket }: RemoteEnvironmentAuthorization.HeadersOrTicket<PreparedConnection>,
  ) {
    const scope = yield* Scope.Scope;
    const headerScope = yield* Scope.fork(scope);
    const ticketScope = yield* Scope.fork(scope);
    let first: RouteConnection | undefined;
    let ticketOpens = false;
    // First, so that it signs and leaves at the moment it would without headers. "synchronizing"
    // gives the attempt more time, once per route. It is reported when the ticket is there, as
    // without headers, and not again for the socket that uses it.
    const ticket = yield* withTicket.pipe(
      Effect.tap((prepared) =>
        reportProgress({
          stage: "synchronizing",
          prepared,
          ...(first === undefined ? {} : { session: first.session }),
        }),
      ),
      Effect.forkIn(ticketScope, { startImmediately: true }),
    );
    const socketScope = yield* Scope.fork(headerScope);
    const headerSocket = yield* Effect.gen(function* () {
      const prepared = yield* withHeaders;
      // Signing took longer than this socket may be late.
      if (ticketOpens) return Option.none();
      const session = yield* sessions.connect(prepared).pipe(Scope.provide(socketScope));
      first = { prepared, session };
      yield* reportProgress({ stage: "opening", prepared, session });
      yield* session.socketOpened;
      return Option.some(first);
    }).pipe(
      // The address may be another machine's now, so a token that has not arrived stays here. The
      // ticket path sends none after its request.
      Effect.raceFirst(
        Deferred.await(network).pipe(
          Effect.andThen(Scope.close(socketScope, Exit.void)),
          Effect.as(Option.none()),
        ),
      ),
      Effect.flatMap(Effect.fromOption),
      Effect.forkIn(headerScope, { startImmediately: true }),
    );

    const inTime = Effect.timeoutOption(HEADER_SOCKET_PATIENCE);
    const failedOrSlow = Fiber.join(headerSocket).pipe(
      inTime,
      Effect.flatMap((opened) =>
        Option.isNone(opened) ? Effect.succeedNone : opened.value.session.ready.pipe(inTime),
      ),
      Effect.catch(() => Effect.succeedNone),
      Effect.flatMap((ready) => (Option.isNone(ready) ? Clock.monotonicTimeNanos : Effect.never)),
      Effect.map((now) => {
        // Leaving the network says nothing about the headers.
        if (!Deferred.isDoneUnsafe(network)) ticketAddresses.set(address, now);
      }),
      // A closed Android app has no timers, so there the socket with the ticket does not wait.
      Effect.raceFirst(appClosed),
    );
    const ticketSocket = Effect.gen(function* () {
      // A transient ticket failure says nothing about a header socket still within its budget.
      // Authentication and permission errors must still stop both paths immediately.
      const ticketResult = Fiber.join(ticket).pipe(
        Effect.catchIf(RemoteEnvironmentAuthorization.canWaitForPendingTicket, Effect.succeed),
      );
      const [prepared] = yield* Effect.all([ticketResult, failedOrSlow], {
        concurrency: "unbounded",
      });
      if ("_tag" in prepared) return yield* prepared;
      // A token that had to be replaced was the reason, not the headers.
      if (first !== undefined && dpopToken(prepared) !== dpopToken(first.prepared)) {
        ticketAddresses.delete(address);
      }
      ticketOpens = true;
      const session = yield* sessions.connect(prepared);
      yield* reportProgress({ stage: "opening", prepared, session });
      yield* session.socketOpened;
      return { prepared, session } satisfies RouteConnection;
    });

    const { opened, loser } = yield* Effect.raceFirst(
      ticketSocket.pipe(
        Scope.provide(ticketScope),
        Effect.map((opened) => ({ opened, loser: headerScope })),
      ),
      Fiber.join(headerSocket).pipe(
        Effect.tap(({ session }) => session.ready),
        Effect.map((opened) => ({ opened, loser: ticketScope })),
        Effect.catch(() => Effect.never),
      ),
    );
    yield* Scope.close(loser, Exit.void);
    if (loser === ticketScope) ticketAddresses.delete(address);
    yield* opened.session.ready;
    return opened;
  });

  const connect = Effect.fn("ConnectionDriver.connect")(function* (
    entry: ConnectionCatalogEntry,
    reportProgress: (progress: ConnectionDriverProgress) => Effect.Effect<void>,
    options?: ConnectionDriverOptions,
  ) {
    const target = entry.target;
    yield* Effect.annotateCurrentSpan({
      "connection.environment.id": target.environmentId,
      "connection.target.kind": target._tag,
      "connection.route.count": connectionRoutes(entry).length,
    });
    yield* reportProgress({ stage: "preparing" });
    if (noise !== null) {
      const key = yield* noise.readPin(target.environmentId);
      if (key !== null) {
        // A pin belongs to the environment, including every alternate route in its catalog entry.
        const connected = yield* connectNoise(
          new RelayConnectionTarget({
            environmentId: target.environmentId,
            label: target.label,
          }),
          noise
            .open(target.environmentId, key)
            .pipe(Effect.map((connection) => ({ key, connection }))),
          reportProgress,
        );
        return { ...connected!, refusedRouteIds: [] };
      }
    }
    // Routes learned through T3 Connect must not bypass its encryption policy.
    // A real LAN address is not part of that policy: it stays on the local
    // network instead of traversing the relay tunnel.
    const routedEntry =
      noise?.openRelay && hasRelayRoute(entry)
        ? entryWithRoutes(
            entry,
            connectionRoutes(entry).filter((route) => !isRelayEncryptionRestrictedRoute(route)),
          )
        : entry;
    const observeCheckRoute = (route: ConnectionRoute) =>
      checkRoute(routedEntry, route).pipe(
        Effect.tap((check) =>
          check !== "unchecked" && options?.onRouteChecked !== undefined
            ? options.onRouteChecked(connectionRouteId(route.target), check)
            : Effect.void,
        ),
      );
    return yield* connectOverRoutes(
      routedEntry,
      (route) =>
        Effect.gen(function* () {
          if (!noise?.openRelay || !isOrdinaryConnectRoute(route)) {
            return yield* observeCheckRoute(route);
          }
          const check = yield* observeCheckRoute(route);
          if (check !== "answered") return check;
          const profile = Option.getOrNull(route.profile);
          const probe: NoiseDirectEndpointProbe | undefined =
            noise.probeDirectEndpoint && profile?._tag === "BearerConnectionProfile"
              ? yield* noise.probeDirectEndpoint(
                  routedEntry.target.environmentId,
                  profile.httpBaseUrl,
                )
              : undefined;
          // An unpinned or mismatched LAN host must not consume a relay mint or mask the
          // relay's approval code, so keep it silent until it can prove the host key.
          return probe === "unprepared" || probe === "refused" ? "silent" : check;
        }),
      Effect.fnUntraced(function* (route) {
        yield* reportProgress({ stage: "preparing", target: route.target });
        if (noise?.openRelay && isOrdinaryConnectRoute(route)) {
          const profile = Option.getOrNull(route.profile);
          if (profile?._tag === "BearerConnectionProfile") {
            const endpoint = {
              httpBaseUrl: profile.httpBaseUrl,
              wsBaseUrl: profile.wsBaseUrl,
            };
            const encrypted = yield* connectNoise(
              route.target,
              noise.openRelay(route.target.environmentId, endpoint),
              reportProgress,
              endpoint,
            );
            if (encrypted !== null) return encrypted;
          }
        }
        if (route.target._tag === "RelayConnectionTarget" && noise?.openRelay) {
          const encrypted = yield* connectNoise(
            route.target,
            noise.openRelay(route.target.environmentId),
            reportProgress,
          );
          if (encrypted !== null) return encrypted;
        }
        // From before the address is checked, so that a renewed token does not outlive the check.
        const network = networkChange;
        // A failed route must not be blamed for time the next route's check spends.
        const socket = yield* prepareRoute(entry, route, options).pipe(
          Effect.tapError(() => reportProgress({ stage: "preparing" })),
        );
        const address = routeHttpBaseUrl(route);
        const { prepared, session } =
          "withHeaders" in socket &&
          address !== null &&
          !(yield* needsTicket(address)) &&
          !Deferred.isDoneUnsafe(network) &&
          // There the socket with the ticket does not wait, so this one would be wasted.
          appState?.current() !== "background"
            ? yield* openWithHeadersOrTicket(reportProgress, address, network, socket)
            : yield* open(reportProgress, yield* ConnectionResolver.withTicket(socket));
        // The server closes a socket when its session expires, unless the same key renewed it.
        if (prepared.httpAuthorization?._tag === "Dpop") {
          yield* remote
            .renewDpopBeforeExpiry({
              expectedEnvironmentId: prepared.environmentId,
              expiresAtEpochMs: prepared.httpAuthorization.expiresAtEpochMs,
              ...(prepared.httpAuthorization.directConnection
                ? { directConnection: prepared.httpAuthorization.directConnection }
                : prepared.target._tag === "RelayConnectionTarget"
                  ? {}
                  : { directEndpoint: { httpBaseUrl: prepared.httpBaseUrl } }),
              ...(prepared.bridgeAuth?.httpClient !== undefined
                ? { httpClient: prepared.bridgeAuth.httpClient }
                : {}),
            })
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not renew the connection's credential.", { error }),
              ),
              Effect.forkScoped,
            );
        }
        return { prepared, session } satisfies RouteConnection;
      }),
      routeOrder,
      options,
    );
  });

  const preflight = Effect.fn("ConnectionDriver.preflight")(function* (
    entry: ConnectionCatalogEntry,
    route: ConnectionRoute,
  ) {
    if (noise !== null) {
      const pin = yield* noise.readPin(entry.target.environmentId).pipe(Effect.result);
      if (pin._tag === "Failure" || pin.success !== null) return "unchecked" as const;
      if (
        noise.openRelay &&
        (route.target._tag === "RelayConnectionTarget" || isRelayEncryptionRestrictedRoute(route))
      )
        return "unchecked" as const;
    }
    if (noise?.openRelay && isOrdinaryConnectRoute(route)) {
      const check = sendsTokenInClear(connectionRoutes(entry), route)
        ? ("silent" as const)
        : yield* checkRoute(entry, route);
      if (check !== "answered") return check;
      const profile = Option.getOrNull(route.profile);
      const probe: NoiseDirectEndpointProbe | undefined =
        noise.probeDirectEndpoint && profile?._tag === "BearerConnectionProfile"
          ? yield* noise.probeDirectEndpoint(entry.target.environmentId, profile.httpBaseUrl)
          : undefined;
      if (probe === undefined) return "ready";
      if (probe !== "compatibility") return probe;
      return yield* preflightRoute(
        Effect.succeed("answered" as const),
        prepareRoute(entry, route).pipe(Effect.flatMap(ConnectionResolver.withTicket)),
      );
    }
    return yield* preflightRoute(
      sendsTokenInClear(connectionRoutes(entry), route)
        ? Effect.succeed("silent" as const)
        : checkRoute(entry, route),
      prepareRoute(entry, route).pipe(Effect.flatMap(ConnectionResolver.withTicket)),
    );
  });

  return ConnectionDriver.of({ connect, preflight, checkHost });
});

export const layer = Layer.effect(ConnectionDriver, make);
