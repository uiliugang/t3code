import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";

import { CloudSession } from "../platform/capabilities.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import { BearerConnectionProfile, type ConnectionCatalogEntry } from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionTransientError,
  RelayConnectionTarget,
  type SupervisorConnectionState,
} from "./model.ts";
import { connectionRouteId } from "./routes.ts";
import * as EnvironmentSupervisor from "./supervisor.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const environmentId = EnvironmentId.make("environment-1");
const RELAY = new RelayConnectionTarget({ environmentId, label: "Host" });
const LEARNED = new BearerConnectionTarget({
  environmentId,
  label: "Host",
  connectionId: "learned:environment-1:https://old.example.test",
});
const RELAY_ENTRY: ConnectionCatalogEntry = {
  target: RELAY,
  profile: Option.none(),
  enabled: true,
};
const LEARNED_THEN_RELAY_ENTRY: ConnectionCatalogEntry = {
  target: LEARNED,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: LEARNED.connectionId,
      environmentId,
      label: "Host",
      httpBaseUrl: "https://old.example.test/",
      wsBaseUrl: "wss://old.example.test/",
      learned: true,
      authorization: "t3-connect",
    }),
  ),
  alternateRoutes: [{ target: RELAY, profile: Option.none() }],
  enabled: true,
};

const DIRECT_ENTRY: ConnectionCatalogEntry = {
  target: LEARNED,
  enabled: true,
  profile: Option.some(
    new BearerConnectionProfile({
      connectionId: LEARNED.connectionId,
      environmentId,
      label: "Host",
      httpBaseUrl: "https://old.example.test/",
      wsBaseUrl: "wss://old.example.test/",
    }),
  ),
};

function makeRelayLease(): ConnectionDriver.EnvironmentConnectionLease {
  return {
    prepared: {
      environmentId,
      label: "Host",
      httpBaseUrl: "https://host.example.test",
      socketUrl: "wss://host.example.test/ws",
      httpAuthorization: null,
      target: RELAY,
    },
    session: {
      client: {} as WsRpcProtocolClient,
      initialConfig: Effect.never,
      subscribeServerConfig: () => Stream.never,
      ready: Effect.void,
      probe: Effect.never,
      socketOpened: Effect.void,
      inboundFrames: Effect.succeed(0),
      awaitingReply: Effect.succeed(false),
      closed: Effect.never,
    },
    refusedRouteIds: [],
  };
}

function makeVisibility(initiallyVisible: boolean, onListenerCount?: (count: number) => void) {
  let visible = initiallyVisible;
  const listeners = new Set<(visible: boolean) => void>();
  return {
    source: {
      current: () => visible,
      onChange: (listener: (visible: boolean) => void) => {
        listeners.add(listener);
        onListenerCount?.(listeners.size);
        return () => {
          listeners.delete(listener);
          onListenerCount?.(listeners.size);
        };
      },
    } satisfies ConnectionWakeups.ClientVisibilitySource,
    set(next: boolean) {
      visible = next;
      for (const listener of listeners) listener(next);
    },
    listenerCount: () => listeners.size,
  };
}

function makeSupervisorLayer(
  visibility: ConnectionWakeups.ClientVisibilitySource,
  preflight: () => Effect.Effect<ConnectionDriver.RoutePreflight>,
  changes: Stream.Stream<ConnectionWakeups.ConnectionWakeup> = Stream.never,
  connect: ConnectionDriver.ConnectionDriver["Service"]["connect"] = () =>
    Effect.succeed(makeRelayLease()),
  checkHost: ConnectionDriver.ConnectionDriver["Service"]["checkHost"] = () =>
    Effect.succeed("unchecked"),
) {
  return Layer.mergeAll(
    Layer.succeed(
      Connectivity.Connectivity,
      Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
    ),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({ changes, visibility }),
    ),
    Layer.succeed(
      ConnectionDriver.ConnectionDriver,
      ConnectionDriver.ConnectionDriver.of({
        connect,
        preflight,
        checkHost,
      }),
    ),
  );
}

