import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  layer,
  observeBackgroundActivitySubscription,
  retainedBackgroundScopes,
} from "./backgroundActivityReporter.ts";

describe("wasRecentlyInteracted", () => {
  it.effect("retains an observed subscription until its returned finalizer runs", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-observation-test");
      const scope = { type: "vcs-status" as const, cwd: "/repo" };
      const releasePassive = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: scope.cwd, includeRemote: false },
      });
      expect(retainedBackgroundScopes(environmentId)).toEqual([]);
      const release = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: scope.cwd },
      });

      expect(retainedBackgroundScopes(environmentId)).toEqual([scope]);

      yield* releasePassive;
      expect(retainedBackgroundScopes(environmentId)).toEqual([scope]);

      yield* release;
      expect(retainedBackgroundScopes(environmentId)).toEqual([]);
    }),
  );

  it.effect("keeps delimiter-containing environment and scope values distinct", () =>
    Effect.gen(function* () {
      const firstEnvironmentId = EnvironmentId.make("a");
      const secondEnvironmentId = EnvironmentId.make("a:vcs-status:b");
      const releaseFirst = yield* observeBackgroundActivitySubscription({
        environmentId: firstEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "b:vcs-status:c" },
      });
      const releaseSecond = yield* observeBackgroundActivitySubscription({
        environmentId: secondEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "c" },
      });

      expect(retainedBackgroundScopes(firstEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "b:vcs-status:c" },
      ]);
      expect(retainedBackgroundScopes(secondEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "c" },
      ]);

      yield* Effect.all([releaseFirst, releaseSecond]);
    }),
  );
});

const connectedState = {
  desired: true,
  network: "online" as const,
  phase: "connected" as const,
  stage: null,
  attempt: 0,
  generation: 0,
  lastFailure: null,
  retryAt: null,
  refusedRouteIds: [],
};

describe("layer", () => {
  beforeEach(() => {
    const target = new EventTarget();
    const listeners = {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
    };
    vi.stubGlobal("window", {
      ...listeners,
      localStorage: { getItem: () => "client", setItem: () => undefined },
    });
    vi.stubGlobal("document", { ...listeners, visibilityState: "visible", hasFocus: () => true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // As when an environment's connection is torn down while its report is in flight.
  it.effect("keeps reporting after a report is interrupted", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        state: () => Effect.succeed(connectedState),
        stateChanges: () => Stream.empty,
        run: () => {
          calls += 1;
          return calls === 1 ? Effect.failCause(Cause.interrupt()) : Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      yield* TestClock.adjust("25 seconds");
      expect(calls).toBe(2);
    }),
  );

  it.effect("keeps reporting after a report never settles", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        state: () => Effect.succeed(connectedState),
        stateChanges: () => Stream.empty,
        run: () => {
          calls += 1;
          return calls === 1 ? Effect.never : Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      yield* TestClock.adjust("25 seconds");
      expect(calls).toBe(2);
    }),
  );

  it.effect("reports only to environments whose connection is established", () => {
    return Effect.gen(function* () {
      const connected = EnvironmentId.make("environment-connected");
      const offline = EnvironmentId.make("environment-offline");
      const entries = yield* SubscriptionRef.make(
        new Map([
          [connected, {}],
          [offline, {}],
        ]),
      );
      const reports: Array<EnvironmentId> = [];
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        state: (environmentId: EnvironmentId) =>
          Effect.succeed(
            environmentId === connected
              ? { ...connectedState, phase: "connected" }
              : { ...connectedState, phase: "offline" },
          ),
        stateChanges: () => Stream.empty,
        run: (environmentId: EnvironmentId) => {
          reports.push(environmentId);
          return Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(reports).toEqual([connected]);

      yield* TestClock.adjust("25 seconds");
      expect(reports).toEqual([connected, connected]);
    });
  });

  // An environment enters `entries` while connecting, and its transition to connected does not
  // change `entries`; it must report long before the next 25s heartbeat.
  it.effect("reports as soon as a connecting environment becomes connected", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-reporter-test");
      const entries = yield* SubscriptionRef.make(new Map([[environmentId, {}]]));
      const phases = yield* Queue.unbounded<typeof connectedState>();
      let currentPhase: "connecting" | "connected" = "connecting";
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        state: () => Effect.succeed({ ...connectedState, phase: currentPhase }),
        stateChanges: () => Stream.fromQueue(phases),
        run: () => {
          calls += 1;
          return Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(0);

      currentPhase = "connected";
      yield* Queue.offer(phases, { ...connectedState, phase: "connected" });
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);
    }),
  );

  // A transient unregistration ends the watcher; the environment stays in `entries` and must
  // still report its later transition instead of being watched only once.
  it.effect("restarts a state watcher that ended while its environment stayed registered", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-reporter-test");
      const entries = yield* SubscriptionRef.make(new Map([[environmentId, {}]]));
      const phases = yield* Queue.unbounded<typeof connectedState>();
      const notRegistered = new EnvironmentRegistry.EnvironmentNotRegisteredError({
        environmentId,
      });
      let currentPhase: "connecting" | "connected" = "connecting";
      let stateChangeCalls = 0;
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        state: () => Effect.succeed({ ...connectedState, phase: currentPhase }),
        stateChanges: () => {
          stateChangeCalls += 1;
          return stateChangeCalls === 1 ? Stream.fail(notRegistered) : Stream.fromQueue(phases);
        },
        run: () => {
          calls += 1;
          return Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(stateChangeCalls).toBe(1);
      expect(calls).toBe(0);

      yield* SubscriptionRef.set(entries, new Map([[environmentId, {}]]));
      yield* TestClock.adjust("1 second");
      expect(stateChangeCalls).toBe(2);
      expect(calls).toBe(0);

      currentPhase = "connected";
      yield* Queue.offer(phases, { ...connectedState, phase: "connected" });
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);
    }),
  );
});
