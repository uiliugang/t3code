import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  type ServerProvider,
  ThreadId,
  TurnItemId,
  VcsProcessExitError,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CheckpointRollbackService from "./CheckpointRollbackService.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as DelegateLaunches from "./DelegateLaunches.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ProviderTurnStartService from "./ProviderTurnStartService.ts";
import * as RunFinalizationService from "./RunFinalizationService.ts";
import * as RuntimeRequestService from "./RuntimeRequestService.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

const threadId = ThreadId.make("thread:effect-worker-restart");
const providerThreadId = ProviderThreadId.make("provider-thread:effect-worker-restart");
const runId = RunId.make("run:effect-worker-restart");
const { layerAll: layerPersistence } = makePersistenceLayers();

function makeExecutorLayer(input: {
  readonly continueAfterRestart?: boolean;
  readonly rollback?: CheckpointRollbackService.CheckpointRollbackServiceV2Shape["execute"];
  readonly steer?: ProviderTurnControlService.ProviderTurnControlServiceV2Shape["steer"];
  readonly decorateThreads: (
    threads: ThreadManagementService.ThreadManagementService["Service"],
  ) => ThreadManagementService.ThreadManagementService["Service"];
}) {
  const layerDatabase = SqlitePersistence.layerMemory;
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "effect-worker-executor" },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings:
        input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagementService.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagementService.ThreadManagementService;
      return ThreadManagementService.ThreadManagementService.of(input.decorateThreads(threads));
    }),
  ).pipe(Layer.provide(baseRuntime));
  const overrides = Layer.mergeAll(
    decoratedThreads,
    ServerSettings.layerTest(
      input.continueAfterRestart === true ? { continueThreadsAfterServerUpdate: true } : {},
    ),
    Layer.effect(
      ProviderTurnControlService.ProviderTurnControlServiceV2,
      Effect.map(ProviderTurnControlService.ProviderTurnControlServiceV2, (control) => ({
        ...control,
        ...(input.steer === undefined ? {} : { steer: input.steer }),
      })),
    ).pipe(
      Layer.provide(ProviderTurnControlService.layer),
      Layer.provide(McpAppModelContext.layer.pipe(Layer.provide(layerDatabase))),
      Layer.provide(baseRuntime),
    ),
    Layer.succeed(
      ProviderTurnStartService.ProviderTurnStartServiceV2,
      ProviderTurnStartService.ProviderTurnStartServiceV2.of({
        failStartingRun: () => Effect.void,
        start: () => Effect.void,
      }),
    ),
    Layer.succeed(
      RunFinalizationService.RunFinalizationService,
      RunFinalizationService.RunFinalizationService.of({ finalize: () => Effect.void }),
    ),
    Layer.succeed(
      RuntimeRequestService.RuntimeRequestServiceV2,
      RuntimeRequestService.RuntimeRequestServiceV2.of({ respond: () => Effect.void }),
    ),
    Layer.succeed(
      CheckpointRollbackService.CheckpointRollbackServiceV2,
      CheckpointRollbackService.CheckpointRollbackServiceV2.of({
        execute: input.rollback ?? (() => Effect.void),
      }),
    ),
  );
  return Layer.fresh(EffectWorker.layerExecutor).pipe(
    Layer.provide(Layer.merge(baseRuntime, overrides)),
  );
}

const makeLaunchProviderSnapshot = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly auth: ServerProvider["auth"];
  readonly checkedAt: string;
  readonly usageLimits?: ServerProvider["usageLimits"];
}): ServerProvider => ({
  instanceId: input.instanceId,
  driver: input.driver,
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: input.auth,
  checkedAt: input.checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  ...(input.usageLimits ? { usageLimits: input.usageLimits } : {}),
});

const makeLaunchProviderInstance = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly driverKind: ProviderDriverKind;
  readonly credentialBinding?: { readonly owner: "provider" | "t3"; readonly key: string };
  readonly getSnapshot: Effect.Effect<ServerProvider>;
}): ProviderInstance =>
  ({
    instanceId: input.instanceId,
    driverKind: input.driverKind,
    ...(input.credentialBinding ? { auth: { credentialBinding: input.credentialBinding } } : {}),
    snapshot: { getSnapshot: input.getSnapshot },
  }) as unknown as ProviderInstance;