const awaitConnectedState = (
  state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>,
  generation: number,
) =>
  SubscriptionRef.changes(state).pipe(
    Stream.filter((current) => current.phase === "connected" && current.generation === generation),
    Stream.runHead,
  );

const awaitAvailableState = (state: SubscriptionRef.SubscriptionRef<SupervisorConnectionState>) =>
  SubscriptionRef.changes(state).pipe(
    Stream.filter((current) => current.phase === "available"),
    Stream.runHead,
  );

const settle = Effect.gen(function* () {
  yield* Effect.yieldNow;
  yield* Effect.yieldNow;
  yield* Effect.yieldNow;
  yield* Effect.yieldNow;
  yield* Effect.yieldNow;
  yield* Effect.yieldNow;
});

it.effect(
  "loading credentials keeps a live relay session while changing accounts replaces it",
  () =>
    Effect.gen(function* () {
      const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(
          makeSupervisorLayer(
            makeVisibility(true).source,
            () => Effect.succeed("silent"),
            Stream.fromQueue(wakeups),
          ),
        ),
      );
      yield* awaitConnectedState(supervisor.state, 1);
      yield* Queue.offer(wakeups, "credentials-loaded");
      yield* TestClock.adjust("1 second");
      expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
        phase: "connected",
        generation: 1,
      });
      yield* Queue.offer(wakeups, "credentials-changed");
      yield* awaitConnectedState(supervisor.state, 2);
    }),
);

it.effect.each(["before", "during"] as const)(
  "signing out cancels a relay replacement %s adoption",
  (when) =>
    Effect.gen(function* () {
      const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
      const started = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const probed = yield* Deferred.make<void>();
      const direct = makeRelayLease();
      let dials = 0;
      const supervisor = yield* EnvironmentSupervisor.make(DIRECT_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(
          makeSupervisorLayer(
            makeVisibility(true).source,
            () => Effect.succeed("silent"),
            Stream.fromQueue(wakeups),
            () =>
              ++dials === 1
                ? Effect.succeed({
                    ...direct,
                    prepared: { ...direct.prepared, target: LEARNED },
                    session: {
                      ...direct.session,
                      probe: Deferred.succeed(probed, undefined).pipe(Effect.andThen(Effect.never)),
                    },
                  })
                : Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
                  ),
          ),
        ),
      );
      yield* awaitConnectedState(supervisor.state, 1);
      yield* supervisor.updateEntry!({ ...DIRECT_ENTRY, alternateRoutes: [RELAY_ENTRY] });
      yield* Queue.offer(wakeups, "application-active-long");
      yield* Deferred.await(probed);
      yield* TestClock.adjust("200 millis");
      expect(yield* Deferred.isDone(started)).toBe(true);
      if (when === "during") {
        yield* TestClock.adjust("1500 millis");
        expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connecting");
        expect(dials).toBe(2);
      }
      yield* Queue.offer(wakeups, "credentials-changed");
      yield* TestClock.adjust(0);
      expect(yield* Deferred.isDone(cancelled)).toBe(true);
      if (when === "before")
        expect(yield* SubscriptionRef.get(supervisor.state)).toMatchObject({
          phase: "connected",
          generation: 1,
        });
    }),
);

