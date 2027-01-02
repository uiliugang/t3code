import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentAuthorizationError,
  EnvironmentId,
  RequirementIssueError,
  type RequirementIssueListInput,
  type RequirementIssueListResult,
  ProjectId,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type PreviewEvent,
  type ServerConfig,
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  type TerminalMetadataStreamEvent,
  type TerminalSummary,
  ThreadId,
  VerificationRunId,
  VerificationAttemptId,
  type VerificationGetAttemptLogInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import type * as Persistence from "../platform/persistence.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import { verificationLogTarget } from "../workItem.ts";
import type * as RpcSession from "../rpc/session.ts";
import { createAttachmentEnvironmentAtoms } from "./attachments.ts";
import { createReviewEnvironmentAtoms } from "./review.ts";
import { createPreviewEnvironmentAtoms } from "./preview.ts";
import { EnvironmentQueryStore, type QueryPersistence } from "./queryPersistence.ts";
import { createSourceControlEnvironmentAtoms } from "./sourceControl.ts";
import { prefetchRequirementIssues } from "./requirementBoard.ts";
import { createIssueEnvironmentAtoms } from "./issues.ts";
import { createServerEnvironmentAtoms } from "./server.ts";
import { createTerminalEnvironmentAtoms } from "./terminal.ts";
import {
  atomCommandFailureMessage,
  awaitAtomResult,
  createAtomCommandScheduler,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  selectEnvironmentQueryData,
  createEnvironmentSubscriptionAtomFamily,
  createRuntimeCommand,
  queryPersistenceKey,
  squashAtomCommandFailure,
  type QueryAnswerHandler,
} from "./runtime.ts";

const QUERY_ENVIRONMENT = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("query-environment"),
  label: "Query environment",
  httpBaseUrl: "https://query.example.test",
  wsBaseUrl: "wss://query.example.test",
});

const isEnvironmentAuthorizationError = Schema.is(EnvironmentAuthorizationError);

const QUERY_RPC_SESSION = {} as RpcSession.RpcSession;

class TestQueryError extends Schema.TaggedError<TestQueryError>()("TestQueryError", {
  message: Schema.String,
}) {}

const OFFLINE_QUERY_FAILURE = new ConnectionTransientError({
  reason: "transport",
  detail: "Relay is unavailable.",
});

const CONFIG_WITHOUT_CAPABILITIES = {
  environment: { capabilities: {} },
} as unknown as ServerConfig;

function queryConnectionState(
  overrides: Partial<SupervisorConnectionState> = {},
): SupervisorConnectionState {
  return {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
    ...overrides,
  };
}

const makeEnvironmentQueryHarness = Effect.fn("TestEnvironmentQuery.makeHarness")(function* <A, E>(
  execute: Effect.Effect<A, E>,
  {
    refreshTrigger,
    refreshIntervalMs,
    idleTtlMs,
    persistence,
    initialState,
    prepared,
    rpcSession,
    isFinal,
    onAnswer,
    queryStore,
    entries,
    wakeups,
  }: {
    readonly refreshTrigger?: Atom.Atom<unknown>;
    readonly refreshIntervalMs?: number;
    readonly onAnswer?: QueryAnswerHandler<undefined, A>;
    readonly isFinal?: (value: A) => boolean;
    readonly idleTtlMs?: number;
    readonly persistence?: QueryPersistence<A>;
    readonly initialState?: SupervisorConnectionState;
    readonly prepared?: PreparedConnection;
    readonly rpcSession?: RpcSession.RpcSession;
    readonly queryStore?: typeof EnvironmentQueryStore.Service;
    readonly entries?: SubscriptionRef.SubscriptionRef<
      ReadonlyMap<EnvironmentId, { readonly target: { readonly label: string } }>
    >;
    readonly wakeups?: ConnectionWakeups.ConnectionWakeups["Service"];
  } = {},
) {
  const supervisorState = yield* SubscriptionRef.make(initialState ?? queryConnectionState());
  const supervisorSession = yield* SubscriptionRef.make(
    Option.some(
      rpcSession
        ? {
            ...rpcSession,
            initialConfig: rpcSession.initialConfig ?? Effect.succeed(CONFIG_WITHOUT_CAPABILITIES),
          }
        : QUERY_RPC_SESSION,
    ),
  );
  const streamGeneration = yield* SubscriptionRef.make(0);
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: QUERY_ENVIRONMENT,
    state: supervisorState,
    session: supervisorSession,
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
      Option.fromNullishOr(prepared),
    ),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) =>
    SubscriptionRef.changes(streamGeneration).pipe(
      Stream.switchMap(() =>
        Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      ),
    );
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    ...(entries === undefined ? {} : { entries }),
    run,
    followStream,
    stateChanges: () => SubscriptionRef.changes(supervisorState),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const baseLayer = Layer.mergeAll(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
    Layer.succeed(EnvironmentQueryStore, queryStore ?? null),
  );
  const runtime = Atom.runtime(
    wakeups === undefined
      ? baseLayer
      : Layer.mergeAll(
          baseLayer,
          Layer.succeed(
            ConnectionWakeups.ConnectionWakeups,
            ConnectionWakeups.ConnectionWakeups.of(wakeups),
          ),
        ),
  );
  const family = createEnvironmentQueryAtomFamily(runtime, {
    label: "test.environment-query",
    staleTimeMs: 60_000,
    ...(persistence === undefined ? {} : { persistence }),
    execute: () => execute,
    ...(refreshTrigger === undefined ? {} : { refreshTrigger: () => refreshTrigger }),
    ...(refreshIntervalMs === undefined ? {} : { refreshIntervalMs }),
    ...(idleTtlMs === undefined ? {} : { idleTtlMs }),
    ...(isFinal === undefined ? {} : { isFinal }),
    ...(onAnswer === undefined ? {} : { onAnswer }),
  });

  return {
    runtime,
    family,
    atom: family({ environmentId: QUERY_ENVIRONMENT.environmentId, input: undefined }),
    supervisorSession,
    supervisorState,
    streamGeneration,
  };
});

/**
 * `getResult` resumes from inside the query's listener, so it only unsubscribes
 * once the reader yields.
 */
const readEnvironmentQuery = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) =>
  AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
    Effect.tap(() => Effect.yieldNow),
  );

const mountEnvironmentQuery = Effect.fn("TestEnvironmentQuery.mount")(function* <A>(
  atom: Atom.Atom<A>,
) {
  const registry = AtomRegistry.make();
  const unmount = registry.mount(atom);
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unmount();
      registry.dispose();
    }),
  );
  return registry;
});

it.effect("resumes a verified run and only the unfinished log page on a replacement socket", () =>
  Effect.gen(function* () {
    const harness = yield* makeEnvironmentQueryHarness(Effect.void);
    const runtime = harness.runtime as unknown as Atom.AtomRuntime<
      EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore
    >;
    const rpc = createServerEnvironmentAtoms(runtime, {
      initialConfigValueAtom: () => Atom.make(null),
    });
    const environmentId = QUERY_ENVIRONMENT.environmentId;
    const runId = VerificationRunId.make("remote-run");
    const target = { environmentId, input: { runId } };
    const run = rpc.verificationRun(target);
    const attempts = rpc.verificationAttempts(target);
    const attempt = {
      id: VerificationAttemptId.make("remote-attempt"),
      startedAt: "2027-01-01T00:00:00.000Z",
    };
    const previousLogId = "11111111-1111-4111-8111-111111111111";
    const replacementLogId = "22222222-2222-4222-8222-222222222222";
    const page = (log: ReturnType<typeof verificationLogTarget>, offset: number) =>
      rpc.verificationLog({ environmentId, input: { ...log.input, offset } });
    const readOffsets: number[] = [];
    const snapshots: number[] = [];
    const pending = yield* Deferred.make<void>();
    const resumed = yield* Deferred.make<void>();
    const legacy = yield* Deferred.make<void>();
    const replaced = yield* Deferred.make<void>();
    const versions = { first: [2], legacy: [99], next: [2, 1, 3], replaced: [4] };
    const session = (name: keyof typeof versions) => ({
      ...QUERY_RPC_SESSION,
      initialConfig: Effect.succeed({
        environment: { capabilities: name === "legacy" ? {} : { verifiedRuns: true } },
      } as ServerConfig).pipe(
        Effect.tap(() => (name === "legacy" ? Deferred.succeed(legacy, undefined) : Effect.void)),
      ),
      client: {
        [WS_METHODS.verificationSubscribeRun]: () =>
          Stream.fromIterable(
            versions[name].map((version) => ({
              run: { id: runId, version },
            })),
          ),
        [WS_METHODS.verificationListAttempts]: () =>
          Effect.succeed({
            attempts: [
              {
                ...attempt,
                checks: [
                  {
                    checkId: "test",
                    logId: name === "replaced" ? replacementLogId : previousLogId,
                    exitCode: name === "replaced" ? 0 : 127,
                  },
                ],
              },
            ],
          }),
        [WS_METHODS.verificationGetAttemptLog]: ({
          offset,
          logId,
        }: VerificationGetAttemptLogInput) => {
          readOffsets.push(offset!);
          if (logId === replacementLogId && name === "replaced")
            return Effect.succeed({ text: "replacement", nextOffset: null });
          if (offset === 7 && name === "first")
            return Deferred.succeed(pending, undefined).pipe(Effect.andThen(Effect.never));
          return Effect.succeed({
            text: offset === 0 ? "initial" : name,
            nextOffset: offset === 0 ? 7 : null,
          });
        },
      } as unknown as RpcSession.RpcSession["client"],
    });
    yield* SubscriptionRef.set(harness.supervisorSession, Option.some(session("first")));
    const registry = yield* mountEnvironmentQuery(run);
    const unsubscribe = registry.subscribe(
      run,
      (result) => {
        if (!AsyncResult.isSuccess(result)) return;
        snapshots.push(result.value.run.version);
        if (result.value.run.version === 3) Deferred.doneUnsafe(resumed, Exit.void);
        if (result.value.run.version === 4) Deferred.doneUnsafe(replaced, Exit.void);
      },
      { immediate: true },
    );
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    expect((yield* AtomRegistry.getResult(registry, run)).run.version).toBe(2);
    yield* AtomRegistry.mount(registry, attempts);
    const readLog = readEnvironmentQuery(registry, attempts).pipe(
      Effect.map(({ attempts: [current] }) =>
        verificationLogTarget(environmentId, current!, current!.checks[0]!),
      ),
    );
    const before = yield* readLog;
    yield* AtomRegistry.mount(registry, page(before, 0));
    const first = yield* readEnvironmentQuery(registry, page(before, 0));
    const second = page(before, first.nextOffset!);
    yield* AtomRegistry.mount(registry, second);
    yield* Deferred.await(pending);
    yield* SubscriptionRef.set(harness.supervisorSession, Option.none());
    yield* SubscriptionRef.set(harness.supervisorSession, Option.some(session("legacy")));
    yield* Deferred.await(legacy);
    yield* SubscriptionRef.set(harness.supervisorSession, Option.some(session("next")));
    yield* Deferred.await(resumed);
    expect(yield* readLog).toEqual(before);
    expect((yield* readEnvironmentQuery(registry, second)).text).toBe("next");
    expect(snapshots).toEqual([2, 3]);
    expect(readOffsets).toEqual([0, 7, 7]);
    // Another device resumed the same attempt while both pages were mounted.
    yield* SubscriptionRef.set(harness.supervisorSession, Option.none());
    yield* SubscriptionRef.set(harness.supervisorSession, Option.some(session("replaced")));
    yield* Deferred.await(replaced);
    const after = yield* readLog;
    expect(after.key).not.toEqual(before.key);
    expect((yield* readEnvironmentQuery(registry, page(after, 0))).text).toBe("replacement");
    expect((yield* readEnvironmentQuery(registry, page(before, 0))).text).toBe("initial");
    expect(readOffsets).toEqual([0, 7, 7, 0]);
  }),
);

function createTestVisibility(initialVisible = true) {
  let visible = initialVisible;
  const listeners = new Set<(visible: boolean) => void>();
  return {
    source: {
      current: () => visible,
      onChange: (listener: (visible: boolean) => void) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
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

const flushQueryUpdates = Effect.promise(() =>
  Promise.resolve()
    .then(() => Promise.resolve())
    .then(() => Promise.resolve()),
);

it.effect("keeps complete review metadata visible while a refresh is held", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let fullReads = 0;
    const rpcSession = {
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.gen(function* () {
            if (!input.trackedOnly && ++fullReads > 1) {
              yield* Deferred.succeed(started, undefined);
              yield* Deferred.await(release);
            }
            return {
              cwd: input.cwd,
              generatedAt: DateTime.makeUnsafe(0),
              ...(input.trackedOnly ? { incomplete: true } : {}),
              sources: [
                {
                  id: "working-tree",
                  kind: "working-tree" as const,
                  title: "Uncommitted",
                  baseRef: "HEAD",
                  headRef: null,
                  diff: "",
                  diffHash: String(fullReads),
                  truncated: false,
                  patchesDeferred: true,
                  files: (input.trackedOnly ? ["tracked"] : ["tracked", "untracked"]).map(
                    (path) => ({ path, previousPath: null, additions: 1, deletions: 0 }),
                  ),
                },
              ],
            };
          }),
      },
    } as unknown as RpcSession.RpcSession;
    const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
    const atom = createReviewEnvironmentAtoms(harness.runtime).diffPreview({
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: { cwd: "/project", sourceKind: "working-tree", metadataOnly: true },
    });
    const registry = yield* mountEnvironmentQuery(atom);
    expect((yield* readEnvironmentQuery(registry, atom)).sources[0]!.files).toHaveLength(2);
    registry.refresh(atom);
    yield* Deferred.await(started);
    yield* Effect.sync(() => {
      const value = AsyncResult.getOrElse(registry.get(atom), () => null);
      expect(value?.incomplete).not.toBe(true);
      expect(value?.sources[0]!.files).toHaveLength(2);
    }).pipe(Effect.ensuring(Deferred.succeed(release, undefined)));
    expect((yield* readEnvironmentQuery(registry, atom)).sources[0]!.diffHash).toBe("2");
  }),
);