const layerLaunchProviders = (
  instances: ReadonlyArray<ProviderInstance>,
  providers: ReadonlyArray<ServerProvider>,
  providersRef?: Ref.Ref<ReadonlyArray<ServerProvider>>,
) =>
  Layer.merge(
    Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
      getInstance: (id) => Effect.succeed(instances.find((instance) => instance.instanceId === id)),
      listInstances: Effect.succeed(instances),
      listUnavailable: Effect.succeed([]),
      streamChanges: Stream.empty,
      subscribeChanges: Effect.never,
    }),
    providersRef
      ? Layer.effect(
          ProviderRegistry.ProviderRegistry,
          Effect.map(ProviderRegistry.ProviderRegistry, (registry) => ({
            ...registry,
            getProviders: Ref.get(providersRef),
          })),
        ).pipe(Layer.provide(ProviderRegistryMock.layer(providers)))
      : ProviderRegistryMock.layer(providers),
  );

it.effect(
  "observe emits no per-snapshot spans and reads a target provider-owned snapshot once",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const siblingCheckedAt = DateTime.formatIso(DateTime.add(now, { seconds: 1 }));
      const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 10 }));
      const driver = ProviderDriverKind.make("claudeAgent");
      const targetId = ProviderInstanceId.make("claude-provider-a");
      const siblingId = ProviderInstanceId.make("claude-provider-b");
      const targetReads = yield* Ref.make(0);
      const targetSubSnapshot = makeLaunchProviderSnapshot({
        instanceId: targetId,
        driver,
        auth: { status: "authenticated", email: "shared@example.test" },
        checkedAt: DateTime.formatIso(now),
      });
      const targetApiKeySnapshot = makeLaunchProviderSnapshot({
        instanceId: targetId,
        driver,
        auth: { status: "authenticated", type: "apiKey" },
        checkedAt: siblingCheckedAt,
      });
      const siblingSnapshot = makeLaunchProviderSnapshot({
        instanceId: siblingId,
        driver,
        auth: {
          status: "authenticated",
          email: "shared@example.test",
          workspaceId: "workspace-sibling",
        },
        checkedAt: siblingCheckedAt,
        usageLimits: {
          checkedAt: siblingCheckedAt,
          windows: [
            {
              id: "five_hour",
              kind: "session",
              label: "5-hour",
              usedPercent: 100,
              resetsAt: resetAt,
            },
          ],
        },
      });
      const instances = [
        makeLaunchProviderInstance({
          instanceId: targetId,
          driverKind: driver,
          credentialBinding: { owner: "provider", key: "shared-provider-account" },
          getSnapshot: Ref.updateAndGet(targetReads, (count) => count + 1).pipe(
            Effect.map((count) => (count === 1 ? targetSubSnapshot : targetApiKeySnapshot)),
          ),
        }),
        makeLaunchProviderInstance({
          instanceId: siblingId,
          driverKind: driver,
          credentialBinding: { owner: "provider", key: "shared-provider-account" },
          getSnapshot: Effect.succeed(siblingSnapshot),
        }),
      ];
      const layer = DelegateLaunches.layer.pipe(
        Layer.provide(layerLaunchProviders(instances, [targetSubSnapshot, siblingSnapshot])),
      );
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        const observedLogins: Array<ServerProvider["auth"] | undefined> = [];
        const spans: Array<string> = [];
        const tracer = Tracer.make({
          span: (options) => {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (endTime, exit) => {
              end(endTime, exit);
              if (span.name.startsWith("DelegateLaunches.")) spans.push(span.name);
            };
            return span;
          },
        });
        yield* launches
          .observe(
            targetId,
            {
              id: TurnItemId.make("retry:provider-owned-flip"),
              providerThreadId,
              startedAt: now,
              status: "running",
              failure: {
                class: "usage_limit",
                code: "usageLimitExceeded",
                message: "Plan limit reached.",
                resetAt: null,
                retryable: null,
              },
              retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
              updatedAt: now,
            },
            {
              timedRetries: new Map(),
              isUsageLoginCurrent: (auth) => {
                observedLogins.push(auth);
                return true;
              },
            },
          )
          .pipe(Effect.withTracer(tracer));

        assert.equal(yield* Ref.get(targetReads), 1);
        assert.deepEqual(
          observedLogins.map((auth) => auth?.workspaceId),
          ["workspace-sibling"],
        );
        assert.include(spans, "DelegateLaunches.observe");
        assert.notInclude(spans, "DelegateLaunches.accountKey");
        assert.notInclude(spans, "DelegateLaunches.accountSnapshots");
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("shared credential bindings still synchronize sibling login and quota state", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const checkedAt = DateTime.formatIso(DateTime.add(now, { seconds: 1 }));
    const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 10 }));
    const driver = ProviderDriverKind.make("claudeAgent");
    const targetId = ProviderInstanceId.make("claude-shared-a");
    const siblingId = ProviderInstanceId.make("claude-shared-b");
    const targetSnapshot = makeLaunchProviderSnapshot({
      instanceId: targetId,
      driver,
      auth: { status: "authenticated", email: "shared@example.test" },
      checkedAt: DateTime.formatIso(now),
    });
    const siblingSnapshot = makeLaunchProviderSnapshot({
      instanceId: siblingId,
      driver,
      auth: {
        status: "authenticated",
        email: "shared@example.test",
        workspaceId: "workspace-sibling",
      },
      checkedAt,
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "five_hour",
            kind: "session",
            label: "5-hour",
            usedPercent: 100,
            resetsAt: resetAt,
          },
        ],
      },
    });
    const instances = [
      makeLaunchProviderInstance({
        instanceId: targetId,
        driverKind: driver,
        credentialBinding: { owner: "t3", key: "shared-account" },
        getSnapshot: Effect.succeed(targetSnapshot),
      }),
      makeLaunchProviderInstance({
        instanceId: siblingId,
        driverKind: driver,
        credentialBinding: { owner: "t3", key: "shared-account" },
        getSnapshot: Effect.succeed(siblingSnapshot),
      }),
    ];
    const layer = DelegateLaunches.layer.pipe(
      Layer.provide(layerLaunchProviders(instances, [targetSnapshot, siblingSnapshot])),
    );
    yield* Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const observedLogins: Array<ServerProvider["auth"] | undefined> = [];
      yield* launches.observe(
        targetId,
        {
          id: TurnItemId.make("retry:shared-binding"),
          providerThreadId,
          startedAt: now,
          status: "running",
          failure: {
            class: "usage_limit",
            code: "usageLimitExceeded",
            message: "Plan limit reached.",
            resetAt: null,
            retryable: null,
          },
          retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
          updatedAt: now,
        },
        {
          timedRetries: new Map(),
          isUsageLoginCurrent: (auth) => {
            observedLogins.push(auth);
            return true;
          },
        },
      );

      assert.deepEqual(
        observedLogins.map((auth) => auth?.workspaceId),
        ["workspace-sibling"],
      );
      const blocked = yield* launches.quotaBlocks;
      assert.deepEqual(
        blocked.map(([instanceId]) => instanceId).toSorted(),
        [targetId, siblingId].toSorted(),
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect(
  "observe keeps a live apiKey instance isolated from a shared provider binding when registry lags and probes degrade to unknown",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const checkedAt = DateTime.formatIso(now);
      const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 10 }));
      const driver = ProviderDriverKind.make("claudeAgent");
      const otherId = ProviderInstanceId.make("codex-other");
      const targetId = ProviderInstanceId.make("claude-b");
      const subId = ProviderInstanceId.make("claude-c");
      const otherSnapshot = makeLaunchProviderSnapshot({
        instanceId: otherId,
        driver: ProviderDriverKind.make("codex"),
        auth: { status: "authenticated", email: "other@example.test" },
        checkedAt,
      });
      const staleSubSnapshot = makeLaunchProviderSnapshot({
        instanceId: targetId,
        driver,
        auth: { status: "authenticated", email: "old-sub@example.test" },
        checkedAt,
      });
      const apiKeySnapshot = makeLaunchProviderSnapshot({
        instanceId: targetId,
        driver,
        auth: { status: "authenticated", type: "apiKey" },
        checkedAt: DateTime.formatIso(DateTime.add(now, { seconds: 1 })),
      });
      const degradedSnapshot = makeLaunchProviderSnapshot({
        instanceId: targetId,
        driver,
        auth: { status: "unknown" },
        checkedAt: DateTime.formatIso(DateTime.add(now, { seconds: 2 })),
      });
      const subSnapshot = makeLaunchProviderSnapshot({
        instanceId: subId,
        driver,
        auth: { status: "authenticated", email: "sub@example.test" },
        checkedAt,
      });
      const liveSnapshot = yield* Ref.make<ServerProvider>(apiKeySnapshot);
      const providersRef = yield* Ref.make<ReadonlyArray<ServerProvider>>([
        otherSnapshot,
        staleSubSnapshot,
        subSnapshot,
      ]);
      const instances = [
        makeLaunchProviderInstance({
          instanceId: otherId,
          driverKind: ProviderDriverKind.make("codex"),
          getSnapshot: Effect.succeed(otherSnapshot),
        }),
        makeLaunchProviderInstance({
          instanceId: targetId,
          driverKind: driver,
          credentialBinding: { owner: "provider", key: "shared-provider-binding" },
          getSnapshot: Ref.get(liveSnapshot),
        }),
        makeLaunchProviderInstance({
          instanceId: subId,
          driverKind: driver,
          credentialBinding: { owner: "provider", key: "shared-provider-binding" },
          getSnapshot: Effect.succeed(subSnapshot),
        }),
      ];
      const layer = DelegateLaunches.layer.pipe(
        Layer.provide(
          layerLaunchProviders(
            instances,
            [otherSnapshot, staleSubSnapshot, subSnapshot],
            providersRef,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        // Unrelated 429 must still classify provider-owned instances from live snapshots.
        yield* launches.observe(
          otherId,
          {
            id: TurnItemId.make("retry:other-429"),
            providerThreadId,
            startedAt: now,
            status: "running",
            failure: {
              class: "transport_error",
              code: "429",
              message: "429 Too Many Requests",
              retryable: true,
            },
            retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
            updatedAt: now,
          },
          { timedRetries: new Map(), rateLimited: true },
        );

        // Both live snapshot and registry cache degrade to unknown.
        yield* Ref.set(liveSnapshot, degradedSnapshot);
        yield* Ref.set(providersRef, [otherSnapshot, degradedSnapshot, subSnapshot]);
        yield* launches.observe(
          targetId,
          {
            id: TurnItemId.make("retry:b-api-key-limit"),
            providerThreadId,
            startedAt: now,
            status: "failed",
            failure: {
              class: "usage_limit",
              code: "usageLimitExceeded",
              message: "API key limit reached.",
              resetAt,
              retryable: false,
            },
            updatedAt: now,
          },
          { timedRetries: new Map() },
        );

        const blockedAfterDegrade = yield* launches.quotaBlocks;
        assert.deepEqual(
          blockedAfterDegrade.map(([instanceId]) => instanceId),
          [targetId],
        );

        // Recovering live apiKey auth keeps the quota block scoped to targetId.
        yield* Ref.set(liveSnapshot, apiKeySnapshot);
        const blockedAfterRecover = yield* launches.quotaBlocks;
        assert.deepEqual(
          blockedAfterRecover.map(([instanceId]) => instanceId),
          [targetId],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "observe preserves registry snapshot order during cross-migration of shared provider bindings",
  () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const checkedAt = DateTime.formatIso(now);
      const laterCheckedAt = DateTime.formatIso(DateTime.add(now, { seconds: 1 }));
      const switchedCheckedAt = DateTime.formatIso(DateTime.add(now, { seconds: 2 }));
      const resetAt = DateTime.formatIso(DateTime.add(now, { minutes: 10 }));
      const driver = ProviderDriverKind.make("claudeAgent");
      const instanceB = ProviderInstanceId.make("claude-cross-b");
      const instanceA = ProviderInstanceId.make("claude-cross-a");
      const subSnapshotB = makeLaunchProviderSnapshot({
        instanceId: instanceB,
        driver,
        auth: { status: "authenticated", email: "sub@example.test" },
        checkedAt,
      });
      const apiKeySnapshotB = makeLaunchProviderSnapshot({
        instanceId: instanceB,
        driver,
        auth: { status: "authenticated", type: "apiKey" },
        checkedAt: switchedCheckedAt,
      });
      const cachedApiKeySnapshotA = makeLaunchProviderSnapshot({
        instanceId: instanceA,
        driver,
        auth: { status: "authenticated", type: "apiKey" },
        checkedAt,
      });
      const unknownSnapshotA = makeLaunchProviderSnapshot({
        instanceId: instanceA,
        driver,
        auth: { status: "unknown" },
        checkedAt: laterCheckedAt,
      });
      const subSnapshotA = makeLaunchProviderSnapshot({
        instanceId: instanceA,
        driver,
        auth: { status: "authenticated", email: "sub@example.test" },
        checkedAt: switchedCheckedAt,
      });
      const liveB = yield* Ref.make<ServerProvider>(subSnapshotB);
      const liveA = yield* Ref.make<ServerProvider>(unknownSnapshotA);
      const registrySnapshots: ReadonlyArray<ServerProvider> = [
        subSnapshotB,
        cachedApiKeySnapshotA,
      ];
      const instances = [
        makeLaunchProviderInstance({
          instanceId: instanceB,
          driverKind: driver,
          credentialBinding: { owner: "provider", key: "shared-cross-migration" },
          getSnapshot: Ref.get(liveB),
        }),
        makeLaunchProviderInstance({
          instanceId: instanceA,
          driverKind: driver,
          credentialBinding: { owner: "provider", key: "shared-cross-migration" },
          getSnapshot: Ref.get(liveA),
        }),
      ];
      const layer = DelegateLaunches.layer.pipe(
        Layer.provide(layerLaunchProviders(instances, registrySnapshots)),
      );
      yield* Effect.gen(function* () {
        const launches = yield* DelegateLaunches.DelegateLaunches;
        yield* launches.observe(
          instanceA,
          {
            id: TurnItemId.make("retry:cross-a-limit"),
            providerThreadId,
            startedAt: now,
            status: "failed",
            failure: {
              class: "usage_limit",
              code: "usageLimitExceeded",
              message: "API key limit reached.",
              resetAt,
              retryable: false,
            },
            updatedAt: now,
          },
          { timedRetries: new Map() },
        );

        // A switches to the subscription login while B switches to apiKey before registry refresh.
        yield* Ref.set(liveA, subSnapshotA);
        yield* Ref.set(liveB, apiKeySnapshotB);
        yield* launches.observe(
          instanceA,
          {
            id: TurnItemId.make("retry:cross-a-429"),
            providerThreadId,
            startedAt: now,
            status: "running",
            failure: {
              class: "transport_error",
              code: "429",
              message: "429 Too Many Requests",
              retryable: true,
            },
            retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
            updatedAt: now,
          },
          { timedRetries: new Map(), rateLimited: true },
        );

        const blocked = yield* launches.quotaBlocks;
        assert.deepEqual(
          blocked.map(([instanceId]) => instanceId),
          [instanceA],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "a 429 delays only that provider and retries rotate parents at the configured capacity",
  () =>
    Effect.gen(function* () {
      const launches = yield* DelegateLaunches.DelegateLaunches;
      const instance = ProviderInstanceId.make("codex");
      const context = { timedRetries: new Map<string, number>() };
      const limit = {
        id: TurnItemId.make("retry"),
        providerThreadId,
        startedAt: yield* DateTime.now,
        failure: {
          class: "transport_error",
          code: "responseStreamDisconnected",
          message: "exceeded retry limit, last status: 429 Too Many Requests",
          retryable: true,
        },
        retry: { attempt: 1, maxAttempts: null, retryDelayMs: 10_000 },
      } as const;
      yield* launches.observe(
        instance,
        {
          ...limit,
          status: "running",
          updatedAt: yield* DateTime.now,
        },
        context,
      );
      const slot = { capacity: 1, release: Effect.void };
      const started: number[] = [];
      const first = yield* Deferred.make<void>();
      const batch = yield* Effect.forEach(
        [threadId, threadId, ThreadId.make("other-parent")],
        (parent, index) =>
          Effect.gen(function* () {
            const attempt = RunAttemptId.make(String(index));
            const { valid } = yield* launches.acquire(instance, parent, attempt, slot);
            assert.isTrue(yield* valid);
            started.push(index);
            if (index === 0) yield* Deferred.await(first);
            yield* launches.finish(attempt, true);
          }).pipe(Effect.scoped),
        { concurrency: "unbounded" },
      ).pipe(Effect.forkScoped);
      yield* TestClock.adjust(9_999);
      // A failed continuation emits both a failed retry item and the turn terminal.
      const failed = { ...limit, status: "failed", updatedAt: yield* DateTime.now } as const;
      yield* launches.observe(instance, failed, context);
      yield* launches.observe(
        instance,
        { ...failed, id: TurnItemId.make("continuation") },
        context,
      );
      const independent = yield* launches
        .acquire(ProviderInstanceId.make("other"), threadId, RunAttemptId.make("other"), slot)
        .pipe(
          Effect.flatMap((admission) => admission.valid),
          Effect.scoped,
        );
      assert.isTrue(independent);
      assert.deepEqual(started, []);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0]);
      yield* TestClock.adjust("65 seconds");
      assert.deepEqual(started, [0]);
      yield* Deferred.succeed(first, undefined);
      yield* TestClock.adjust(1);
      assert.deepEqual(started, [0, 2]);
      yield* TestClock.adjust("1 second");
      yield* Fiber.join(batch);
      assert.deepEqual(started, [0, 2, 1]);
    }).pipe(
      Effect.provide(
        DelegateLaunches.layer.pipe(Layer.provide(ProviderInstanceRegistry.layerEmpty)),
      ),
    ),
);

const lockedIndexMessage =
  "Git's index is locked. Wait for other Git operations to finish, then try again.";
const rollbackCheckpointId = CheckpointId.make("checkpoint:effect-worker-rollback");
const rollbackScopeId = CheckpointScopeId.make("checkpoint-scope:effect-worker-rollback");

it.effect("reports a rollback blocked by a held Git index lock only after the last attempt", () =>
  Effect.gen(function* () {
    const now = yield* DateTime.now;
    const timestamp = DateTime.formatIso(now);
    const failures = yield* Ref.make<ReadonlyArray<string>>([]);
    const layer = makeExecutorLayer({
      rollback: () =>
        Effect.fail(
          new CheckpointRollbackService.CheckpointRollbackExecutionError({
            reason: "unexpected-failure",
            threadId,
            providerThreadId,
            checkpointId: rollbackCheckpointId,
            cause: new CheckpointService.CheckpointRestoreError({
              scopeId: rollbackScopeId,
              checkpointId: rollbackCheckpointId,
              cause: new VcsProcessExitError({
                operation: "GitVcsDriverCore.restoreCheckpoint",
                command: "git",
                cwd: "/private/repo",
                exitCode: 128,
                detail: lockedIndexMessage,
                failureKind: "command-failed",
              }),
            }),
          }),
        ),
      decorateThreads: (threads) => ({
        ...threads,
        dispatch: (command) =>
          Ref.update(failures, (current) =>
            command.type === "checkpoint.rollback.fail" ? [...current, command.message] : current,
          ).pipe(Effect.as({ sequence: 1, storedEvents: [] })),
      }),
    });
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      const rollback: EffectOutbox.OrchestrationEffectV2 = {
        id: "effect:rollback:git-lock",
        commandId: CommandId.make("command:rollback:git-lock"),
        threadId,
        request: {
          type: "provider-thread.rollback",
          providerThreadId,
          checkpointId: rollbackCheckpointId,
          scopeId: rollbackScopeId,
          restoreFiles: true,
        },
        status: "running",
        attemptCount: 1,
        availableAt: timestamp,
        leaseOwner: "test-worker",
        createdAt: timestamp,
        updatedAt: timestamp,
        completedAt: null,
        lastError: null,
      };
      yield* Effect.flip(executor.execute(rollback, { willRetry: true }));
      assert.deepEqual(yield* Ref.get(failures), []);
      yield* Effect.flip(executor.execute(rollback, { willRetry: false }));
    }).pipe(Effect.provide(layer));
    assert.deepEqual(yield* Ref.get(failures), [lockedIndexMessage]);
  }),
);

it.effect("settles a delegated child once its restart continuation fails for good", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const recovered = yield* Ref.make<ReadonlyArray<ThreadId>>([]);
    const layer = makeExecutorLayer({
      continueAfterRestart: true,
      decorateThreads: (threads) => ({
        ...threads,
        getThreadRecords: () => Effect.fail(new Error("provider instance removed") as never),
        recoverDelegatedTask: (childThreadId) =>
          Ref.update(recovered, (ids) => [...ids, childThreadId]),
      }),
    });
    const effect: EffectOutbox.OrchestrationEffectV2 = {
      id: `effect:restart-continuation:${runId}`,
      commandId: CommandId.make("command:restart-continuation-failure"),
      threadId,
      request: { type: "provider-runtime.continue", sourceRunId: runId },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: true }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), []);
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(executor.execute(effect, { willRetry: false }))),
      );
      assert.deepEqual(yield* Ref.get(recovered), [threadId]);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("a steer never reads every run of the thread", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const providerTurnId = ProviderTurnId.make("provider-turn:steer");
    const steer: EffectOutbox.OrchestrationEffectV2 = {
      id: "effect:steer",
      commandId: CommandId.make("command:steer"),
      threadId,
      request: {
        type: "provider-turn.steer",
        providerSessionId: ProviderSessionId.make("provider-session:steer"),
        providerThreadId,
        providerTurnId,
        messageId: MessageId.make("message:steer"),
      },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    const readsAfter = Effect.fnUntraced(function* (
      outcome: Effect.Effect<void, ProviderTurnControlService.ProviderTurnControlError>,
    ) {
      const reads = yield* Ref.make<ReadonlyArray<"every run" | "narrowed">>([]);
      yield* Effect.gen(function* () {
        const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
        yield* Effect.exit(executor.execute(steer, { willRetry: true }));
      }).pipe(
        Effect.provide(
          makeExecutorLayer({
            steer: () => outcome,
            decorateThreads: (threads) => ({
              ...threads,
              getThreadRecords: (id, fields, filter) =>
                Ref.update(reads, (current) => [
                  ...current,
                  fields.some((field) => field === "runs") &&
                  filter?.runForMessageId === undefined &&
                  filter?.runIds === undefined
                    ? ("every run" as const)
                    : ("narrowed" as const),
                ]).pipe(Effect.andThen(threads.getThreadRecords(id, fields, filter))),
            }),
          }),
        ),
      );
      return yield* Ref.get(reads);
    });

    const accepted = yield* readsAfter(Effect.void);
    const turnEnded = yield* readsAfter(
      Effect.fail(
        new ProviderTurnControlService.ProviderTurnControlError({
          threadId,
          operation: "steer",
          providerTurnId,
          turnCompleted: true,
        }),
      ),
    );
    assert.notInclude(accepted, "every run");
    assert.notInclude(turnEnded, "every run");
  }),
);