it.effect("signing out during an adopted host check cancels it before the relay dials", () =>
  Effect.gen(function* () {
    const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
    const probe = yield* Deferred.make<never, ConnectionTransientError>();
    const checking = yield* Deferred.make<void>();
    const cancelled = yield* Deferred.make<void>();
    let identity = Option.some({ accountId: "account-1" });
    let dials = 0;
    const lease = makeRelayLease();
    const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(
      Effect.provide(
        makeSupervisorLayer(
          makeVisibility(true).source,
          () => Effect.succeed("silent"),
          Stream.fromQueue(wakeups),
          () =>
            Effect.sync(() => {
              dials++;
              return { ...lease, session: { ...lease.session, probe: Deferred.await(probe) } };
            }),
          () =>
            Deferred.succeed(checking, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
            ),
        ),
      ),
      Effect.provideService(CloudSession, {
        identity: Effect.sync(() => identity),
        clerkToken: Effect.never,
      }),
    );
    yield* awaitConnectedState(supervisor.state, 1);
    yield* Queue.offer(wakeups, "application-active-probe");
    yield* TestClock.adjust(0);
    yield* TestClock.adjust("200 millis");
    expect(yield* Deferred.isDone(checking)).toBe(true);
    yield* Deferred.fail(
      probe,
      new ConnectionTransientError({ reason: "transport", detail: "Closed." }),
    );
    yield* TestClock.adjust(0);
    expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("connecting");
    identity = Option.none();
    yield* Queue.offer(wakeups, "credentials-changed");
    yield* TestClock.adjust(0);
    expect(yield* Deferred.isDone(cancelled)).toBe(true);
    expect((yield* SubscriptionRef.get(supervisor.state)).lastFailure?.reason).toBe(
      "session-pending",
    );
    yield* TestClock.adjust("1 second");
    expect(dials).toBe(1);
  }),
);

it.effect.each(["pinned", "independent"] as const)(
  "loading credentials only wakes a direct route that needs the account (%s)",
  (mode) =>
    Effect.gen(function* () {
      const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
      let dials = 0;
      const supervisor = yield* EnvironmentSupervisor.make(DIRECT_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(
          makeSupervisorLayer(
            makeVisibility(true).source,
            () => Effect.succeed("silent"),
            Stream.fromQueue(wakeups),
            (_entry, report) =>
              Effect.gen(function* () {
                dials++;
                if (mode === "independent")
                  return yield* new ConnectionTransientError({
                    reason: "network",
                    detail: "Offline.",
                  });
                yield* report({
                  stage: "opening",
                  prepared: { ...makeRelayLease().prepared, transport: "noise" },
                });
                if (dials === 1)
                  return yield* new ConnectionTransientError({
                    reason: "session-pending",
                    detail: "No account.",
                  });
                return yield* Effect.never;
              }),
          ),
        ),
      );
      yield* TestClock.adjust(0);
      expect((yield* SubscriptionRef.get(supervisor.state)).phase).toBe("backoff");
      yield* Queue.offer(wakeups, "credentials-loaded");
      yield* TestClock.adjust(0);
      expect(dials).toBe(mode === "pinned" ? 2 : 1);
      if (mode === "pinned") {
        yield* Queue.offer(wakeups, "credentials-changed");
        yield* TestClock.adjust(0);
        expect(dials).toBe(3);
      }
    }),
);

it.effect("only an attempt that missed the account restarts when credentials load", () =>
  Effect.gen(function* () {
    const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
    let dials = 0;
    yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, { initiallyDesired: true }).pipe(
      Effect.provide(
        makeSupervisorLayer(
          makeVisibility(true).source,
          () => Effect.succeed("silent"),
          Stream.fromQueue(wakeups),
          (_entry, _report, options) => {
            if (++dials === 1)
              options?.onRouteFailure?.(
                new ConnectionTransientError({ reason: "session-pending", detail: "No account." }),
              );
            return Effect.never;
          },
        ),
      ),
    );
    yield* TestClock.adjust(0);
    expect(dials).toBe(1);
    for (let i = 0; i < 2; i++) {
      yield* Queue.offer(wakeups, "credentials-loaded");
      yield* TestClock.adjust(0);
      expect(dials).toBe(2);
    }
  }),
);