it.effect("re-reads a file patch read while its preview revalidated to a new fingerprint", () =>
  Effect.gen(function* () {
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    const previewStarted = yield* Deferred.make<void>();
    const releasePreview = yield* Deferred.make<void>();
    let previewReads = 0;
    let patchReads = 0;
    let fileVersion = "v1";
    const rpcSession = {
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.gen(function* () {
            if (input.file) patchReads += 1;
            else if (++previewReads === 2) {
              yield* Deferred.succeed(previewStarted, undefined);
              yield* Deferred.await(releasePreview);
            }
            return {
              cwd: input.cwd,
              generatedAt: DateTime.makeUnsafe(previewReads),
              sources: [
                {
                  id: "working-tree",
                  kind: "working-tree" as const,
                  title: "Uncommitted",
                  baseRef: "HEAD",
                  headRef: null,
                  diff: input.file ? `diff-${fileVersion}` : "",
                  diffHash: fileVersion,
                  truncated: false,
                  patchesDeferred: true,
                  files: [
                    {
                      path: "a.ts",
                      previousPath: null,
                      additions: 1,
                      deletions: 0,
                      fingerprint: fileVersion,
                    },
                  ],
                },
              ],
            };
          }),
      },
    } as unknown as RpcSession.RpcSession;
    const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
    const review = createReviewEnvironmentAtoms(harness.runtime);
    const previewInput = {
      cwd: "/project",
      sourceKind: "working-tree",
      metadataOnly: true,
    } as const;
    const preview = review.diffPreview({
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: previewInput,
    });
    const registry = yield* mountEnvironmentQuery(preview);
    yield* readEnvironmentQuery(registry, preview);

    // Opening the Diff panel revalidates the preview and reads the visible patches at once.
    registry.refresh(preview);
    yield* Deferred.await(previewStarted);
    const patch = review.diffFilePatch({
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: {
        request: {
          cwd: "/project",
          sourceKind: "working-tree",
          file: { sourceKind: "working-tree", path: "a.ts", previousPath: null },
        },
        cacheKey: "a.ts",
        preview: previewInput,
      },
    });
    registry.mount(patch);
    expect((yield* readEnvironmentQuery(registry, patch)).diff).toBe("diff-v1");
    expect(patchReads).toBe(1);

    // The file is edited after the patch read but before the preview's read sees it.
    fileVersion = "v2";
    yield* Deferred.succeed(releasePreview, undefined);
    yield* readEnvironmentQuery(registry, preview);
    expect((yield* readEnvironmentQuery(registry, patch)).diff).toBe("diff-v2");
    expect(patchReads).toBe(2);

    // An unchanged revalidation with a newer generatedAt keeps the cached patch.
    now = 1;
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patch);
    expect(patchReads).toBe(2);

    // A revalidation whose file fingerprint changed after the patch was read still refreshes it.
    now = 2;
    fileVersion = "v3";
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patch);
    expect(patchReads).toBe(3);
  }),
);

it.effect(
  "refreshes a waiting file patch when an overlapping preview sees a changed fingerprint",
  () =>
    Effect.gen(function* () {
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      const patch1Started = yield* Deferred.make<void>();
      const releasePatch1 = yield* Deferred.make<void>();
      let previewReads = 0;
      let patchReads = 0;
      let fileVersion = "v1";
      const rpcSession = {
        client: {
          [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
            Effect.gen(function* () {
              if (input.file) {
                const attempt = ++patchReads;
                const readVersion = fileVersion;
                if (attempt === 1) {
                  yield* Deferred.succeed(patch1Started, undefined);
                  yield* Deferred.await(releasePatch1);
                }
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(attempt),
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree" as const,
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: `diff-${readVersion}`,
                      diffHash: readVersion,
                      truncated: false,
                      files: [
                        {
                          path: "a.ts",
                          previousPath: null,
                          additions: 1,
                          deletions: 0,
                          fingerprint: readVersion,
                        },
                      ],
                    },
                  ],
                };
              }
              previewReads += 1;
              return {
                cwd: input.cwd,
                generatedAt: DateTime.makeUnsafe(previewReads),
                sources: [
                  {
                    id: "working-tree",
                    kind: "working-tree" as const,
                    title: "Uncommitted",
                    baseRef: "HEAD",
                    headRef: null,
                    diff: "",
                    diffHash: fileVersion,
                    truncated: false,
                    patchesDeferred: true,
                    files: [
                      {
                        path: "a.ts",
                        previousPath: null,
                        additions: 1,
                        deletions: 0,
                        fingerprint: fileVersion,
                      },
                    ],
                  },
                ],
              };
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
      const review = createReviewEnvironmentAtoms(harness.runtime);
      const previewInput = {
        cwd: "/project",
        sourceKind: "working-tree",
        metadataOnly: true,
      } as const;
      const preview = review.diffPreview({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: previewInput,
      });
      const registry = yield* mountEnvironmentQuery(preview);
      yield* readEnvironmentQuery(registry, preview);

      // Start patch read #1 before the edit so it captures pre-edit content ("v1") while still in-flight.
      const patch = review.diffFilePatch({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: {
          request: {
            cwd: "/project",
            sourceKind: "working-tree",
            file: { sourceKind: "working-tree", path: "a.ts", previousPath: null },
          },
          cacheKey: "a.ts",
          preview: previewInput,
        },
      });
      registry.mount(patch);
      yield* Deferred.await(patch1Started);

      // File edits to "v2" and preview #2 finishes while patch read #1 is still waiting.
      now = 1;
      fileVersion = "v2";
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);

      // Even if patch read #1 completes afterward, diffFilePatch must settle on the fresh "v2" patch.
      yield* Deferred.succeed(releasePatch1, undefined);
      const settled = yield* readEnvironmentQuery(registry, patch);
      expect(settled.diff).toBe("diff-v2");
      expect(patchReads).toBe(2);

      // A later unchanged preview with "v2" must keep the refreshed patch cached.
      now = 2;
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);
      yield* readEnvironmentQuery(registry, patch);
      expect(patchReads).toBe(2);
    }),
);

it.effect(
  "refreshes a file patch started before a preview refresh even if it completes after the refresh starts",
  () =>
    Effect.gen(function* () {
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      const patch1Started = yield* Deferred.make<void>();
      const releasePatch1 = yield* Deferred.make<void>();
      const preview2Started = yield* Deferred.make<void>();
      const releasePreview2 = yield* Deferred.make<void>();
      let previewReads = 0;
      let patchReads = 0;
      let fileVersion = "v1";
      const rpcSession = {
        client: {
          [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
            Effect.gen(function* () {
              if (input.file) {
                const attempt = ++patchReads;
                const readVersion = fileVersion;
                if (attempt === 1) {
                  yield* Deferred.succeed(patch1Started, undefined);
                  yield* Deferred.await(releasePatch1);
                }
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(attempt),
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree" as const,
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: `diff-${readVersion}`,
                      diffHash: readVersion,
                      truncated: false,
                      files: [
                        {
                          path: "a.ts",
                          previousPath: null,
                          additions: 1,
                          deletions: 0,
                          fingerprint: readVersion,
                        },
                      ],
                    },
                  ],
                };
              }
              const attempt = ++previewReads;
              if (attempt === 2) {
                yield* Deferred.succeed(preview2Started, undefined);
                yield* Deferred.await(releasePreview2);
              }
              return {
                cwd: input.cwd,
                generatedAt: DateTime.makeUnsafe(attempt),
                sources: [
                  {
                    id: "working-tree",
                    kind: "working-tree" as const,
                    title: "Uncommitted",
                    baseRef: "HEAD",
                    headRef: null,
                    diff: "",
                    diffHash: fileVersion,
                    truncated: false,
                    patchesDeferred: true,
                    files: [
                      {
                        path: "a.ts",
                        previousPath: null,
                        additions: 1,
                        deletions: 0,
                        fingerprint: fileVersion,
                      },
                    ],
                  },
                ],
              };
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
      const review = createReviewEnvironmentAtoms(harness.runtime);
      const previewInput = {
        cwd: "/project",
        sourceKind: "working-tree",
        metadataOnly: true,
      } as const;
      const preview = review.diffPreview({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: previewInput,
      });
      const registry = yield* mountEnvironmentQuery(preview);
      yield* readEnvironmentQuery(registry, preview);

      // Patch #1 starts at now = 1 capturing "v1".
      now = 1;
      const patch = review.diffFilePatch({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: {
          request: {
            cwd: "/project",
            sourceKind: "working-tree",
            file: { sourceKind: "working-tree", path: "a.ts", previousPath: null },
          },
          cacheKey: "a.ts",
          preview: previewInput,
        },
      });
      registry.mount(patch);
      yield* Deferred.await(patch1Started);

      // File edits to "v2" and preview refresh starts at now = 2 (since = 2).
      fileVersion = "v2";
      now = 2;
      registry.refresh(preview);
      yield* Deferred.await(preview2Started);

      // Patch #1 finishes at now = 3 (completion timestamp 3 >= 2, but startedAt 1 < 2).
      now = 3;
      yield* Deferred.succeed(releasePatch1, undefined);
      const stale = yield* readEnvironmentQuery(registry, patch);
      expect(stale.diff).toBe("diff-v1");
      expect(patchReads).toBe(1);

      // Preview #2 finishes at now = 4 with "v2"; patch must refresh to "v2" instead of staying stale.
      now = 4;
      yield* Deferred.succeed(releasePreview2, undefined);
      yield* readEnvironmentQuery(registry, preview);
      const settled = yield* readEnvironmentQuery(registry, patch);
      expect(settled.diff).toBe("diff-v2");
      expect(patchReads).toBe(2);

      // A later unchanged preview keeps "v2" cached.
      now = 5;
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);
      yield* readEnvironmentQuery(registry, patch);
      expect(patchReads).toBe(2);
    }),
);

it.effect(
  "reads files asked for together in one request, except long ones, renames and those it leaves out",
  () =>
    Effect.gen(function* () {
      const PATHS = ["a.ts", "huge.ts", "long.ts", "moved.ts", "y.ts", "z.ts"];
      const previousPath = (path: string) => (path === "moved.ts" ? "old.ts" : null);
      const reads: Array<string | ReadonlyArray<string>> = [];
      const rpcSession = {
        initialConfig: Effect.succeed({
          environment: { capabilities: { reviewFileGroups: true } },
        } as unknown as ServerConfig),
        client: {
          [WS_METHODS.reviewGetDiffPreview]: ({ cwd, file, files }: ReviewDiffPreviewInput) =>
            Effect.sync(() => {
              const source = (paths: ReadonlyArray<string>) => ({
                id: "working-tree",
                kind: "working-tree" as const,
                title: "Uncommitted",
                baseRef: "HEAD",
                headRef: null,
                diff: `diff-${paths[0]}`,
                diffHash: paths.join(),
                truncated: false,
                files: paths.map((path) => ({
                  path,
                  previousPath: previousPath(path),
                  additions: path === "long.ts" ? 9_000 : 1,
                  deletions: 0,
                })),
              });
              if (file) reads.push(file.path);
              if (files) reads.push(files.map(({ path }) => path));
              return {
                cwd,
                generatedAt: DateTime.makeUnsafe(0),
                sources: file
                  ? [source([file.path])]
                  : files
                    ? // The server leaves out a file that passes the group's output limit.
                      files.flatMap(({ path }) => (path === "huge.ts" ? [] : [source([path])]))
                    : [source(PATHS)],
              };
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
      const review = createReviewEnvironmentAtoms(harness.runtime);
      const preview = { cwd: "/project", metadataOnly: true };
      const { environmentId } = QUERY_ENVIRONMENT;
      const listed = yield* mountEnvironmentQuery(
        review.diffPreview({ environmentId, input: preview }),
      );
      yield* readEnvironmentQuery(listed, review.diffPreview({ environmentId, input: preview }));
      const patches = PATHS.map((path) =>
        review.diffFilePatch({
          environmentId,
          input: {
            request: {
              cwd: "/project",
              file: { sourceKind: "working-tree", path, previousPath: previousPath(path) },
            },
            cacheKey: "scope",
            preview,
          },
        }),
      );
      for (const patch of patches) listed.mount(patch);
      const settled = yield* Effect.forEach(patches, (patch) =>
        readEnvironmentQuery(listed, patch),
      );
      expect(settled.map(({ diff }) => diff)).toEqual(PATHS.map((path) => `diff-${path}`));
      expect(reads.map(String).toSorted()).toEqual([
        "a.ts,huge.ts",
        "huge.ts",
        "long.ts",
        "moved.ts",
        "y.ts,z.ts",
      ]);
    }),
);

it.effect(
  "does not double-read file patches mounted simultaneously with an initial diff preview",
  () =>
    Effect.gen(function* () {
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      const paths = ["file-1.ts", "file-2.ts", "file-3.ts", "file-4.ts", "file-5.ts"] as const;
      const fingerprints = new Map<string, string>(
        paths.map((path, index) => [path, `fp-${index + 1}-v1`]),
      );
      const previewStarted = yield* Deferred.make<void>();
      const releasePreview = yield* Deferred.make<void>();
      const releasePatches = yield* Deferred.make<void>();
      const initialPatchesActive = yield* Deferred.make<void>();
      let previewReads = 0;
      let patchReads = 0;
      let activePatchReads = 0;
      const rpcSession = {
        client: {
          [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
            Effect.gen(function* () {
              if (input.file) {
                const path = input.file.path;
                const attempt = ++patchReads;
                if (attempt <= paths.length) {
                  activePatchReads += 1;
                  // `diffFilePatch` permits 4 concurrent reads; waiting for 4 proves all 5 are still in flight.
                  if (activePatchReads === 4) {
                    yield* Deferred.succeed(initialPatchesActive, undefined);
                  }
                  yield* Deferred.await(releasePatches);
                }
                const fingerprint = fingerprints.get(path)!;
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(attempt),
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree" as const,
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: `diff-${path}-${fingerprint}`,
                      diffHash: fingerprint,
                      truncated: false,
                      files: [
                        {
                          path,
                          previousPath: null,
                          additions: 1,
                          deletions: 0,
                          fingerprint,
                        },
                      ],
                    },
                  ],
                };
              }
              const readNumber = ++previewReads;
              if (readNumber === 1) {
                yield* Deferred.succeed(previewStarted, undefined);
                yield* Deferred.await(releasePreview);
              }
              return {
                cwd: input.cwd,
                generatedAt: DateTime.makeUnsafe(readNumber),
                sources: [
                  {
                    id: "working-tree",
                    kind: "working-tree" as const,
                    title: "Uncommitted",
                    baseRef: "HEAD",
                    headRef: null,
                    diff: "",
                    diffHash: `preview-${readNumber}`,
                    truncated: false,
                    patchesDeferred: true,
                    files: paths.map((path) => ({
                      path,
                      previousPath: null,
                      additions: 1,
                      deletions: 0,
                      fingerprint: fingerprints.get(path)!,
                    })),
                  },
                ],
              };
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
      const review = createReviewEnvironmentAtoms(harness.runtime);
      const previewInput = {
        cwd: "/project",
        sourceKind: "working-tree",
        metadataOnly: true,
      } as const;
      const preview = review.diffPreview({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: previewInput,
      });
      const patchAtoms = paths.map((path) =>
        review.diffFilePatch({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: {
            request: {
              cwd: "/project",
              sourceKind: "working-tree",
              file: { sourceKind: "working-tree", path, previousPath: null },
            },
            cacheKey: path,
            preview: previewInput,
          },
        }),
      );
      const registry = AtomRegistry.make();
      const unmounts = [registry.mount(preview), ...patchAtoms.map((atom) => registry.mount(atom))];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const unmount of unmounts) unmount();
          registry.dispose();
        }),
      );

      // Resolve the initial preview while all 5 patch queries are still waiting on their initial read.
      yield* Deferred.await(previewStarted);
      yield* Deferred.await(initialPatchesActive);
      // Let Atom's synchronous build flush finish before resolving preview so get.once(patch) does not re-enter mid-build.
      yield* Effect.promise(() => Promise.resolve());
      yield* Deferred.succeed(releasePreview, undefined);
      yield* readEnvironmentQuery(registry, preview);

      yield* Deferred.succeed(releasePatches, undefined);
      const settled = yield* Effect.forEach(patchAtoms, (atom) =>
        readEnvironmentQuery(registry, atom),
      );
      expect(settled.map((source) => source.diff)).toEqual(
        paths.map((path) => `diff-${path}-${fingerprints.get(path)!}`),
      );
      expect(patchReads).toBe(5);

      // An unchanged refresh with a newer generatedAt must perform zero refetches.
      now = 1;
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);
      yield* Effect.forEach(patchAtoms, (atom) => readEnvironmentQuery(registry, atom));
      expect(patchReads).toBe(5);

      // Changing one file's fingerprint later must still refresh only that file.
      now = 2;
      fingerprints.set("file-3.ts", "fp-3-v2");
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);
      const afterEdit = yield* Effect.forEach(patchAtoms, (atom) =>
        readEnvironmentQuery(registry, atom),
      );
      expect(afterEdit[2]!.diff).toBe("diff-file-3.ts-fp-3-v2");
      expect(patchReads).toBe(6);
    }),
);

it.effect(
  "refreshes waiting and older settled patches when an initially failed diff preview succeeds on retry",
  () =>
    Effect.gen(function* () {
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      const waitingPatchStarted = yield* Deferred.make<void>();
      const releaseWaitingPatch = yield* Deferred.make<void>();
      const previewFailed = yield* Deferred.make<void>();
      let previewReads = 0;
      const patchReads = new Map<string, number>();
      let fileVersion = "v1";
      const rpcSession = {
        client: {
          [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
            Effect.gen(function* () {
              if (input.file) {
                const path = input.file.path;
                const attempt = (patchReads.get(path) ?? 0) + 1;
                patchReads.set(path, attempt);
                const readVersion = fileVersion;
                if (path === "a.ts" && attempt === 1) {
                  yield* Deferred.succeed(waitingPatchStarted, undefined);
                  yield* Deferred.await(releaseWaitingPatch);
                }
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(attempt),
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree" as const,
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: `diff-${path}-${readVersion}`,
                      diffHash: readVersion,
                      truncated: false,
                      files: [
                        {
                          path,
                          previousPath: null,
                          additions: 1,
                          deletions: 0,
                          fingerprint: readVersion,
                        },
                      ],
                    },
                  ],
                };
              }
              const attempt = ++previewReads;
              if (attempt === 1) {
                return yield* new TestQueryError({ message: "preview unavailable" });
              }
              return {
                cwd: input.cwd,
                generatedAt: DateTime.makeUnsafe(attempt),
                sources: [
                  {
                    id: "working-tree",
                    kind: "working-tree" as const,
                    title: "Uncommitted",
                    baseRef: "HEAD",
                    headRef: null,
                    diff: "",
                    diffHash: fileVersion,
                    truncated: false,
                    patchesDeferred: true,
                    files: ["a.ts", "b.ts"].map((path) => ({
                      path,
                      previousPath: null,
                      additions: 1,
                      deletions: 0,
                      fingerprint: fileVersion,
                    })),
                  },
                ],
              };
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
      const review = createReviewEnvironmentAtoms(harness.runtime);
      const previewInput = {
        cwd: "/project",
        sourceKind: "working-tree",
        metadataOnly: true,
      } as const;
      const preview = review.diffPreview({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: previewInput,
      });
      const makePatch = (path: string) =>
        review.diffFilePatch({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: {
            request: {
              cwd: "/project",
              sourceKind: "working-tree",
              file: { sourceKind: "working-tree", path, previousPath: null },
            },
            cacheKey: path,
            preview: previewInput,
          },
        });
      const waitingPatch = makePatch("a.ts");
      const settledPatch = makePatch("b.ts");
      const registry = AtomRegistry.make();
      const unsubscribePreview = registry.subscribe(
        preview,
        (result) => {
          if (!result.waiting && AsyncResult.isFailure(result)) {
            Deferred.doneUnsafe(previewFailed, Exit.void);
          }
        },
        { immediate: true },
      );
      const unmountWaiting = registry.mount(waitingPatch);
      const unmountSettled = registry.mount(settledPatch);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unsubscribePreview();
          unmountWaiting();
          unmountSettled();
          registry.dispose();
        }),
      );

      yield* Deferred.await(waitingPatchStarted);
      expect((yield* readEnvironmentQuery(registry, settledPatch)).diff).toBe("diff-b.ts-v1");
      yield* Deferred.await(previewFailed);

      // Edit files and retry preview while a.ts is still in-flight and b.ts settled before the retry.
      now = 1;
      fileVersion = "v2";
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);

      yield* Deferred.succeed(releaseWaitingPatch, undefined);
      expect((yield* readEnvironmentQuery(registry, waitingPatch)).diff).toBe("diff-a.ts-v2");
      expect((yield* readEnvironmentQuery(registry, settledPatch)).diff).toBe("diff-b.ts-v2");
      expect(patchReads.get("a.ts")).toBe(2);
      expect(patchReads.get("b.ts")).toBe(2);

      // A later unchanged preview keeps both refreshed patches cached.
      now = 2;
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);
      yield* readEnvironmentQuery(registry, waitingPatch);
      yield* readEnvironmentQuery(registry, settledPatch);
      expect(patchReads.get("a.ts")).toBe(2);
      expect(patchReads.get("b.ts")).toBe(2);
    }),
);