it.effect.each([
  ["locked", new SqlError.LockTimeoutError({ cause: null })],
  ["full", SqlError.classifySqliteError({ errcode: 13, errno: 13 })],
] as const)("keeps requeueing a failed claim while the database is %s", ([state, reason]) =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-requeue-lock-timeout";
    const workerId = "worker-requeue-lock-timeout";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-requeue-lock-timeout"),
        threadId,
        request: { type: "provider-runtime.continue", sourceRunId: runId },
      },
    ]);

    const lockedWrites = yield* Ref.make(3);
    const requeued = yield* Ref.make(false);
    const firstLockTimeout = yield* Deferred.make<void>();
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        retry: (input) =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(lockedWrites, (count) => count - 1)) > 0) {
              yield* Deferred.succeed(firstLockTimeout, undefined);
              return yield* new EffectOutbox.EffectOutboxError({
                operation: "retry",
                effectId,
                cause: new SqlError.SqlError({ reason }),
              });
            }
            const result = yield* outbox.retry(input);
            yield* Ref.set(requeued, true);
            return result;
          }),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.fail(
            new EffectWorker.OrchestrationEffectExecutionError({
              effectId,
              effectType: "provider-runtime.continue",
              cause: `simulated database is ${state}`,
            }),
          ),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild,
    );
    yield* Deferred.await(firstLockTimeout);
    yield* TestClock.adjust(Duration.millis(99));
    assert.isFalse(yield* Ref.get(requeued));
    yield* TestClock.adjust(Duration.seconds(1));
    yield* Effect.exit(Fiber.join(workerFiber));

    assert.isTrue(yield* Ref.get(requeued));
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "pending");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("arms cancellation before the durable pre-execution check", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-cancellation-registration-race";
    const workerId = "worker-cancellation-registration-race";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-cancellation-registration-race"),
        threadId: ThreadId.make("thread:worker-cancellation-registration-race"),
        request: { type: "terminal.cleanup" },
      },
    ]);

    const signal = yield* Deferred.make<void>();
    let cancellationArmed = false;
    const executionCount = yield* Ref.make(0);
    const settlementCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        awaitCancellation: () => {
          cancellationArmed = true;
          return Deferred.await(signal);
        },
        get: (id) =>
          Effect.gen(function* () {
            if (id === effectId && cancellationArmed) {
              yield* Deferred.succeed(signal, undefined);
            }
            return yield* outbox.get(id);
          }),
        succeed: (input) =>
          outbox
            .succeed(input)
            .pipe(Effect.tap(() => Ref.update(settlementCount, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () =>
          Effect.yieldNow.pipe(Effect.andThen(Ref.update(executionCount, (count) => count + 1))),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    if (Exit.isFailure(exit)) {
      assert.fail(Cause.pretty(exit.cause));
    }
    assert.equal(yield* Ref.get(executionCount), 0);
    assert.equal(yield* Ref.get(settlementCount), 0);
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("terminalizes a process-bound claim when success settlement fails", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-process-bound-settlement-failure";
    const workerId = "worker-process-bound-settlement-failure";
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-process-bound-settlement-failure"),
        threadId: ThreadId.make("thread:worker-process-bound-settlement-failure"),
        request: {
          type: "provider-turn.start",
          runId: RunId.make("run:worker-process-bound-settlement-failure"),
        },
      },
    ]);

    const retries = yield* Ref.make(0);
    const executionCount = yield* Ref.make(0);
    const layerOutbox = Layer.succeed(
      EffectOutbox.EffectOutboxV2,
      EffectOutbox.EffectOutboxV2.of({
        ...outbox,
        succeed: () =>
          Effect.fail(
            new EffectOutbox.EffectOutboxError({
              operation: "succeed",
              effectId,
              cause: "simulated success settlement failure",
            }),
          ),
        retry: (input) =>
          outbox.retry(input).pipe(Effect.tap(() => Ref.update(retries, (count) => count + 1))),
      }),
    );
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Ref.update(executionCount, (count) => count + 1),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId }).pipe(
      Layer.provide(Layer.merge(layerOutbox, layerExecutor)),
    );

    const exit = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.exit,
    );

    assert.isTrue(Exit.isFailure(exit));
    assert.equal(yield* Ref.get(executionCount), 1);
    assert.equal(yield* Ref.get(retries), 0);
    const stored = yield* outbox.get(effectId);
    assert.isTrue(Option.isSome(stored));
    if (Option.isSome(stored)) {
      assert.equal(stored.value.status, "failed");
      assert.include(stored.value.lastError ?? "", "after execution started");
      assert.include(stored.value.lastError ?? "", "simulated success settlement failure");
    }
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it("includes the underlying cause when describing a failed effect", () => {
  const withCause = new EffectWorker.OrchestrationEffectExecutionError({
    effectId: "effect:message",
    effectType: "provider-turn.start",
    cause: new Error("database is closing\nat EffectOutbox.claim"),
  });
  assert.equal(
    withCause.message,
    "Failed to execute provider-turn.start (effect:message): database is closing",
  );

  const withoutCause = new EffectWorker.OrchestrationEffectExecutionError({
    effectId: "effect:message",
    effectType: "provider-turn.start",
  });
  assert.equal(withoutCause.message, "Failed to execute provider-turn.start (effect:message).");
});