it.effect("a resume does not adopt a route withdrawn while its replacement connected", () =>
  Effect.gen(function* () {
    const wakeups = yield* Queue.unbounded<ConnectionWakeups.ConnectionWakeup>();
    const probed = yield* Deferred.make<void>();
    const replacementDialing = yield* Deferred.make<void>();
    const finishReplacement = yield* Deferred.make<void>();
    let dials = 0;

    const dependencies = Layer.mergeAll(
      Layer.succeed(
        Connectivity.Connectivity,
        Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
      ),
      Layer.succeed(
        ConnectionWakeups.ConnectionWakeups,
        ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.fromQueue(wakeups) }),
      ),
      Layer.succeed(
        ConnectionDriver.ConnectionDriver,
        ConnectionDriver.ConnectionDriver.of({
          connect: () =>
            Effect.gen(function* () {
              dials += 1;
              const dial = dials;
              // The relay stops answering, so the resume's replacement falls back to the other route.
              const target = dial === 2 ? LEARNED : RELAY;
              if (dial === 2) {
                yield* Deferred.succeed(replacementDialing, undefined);
                yield* Deferred.await(finishReplacement);
              }
              return {
                prepared: {
                  environmentId,
                  label: "Host",
                  httpBaseUrl: "https://host.example.test",
                  socketUrl: "wss://host.example.test/ws",
                  httpAuthorization: null,
                  target,
                },
                session: {
                  client: {} as WsRpcProtocolClient,
                  initialConfig: Effect.never,
                  subscribeServerConfig: () => Stream.never,
                  ready: Effect.void,
                  probe: Deferred.succeed(probed, undefined).pipe(Effect.andThen(Effect.never)),
                  socketOpened: Effect.void,
                  inboundFrames: Effect.succeed(0),
                  awaitingReply: Effect.succeed(false),
                  closed: Effect.never,
                },
                refusedRouteIds: [],
              };
            }),
          preflight: () => Effect.succeed("silent"),
          checkHost: () => Effect.succeed("unchecked"),
        }),
      ),
    );

    const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(Effect.provide(dependencies));
    const connected = (generation: number) =>
      SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((state) => state.phase === "connected" && state.generation === generation),
        Stream.runHead,
      );

    yield* connected(1);
    yield* Queue.offer(wakeups, "application-active-probe");
    yield* Deferred.await(probed);
    yield* TestClock.adjust("150 millis");
    yield* Deferred.await(replacementDialing);

    yield* supervisor.updateEntry!(RELAY_ENTRY);
    yield* Deferred.succeed(finishReplacement, undefined);
    yield* connected(2);

    const active = Option.getOrThrow(yield* SubscriptionRef.get(supervisor.prepared));
    expect(connectionRouteId(active.target)).toBe(connectionRouteId(RELAY));
  }),
);

it.effect("pauses better-route checks while the page is hidden and catches up on return", () =>
  Effect.gen(function* () {
    const listeners = yield* Queue.unbounded<number>();
    const checks = yield* Queue.unbounded<{
      readonly call: number;
      readonly visible: boolean;
      readonly at: number;
    }>();
    let calls = 0;
    const visibility = makeVisibility(true, (count) => Queue.offerUnsafe(listeners, count));
    const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(
      Effect.provide(
        makeSupervisorLayer(visibility.source, () =>
          Effect.gen(function* () {
            calls += 1;
            yield* Queue.offer(checks, {
              call: calls,
              visible: visibility.source.current(),
              at: yield* Clock.currentTimeMillis,
            });
            return "unprepared" as const;
          }),
        ),
      ),
    );
    yield* awaitConnectedState(supervisor.state, 1);
    expect(yield* Queue.take(listeners)).toBe(1);
    yield* settle;

    yield* TestClock.adjust("60 seconds");
    yield* settle;
    expect(yield* Queue.take(checks)).toEqual({ call: 1, visible: true, at: 60_000 });

    visibility.set(false);
    yield* settle;
    yield* TestClock.adjust("31 minutes");
    yield* settle;
    expect(calls).toBe(1);

    visibility.set(true);
    yield* settle;
    expect(yield* Queue.take(checks)).toEqual({ call: 2, visible: true, at: 1_920_000 });
    yield* TestClock.adjust("60 seconds");
    yield* settle;
    expect(yield* Queue.take(checks)).toEqual({ call: 3, visible: true, at: 1_980_000 });
  }),
);