it.effect(
  "does not double-read tracked or untracked file patches across trackedOnly and completionDelta cold load",
  () =>
    Effect.gen(function* () {
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      const trackedPatchStarted = yield* Deferred.make<void>();
      const untrackedPatchStarted = yield* Deferred.make<void>();
      const releasePatches = yield* Deferred.make<void>();
      const releaseTrackedPreview = yield* Deferred.make<void>();
      const sawTrackedPreview = yield* Deferred.make<void>();
      const releaseCompletionPreview = yield* Deferred.make<void>();
      const patchReads = new Map<string, number>();
      const trackedFile = {
        path: "m-tracked.ts",
        previousPath: null,
        additions: 2,
        deletions: 1,
        fingerprint: "fp-m",
      };
      const untrackedFile = {
        path: "a-untracked.ts",
        previousPath: null,
        additions: 3,
        deletions: 0,
        fingerprint: "fp-a",
      };
      let previewReads = 0;
      const rpcSession = {
        client: {
          [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
            Effect.gen(function* () {
              if (input.file) {
                const path = input.file.path;
                const attempt = (patchReads.get(path) ?? 0) + 1;
                patchReads.set(path, attempt);
                if (attempt === 1) {
                  yield* Deferred.succeed(
                    path === trackedFile.path ? trackedPatchStarted : untrackedPatchStarted,
                    undefined,
                  );
                  yield* Deferred.await(releasePatches);
                }
                const stat = path === trackedFile.path ? trackedFile : untrackedFile;
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(attempt),
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree" as const,
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: `diff-${path}`,
                      diffHash: stat.fingerprint,
                      truncated: false,
                      files: [stat],
                    },
                  ],
                };
              }
              const readNumber = ++previewReads;
              if (input.trackedOnly) {
                yield* Deferred.await(releaseTrackedPreview);
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(readNumber),
                  incomplete: true,
                  completionToken: "tok-1",
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree" as const,
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: "",
                      diffHash: "tracked-hash",
                      truncated: false,
                      patchesDeferred: true,
                      files: [trackedFile],
                    },
                  ],
                };
              }
              if (input.completionDelta) {
                yield* Deferred.await(releaseCompletionPreview);
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(readNumber),
                  completionMode: "append-files" as const,
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree" as const,
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: "",
                      diffHash: "merged-hash",
                      truncated: false,
                      patchesDeferred: true,
                      files: [untrackedFile],
                    },
                  ],
                };
              }
              return {
                cwd: input.cwd,
                generatedAt: DateTime.makeUnsafe(readNumber),
                sources: [
                  {
                    id: "working-tree",
                    kind: "working-tree" as const,
                    title: "Uncommitted",
                    baseRef: "HEAD",
                    headRef: null,
                    diff: "",
                    diffHash: "merged-hash",
                    truncated: false,
                    patchesDeferred: true,
                    files: [untrackedFile, trackedFile],
                  },
                ],
              };
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
      const review = createReviewEnvironmentAtoms(harness.runtime);
      const previewInput = {
        cwd: "/project",
        sourceKind: "working-tree",
        metadataOnly: true,
      } as const;
      const preview = review.diffPreview({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: previewInput,
      });
      const makePatch = (path: string) =>
        review.diffFilePatch({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: {
            request: {
              cwd: "/project",
              sourceKind: "working-tree",
              file: { sourceKind: "working-tree", path, previousPath: null },
            },
            cacheKey: path,
            preview: previewInput,
          },
        });
      const trackedPatch = makePatch(trackedFile.path);
      const untrackedPatch = makePatch(untrackedFile.path);
      const registry = AtomRegistry.make();
      const unmounts = [
        registry.subscribe(
          preview,
          (result) => {
            if (AsyncResult.isSuccess(result) && result.value.incomplete === true) {
              Deferred.doneUnsafe(sawTrackedPreview, Exit.void);
            }
          },
          { immediate: true },
        ),
        registry.mount(trackedPatch),
        registry.mount(untrackedPatch),
      ];
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          for (const unmount of unmounts) unmount();
          registry.dispose();
        }),
      );

      yield* Deferred.await(trackedPatchStarted);
      yield* Deferred.await(untrackedPatchStarted);
      yield* Deferred.succeed(releaseTrackedPreview, undefined);
      yield* Deferred.await(sawTrackedPreview);
      yield* Deferred.succeed(releaseCompletionPreview, undefined);
      yield* readEnvironmentQuery(registry, preview);

      yield* Deferred.succeed(releasePatches, undefined);
      expect((yield* readEnvironmentQuery(registry, trackedPatch)).diff).toBe("diff-m-tracked.ts");
      expect((yield* readEnvironmentQuery(registry, untrackedPatch)).diff).toBe(
        "diff-a-untracked.ts",
      );
      expect(patchReads.get(trackedFile.path)).toBe(1);
      expect(patchReads.get(untrackedFile.path)).toBe(1);

      now = 1;
      registry.refresh(preview);
      yield* readEnvironmentQuery(registry, preview);
      yield* readEnvironmentQuery(registry, trackedPatch);
      yield* readEnvironmentQuery(registry, untrackedPatch);
      expect(patchReads.get(trackedFile.path)).toBe(1);
      expect(patchReads.get(untrackedFile.path)).toBe(1);
    }),
);

it.effect("refreshes only files whose fingerprint changed across diff preview refreshes", () =>
  Effect.gen(function* () {
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    let previewReads = 0;
    const patchReads = new Map<string, number>();
    let aFingerprint: string | undefined = "fp-a1";
    let bFingerprint: string | undefined = "fp-b1";
    let diffHash = "hash-1";
    const rpcSession = {
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.sync((): ReviewDiffPreviewResult => {
            if (input.file) {
              patchReads.set(input.file.path, (patchReads.get(input.file.path) ?? 0) + 1);
            } else {
              previewReads += 1;
            }
            return {
              cwd: input.cwd,
              generatedAt: DateTime.makeUnsafe(previewReads),
              sources: [
                {
                  id: "working-tree",
                  kind: "working-tree",
                  title: "Uncommitted",
                  baseRef: "HEAD",
                  headRef: null,
                  diff: "",
                  diffHash,
                  truncated: false,
                  patchesDeferred: true,
                  files: [
                    {
                      path: "a.ts",
                      previousPath: null,
                      additions: 1,
                      deletions: 0,
                      ...(aFingerprint === undefined ? {} : { fingerprint: aFingerprint }),
                    },
                    {
                      path: "b.ts",
                      previousPath: null,
                      additions: 2,
                      deletions: 1,
                      ...(bFingerprint === undefined ? {} : { fingerprint: bFingerprint }),
                    },
                  ],
                },
              ],
            };
          }),
      },
    } as unknown as RpcSession.RpcSession;
    const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
    const review = createReviewEnvironmentAtoms(harness.runtime);
    const previewInput = {
      cwd: "/project",
      sourceKind: "working-tree",
      metadataOnly: true,
    } as const;
    const preview = review.diffPreview({
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: previewInput,
    });
    const makePatch = (path: string) =>
      review.diffFilePatch({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: {
          request: {
            cwd: "/project",
            sourceKind: "working-tree",
            file: { sourceKind: "working-tree", path, previousPath: null },
          },
          cacheKey: path,
          preview: previewInput,
        },
      });
    const patchA = makePatch("a.ts");
    const patchB = makePatch("b.ts");
    const registry = yield* mountEnvironmentQuery(preview);
    yield* readEnvironmentQuery(registry, preview);
    registry.mount(patchA);
    registry.mount(patchB);
    yield* readEnvironmentQuery(registry, patchA);
    yield* readEnvironmentQuery(registry, patchB);
    expect(patchReads.get("a.ts")).toBe(1);
    expect(patchReads.get("b.ts")).toBe(1);

    // Unchanged refresh with a new generatedAt keeps both patches cached.
    now = 1;
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patchA);
    yield* readEnvironmentQuery(registry, patchB);
    expect(patchReads.get("a.ts")).toBe(1);
    expect(patchReads.get("b.ts")).toBe(1);

    // Changing only b.ts refreshes b.ts without busting a.ts.
    now = 2;
    bFingerprint = "fp-b2";
    diffHash = "hash-2";
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patchA);
    yield* readEnvironmentQuery(registry, patchB);
    expect(patchReads.get("a.ts")).toBe(1);
    expect(patchReads.get("b.ts")).toBe(2);

    // Without a per-file fingerprint, as from older servers or submodules, every refresh re-reads.
    now = 3;
    aFingerprint = undefined;
    bFingerprint = undefined;
    diffHash = "legacy-deferred-hash";
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patchA);
    yield* readEnvironmentQuery(registry, patchB);
    expect(patchReads.get("a.ts")).toBe(2);
    expect(patchReads.get("b.ts")).toBe(3);

    now = 4;
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patchA);
    yield* readEnvironmentQuery(registry, patchB);
    expect(patchReads.get("a.ts")).toBe(3);
    expect(patchReads.get("b.ts")).toBe(4);
  }),
);