it.effect("times out a hung external side effect so its thread can retry or fail", () =>
  Effect.gen(function* () {
    const outbox = yield* EffectOutbox.EffectOutboxV2;
    const effectId = "effect:worker-external-side-effect-timeout";
    const workerId = "worker-external-side-effect-timeout";
    const slowThreadId = ThreadId.make("thread:worker-external-side-effect-timeout");
    yield* outbox.enqueue([
      {
        id: effectId,
        commandId: CommandId.make("command:worker-external-side-effect-timeout"),
        threadId: slowThreadId,
        request: { type: "provider-session.apply-thread-title", title: "Slow title" },
      },
    ]);

    const started = yield* Deferred.make<void>();
    const layerExecutor = Layer.succeed(
      EffectWorker.OrchestrationEffectExecutorV2,
      EffectWorker.OrchestrationEffectExecutorV2.of({
        execute: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      }),
    );
    const layerWorker = EffectWorker.layerWithOptions({ workerId, maxAttempts: 1 }).pipe(
      Layer.provide(Layer.merge(Layer.succeed(EffectOutbox.EffectOutboxV2, outbox), layerExecutor)),
    );

    const workerFiber = yield* EffectWorker.OrchestrationEffectWorkerV2.pipe(
      Effect.flatMap((worker) => worker.runOnce()),
      Effect.provide(layerWorker),
      Effect.forkChild({ startImmediately: true }),
    );
    yield* Deferred.await(started);
    yield* TestClock.adjust(Duration.seconds(30));
    yield* Fiber.join(workerFiber);

    const stored = Option.getOrThrow(yield* outbox.get(effectId));
    assert.equal(stored.status, "failed");
    assert.include(stored.lastError ?? "", "Timed out after 30s");
  }).pipe(Effect.provide(Layer.fresh(layerPersistence))),
);