it.effect(
  "keeps silent-route backoff across a short hide and rechecks an expired route on return",
  () =>
    Effect.gen(function* () {
      const listeners = yield* Queue.unbounded<number>();
      const checks = yield* Queue.unbounded<{
        readonly call: number;
        readonly visible: boolean;
        readonly at: number;
      }>();
      let calls = 0;
      const visibility = makeVisibility(true, (count) => Queue.offerUnsafe(listeners, count));
      const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(
          makeSupervisorLayer(visibility.source, () =>
            Effect.gen(function* () {
              calls += 1;
              yield* Queue.offer(checks, {
                call: calls,
                visible: visibility.source.current(),
                at: yield* Clock.currentTimeMillis,
              });
              return "silent" as const;
            }),
          ),
        ),
      );
      yield* awaitConnectedState(supervisor.state, 1);
      expect(yield* Queue.take(listeners)).toBe(1);
      yield* settle;

      yield* TestClock.adjust("60 seconds");
      yield* settle;
      expect(yield* Queue.take(checks)).toEqual({ call: 1, visible: true, at: 60_000 });

      // Hidden and back within the 120s silent-route backoff: no new probe.
      visibility.set(false);
      yield* settle;
      yield* TestClock.adjust("30 seconds");
      yield* settle;
      visibility.set(true);
      yield* settle;
      yield* TestClock.adjust("60 seconds");
      yield* settle;
      yield* TestClock.adjust("60 seconds");
      yield* settle;
      expect(yield* Queue.take(checks)).toEqual({ call: 2, visible: true, at: 210_000 });

      // Hidden past the backoff: the route is checked as soon as the page returns.
      visibility.set(false);
      yield* settle;
      yield* TestClock.adjust("31 minutes");
      yield* settle;
      visibility.set(true);
      yield* settle;
      expect(yield* Queue.take(checks)).toEqual({ call: 3, visible: true, at: 2_070_000 });
    }),
);

it.effect("starts better-route checks at the first show when a connection opens hidden", () =>
  Effect.gen(function* () {
    const listeners = yield* Queue.unbounded<number>();
    const checks = yield* Queue.unbounded<{
      readonly call: number;
      readonly visible: boolean;
      readonly at: number;
    }>();
    let calls = 0;
    const visibility = makeVisibility(false, (count) => Queue.offerUnsafe(listeners, count));
    const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
      initiallyDesired: true,
    }).pipe(
      Effect.provide(
        makeSupervisorLayer(visibility.source, () =>
          Effect.gen(function* () {
            calls += 1;
            yield* Queue.offer(checks, {
              call: calls,
              visible: visibility.source.current(),
              at: yield* Clock.currentTimeMillis,
            });
            return "unprepared" as const;
          }),
        ),
      ),
    );
    yield* awaitConnectedState(supervisor.state, 1);
    expect(yield* Queue.take(listeners)).toBe(1);
    yield* settle;

    yield* TestClock.adjust("5 minutes");
    yield* settle;
    expect(calls).toBe(0);

    visibility.set(true);
    yield* settle;
    expect(yield* Queue.take(checks)).toEqual({ call: 1, visible: true, at: 300_000 });
    yield* TestClock.adjust("60 seconds");
    yield* settle;
    expect(yield* Queue.take(checks)).toEqual({ call: 2, visible: true, at: 360_000 });
  }),
);

it.effect(
  "unsubscribes visibility listeners when the lease ends and when the supervisor scope closes",
  () =>
    Effect.gen(function* () {
      const counts = yield* Queue.unbounded<number>();
      const visibility = makeVisibility(true, (count) => Queue.offerUnsafe(counts, count));
      const scope = yield* Scope.make();
      const supervisor = yield* EnvironmentSupervisor.make(LEARNED_THEN_RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(makeSupervisorLayer(visibility.source, () => Effect.succeed("unprepared"))),
        Effect.provideService(Scope.Scope, scope),
      );
      yield* awaitConnectedState(supervisor.state, 1);
      expect(yield* Queue.take(counts)).toBe(1);

      yield* supervisor.disconnect;
      yield* awaitAvailableState(supervisor.state);
      expect(yield* Queue.take(counts)).toBe(0);
      expect(visibility.listenerCount()).toBe(0);

      yield* supervisor.connect;
      yield* awaitConnectedState(supervisor.state, 2);
      expect(yield* Queue.take(counts)).toBe(1);

      yield* Scope.close(scope, Exit.void);
      expect(yield* Queue.take(counts)).toBe(0);
      expect(visibility.listenerCount()).toBe(0);
    }),
);