it.effect("re-reads a patch read at B once its preview returns to A, and on Refresh", () =>
  Effect.gen(function* () {
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    let fileVersion = "A";
    let patchReads = 0;
    const rpcSession = {
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.sync((): ReviewDiffPreviewResult => {
            if (input.file) patchReads += 1;
            return {
              cwd: input.cwd,
              generatedAt: DateTime.makeUnsafe(now),
              sources: [
                {
                  id: "working-tree",
                  kind: "working-tree",
                  title: "Uncommitted",
                  baseRef: "HEAD",
                  headRef: null,
                  diff: input.file ? `diff-${fileVersion}` : "",
                  diffHash: fileVersion,
                  truncated: false,
                  patchesDeferred: input.file === undefined,
                  files: [
                    {
                      path: "a.ts",
                      previousPath: null,
                      additions: 1,
                      deletions: 0,
                      fingerprint: fileVersion,
                    },
                  ],
                },
              ],
            };
          }),
      },
    } as unknown as RpcSession.RpcSession;
    const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
    const review = createReviewEnvironmentAtoms(harness.runtime);
    const previewTarget = {
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: { cwd: "/project", sourceKind: "working-tree", metadataOnly: true },
    } as const;
    const preview = review.diffPreview(previewTarget);
    const patch = review.diffFilePatch({
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: {
        request: {
          cwd: "/project",
          sourceKind: "working-tree",
          file: { sourceKind: "working-tree", path: "a.ts", previousPath: null },
        },
        cacheKey: "a.ts",
        preview: previewTarget.input,
      },
    });
    const registry = yield* mountEnvironmentQuery(preview);
    yield* readEnvironmentQuery(registry, preview);

    // The patch is first read at B, after the preview saw A; the file then returns to A.
    now = 1;
    fileVersion = "B";
    registry.mount(patch);
    expect((yield* readEnvironmentQuery(registry, patch)).diff).toBe("diff-B");
    fileVersion = "A";

    // The preview's key is unchanged (A → A), but the patch's fingerprint is B.
    now = 2;
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    expect((yield* readEnvironmentQuery(registry, patch)).diff).toBe("diff-A");
    expect(patchReads).toBe(2);

    // An unchanged refresh keeps the matching patch cached.
    now = 3;
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patch);
    expect(patchReads).toBe(2);

    // A user Refresh re-reads the patch even when nothing changed.
    now = 4;
    review.markDiffPreviewUserRefresh(registry, previewTarget);
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patch);
    expect(patchReads).toBe(3);

    // A user Refresh that also changes the file reads the patch once, not twice.
    now = 5;
    fileVersion = "C";
    review.markDiffPreviewUserRefresh(registry, previewTarget);
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    expect((yield* readEnvironmentQuery(registry, patch)).diff).toBe("diff-C");
    expect(patchReads).toBe(4);
  }),
);

it.effect("re-reads a patch read during a pending preview once the user Refreshes", () =>
  Effect.gen(function* () {
    let now = 0;
    using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
    const previewStarted = yield* Deferred.make<void>();
    const releasePreview = yield* Deferred.make<void>();
    let fileVersion = "A";
    let previewReads = 0;
    let patchReads = 0;
    const rpcSession = {
      client: {
        [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
          Effect.gen(function* () {
            if (input.file) patchReads += 1;
            else if (++previewReads >= 2) {
              yield* Deferred.succeed(previewStarted, undefined);
              yield* Deferred.await(releasePreview);
            }
            return {
              cwd: input.cwd,
              generatedAt: DateTime.makeUnsafe(now),
              sources: [
                {
                  id: "working-tree",
                  kind: "working-tree" as const,
                  title: "Uncommitted",
                  baseRef: "HEAD",
                  headRef: null,
                  diff: input.file ? `diff-${fileVersion}` : "",
                  diffHash: fileVersion,
                  truncated: false,
                  patchesDeferred: input.file === undefined,
                  files: [
                    {
                      path: "a.ts",
                      previousPath: null,
                      additions: 1,
                      deletions: 0,
                      fingerprint: fileVersion,
                    },
                  ],
                },
              ],
            };
          }),
      },
    } as unknown as RpcSession.RpcSession;
    const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
    const review = createReviewEnvironmentAtoms(harness.runtime);
    const previewTarget = {
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: { cwd: "/project", sourceKind: "working-tree", metadataOnly: true },
    } as const;
    const preview = review.diffPreview(previewTarget);
    const patch = review.diffFilePatch({
      environmentId: QUERY_ENVIRONMENT.environmentId,
      input: {
        request: {
          cwd: "/project",
          sourceKind: "working-tree",
          file: { sourceKind: "working-tree", path: "a.ts", previousPath: null },
        },
        cacheKey: "a.ts",
        preview: previewTarget.input,
      },
    });
    const registry = yield* mountEnvironmentQuery(preview);
    yield* readEnvironmentQuery(registry, preview);

    // An automatic refresh is pending while the patch is first read at B.
    now = 1;
    registry.refresh(preview);
    yield* Deferred.await(previewStarted);
    now = 2;
    fileVersion = "B";
    registry.mount(patch);
    expect((yield* readEnvironmentQuery(registry, patch)).diff).toBe("diff-B");

    // The file returns to A, then the user clicks Refresh while the preview still waits.
    now = 3;
    fileVersion = "A";
    review.markDiffPreviewUserRefresh(registry, previewTarget);
    registry.refresh(preview);
    yield* Deferred.succeed(releasePreview, undefined);
    yield* readEnvironmentQuery(registry, preview);
    expect((yield* readEnvironmentQuery(registry, patch)).diff).toBe("diff-A");
    expect(patchReads).toBe(2);

    now = 4;
    registry.refresh(preview);
    yield* readEnvironmentQuery(registry, preview);
    yield* readEnvironmentQuery(registry, patch);
    expect(patchReads).toBe(2);
  }),
);

it.effect(
  "merges completionDelta unchanged, append-files, and legacy pass-2 preview responses",
  () =>
    Effect.gen(function* () {
      const requests: ReviewDiffPreviewInput[] = [];
      const trackedFile = {
        path: "m-tracked.ts",
        previousPath: null,
        additions: 2,
        deletions: 1,
        fingerprint: "fp-m",
      };
      const untrackedFile = {
        path: "a-untracked.ts",
        previousPath: null,
        additions: 3,
        deletions: 0,
        fingerprint: "fp-a",
      };
      let mode: "unchanged" | "append-files" | "legacy" = "unchanged";
      const rpcSession = {
        client: {
          [WS_METHODS.reviewGetDiffPreview]: (input: ReviewDiffPreviewInput) =>
            Effect.sync((): ReviewDiffPreviewResult => {
              requests.push(input);
              if (input.trackedOnly) {
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(100),
                  incomplete: true,
                  completionToken: `token-${mode}`,
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree",
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: "",
                      diffHash: "tracked-hash",
                      truncated: false,
                      patchesDeferred: true,
                      files: [trackedFile],
                    },
                  ],
                };
              }
              if (mode === "unchanged") {
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(200),
                  completionMode: "unchanged",
                  sources: [],
                };
              }
              if (mode === "append-files") {
                return {
                  cwd: input.cwd,
                  generatedAt: DateTime.makeUnsafe(300),
                  completionMode: "append-files",
                  sources: [
                    {
                      id: "working-tree",
                      kind: "working-tree",
                      title: "Uncommitted",
                      baseRef: "HEAD",
                      headRef: null,
                      diff: "",
                      diffHash: "merged-hash",
                      truncated: false,
                      patchesDeferred: true,
                      files: [untrackedFile],
                    },
                  ],
                };
              }
              return {
                cwd: input.cwd,
                generatedAt: DateTime.makeUnsafe(400),
                sources: [
                  {
                    id: "working-tree",
                    kind: "working-tree",
                    title: "Uncommitted",
                    baseRef: "HEAD",
                    headRef: null,
                    diff: "",
                    diffHash: "legacy-hash",
                    truncated: false,
                    patchesDeferred: true,
                    files: [untrackedFile, trackedFile],
                  },
                ],
              };
            }),
        },
      } as unknown as RpcSession.RpcSession;
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, { rpcSession });
      const review = createReviewEnvironmentAtoms(harness.runtime);

      const readForCwd = (cwd: string) =>
        Effect.gen(function* () {
          const atom = review.diffPreview({
            environmentId: QUERY_ENVIRONMENT.environmentId,
            input: { cwd, sourceKind: "working-tree", metadataOnly: true },
          });
          const registry = yield* mountEnvironmentQuery(atom);
          return yield* readEnvironmentQuery(registry, atom);
        });

      mode = "unchanged";
      const unchanged = yield* readForCwd("/project-unchanged");
      expect(unchanged.incomplete).toBeUndefined();
      expect(unchanged.completionToken).toBeUndefined();
      expect(unchanged.generatedAt).toEqual(DateTime.makeUnsafe(200));
      expect(unchanged.sources[0]!.files).toEqual([trackedFile]);
      expect(requests.slice(0, 2)).toEqual([
        {
          cwd: "/project-unchanged",
          sourceKind: "working-tree",
          metadataOnly: true,
          includeFileFingerprints: true,
          trackedOnly: true,
        },
        {
          cwd: "/project-unchanged",
          sourceKind: "working-tree",
          metadataOnly: true,
          includeFileFingerprints: true,
          completionToken: "token-unchanged",
          completionDelta: true,
        },
      ]);

      mode = "append-files";
      const appended = yield* readForCwd("/project-append");
      expect(appended.incomplete).toBeUndefined();
      expect(appended.completionToken).toBeUndefined();
      expect(appended.generatedAt).toEqual(DateTime.makeUnsafe(300));
      expect(appended.sources[0]!.diffHash).toBe("merged-hash");
      expect(appended.sources[0]!.files).toEqual([untrackedFile, trackedFile]);

      mode = "legacy";
      const legacy = yield* readForCwd("/project-legacy");
      expect(legacy.incomplete).toBeUndefined();
      expect(legacy.sources[0]!.diffHash).toBe("legacy-hash");
      expect(legacy.sources[0]!.files).toEqual([untrackedFile, trackedFile]);
    }),
);

describe("preview event subscriptions", () => {
  it.effect("delivers every open and close when RPC events arrive in batches", () =>
    Effect.gen(function* () {
      const opened: PreviewEvent[] = ["thread-a", "thread-b"].map((threadId, index) => ({
        type: "opened",
        threadId,
        tabId: `tab-${index}`,
        serverEpoch: "epoch-1",
        revision: index + 1,
        createdAt: "2026-10-02T00:00:00.000Z",
        snapshot: {
          threadId,
          tabId: `tab-${index}`,
          navStatus: { _tag: "Idle" },
          canGoBack: false,
          canGoForward: false,
          updatedAt: "2026-10-02T00:00:00.000Z",
        },
      }));
      const closed: PreviewEvent[] = opened.map((event, index) => ({
        type: "closed",
        threadId: event.threadId,
        tabId: event.tabId,
        serverEpoch: event.serverEpoch,
        revision: opened.length + index + 1,
        createdAt: event.createdAt,
      }));
      const releaseEvents = yield* Deferred.make<void>();
      // Each iterable is one RPC chunk; separate emissions would hide lost events.
      const stream = Stream.fromEffect(Deferred.await(releaseEvents)).pipe(
        Stream.flatMap(() =>
          Stream.fromIterable(opened).pipe(
            Stream.concat(Stream.fromIterable(closed)),
            Stream.concat(Stream.never),
          ),
        ),
      );
      const harness = yield* makeEnvironmentQueryHarness(Effect.void, {
        rpcSession: {
          client: { [WS_METHODS.subscribePreviewEvents]: () => stream },
        } as unknown as RpcSession.RpcSession,
      });
      const atom = createPreviewEnvironmentAtoms(harness.runtime).events({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        input: {},
      });
      const registry = AtomRegistry.make();
      const observed: PreviewEvent[] = [];
      const sawLast = yield* Deferred.make<void>();
      const unsubscribe = registry.subscribe(
        atom,
        (result) => {
          if (!AsyncResult.isSuccess(result)) return;
          observed.push(result.value);
          if (result.value === closed[closed.length - 1]) {
            Deferred.doneUnsafe(sawLast, Exit.void);
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unsubscribe();
          registry.dispose();
        }),
      );

      yield* Deferred.succeed(releaseEvents, undefined);
      yield* Deferred.await(sawLast);
      expect(observed).toEqual([...opened, ...closed]);
    }),
  );
});

describe("finite environment subscription lifecycle", () => {
  it.effect(
    "exposes early values and settles on the terminal value without waiting for a reconnect",
    () =>
      Effect.gen(function* () {
        const releaseFinal = yield* Deferred.make<void>();
        const sawEarly = yield* Deferred.make<void>();
        const sawFinal = yield* Deferred.make<void>();
        const closed = yield* Deferred.make<void>();
        const stream = Stream.concat(
          Stream.succeed({ complete: false, count: 1 }),
          Stream.fromEffect(
            Deferred.await(releaseFinal).pipe(Effect.as({ complete: true, count: 123 })),
          ),
        ).pipe(Stream.ensuring(Deferred.succeed(closed, undefined)));
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          followStream: (_environmentId: EnvironmentId, source: typeof stream) =>
            Stream.concat(source, Stream.never),
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        );
        const family = createEnvironmentSubscriptionAtomFamily(runtime, {
          label: "test.finite-subscription",
          subscribe: () => stream,
          completeWhen: (value) => value.complete,
          idleTtlMs: 0,
        });
        const atom = family({ environmentId: QUERY_ENVIRONMENT.environmentId, input: undefined });
        const registry = AtomRegistry.make();
        const observed: Array<
          AsyncResult.AsyncResult<{ complete: boolean; count: number }, unknown>
        > = [];
        const unsubscribe = registry.subscribe(
          atom,
          (result) => {
            observed.push(result);
            if (AsyncResult.isSuccess(result)) {
              if (!result.value.complete) Deferred.doneUnsafe(sawEarly, Exit.void);
              if (result.value.complete && !result.waiting)
                Deferred.doneUnsafe(sawFinal, Exit.void);
            }
          },
          { immediate: true },
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unsubscribe();
            registry.dispose();
          }),
        );
        yield* Deferred.await(sawEarly);
        const early = registry.get(atom);
        expect(AsyncResult.isSuccess(early) && early.value.count).toBe(1);
        expect(early.waiting).toBe(true);
        yield* Deferred.succeed(releaseFinal, undefined);
        yield* Deferred.await(sawFinal);
        yield* Deferred.await(closed);
        const final = registry.get(atom);
        expect(AsyncResult.isSuccess(final) && final.value.count).toBe(123);
        expect(final.waiting).toBe(false);
        expect(observed.some((result) => AsyncResult.isFailure(result))).toBe(false);
      }),
  );
});