it.effect("annotates execution spans with the effect identity and type", () =>
  Effect.gen(function* () {
    const timestamp = DateTime.formatIso(yield* DateTime.now);
    const layer = makeExecutorLayer({
      decorateThreads: (threads) => threads,
    });
    const ended: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          ended.push(span);
        };
        return span;
      },
    });
    const rollback: EffectOutbox.OrchestrationEffectV2 = {
      id: "effect:worker-span-attributes",
      commandId: CommandId.make("command:worker-span-attributes"),
      threadId,
      request: {
        type: "provider-thread.rollback",
        providerThreadId,
        checkpointId: rollbackCheckpointId,
        scopeId: rollbackScopeId,
      },
      status: "running",
      attemptCount: 1,
      availableAt: timestamp,
      leaseOwner: "test-worker",
      createdAt: timestamp,
      updatedAt: timestamp,
      completedAt: null,
      lastError: null,
    };
    yield* Effect.gen(function* () {
      const executor = yield* EffectWorker.OrchestrationEffectExecutorV2;
      yield* executor.execute(rollback, { willRetry: true });
    }).pipe(Effect.withTracer(tracer), Effect.provide(layer));

    const span = ended.find(
      (candidate) => candidate.name === "OrchestrationEffectExecutorV2.execute",
    );
    assert.isDefined(span);
    assert.equal(span?.attributes.get("orchestration_v2.effect_id"), rollback.id);
    assert.equal(span?.attributes.get("orchestration_v2.effect_type"), "provider-thread.rollback");
    assert.equal(span?.attributes.get("orchestration_v2.thread_id"), threadId);
  }),
);