it.effect(
  "uses fast 1s/2s retry backoff for the first two endpoint-unavailable failures after a live foreground drop, then steps to 5s base",
  () =>
    Effect.gen(function* () {
      const closed = yield* Deferred.make<never, ConnectionTransientError>();
      const backoffs = yield* Queue.unbounded<{
        readonly attempt: number;
        readonly delayMs: number;
        readonly retryAt: number;
      }>();
      let dials = 0;
      const lease = makeRelayLease();
      const visibility = makeVisibility(true);
      const supervisor = yield* EnvironmentSupervisor.make(RELAY_ENTRY, {
        initiallyDesired: true,
      }).pipe(
        Effect.provide(
          makeSupervisorLayer(
            visibility.source,
            () => Effect.succeed("silent"),
            Stream.never,
            () => {
              dials += 1;
              if (dials === 1) {
                return Effect.succeed({
                  ...lease,
                  session: { ...lease.session, closed: Deferred.await(closed) },
                });
              }
              return Effect.fail(
                new ConnectionTransientError({
                  reason: "endpoint-unavailable",
                  detail: "Bad Gateway",
                  httpStatus: 502,
                }),
              );
            },
          ),
        ),
      );
      yield* SubscriptionRef.changes(supervisor.state).pipe(
        Stream.filter((current) => current.phase === "backoff" && current.retryAt !== null),
        Stream.runForEach((current) =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            yield* Queue.offer(backoffs, {
              attempt: current.attempt,
              delayMs: current.retryAt! - now,
              retryAt: current.retryAt!,
            });
          }),
        ),
        Effect.forkScoped,
      );
      yield* awaitConnectedState(supervisor.state, 1);

      // Drop the live foreground session -> session-loss fast backoff (~125-250ms).
      yield* Deferred.fail(
        closed,
        new ConnectionTransientError({
          reason: "transport",
          detail: "Socket closed",
          disconnectKind: "socket_close",
          socketCloseCode: 1006,
        }),
      );
      const lossBackoff = yield* Queue.take(backoffs);
      expect(lossBackoff.delayMs).toBeLessThanOrEqual(500);

      // Advance exactly to the session-loss retry -> 1st 502 uses 1s fast base ([1000, 2000]).
      yield* TestClock.adjust(`${lossBackoff.delayMs} millis`);
      const first502 = yield* Queue.take(backoffs);
      expect(dials).toBe(2);
      expect(first502.delayMs).toBeGreaterThanOrEqual(1_000);
      expect(first502.delayMs).toBeLessThanOrEqual(2_000);

      // Advance exactly to 2nd 502 -> uses 2s fast base ([2000, 4000]).
      yield* TestClock.adjust(`${first502.delayMs} millis`);
      const second502 = yield* Queue.take(backoffs);
      expect(dials).toBe(3);
      expect(second502.delayMs).toBeGreaterThanOrEqual(2_000);
      expect(second502.delayMs).toBeLessThanOrEqual(4_000);

      // Advance exactly to 3rd 502 -> steps smoothly into normal 5s base ([5000, 10000]).
      yield* TestClock.adjust(`${second502.delayMs} millis`);
      const third502 = yield* Queue.take(backoffs);
      expect(dials).toBe(4);
      expect(third502.delayMs).toBeGreaterThanOrEqual(5_000);
      expect(third502.delayMs).toBeLessThanOrEqual(10_000);
    }),
);