describe("environment query lifecycle", () => {
  it.effect(
    "rejects file transfer chunks after reconnect, including to another Noise session",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeEnvironmentQueryHarness(Effect.void);
        const { openNoiseTransfer } = createAttachmentEnvironmentAtoms(harness.runtime);
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const open = openNoiseTransfer.run(registry, {
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: undefined,
        });
        expect(yield* Effect.flip(open)).toMatchObject({ _tag: "EnvironmentRpcUnavailableError" });
        const noise = { ...QUERY_RPC_SESSION, transport: "noise" } as const;
        yield* SubscriptionRef.set(harness.supervisorSession, Option.some(noise));
        const transfer = yield* open;
        for (const replacement of [QUERY_RPC_SESSION, { ...noise }]) {
          yield* SubscriptionRef.set(harness.supervisorSession, Option.some(replacement));
          expect(
            yield* Effect.flip(
              transfer.writeChunk({
                attachmentId: "pending-1",
                offset: 0,
                data: Uint8Array.of(1),
              }),
            ),
          ).toMatchObject({ _tag: "EnvironmentRpcUnavailableError" });
          expect(
            yield* Effect.flip(
              transfer.readWorkspaceChunk({
                resource: { _tag: "draft-workspace-file", cwd: "/repo", path: "notes.txt" },
                offset: 5,
                revision: "before-reconnect",
              }),
            ),
          ).toMatchObject({ _tag: "EnvironmentRpcUnavailableError" });
        }
      }),
  );
  it.effect(
    "fails guarded RPC commands immediately as unavailable when disconnected instead of waiting on session auth timeout",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeEnvironmentQueryHarness(Effect.void);
        yield* SubscriptionRef.set(harness.supervisorSession, Option.none());
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        let onStartCalls = 0;
        const refreshProviders = createEnvironmentRpcCommand(harness.runtime, {
          label: "test:refresh-providers",
          tag: WS_METHODS.serverRefreshProviders,
          onStart: () => {
            onStartCalls += 1;
          },
        });
        const error = yield* Effect.flip(
          refreshProviders.run(registry, {
            environmentId: QUERY_ENVIRONMENT.environmentId,
            input: {},
          }),
        );
        expect(error).toMatchObject({ _tag: "EnvironmentRpcUnavailableError" });
        expect(onStartCalls).toBe(0);
      }),
  );
  it.effect(
    "terminal metadata retains known sessions until a new snapshot and keeps the manager identity",
    () =>
      Effect.gen(function* () {
        const harness = yield* makeEnvironmentQueryHarness(Effect.void);
        const started = yield* Queue.unbounded<void>();
        const events = yield* Queue.unbounded<TerminalMetadataStreamEvent>();
        const receivedCheckout = yield* Deferred.make<void>();
        const receivedEmpty = yield* Deferred.make<void>();
        const checkout: TerminalSummary = {
          threadId: "thread-1",
          terminalId: "terminal-1",
          cwd: "/repo/root/packages/app",
          worktreePath: null,
          status: "running",
          pid: 123,
          exitCode: null,
          exitSignal: null,
          hasRunningSubprocess: false,
          label: "Terminal 1",
          updatedAt: "2026-04-01T00:00:00.000Z",
        };
        const client = {
          [WS_METHODS.subscribeTerminalMetadata]: () =>
            Stream.fromEffect(Queue.offer(started, undefined)).pipe(
              Stream.drain,
              Stream.concat(Stream.fromQueue(events)),
            ),
        } as unknown as RpcSession.RpcSession["client"];
        const session = { ...QUERY_RPC_SESSION, client };
        yield* SubscriptionRef.set(harness.supervisorSession, Option.some(session));
        const atoms = createTerminalEnvironmentAtoms(harness.runtime);
        const target = { environmentId: QUERY_ENVIRONMENT.environmentId, input: null };
        const atom = atoms.metadata(target);
        const feed = atoms.metadataFeed(target);
        const registry = AtomRegistry.make();
        const observed: Array<ReadonlyArray<TerminalSummary>> = [];
        const unsubscribe = registry.subscribe(
          atom,
          (result) => {
            if (!AsyncResult.isSuccess(result)) return;
            observed.push(result.value);
            if (result.value.length > 0) Deferred.doneUnsafe(receivedCheckout, Exit.void);
            else Deferred.doneUnsafe(receivedEmpty, Exit.void);
          },
          { immediate: true },
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unsubscribe();
            registry.dispose();
          }),
        );

        yield* Queue.take(started);
        expect(selectEnvironmentQueryData(registry.get(atom))).toBeNull();
        expect(observed).toEqual([]);

        yield* Queue.offer(events, {
          type: "snapshot",
          terminals: [checkout],
          managerId: "manager-1",
        });
        yield* Deferred.await(receivedCheckout);
        expect(selectEnvironmentQueryData(registry.get(atom))).toEqual([checkout]);
        const initialSnapshotId = selectEnvironmentQueryData(registry.get(feed))?.snapshotId;
        expect(initialSnapshotId).toBe("manager-1");

        yield* SubscriptionRef.set(harness.supervisorSession, Option.some({ ...session }));
        yield* Queue.take(started);
        expect(selectEnvironmentQueryData(registry.get(atom))).toEqual([checkout]);

        yield* SubscriptionRef.update(harness.streamGeneration, (generation) => generation + 1);
        yield* Queue.take(started);
        expect(selectEnvironmentQueryData(registry.get(atom))).toEqual([checkout]);

        yield* Queue.offer(events, { type: "snapshot", terminals: [], managerId: "manager-1" });
        yield* Deferred.await(receivedEmpty);
        expect(selectEnvironmentQueryData(registry.get(atom))).toEqual([]);
        expect(selectEnvironmentQueryData(registry.get(feed))?.snapshotId).toBe(initialSnapshotId);
      }),
  );

  it.effect("terminal attach resubscribes with resume only after the stream replied", () =>
    Effect.gen(function* () {
      const harness = yield* makeEnvironmentQueryHarness(Effect.void);
      const inputs = yield* Queue.unbounded<TerminalAttachInput>();
      const events = yield* Queue.unbounded<TerminalAttachStreamEvent>();
      const received = yield* Deferred.make<void>();
      const client = {
        [WS_METHODS.terminalAttach]: (input: TerminalAttachInput) =>
          Stream.fromEffect(Queue.offer(inputs, input)).pipe(
            Stream.drain,
            Stream.concat(Stream.fromQueue(events)),
          ),
      } as unknown as RpcSession.RpcSession["client"];
      const firstSession = { ...QUERY_RPC_SESSION, client };
      yield* SubscriptionRef.set(harness.supervisorSession, Option.some(firstSession));
      const input = {
        threadId: "thread-1",
        terminalId: "terminal-1",
        cwd: "/tmp/project",
        restartIfNotRunning: true,
      };
      const sent = {
        ...input,
        maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        supportsSnapshotSequenceState: true,
      };
      const atoms = createTerminalEnvironmentAtoms(harness.runtime);
      const registry = AtomRegistry.make();
      const atom = atoms.attach({ environmentId: QUERY_ENVIRONMENT.environmentId, input });
      const unmount = registry.subscribe(
        atom,
        (result) => {
          if (AsyncResult.isSuccess(result) && result.value.version > 0) {
            Deferred.doneUnsafe(received, Exit.void);
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmount();
          registry.dispose();
        }),
      );

      expect(yield* Queue.take(inputs)).toEqual(sent);
      yield* SubscriptionRef.set(harness.supervisorSession, Option.some({ ...firstSession }));
      expect(yield* Queue.take(inputs)).toEqual(sent);
      yield* Queue.offer(events, {
        type: "closed",
        threadId: input.threadId,
        terminalId: input.terminalId,
      });
      yield* Deferred.await(received);

      yield* SubscriptionRef.set(harness.supervisorSession, Option.some({ ...firstSession }));
      expect(yield* Queue.take(inputs)).toEqual({ ...sent, resume: true });
      // Catalog replacements rerun the same stream through followStream's switchMap.
      yield* SubscriptionRef.update(harness.streamGeneration, (generation) => generation + 1);
      expect(yield* Queue.take(inputs)).toEqual({ ...sent, resume: true });

      unmount();
      registry.dispose();
      const remountedRegistry = AtomRegistry.make();
      const remount = remountedRegistry.subscribe(atom, () => {}, { immediate: true });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          remount();
          remountedRegistry.dispose();
        }),
      );
      expect(yield* Queue.take(inputs)).toEqual(sent);
    }),
  );

  // The server sizes a shared PTY to every attached viewer, so a lingering attach pins its grid.
  it.effect.each([
    { name: "attach", method: WS_METHODS.terminalAttach },
    { name: "observe", method: WS_METHODS.terminalObserve },
  ] as const)("terminal $name detaches as soon as its last viewer leaves", ({ name, method }) =>
    Effect.gen(function* () {
      const harness = yield* makeEnvironmentQueryHarness(Effect.void);
      const attached = yield* Deferred.make<void>();
      const detached = yield* Deferred.make<void>();
      const client = {
        [method]: () =>
          Stream.fromEffect(Deferred.succeed(attached, undefined)).pipe(
            Stream.drain,
            Stream.concat(Stream.never),
            Stream.ensuring(Deferred.succeed(detached, undefined)),
          ),
      } as unknown as RpcSession.RpcSession["client"];
      yield* SubscriptionRef.set(
        harness.supervisorSession,
        Option.some({ ...QUERY_RPC_SESSION, client }),
      );
      const atoms = createTerminalEnvironmentAtoms(harness.runtime);
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const unsubscribe = registry.subscribe(
        name === "attach"
          ? atoms.attach({
              environmentId: QUERY_ENVIRONMENT.environmentId,
              input: { threadId: "thread-1", terminalId: "terminal-1", cwd: "/tmp/project" },
            })
          : atoms.observe({
              environmentId: QUERY_ENVIRONMENT.environmentId,
              input: { threadId: "thread-1", terminalId: "terminal-1" },
            }),
        () => {},
        { immediate: true },
      );
      yield* Deferred.await(attached);

      unsubscribe();
      yield* Deferred.await(detached);
    }),
  );

  it.effect(
    "hides a session replacement, reports the relay backoff, and recovers on reconnect",
    () =>
      Effect.gen(function* () {
        const firstStarted = Latch.makeUnsafe();
        const failFirst = Latch.makeUnsafe();
        const firstSettled = Latch.makeUnsafe();
        const unavailable = new EnvironmentRpcUnavailableError({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          message: "Query environment is not connected.",
        });
        let executions = 0;
        const execute = Effect.suspend(() => {
          executions += 1;
          if (executions > 1) {
            return Effect.succeed("recovered");
          }
          firstStarted.openUnsafe();
          return failFirst.await.pipe(
            Effect.andThen(Effect.fail(unavailable)),
            Effect.ensuring(
              Effect.sync(() => {
                firstSettled.openUnsafe();
              }),
            ),
          );
        });
        const harness = yield* makeEnvironmentQueryHarness(execute);
        const registry = AtomRegistry.make();
        const observed: Array<AsyncResult.AsyncResult<string, unknown>> = [];
        const unsubscribe = registry.subscribe(
          harness.atom,
          (result) => {
            observed.push(result);
          },
          { immediate: true },
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            unsubscribe();
            registry.dispose();
          }),
        );

        yield* firstStarted.await;
        yield* SubscriptionRef.set(harness.supervisorSession, Option.none());
        yield* Effect.yieldNow;
        failFirst.openUnsafe();
        yield* firstSettled.await;
        yield* Effect.yieldNow;

        expect(observed.some(AsyncResult.isFailure)).toBe(false);

        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ phase: "connecting", stage: "preparing" }),
        );
        yield* Effect.yieldNow;
        const relayFailure = new ConnectionTransientError({
          reason: "transport",
          detail: "Relay session is reconnecting.",
        });
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({
            phase: "backoff",
            stage: null,
            lastFailure: relayFailure,
            retryAt: 1,
          }),
        );
        yield* Effect.yieldNow;
        // The query has never answered, so it reports why the environment is retrying.
        const backingOff = registry.get(harness.atom);
        expect(backingOff.waiting).toBe(false);
        expect(AsyncResult.isFailure(backingOff) && Cause.squash(backingOff.cause)).toBe(
          relayFailure,
        );

        yield* SubscriptionRef.set(harness.supervisorSession, Option.some(QUERY_RPC_SESSION));
        yield* SubscriptionRef.set(
          harness.supervisorState,
          queryConnectionState({ generation: 2 }),
        );
        yield* Effect.yieldNow;
        expect(
          yield* AtomRegistry.getResult(registry, harness.atom, {
            suspendOnWaiting: true,
          }),
        ).toBe("recovered");
      }),
  );

  it.effect("fails a query that reports unavailable while its session is still live", () =>
    Effect.gen(function* () {
      const unavailable = new EnvironmentRpcUnavailableError({
        environmentId: QUERY_ENVIRONMENT.environmentId,
        message: "The environment did not respond to the request.",
      });
      const harness = yield* makeEnvironmentQueryHarness(Effect.fail(unavailable));
      const registry = yield* mountEnvironmentQuery(harness.atom);

      const exit = yield* AtomRegistry.getResult(registry, harness.atom, {
        suspendOnWaiting: true,
      }).pipe(Effect.exit);

      expect(exit).toStrictEqual(Exit.fail(unavailable));
    }),
  );

  it.effect.each([
    {
      condition: "after a manual disconnect",
      state: queryConnectionState({
        desired: false,
        phase: "available",
        stage: null,
        attempt: 0,
      }),
      expectedFailure: null,
      expectedMessage: `${QUERY_ENVIRONMENT.label} is not connected.`,
    },
    {
      condition: "while offline without a transport failure",
      state: queryConnectionState({
        network: "offline",
        phase: "offline",
        stage: null,
      }),
      expectedFailure: null,
      expectedMessage: `${QUERY_ENVIRONMENT.label} is offline.`,
    },
    {
      condition: "while blocked without a failure detail",
      state: queryConnectionState({
        phase: "blocked",
        stage: null,
      }),
      expectedFailure: null,
      expectedMessage: `${QUERY_ENVIRONMENT.label} is blocked.`,
    },
    {
      condition: "while the environment is offline",
      state: queryConnectionState({
        network: "offline",
        phase: "offline",
        stage: null,
        lastFailure: OFFLINE_QUERY_FAILURE,
      }),
      expectedFailure: OFFLINE_QUERY_FAILURE,
      expectedMessage: null,
    },
  ] as const)("settles as unavailable $condition", ({ state, expectedFailure, expectedMessage }) =>
    Effect.gen(function* () {
      const harness = yield* makeEnvironmentQueryHarness(Effect.succeed("connected"));
      const registry = yield* mountEnvironmentQuery(harness.atom);

      expect(
        yield* AtomRegistry.getResult(registry, harness.atom, {
          suspendOnWaiting: true,
        }),
      ).toBe("connected");

      yield* SubscriptionRef.set(harness.supervisorState, state);
      yield* Effect.yieldNow;

      const result = registry.get(harness.atom);
      expect(AsyncResult.isFailure(result)).toBe(true);
      expect(result.waiting).toBe(false);
      if (AsyncResult.isFailure(result)) {
        const failure = Cause.squash(result.cause);
        if (expectedFailure !== null) {
          expect(failure).toBe(expectedFailure);
        } else {
          expect(failure).toBeInstanceOf(EnvironmentRpcUnavailableError);
          expect((failure as EnvironmentRpcUnavailableError).message).toBe(expectedMessage);
        }
      }
    }),
  );

  it.effect("prefers the latest registry label when an environment disconnects", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make<
        ReadonlyMap<EnvironmentId, { readonly target: { readonly label: string } }>
      >(new Map([[QUERY_ENVIRONMENT.environmentId, { target: { label: "GM3Pro" } }]]));
      const harness = yield* makeEnvironmentQueryHarness(Effect.succeed("connected"), { entries });
      const registry = yield* mountEnvironmentQuery(harness.atom);

      expect(
        yield* AtomRegistry.getResult(registry, harness.atom, {
          suspendOnWaiting: true,
        }),
      ).toBe("connected");

      yield* SubscriptionRef.set(
        harness.supervisorState,
        queryConnectionState({
          desired: false,
          phase: "available",
          stage: null,
          attempt: 0,
        }),
      );
      yield* Effect.yieldNow;

      const result = registry.get(harness.atom);
      expect(AsyncResult.isFailure(result)).toBe(true);
      if (AsyncResult.isFailure(result)) {
        const failure = Cause.squash(result.cause);
        expect(failure).toBeInstanceOf(EnvironmentRpcUnavailableError);
        expect((failure as EnvironmentRpcUnavailableError).message).toBe(
          "GM3Pro is not connected.",
        );
      }
    }),
  );

  it.effect("does not refetch when the live socket answers a resume probe", () =>
    Effect.gen(function* () {
      let executions = 0;
      const harness = yield* makeEnvironmentQueryHarness(Effect.sync(() => (executions += 1)));
      const registry = yield* mountEnvironmentQuery(harness.atom);
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(1);

      yield* SubscriptionRef.set(
        harness.supervisorState,
        queryConnectionState({ confirmedResumes: 1 }),
      );
      yield* Effect.yieldNow;
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe(1);
      expect(executions).toBe(1);
    }),
  );

  it.effect("retains the last successful value while reconnecting", () =>
    Effect.gen(function* () {
      const refreshStarted = Latch.makeUnsafe();
      const finishRefresh = Latch.makeUnsafe();
      let executions = 0;
      const execute = Effect.suspend(() => {
        executions += 1;
        if (executions === 1) {
          return Effect.succeed("cached");
        }
        refreshStarted.openUnsafe();
        return finishRefresh.await.pipe(Effect.as("updated"));
      });
      const harness = yield* makeEnvironmentQueryHarness(execute);
      const registry = yield* mountEnvironmentQuery(harness.atom);

      expect(
        yield* AtomRegistry.getResult(registry, harness.atom, {
          suspendOnWaiting: true,
        }),
      ).toBe("cached");

      yield* SubscriptionRef.set(
        harness.supervisorState,
        queryConnectionState({ phase: "connecting", stage: "opening" }),
      );
      yield* Effect.yieldNow;
      expect(registry.get(harness.atom)).toMatchObject({
        _tag: "Success",
        value: "cached",
        waiting: true,
      });

      yield* SubscriptionRef.set(
        harness.supervisorState,
        queryConnectionState({
          phase: "backoff",
          stage: null,
          lastFailure: new ConnectionTransientError({
            reason: "transport",
            detail: "Retrying.",
          }),
          retryAt: 1,
        }),
      );
      yield* Effect.yieldNow;
      expect(registry.get(harness.atom)).toMatchObject({
        _tag: "Success",
        value: "cached",
        waiting: true,
      });

      yield* SubscriptionRef.set(harness.supervisorState, queryConnectionState({ generation: 2 }));
      yield* refreshStarted.await;
      expect(registry.get(harness.atom)).toMatchObject({
        _tag: "Success",
        value: "cached",
        waiting: true,
      });

      finishRefresh.openUnsafe();
      expect(
        yield* AtomRegistry.getResult(registry, harness.atom, {
          suspendOnWaiting: true,
        }),
      ).toBe("updated");
    }),
  );

  it.effect("refreshes on its trigger while read, and once on its next read when idle", () =>
    Effect.gen(function* () {
      let executions = 0;
      const trigger = Atom.make(0).pipe(Atom.keepAlive);
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.sync(() => (executions += 1)),
        { refreshTrigger: trigger },
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const read = readEnvironmentQuery(registry, harness.atom);

      const unmount = registry.mount(harness.atom);
      expect(yield* read).toBe(1);
      registry.set(trigger, 1);
      expect(yield* read).toBe(2);

      unmount();
      registry.set(trigger, 2);
      registry.set(trigger, 3);
      expect(executions).toBe(2);

      expect(yield* read).toBe(3);
    }),
  );

  it.effect("stops interval polling and reconnect refetches while unmounted", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      let executions = 0;
      const trigger = Atom.make(0).pipe(Atom.keepAlive);
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.sync(() => (executions += 1)),
        { refreshTrigger: trigger, refreshIntervalMs: 1_000, idleTtlMs: 60_000 },
      );
      const registry = AtomRegistry.make({
        scheduleTask: (task) => {
          let cancelled = false;
          queueMicrotask(() => {
            if (!cancelled) task();
          });
          return () => {
            cancelled = true;
          };
        },
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const read = readEnvironmentQuery(registry, harness.atom);

      const unmount = registry.mount(harness.atom);
      expect(yield* read).toBe(1);

      vi.advanceTimersByTime(1_000);
      expect(yield* read).toBe(2);

      unmount();
      // Drain the microtask removal cascade (member -> active -> interval) while `cache` stays warm.
      yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
      vi.advanceTimersByTime(5_000);
      expect(executions).toBe(2);

      yield* SubscriptionRef.set(harness.supervisorSession, Option.some({ ...QUERY_RPC_SESSION }));
      yield* SubscriptionRef.set(harness.supervisorState, queryConnectionState({ generation: 2 }));
      yield* Effect.yieldNow;
      expect(executions).toBe(2);

      const remount = registry.mount(harness.atom);
      expect(yield* read).toBe(3);

      // Unmount until cache idle TTL expires, mutate trigger while cold, then remount: must run once, not twice.
      remount();
      yield* Effect.promise(() => Promise.resolve().then(() => Promise.resolve()));
      vi.advanceTimersByTime(65_000);
      registry.set(trigger, 1);
      expect(executions).toBe(3);

      const coldRemount = registry.mount(harness.atom);
      yield* Effect.addFinalizer(() => Effect.sync(coldRemount));
      expect(yield* read).toBe(4);
      expect(executions).toBe(4);
    }),
  );

  it.effect("stops interval polling while only an idle reader above it keeps the query built", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      let executions = 0;
      const trigger = Atom.make(0).pipe(Atom.keepAlive);
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.sync(() => (executions += 1)),
        { refreshTrigger: trigger, refreshIntervalMs: 1_000 },
      );
      // Pull request readers wrap their query like this to keep local patches across a remount.
      const reader = Atom.make((get) => get(harness.atom)).pipe(Atom.setIdleTTL(5 * 60_000));
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const read = readEnvironmentQuery(registry, reader);

      const first = registry.mount(reader);
      const second = registry.mount(reader);
      expect(yield* read).toBe(1);

      first();
      vi.advanceTimersByTime(1_000);
      expect(yield* read).toBe(2);

      second();
      vi.advanceTimersByTime(4_000);
      registry.set(trigger, 1);
      expect(executions).toBe(2);

      const remount = registry.mount(reader);
      yield* Effect.addFinalizer(() => Effect.sync(remount));
      expect(yield* read).toBe(3);
      vi.advanceTimersByTime(1_000);
      expect(yield* read).toBe(4);
    }),
  );

  it.effect("refetches a stale query on remount while another view keeps the cache live", () =>
    Effect.gen(function* () {
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      let contents = "before edit";
      let fetches = 0;
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.sync(() => {
          fetches += 1;
          return contents;
        }),
      );
      const registry = AtomRegistry.make();
      yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
      const sidebar = harness.family(
        { environmentId: QUERY_ENVIRONMENT.environmentId, input: undefined },
        "sidebar",
      );
      registry.mount(sidebar);
      const read = readEnvironmentQuery(registry, harness.atom);
      const remount = Effect.gen(function* () {
        const unmount = registry.mount(harness.atom);
        yield* Effect.yieldNow;
        const value = yield* read;
        unmount();
        yield* Effect.yieldNow;
        return value;
      });

      expect(yield* remount).toBe("before edit");
      contents = "after edit";

      // Inside the harness's 60s stale time: the cached value stands.
      now = 30_000;
      expect(yield* remount).toBe("before edit");
      expect(fetches).toBe(1);

      // Past the stale time, well inside the default 5 minute idle TTL.
      now = 61_000;
      const unmount = registry.mount(harness.atom);
      expect(registry.get(harness.atom)).toMatchObject({
        _tag: "Success",
        value: "before edit",
        waiting: true,
      });
      expect(yield* read).toBe("after edit");
      unmount();
      expect(yield* readEnvironmentQuery(registry, sidebar)).toBe("after edit");
      expect(fetches).toBe(2);
    }),
  );

  it.effect("pauses interval polling while hidden and catches up immediately when overdue", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      let executions = 0;
      const visibility = createTestVisibility();
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.sync(() => (executions += 1)),
        {
          refreshIntervalMs: 1_000,
          wakeups: { changes: Stream.never, visibility: visibility.source },
        },
      );
      const registry = yield* mountEnvironmentQuery(harness.atom);
      const read = readEnvironmentQuery(registry, harness.atom);
      expect(yield* read).toBe(1);

      visibility.set(false);
      yield* flushQueryUpdates;
      now += 10_000;
      vi.advanceTimersByTime(10_000);
      now += 10_000;
      vi.advanceTimersByTime(10_000);
      expect(executions).toBe(1);

      visibility.set(true);
      yield* flushQueryUpdates;
      vi.advanceTimersByTime(0);
      expect(yield* read).toBe(2);
      expect(executions).toBe(2);

      now += 1_000;
      vi.advanceTimersByTime(1_000);
      expect(yield* read).toBe(3);
      expect(executions).toBe(3);
    }),
  );

  it.effect(
    "reschedules by the remaining interval when visible again before the period elapsed",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        let now = 0;
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        let executions = 0;
        const visibility = createTestVisibility();
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => (executions += 1)),
          {
            refreshIntervalMs: 1_000,
            wakeups: { changes: Stream.never, visibility: visibility.source },
          },
        );
        const registry = yield* mountEnvironmentQuery(harness.atom);
        const read = readEnvironmentQuery(registry, harness.atom);
        expect(yield* read).toBe(1);

        visibility.set(false);
        yield* flushQueryUpdates;
        now = 400;
        vi.advanceTimersByTime(400);
        visibility.set(true);
        yield* flushQueryUpdates;
        expect(executions).toBe(1);

        now = 999;
        vi.advanceTimersByTime(599);
        expect(executions).toBe(1);

        now = 1_000;
        vi.advanceTimersByTime(1);
        expect(yield* read).toBe(2);
        expect(executions).toBe(2);
      }),
  );

  it.effect("does not interrupt or duplicate an in-flight refresh when visible again", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      const refreshStarted = yield* Deferred.make<void>();
      const releaseRefresh = yield* Deferred.make<void>();
      let executions = 0;
      const execute = Effect.gen(function* () {
        const attempt = ++executions;
        if (attempt === 2) {
          yield* Deferred.succeed(refreshStarted, undefined);
          yield* Deferred.await(releaseRefresh);
        }
        return attempt;
      });
      const visibility = createTestVisibility();
      const harness = yield* makeEnvironmentQueryHarness(execute, {
        refreshIntervalMs: 1_000,
        wakeups: { changes: Stream.never, visibility: visibility.source },
      });
      const registry = yield* mountEnvironmentQuery(harness.atom);
      const read = readEnvironmentQuery(registry, harness.atom);
      expect(yield* read).toBe(1);

      now += 1_000;
      vi.advanceTimersByTime(1_000);
      yield* Deferred.await(refreshStarted);
      expect(executions).toBe(2);

      visibility.set(false);
      yield* flushQueryUpdates;
      now += 5_000;
      vi.advanceTimersByTime(5_000);
      visibility.set(true);
      yield* flushQueryUpdates;
      now += 999;
      vi.advanceTimersByTime(999);
      expect(executions).toBe(2);

      yield* Deferred.succeed(releaseRefresh, undefined);
      expect(yield* read).toBe(2);
      expect(executions).toBe(2);
    }),
  );

  it.effect("pauses interval polling while mobile appState is in the background", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
      let now = 0;
      using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
      let appState = "active";
      const appStateListeners = new Set<(state: string) => void>();
      const setAppState = (state: string) => {
        appState = state;
        for (const listener of appStateListeners) listener(state);
      };
      let executions = 0;
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.sync(() => (executions += 1)),
        {
          refreshIntervalMs: 1_000,
          wakeups: {
            changes: Stream.never,
            appState: {
              current: () => appState,
              onChange: (listener) => {
                appStateListeners.add(listener);
                return () => {
                  appStateListeners.delete(listener);
                };
              },
            },
          },
        },
      );
      const registry = yield* mountEnvironmentQuery(harness.atom);
      const read = readEnvironmentQuery(registry, harness.atom);
      expect(yield* read).toBe(1);

      setAppState("background");
      yield* flushQueryUpdates;
      now += 5_000;
      vi.advanceTimersByTime(5_000);
      expect(executions).toBe(1);

      setAppState("active");
      yield* flushQueryUpdates;
      vi.advanceTimersByTime(0);
      expect(yield* read).toBe(2);
      expect(executions).toBe(2);
    }),
  );

  it.effect(
    "remounting after hidden does not double-read and releases the visibility listener",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        let now = 0;
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        let executions = 0;
        const visibility = createTestVisibility();
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => (executions += 1)),
          {
            refreshIntervalMs: 1_000,
            wakeups: { changes: Stream.never, visibility: visibility.source },
          },
        );
        const registry = AtomRegistry.make({
          scheduleTask: (task) => {
            let cancelled = false;
            queueMicrotask(() => {
              if (!cancelled) task();
            });
            return () => {
              cancelled = true;
            };
          },
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const read = readEnvironmentQuery(registry, harness.atom);
        const unmount = registry.mount(harness.atom);
        expect(yield* read).toBe(1);
        expect(visibility.listenerCount()).toBe(1);

        visibility.set(false);
        yield* flushQueryUpdates;
        unmount();
        yield* flushQueryUpdates;
        expect(visibility.listenerCount()).toBe(0);

        now = 61_000;
        visibility.set(true);
        const remount = registry.mount(harness.atom);
        yield* Effect.addFinalizer(() => Effect.sync(remount));
        expect(yield* read).toBe(2);
        expect(executions).toBe(2);
        expect(visibility.listenerCount()).toBe(1);

        vi.advanceTimersByTime(999);
        expect(executions).toBe(2);
        now = 62_000;
        vi.advanceTimersByTime(1);
        expect(yield* read).toBe(3);
        expect(executions).toBe(3);
      }),
  );

  it.effect(
    "defers refreshTrigger refetches while hidden and coalesces them into one refresh when visible",
    () =>
      Effect.gen(function* () {
        let executions = 0;
        const trigger = Atom.make(0).pipe(Atom.keepAlive);
        const visibility = createTestVisibility();
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => (executions += 1)),
          {
            refreshTrigger: trigger,
            wakeups: { changes: Stream.never, visibility: visibility.source },
          },
        );
        const registry = yield* mountEnvironmentQuery(harness.atom);
        const read = readEnvironmentQuery(registry, harness.atom);
        expect(yield* read).toBe(1);

        // Hiding and returning with no signal change does not refetch.
        visibility.set(false);
        yield* flushQueryUpdates;
        visibility.set(true);
        yield* flushQueryUpdates;
        expect(executions).toBe(1);

        // Multiple signal changes while hidden (even returning to the initial value) wait until visible.
        visibility.set(false);
        yield* flushQueryUpdates;
        registry.set(trigger, 1);
        registry.set(trigger, 2);
        registry.set(trigger, 0);
        yield* flushQueryUpdates;
        expect(executions).toBe(1);

        visibility.set(true);
        yield* flushQueryUpdates;
        expect(yield* read).toBe(2);
        expect(executions).toBe(2);

        // Subsequent signal changes while visible still refresh immediately.
        registry.set(trigger, 3);
        expect(yield* read).toBe(3);
        expect(executions).toBe(3);
      }),
  );

  it.effect(
    "coalesces overdue interval and deferred trigger into one refresh when visible again",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        let now = 0;
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        let executions = 0;
        const trigger = Atom.make(0).pipe(Atom.keepAlive);
        const visibility = createTestVisibility();
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => (executions += 1)),
          {
            refreshTrigger: trigger,
            refreshIntervalMs: 1_000,
            wakeups: { changes: Stream.never, visibility: visibility.source },
          },
        );
        const registry = AtomRegistry.make({
          scheduleTask: (task) => {
            let cancelled = false;
            queueMicrotask(() => {
              if (!cancelled) task();
            });
            return () => {
              cancelled = true;
            };
          },
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const read = readEnvironmentQuery(registry, harness.atom);
        const unmount = registry.mount(harness.atom);
        expect(yield* read).toBe(1);
        expect(visibility.listenerCount()).toBe(1);

        visibility.set(false);
        yield* flushQueryUpdates;
        registry.set(trigger, 1);
        now += 5_000;
        vi.advanceTimersByTime(5_000);
        expect(executions).toBe(1);

        visibility.set(true);
        yield* flushQueryUpdates;
        vi.advanceTimersByTime(0);
        expect(yield* read).toBe(2);
        expect(executions).toBe(2);

        // Next interval fires a full period later, not immediately.
        now += 999;
        vi.advanceTimersByTime(999);
        expect(executions).toBe(2);
        now += 1;
        vi.advanceTimersByTime(1);
        expect(yield* read).toBe(3);
        expect(executions).toBe(3);

        unmount();
        yield* flushQueryUpdates;
        expect(visibility.listenerCount()).toBe(0);
      }),
  );

  it.effect(
    "clears deferred trigger state after cold cache eviction while hidden and skips final values",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        let executions = 0;
        const trigger = Atom.make(0).pipe(Atom.keepAlive);
        const visibility = createTestVisibility();
        const harness = yield* makeEnvironmentQueryHarness(
          Effect.sync(() => (executions += 1)),
          {
            refreshTrigger: trigger,
            idleTtlMs: 1_000,
            isFinal: (value) => value >= 2,
            wakeups: { changes: Stream.never, visibility: visibility.source },
          },
        );
        const registry = AtomRegistry.make({
          scheduleTask: (task) => {
            let cancelled = false;
            queueMicrotask(() => {
              if (!cancelled) task();
            });
            return () => {
              cancelled = true;
            };
          },
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const read = readEnvironmentQuery(registry, harness.atom);

        const unmount = registry.mount(harness.atom);
        expect(yield* read).toBe(1);

        visibility.set(false);
        yield* flushQueryUpdates;
        registry.set(trigger, 1);
        yield* flushQueryUpdates;
        expect(executions).toBe(1);

        // Unmount long enough for cache TTL eviction, then remount while still hidden.
        unmount();
        yield* flushQueryUpdates;
        vi.advanceTimersByTime(2_000);
        const remount = registry.mount(harness.atom);
        yield* Effect.addFinalizer(() => Effect.sync(remount));
        expect(yield* read).toBe(2);
        expect(executions).toBe(2);

        // Returning to foreground after a cold rebuild under the latest signal must not double-read.
        visibility.set(true);
        yield* flushQueryUpdates;
        expect(executions).toBe(2);

        // Final values also skip deferred trigger refreshes across hidden/visible transitions.
        visibility.set(false);
        yield* flushQueryUpdates;
        registry.set(trigger, 2);
        yield* flushQueryUpdates;
        visibility.set(true);
        yield* flushQueryUpdates;
        expect(executions).toBe(2);
      }),
  );
});

