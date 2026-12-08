import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import { IssueTrackerKind, SourceControlProviderKind } from "@t3tools/contracts";
import { makeMepIssueTracker } from "@t3tools/source-control-meituan/server/driver";
import {
  isStandaloneIssueTracker,
  type IssueTrackerApi,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as IssueTrackerHostLive from "./IssueTrackerHostLive.ts";

export class IssueTrackerRegistry extends Context.Service<
  IssueTrackerRegistry,
  {
    /** Null for a kind with no implementation, which the service reports as unsupported. */
    readonly get: (kind: IssueTrackerKind) => Effect.Effect<IssueTrackerApi | null>;
    /** The trackers a user connects with a credential of their own, in registration order. */
    readonly standalone: Effect.Effect<ReadonlyArray<StandaloneIssueTrackerApi>>;
    readonly standaloneKinds: ReadonlyArray<IssueTrackerKind>;
  }
>()("t3/issue/IssueTrackerRegistry") {}

/** Exported for tests, which stand a registry up from trackers they supply themselves. */
export function fromTrackers(
  trackers: ReadonlyArray<IssueTrackerApi>,
): IssueTrackerRegistry["Service"] {
  const byKind = new Map(trackers.map((tracker) => [tracker.kind, tracker]));
  return {
    get: (kind) => Effect.succeed(byKind.get(kind) ?? null),
    standalone: Effect.succeed(trackers.filter(isStandaloneIssueTracker)),
    standaloneKinds: trackers.filter(isStandaloneIssueTracker).map((tracker) => tracker.kind),
  };
}

/** Trackers that are not a git host's own. Each signs requests with a credential from Settings. */
const STANDALONE_TRACKERS = new Map([
  [IssueTrackerKind.make("linear"), () => import("@t3tools/issue-tracker-linear/server/driver")],
]);

const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  // The Meituan issue tracker ships with this fork and is not a lazy host driver.
  const mepTracker = yield* makeMepIssueTracker;
  const standaloneKinds = [...STANDALONE_TRACKERS.keys(), mepTracker.kind];
  const trackers = yield* Cache.makeWith(
    (kind: IssueTrackerKind) =>
      Effect.promise(STANDALONE_TRACKERS.get(kind)!).pipe(Effect.flatMap((module) => module.make)),
    {
      capacity: Number.POSITIVE_INFINITY,
      // A failed import is retried by the next request instead of lasting until restart.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );
  const trackerFor = (kind: IssueTrackerKind): Effect.Effect<IssueTrackerApi | null> =>
    kind === mepTracker.kind
      ? Effect.succeed(mepTracker)
      : STANDALONE_TRACKERS.has(kind)
        ? Cache.get(trackers, kind)
        : drivers
            .get(SourceControlProviderKind.make(kind))
            .pipe(Effect.map((instance) => instance?.issues ?? null));
  return IssueTrackerRegistry.of({
    get: Effect.fn("IssueTrackerRegistry.get")(trackerFor),
    standalone: Effect.forEach(standaloneKinds, trackerFor).pipe(
      Effect.map((trackers) =>
        trackers.filter(
          (tracker): tracker is StandaloneIssueTrackerApi =>
            tracker !== null && isStandaloneIssueTracker(tracker),
        ),
      ),
    ),
    standaloneKinds,
  });
});

export const layer = Layer.effect(IssueTrackerRegistry, make).pipe(
  Layer.provide(
    Layer.mergeAll(BuiltInDrivers.layer, IssueTrackerHostLive.layer, ServerSourceControlHost.layer),
  ),
);