describe("runtime command runner", () => {
  const start = <A, E>(effect: Effect.Effect<A, E>) =>
    Effect.forkChild(Effect.exit(effect), { startImmediately: true });

  it.effect("serializes a lane, and skips a queued command its caller stopped waiting for", () =>
    Effect.gen(function* () {
      const firstStarted = Latch.makeUnsafe();
      const firstLatch = Latch.makeUnsafe();
      const events: string[] = [];
      const runtime = Atom.runtime(Layer.empty);
      const scheduler = createAtomCommandScheduler();
      const concurrency = { mode: "serial" as const, key: () => "shared" };
      const firstCommand = createRuntimeCommand(runtime, {
        label: "test.first",
        scheduler,
        concurrency,
        execute: () =>
          Effect.sync(() => {
            events.push("first:start");
            firstStarted.openUnsafe();
          }).pipe(
            Effect.andThen(firstLatch.await),
            Effect.tap(() => Effect.sync(() => events.push("first:end"))),
          ),
      });
      const queuedCommand = createRuntimeCommand(runtime, {
        label: "test.queued",
        scheduler,
        concurrency,
        execute: (name: string) => Effect.sync(() => events.push(`${name}:start`)),
      });
      const registry = AtomRegistry.make();

      const first = yield* start(firstCommand.run(registry, undefined));
      yield* firstStarted.await;
      const abandoned = yield* start(queuedCommand.run(registry, "abandoned"));
      const third = yield* start(queuedCommand.run(registry, "third"));
      yield* Fiber.interrupt(abandoned);
      expect(events).toEqual(["first:start"]);

      firstLatch.openUnsafe();
      yield* Fiber.join(first);
      yield* Fiber.join(third);
      expect(events).toEqual(["first:start", "first:end", "third:start"]);
      registry.dispose();
    }),
  );

  it.effect("shares a single-flight run, which stops once its last caller stops waiting", () =>
    Effect.gen(function* () {
      const started = Latch.makeUnsafe();
      let executions = 0;
      let stopped = false;
      const command = createRuntimeCommand(Atom.runtime(Layer.empty), {
        label: "test.single-flight",
        concurrency: { mode: "singleFlight", key: (key: string) => key },
        execute: () =>
          Effect.sync(() => {
            executions++;
            started.openUnsafe();
          }).pipe(
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                stopped = true;
              }),
            ),
          ),
      });
      const registry = AtomRegistry.make();

      const first = yield* start(command.run(registry, "same"));
      const second = yield* start(command.run(registry, "same"));
      yield* started.await;
      yield* Fiber.interrupt(first);
      expect({ executions, stopped }).toEqual({ executions: 1, stopped: false });

      yield* Fiber.interrupt(second);
      expect(stopped).toBe(true);
      registry.dispose();
    }),
  );

  it.effect("gives every single-flight caller the shared result", () =>
    Effect.gen(function* () {
      const latch = Latch.makeUnsafe();
      let executions = 0;
      const command = createRuntimeCommand(Atom.runtime(Layer.empty), {
        label: "test.single-flight",
        concurrency: { mode: "singleFlight", key: (key: string) => key },
        execute: () =>
          Effect.sync(() => executions++).pipe(Effect.andThen(latch.await), Effect.as("done")),
      });
      const registry = AtomRegistry.make();

      const first = yield* start(command.run(registry, "same"));
      const second = yield* start(command.run(registry, "same"));
      latch.openUnsafe();

      expect(yield* Fiber.join(first)).toEqual(Exit.succeed("done"));
      expect(yield* Fiber.join(second)).toEqual(Exit.succeed("done"));
      expect(executions).toBe(1);
      registry.dispose();
    }),
  );

  it.effect("coalesces queued latest-value commands, and drops one nobody waits for", () =>
    Effect.gen(function* () {
      const firstStarted = Latch.makeUnsafe();
      const firstLatch = Latch.makeUnsafe();
      const executed: number[] = [];
      const command = createRuntimeCommand(Atom.runtime(Layer.empty), {
        label: "test.latest",
        concurrency: { mode: "latest", key: () => "shared" },
        execute: (value: number) =>
          Effect.sync(() => {
            executed.push(value);
            firstStarted.openUnsafe();
          }).pipe(Effect.andThen(value === 1 ? firstLatch.await : Effect.void), Effect.as(value)),
      });
      const registry = AtomRegistry.make();

      const first = yield* start(command.run(registry, 1));
      yield* firstStarted.await;
      const second = yield* start(command.run(registry, 2));
      const third = yield* start(command.run(registry, 3));
      firstLatch.openUnsafe();

      expect(yield* Fiber.join(first)).toEqual(Exit.succeed(1));
      expect(yield* Fiber.join(second)).toEqual(Exit.succeed(3));
      expect(yield* Fiber.join(third)).toEqual(Exit.succeed(3));
      expect(executed).toEqual([1, 3]);

      firstLatch.closeUnsafe();
      const running = yield* start(command.run(registry, 1));
      const abandoned = yield* start(command.run(registry, 4));
      yield* Fiber.interrupt(abandoned);
      firstLatch.openUnsafe();
      yield* Fiber.join(running);
      expect(executed).toEqual([1, 3, 1]);
      registry.dispose();
    }),
  );
});

describe("persisted environment queries", () => {
  it.effect(
    "shares requirement prefetches with board readers and releases only its own readers",
    () =>
      Effect.gen(function* () {
        const requests = yield* Queue.unbounded<RequirementIssueListInput>();
        const replies = {
          github: yield* Deferred.make<typeof RequirementIssueListResult.Type>(),
          meituan: yield* Deferred.make<typeof RequirementIssueListResult.Type>(),
        };
        let executions = 0;
        const harness = yield* makeEnvironmentQueryHarness(Effect.void, {
          rpcSession: {
            client: {
              [WS_METHODS.requirementIssuesList]: (input: RequirementIssueListInput) =>
                Effect.gen(function* () {
                  executions++;
                  yield* Queue.offer(requests, input);
                  return yield* Deferred.await(replies[input.provider]);
                }),
            },
          } as unknown as RpcSession.RpcSession,
        });
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const runtime = harness.runtime as unknown as Atom.AtomRuntime<
          EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore
        >;
        const { issues } = createSourceControlEnvironmentAtoms(runtime);
        const environmentId = QUERY_ENVIRONMENT.environmentId;
        const first = yield* Effect.promise((signal) =>
          prefetchRequirementIssues(registry, issues, [environmentId, environmentId], signal),
        ).pipe(Effect.forkChild);
        const inputs = [yield* Queue.take(requests), yield* Queue.take(requests)];
        expect(inputs.map((input) => input.provider).sort()).toEqual(["github", "meituan"]);
        for (const input of inputs) {
          expect(input).toMatchObject({ assignee: "me", query: "", page: 1 });
          yield* AtomRegistry.mount(registry, issues({ environmentId, input }));
        }
        const second = yield* Effect.promise(() =>
          prefetchRequirementIssues(registry, issues, [environmentId]),
        ).pipe(Effect.forkChild);
        yield* Fiber.interrupt(first);
        for (const input of inputs)
          yield* Deferred.succeed(replies[input.provider], { groups: [], failures: [] });
        yield* Fiber.join(second);
        expect(executions).toBe(2);
        for (const input of inputs) {
          expect(yield* readEnvironmentQuery(registry, issues({ environmentId, input }))).toEqual({
            groups: [],
            failures: [],
          });
        }
      }),
  );

  it.effect(
    "refreshes mounted project sources and the board when another client restores automatic discovery",
    () =>
      Effect.gen(function* () {
        const projectId = ProjectId.make("source-project");
        const spaces = [{ host: "mep.sankuai.com", provider: "meituan" as const, scope: "17" }];
        const settings = Atom.make({
          ...DEFAULT_SERVER_SETTINGS,
          issueProjectSources: { [projectId]: spaces },
        }).pipe(Atom.keepAlive);
        let effective = spaces;
        const harness = yield* makeEnvironmentQueryHarness(Effect.void, {
          rpcSession: {
            client: {
              [WS_METHODS.issuesSources]: () =>
                Effect.sync(() => [
                  { projectId, repository: null, sources: effective, manual: effective.length > 0 },
                ]),
              [WS_METHODS.issuesList]: () =>
                Effect.sync(() => ({
                  viewers: {},
                  entries: [],
                  errors: [],
                  nextCursors: {},
                  trackers: effective.length
                    ? [
                        {
                          tracker: "mep-ones",
                          host: "mep.sankuai.com",
                          projectCount: 1,
                          capabilities: null,
                          configured: true,
                          detail: null,
                        },
                      ]
                    : [],
                })),
            },
          } as unknown as RpcSession.RpcSession,
        });
        const runtime = harness.runtime as unknown as Atom.AtomRuntime<
          EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore
        >;
        const sources = createSourceControlEnvironmentAtoms(runtime, () => settings);
        const board = createIssueEnvironmentAtoms(runtime, sources.sourceChanges).list({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: { state: "all" },
        });
        const atom = sources.issueSources({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: { projectIds: [projectId] },
        });
        const registry = yield* mountEnvironmentQuery(atom);
        expect((yield* readEnvironmentQuery(registry, atom))[0]?.sources).toEqual(spaces);
        yield* AtomRegistry.mount(registry, board);
        expect((yield* readEnvironmentQuery(registry, board)).trackers).toHaveLength(1);
        effective = [];
        registry.set(settings, { ...DEFAULT_SERVER_SETTINGS, issueProjectSources: {} });
        expect((yield* readEnvironmentQuery(registry, atom))[0]?.sources).toEqual([]);
        expect((yield* readEnvironmentQuery(registry, board)).trackers).toEqual([]);
      }),
  );

  it.effect(
    "keeps warm requirement prefetches off the wire while views and invalidated caches still revalidate",
    () =>
      Effect.gen(function* () {
        let now = 0;
        using _now = vi.spyOn(Date, "now").mockImplementation(() => now);
        let executions = 0;
        const harness = yield* makeEnvironmentQueryHarness(Effect.void, {
          rpcSession: {
            client: {
              [WS_METHODS.requirementIssuesList]: () =>
                Effect.sync(() => {
                  executions++;
                  return { groups: [], failures: [] };
                }),
            },
          } as unknown as RpcSession.RpcSession,
        });
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const runtime = harness.runtime as unknown as Atom.AtomRuntime<
          EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore
        >;
        const { issues } = createSourceControlEnvironmentAtoms(runtime);
        const githubAtom = issues({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: { provider: "github", assignee: "me", query: "", page: 1 },
        });
        const meituanAtom = issues({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: { provider: "meituan", assignee: "me", query: "", page: 1 },
        });
        const prefetch = Effect.promise(() =>
          prefetchRequirementIssues(registry, issues, [QUERY_ENVIRONMENT.environmentId]),
        );
        const afterScheduledTasks = Effect.callback<void>((resume) => {
          registry.schedulerAsync.makeDispatcher().scheduleTask(() => resume(Effect.void), 0);
        });
        yield* prefetch;
        yield* afterScheduledTasks;
        expect(executions).toBe(2);
        now = 20_000;
        yield* prefetch;
        yield* afterScheduledTasks;
        expect(executions).toBe(2);
        // Past staleTimeMs (30s) but inside the 5-minute warm window: prefetch skips, direct view mount still revalidates.
        now = 31_000;
        yield* prefetch;
        yield* afterScheduledTasks;
        expect(executions).toBe(2);
        yield* awaitAtomResult(registry, githubAtom);
        yield* afterScheduledTasks;
        expect(executions).toBe(3);
        // Invalidating an idle cached node (e.g. refresh or reconnect) forces the next prefetch to refetch it.
        registry.refresh(meituanAtom);
        yield* prefetch;
        yield* afterScheduledTasks;
        expect(executions).toBe(4);
        // Past the 5-minute prefetch freshness window: prefetch warms both providers again.
        now += 5 * 60_000;
        yield* prefetch;
        expect(executions).toBe(6);
      }),
  );

  it.effect.each(["resolved", "discovery-failure", "lookup-failure", "unconfigured"] as const)(
    "restores failed requirement pages against %s source configuration",
    (sourceState) =>
      Effect.gen(function* () {
        const input: RequirementIssueListInput = {
          provider: "github",
          assignee: "me",
          query: "",
          page: 1,
        };
        const cached: typeof RequirementIssueListResult.Type = {
          groups: [
            {
              source: { provider: "github", host: "github.com", scope: "owner/repo" },
              projectIds: [ProjectId.make("requirements")],
              issues: [
                {
                  id: "1",
                  url: "https://github.com/owner/repo/issues/1",
                  title: "Cached requirement",
                  state: "open",
                  stateCategory: "todo",
                  type: "Issue",
                  assignees: [],
                  priority: "",
                  updatedAt: "2026-11-16T00:00:00Z",
                },
              ],
              hasMore: false,
            },
          ],
          failures: [],
        };
        const kept = cached.groups[0]!;
        const removed = { ...kept, source: { ...kept.source, scope: "owner/removed" } };
        const fresh = { ...kept, source: { ...kept.source, scope: "owner/fresh" } };
        const deletedProject = ProjectId.make("deleted-project");
        const stored = {
          ...cached,
          groups: [kept, removed].map((group) => ({
            ...group,
            projectIds: [deletedProject, ...group.projectIds],
          })),
        };
        const refreshed = yield* Deferred.make<void>();
        const saved = yield* Deferred.make<string>();
        const refresh = yield* Deferred.make<
          typeof RequirementIssueListResult.Type,
          RequirementIssueError
        >();
        const harness = yield* makeEnvironmentQueryHarness(Effect.void, {
          initialState: queryConnectionState({ phase: "offline", network: "offline" }),
          queryStore: {
            load: (environmentId, key) =>
              Effect.succeed(
                environmentId === QUERY_ENVIRONMENT.environmentId &&
                  key === queryPersistenceKey("environment-data:issues:list", input)
                  ? Option.some(JSON.stringify(stored))
                  : Option.none(),
              ),
            save: (_environmentId, _key, payload) =>
              Deferred.succeed(saved, payload).pipe(Effect.asVoid),
          },
          rpcSession: {
            client: {
              [WS_METHODS.requirementIssuesList]: () =>
                Deferred.succeed(refreshed, undefined).pipe(
                  Effect.andThen(Deferred.await(refresh)),
                ),
              [WS_METHODS.issuesSources]: () =>
                sourceState === "lookup-failure"
                  ? Effect.fail(
                      new RequirementIssueError({ operation: "sources", reason: "unavailable" }),
                    )
                  : Effect.succeed([
                      {
                        projectId: deletedProject,
                        repository: null,
                        manual: false,
                        sources: [],
                        error: new RequirementIssueError({
                          operation: "project",
                          reason: "invalid-target",
                        }).message,
                      },
                      {
                        projectId: ProjectId.make("requirements"),
                        repository: null,
                        manual: true,
                        sources: sourceState === "resolved" ? [kept.source, fresh.source] : [],
                        ...(sourceState === "discovery-failure"
                          ? { error: "Discovery unavailable" }
                          : {}),
                      },
                    ]),
            },
          } as unknown as RpcSession.RpcSession,
        });
        const runtime = harness.runtime as unknown as Atom.AtomRuntime<
          EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore
        >;
        const atom = createSourceControlEnvironmentAtoms(runtime).issues({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input,
        });
        const registry = yield* mountEnvironmentQuery(atom);
        expect(yield* readEnvironmentQuery(registry, atom)).toEqual(stored);
        const answers = yield* Queue.unbounded<typeof RequirementIssueListResult.Type>();
        const unsubscribe = registry.subscribe(atom, (result) => {
          if (AsyncResult.isSuccess(result) && !result.waiting && result.value.failures.length)
            Queue.offerUnsafe(answers, result.value);
        });
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        yield* SubscriptionRef.set(harness.supervisorState, queryConnectionState());
        yield* Deferred.await(refreshed);
        expect(AsyncResult.getOrElse(registry.get(atom), () => null)).toEqual(stored);
        yield* Deferred.succeed(refresh, {
          groups: [fresh],
          failures: [{ projectId: ProjectId.make("requirements"), reason: "Source unavailable" }],
        });
        const expected = {
          groups: [
            fresh,
            ...(sourceState === "resolved"
              ? [kept]
              : sourceState === "unconfigured"
                ? []
                : sourceState === "lookup-failure"
                  ? stored.groups
                  : [kept, removed]),
          ],
          failures: [{ projectId: ProjectId.make("requirements"), reason: "Source unavailable" }],
        };
        expect(yield* Queue.take(answers)).toEqual(expected);
        expect(JSON.parse(yield* Deferred.await(saved))).toEqual(expected);
      }),
  );

  it.effect("keeps an in-memory cached page pending until revalidation settles", () =>
    Effect.gen(function* () {
      const refreshStarted = Latch.makeUnsafe();
      const finishRefresh = Latch.makeUnsafe();
      let executions = 0;
      const harness = yield* makeEnvironmentQueryHarness(
        Effect.suspend(() => {
          if (++executions === 1) return Effect.succeed("cached");
          refreshStarted.openUnsafe();
          return finishRefresh.await.pipe(Effect.as("fresh"));
        }),
        { persistence: { load: () => Effect.succeedNone, save: () => Effect.void } },
      );
      const registry = yield* mountEnvironmentQuery(harness.atom);
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe("cached");
      registry.refresh(harness.atom);
      yield* refreshStarted.await;
      expect(registry.get(harness.atom)).toMatchObject({
        _tag: "Success",
        value: "cached",
        waiting: true,
      });
      finishRefresh.openUnsafe();
      expect(yield* readEnvironmentQuery(registry, harness.atom)).toBe("fresh");
    }),
  );

  it.effect(
    "restores cached data in a new registry while offline, then refreshes on reconnect",
    () =>
      Effect.gen(function* () {
        let saved = Option.none<string>();
        const saves = yield* Queue.unbounded<string>();
        const persistence: QueryPersistence<string> = {
          load: () => Effect.sync(() => saved),
          save: (_environmentId, _key, value) =>
            Effect.sync(() => {
              saved = Option.some(value);
            }).pipe(Effect.andThen(Queue.offer(saves, value))),
        };
        const first = yield* makeEnvironmentQueryHarness(Effect.succeed("first"), {
          persistence,
        });
        const firstRegistry = yield* mountEnvironmentQuery(first.atom);
        expect(yield* readEnvironmentQuery(firstRegistry, first.atom)).toBe("first");
        expect(yield* Queue.take(saves)).toBe("first");

        const restarted = yield* makeEnvironmentQueryHarness(Effect.succeed("updated"), {
          persistence,
          initialState: queryConnectionState({ phase: "offline", network: "offline" }),
        });
        const registry = yield* mountEnvironmentQuery(restarted.atom);
        expect(yield* readEnvironmentQuery(registry, restarted.atom)).toBe("first");
        yield* SubscriptionRef.set(restarted.supervisorState, queryConnectionState());
        yield* Effect.yieldNow;
        expect(yield* readEnvironmentQuery(registry, restarted.atom)).toBe("updated");
        expect(yield* Queue.take(saves)).toBe("updated");
      }),
  );

  it.effect(
    "authorizes scoped RPC queries from the environment session and stops interval polling on authorization failure",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.useRealTimers()));
        const authSession = (scopes: ReadonlyArray<AuthEnvironmentScope>): AuthSessionState => ({
          authenticated: true,
          auth: {
            policy: "loopback-browser",
            bootstrapMethods: [],
            sessionMethods: [],
            sessionCookieName: "session",
          },
          scopes,
          permissions: scopes,
        });
        const noisePrepared = {
          transport: "noise",
          target: QUERY_ENVIRONMENT,
        } as unknown as PreparedConnection;

        let allowedCalls = 0;
        const allowedHarness = yield* makeEnvironmentQueryHarness(Effect.void, {
          prepared: noisePrepared,
          rpcSession: {
            transport: "noise",
            authSessionState: authSession([AuthOrchestrationReadScope, AuthFilesystemReadScope]),
            client: {
              [WS_METHODS.modelComparisonGet]: () =>
                Effect.sync(() => {
                  allowedCalls += 1;
                  return null;
                }),
            },
          } as unknown as RpcSession.RpcSession,
        });
        const allowedQuery = createEnvironmentRpcQueryAtomFamily(allowedHarness.runtime, {
          label: "test.model-comparison.allowed",
          tag: WS_METHODS.modelComparisonGet,
          refreshIntervalMs: 4_000,
          isFinal: (value) => value === null,
        })({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: { threadId: ThreadId.make("thread-1"), evidence: true },
        });
        const allowedRegistry = yield* mountEnvironmentQuery(allowedQuery);
        expect(yield* readEnvironmentQuery(allowedRegistry, allowedQuery)).toBeNull();
        expect(allowedCalls).toBe(1);

        let deniedCalls = 0;
        let deniedSettlements = 0;
        const deniedHarness = yield* makeEnvironmentQueryHarness(Effect.void, {
          prepared: noisePrepared,
          rpcSession: {
            transport: "noise",
            authSessionState: authSession([AuthOrchestrationReadScope]),
            client: {
              [WS_METHODS.modelComparisonGet]: () =>
                Effect.sync(() => {
                  deniedCalls += 1;
                  return null;
                }),
            },
          } as unknown as RpcSession.RpcSession,
        });
        const deniedQuery = createEnvironmentRpcQueryAtomFamily(deniedHarness.runtime, {
          label: "test.model-comparison.denied",
          tag: WS_METHODS.modelComparisonGet,
          refreshIntervalMs: 4_000,
          isFinal: (value) => value === null,
        })({
          environmentId: QUERY_ENVIRONMENT.environmentId,
          input: { threadId: ThreadId.make("thread-1"), evidence: true },
        });
        const deniedRegistry = yield* mountEnvironmentQuery(deniedQuery);
        const unsubscribe = deniedRegistry.subscribe(deniedQuery, (result) => {
          if (result._tag === "Failure" && !result.waiting) {
            deniedSettlements += 1;
          }
        });
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        const failure = yield* Effect.flip(readEnvironmentQuery(deniedRegistry, deniedQuery));
        expect(isEnvironmentAuthorizationError(failure)).toBe(true);
        expect(deniedCalls).toBe(0);
        const settlementsAfterInitial = deniedSettlements;

        vi.advanceTimersByTime(12_000);
        yield* flushQueryUpdates;
        expect(deniedCalls).toBe(0);
        expect(deniedSettlements).toBe(settlementsAfterInitial);
      }),
  );
});

describe("atomCommandFailureMessage", () => {
  class RefusedError extends Schema.TaggedError<RefusedError>()("RefusedError", {
    message: Schema.String,
  }) {}

  it("shows a tagged error's message without its class name", () => {
    const cause = Cause.fail(new RefusedError({ message: "The peer refused." }));

    expect(String(squashAtomCommandFailure({ cause }))).toBe("RefusedError: The peer refused.");
    expect(atomCommandFailureMessage({ cause })).toBe("The peer refused.");
  });

  it("falls back to the error's text when it has no message", () => {
    expect(atomCommandFailureMessage({ cause: Cause.fail(42) })).toBe("42");
  });
});
