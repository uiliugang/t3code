import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
  type OrchestrationV2CheckpointScope,
  VcsCheckpointSizeLimitError,
  VcsProcessExitError,
  VcsProcessTimeoutError,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as CheckpointService from "./CheckpointService.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { workspaceFixture } from "../../testkit/workspaceFixtures.ts";
import {
  checkpointStoreTestLayer,
  makeCheckpointScope,
  workspaceFoldersTestLayer,
} from "../../testkit/CheckpointFixtures.ts";

const NOW = DateTime.makeUnsafe("2026-07-28T00:00:00.000Z");

const scopeFor = (
  name: string,
  cwd: string,
  overrides: Partial<OrchestrationV2CheckpointScope> = {},
): OrchestrationV2CheckpointScope =>
  makeCheckpointScope(
    ThreadId.make(`thread:${name}`),
    CheckpointScopeId.make(`checkpoint-scope:${name}`),
    NOW,
    {
      runId: RunId.make(`run:${name}:1`),
      nodeId: NodeId.make(`node:${name}:1`),
      providerThreadId: ProviderThreadId.make(`provider-thread:${name}`),
      cwd,
      ...overrides,
    },
  );

const layerNoTrackedFolders = Layer.merge(NodeServices.layer, workspaceFoldersTestLayer());

it.effect("captures distinct repository refs and rejects a partial checkpoint set", () =>
  Effect.gen(function* () {
    const refs = new Map<string, string>();
    const workspace = workspaceFixture();
    const [unchanged, changed] = workspace.resources;
    const freshSnapshots: string[] = [];
    const layer = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: ({ cwd, checkpointRef }) =>
              Effect.succeed(refs.get(checkpointRef) === cwd),
            copyCheckpointRef: ({ cwd, fromCheckpointRef, toCheckpointRef }) =>
              Effect.sync(() => {
                if (cwd !== unchanged!.checkoutRoot || refs.get(fromCheckpointRef) !== cwd)
                  return false;
                refs.set(toCheckpointRef, cwd);
                return true;
              }),
            captureCheckpoint: ({ cwd, checkpointRef, previousCheckpointRef }) =>
              Effect.sync(() => {
                freshSnapshots.push(cwd);
                refs.set(checkpointRef, cwd);
                return previousCheckpointRef && refs.has(previousCheckpointRef)
                  ? {
                      from: previousCheckpointRef,
                      to: checkpointRef,
                      fromCapturedAt: "2026-01-01T00:00:00.000Z",
                      startHead: "baseline",
                      endHead: "baseline",
                      unchanged: false,
                    }
                  : null;
              }),
            diffCheckpoints: () => Effect.succeed("1\t0\tindex.ts\n"),
            listAuthoredPaths: () => Effect.succeed(null),
          }),
        ),
      ),
      Layer.provide(layerNoTrackedFolders),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId: ThreadId.make("multi"),
        runId: RunId.make("run"),
        rootNodeId: NodeId.make("node"),
        providerThreadId: ProviderThreadId.make("provider"),
        cwd: workspace.resources[0]!.checkoutRoot,
        workspace,
        createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      });
      yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 });
      const checkpoint = yield* checkpoints.capture({
        scope,
        runId: scope.runId,
        nodeId: scope.nodeId,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        capturedAt: scope.createdAt,
      });
      assert.equal(checkpoint.status, "ready");
      assert.equal(checkpoint.workspaceRevisionId, workspace.id);
      assert.equal(new Set(checkpoint.resources?.map((member) => member.ref)).size, 2);
      assert.equal(new Set(checkpoint.resources?.map((member) => member.checkpointId)).size, 2);
      assert.equal(new Set(checkpoint.files.map((file) => file.resourceId)).size, 2);
      freshSnapshots.length = 0;
      yield* checkpoints.captureBaseline({
        scope,
        ordinalWithinScope: 2,
        sourceOrdinalWithinScope: 1,
      });
      const baseline = yield* checkpoints.materializeBaselineCheckpoint({
        scope,
        ordinalWithinScope: 2,
        nodeId: scope.nodeId,
        capturedAt: scope.createdAt,
      });
      assert.equal(baseline.status, "ready");
      assert.lengthOf(baseline.resources ?? [], 2);
      assert.deepEqual(freshSnapshots, [changed!.checkoutRoot]);

      const partialCheckpoint = { ...checkpoint, resources: checkpoint.resources!.slice(0, 1) };
      const error = yield* checkpoints
        .restore({
          targets: [{ scope, checkpoint: partialCheckpoint }],
          scopes: [scope],
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "CheckpointRestoreError");
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("captures checkpoint summary diff and authored paths concurrently", () =>
  Effect.gen(function* () {
    const refs = new Set<string>();
    const diffStarted = yield* Deferred.make<void>();
    const authoredStarted = yield* Deferred.make<void>();
    const layer = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: ({ checkpointRef }) => Effect.succeed(refs.has(checkpointRef)),
            captureCheckpoint: ({ checkpointRef, previousCheckpointRef }) =>
              Effect.sync(() => {
                refs.add(checkpointRef);
                return previousCheckpointRef !== undefined && refs.has(previousCheckpointRef)
                  ? {
                      from: previousCheckpointRef,
                      to: checkpointRef,
                      fromCapturedAt: "2026-01-01T00:00:00.000Z",
                      startHead: "baseline",
                      endHead: "turn",
                      unchanged: false,
                    }
                  : null;
              }),
            diffCheckpoints: () =>
              Deferred.succeed(diffStarted, undefined).pipe(
                Effect.andThen(Deferred.await(authoredStarted)),
                Effect.as("1\t0\tdiff.txt\0"),
              ),
            listAuthoredPaths: () =>
              Deferred.succeed(authoredStarted, undefined).pipe(
                Effect.andThen(Deferred.await(diffStarted)),
                Effect.as(null),
              ),
          }),
        ),
      ),
      Layer.provide(layerNoTrackedFolders),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const scope = scopeFor("summary-concurrent", "/repo/summary-concurrent");
      yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 });
      const checkpoint = yield* checkpoints.capture({
        scope,
        runId: scope.runId!,
        nodeId: scope.nodeId!,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        capturedAt: scope.createdAt,
      });
      assert.equal(checkpoint.status, "ready");
      assert.deepEqual(
        checkpoint.files.map((file) => file.path),
        ["diff.txt"],
      );
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("checkpoint summary failure interrupts the authored paths query", () =>
  Effect.gen(function* () {
    const refs = new Set<string>();
    const diffStarted = yield* Deferred.make<void>();
    const authoredStarted = yield* Deferred.make<void>();
    const never = yield* Deferred.make<never>();
    const authoredInterrupted = yield* Ref.make(false);
    const layer = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: ({ checkpointRef }) => Effect.succeed(refs.has(checkpointRef)),
            captureCheckpoint: ({ checkpointRef, previousCheckpointRef }) =>
              Effect.sync(() => {
                refs.add(checkpointRef);
                return previousCheckpointRef !== undefined && refs.has(previousCheckpointRef)
                  ? {
                      from: previousCheckpointRef,
                      to: checkpointRef,
                      fromCapturedAt: "2026-01-01T00:00:00.000Z",
                      startHead: "baseline",
                      endHead: "turn",
                      unchanged: false,
                    }
                  : null;
              }),
            diffCheckpoints: () =>
              Deferred.succeed(diffStarted, undefined).pipe(
                Effect.andThen(Deferred.await(authoredStarted)),
                Effect.andThen(
                  Effect.fail(
                    new VcsProcessExitError({
                      operation: "diffCheckpoints",
                      command: "git diff",
                      cwd: "/repo/summary-failure",
                      exitCode: 1,
                      detail: "Diff failed.",
                    }),
                  ),
                ),
              ),
            listAuthoredPaths: () =>
              Deferred.succeed(authoredStarted, undefined).pipe(
                Effect.andThen(Deferred.await(never)),
                Effect.onInterrupt(() => Ref.set(authoredInterrupted, true)),
              ),
          }),
        ),
      ),
      Layer.provide(layerNoTrackedFolders),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const scope = scopeFor("summary-failure", "/repo/summary-failure");
      yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 });
      const checkpoint = yield* checkpoints.capture({
        scope,
        runId: scope.runId!,
        nodeId: scope.nodeId!,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        capturedAt: scope.createdAt,
      });
      assert.equal(checkpoint.status, "ready");
      assert.deepEqual(checkpoint.files, []);
      assert.isTrue(yield* Ref.get(authoredInterrupted));
    }).pipe(Effect.provide(layer));
  }),
);

it.effect("skips capture and restore when the checkout already matches the checkpoint", () =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const layer = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: () => Effect.succeed(true),
            isCheckpointUnchanged: () => Effect.succeed(true),
            captureCheckpoint: () =>
              Effect.sync(() => {
                calls.push("capture");
                return null;
              }),
            restoreCheckpoint: () =>
              Effect.sync(() => {
                calls.push("restore");
                return true;
              }),
            copyCheckpointRef: () => Effect.succeed(true),
            saveIndex: () => Effect.succeed(Effect.void),
            diffCheckpoints: () => Effect.succeed(""),
            listAuthoredPaths: () => Effect.succeed(null),
            deleteCheckpointRefs: () => Effect.void,
          }),
        ),
      ),
      Layer.provide(layerNoTrackedFolders),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId: ThreadId.make("unchanged"),
        runId: RunId.make("run:unchanged"),
        rootNodeId: NodeId.make("node:unchanged"),
        providerThreadId: ProviderThreadId.make("provider:unchanged"),
        cwd: "/tmp/t3-unchanged-checkpoint",
        createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      });
      const checkpoint = yield* checkpoints.capture({
        scope,
        runId: null,
        nodeId: scope.nodeId,
        ordinalWithinScope: 1,
        appRunOrdinal: null,
        capturedAt: scope.createdAt,
      });
      assert.equal(checkpoint.status, "ready");
      calls.length = 0;
      yield* checkpoints.restore({ targets: [{ scope, checkpoint }], scopes: [scope] });
      assert.deepEqual(calls, []);
    }).pipe(Effect.provide(layer));
  }),
);

it.effect.each([
  { elapsed: "10 seconds", expected: "Success", reuse: false },
  { elapsed: "30 seconds", expected: "Failure", reuse: false },
  { elapsed: "10 seconds", expected: "Success", reuse: true },
  { elapsed: "30 seconds", expected: "Failure", reuse: true },
] as const)("bounds required workspace baseline capture with %j", ({ elapsed, expected, reuse }) =>
  Effect.gen(function* () {
    const workspace = workspaceFixture();
    const refs = new Map<string, string>();
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const writeBaseline = (cwd: string, checkpointRef: string) =>
      (!reuse && cwd === workspace.resources[0]!.checkoutRoot
        ? Effect.void
        : Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(release)))
      ).pipe(Effect.andThen(Effect.sync(() => refs.set(checkpointRef, cwd))));
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: ({ cwd, checkpointRef }) =>
              Effect.succeed(refs.get(checkpointRef) === cwd),
            captureCheckpoint: ({ cwd, checkpointRef }) =>
              Effect.sync(() => assert.isFalse(reuse, "a reusable ref should avoid capture")).pipe(
                Effect.andThen(writeBaseline(cwd, checkpointRef)),
                Effect.as(null),
              ),
            copyCheckpointRef: ({ cwd, toCheckpointRef }) =>
              writeBaseline(cwd, toCheckpointRef).pipe(Effect.as(true)),
          }),
        ),
      ),
      Layer.provide(layerNoTrackedFolders),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId: ThreadId.make("multi-slow"),
        runId: RunId.make("run:multi-slow"),
        rootNodeId: NodeId.make("node:multi-slow"),
        providerThreadId: ProviderThreadId.make("provider:multi-slow"),
        cwd: workspace.resources[0]!.checkoutRoot,
        workspace,
        createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      });
      const ordinalWithinScope = reuse ? 2 : 0;
      const capture = yield* checkpoints
        .captureBaseline({
          scope,
          ordinalWithinScope,
          ...(reuse ? { sourceOrdinalWithinScope: 1 } : {}),
        })
        .pipe(Effect.result, Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust(elapsed);
      yield* Deferred.succeed(release, undefined);
      const result = yield* Fiber.join(capture);
      assert.equal(result._tag, expected);
      const baseline = yield* checkpoints.materializeBaselineCheckpoint({
        scope,
        ordinalWithinScope,
        nodeId: scope.nodeId,
        capturedAt: scope.createdAt,
      });
      assert.equal(baseline.status, expected === "Success" ? "ready" : "error");
      assert.equal(refs.size, expected === "Success" ? workspace.resources.length : reuse ? 0 : 1);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect("captures workspace baselines concurrently without looking up a new ref twice", () =>
  Effect.gen(function* () {
    const workspace = workspaceFixture();
    const refLookups = new Map<string, number>();
    const started = yield* Queue.unbounded<string>();
    const release = yield* Deferred.make<void>();
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: ({ cwd }) =>
              Effect.sync(() => {
                refLookups.set(cwd, (refLookups.get(cwd) ?? 0) + 1);
                return false;
              }),
            captureCheckpoint: ({ cwd }) =>
              Queue.offer(started, cwd).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.as(null),
              ),
          }),
        ),
      ),
      Layer.provide(layerNoTrackedFolders),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const workspaceScope = yield* checkpoints.prepareRootRunScope({
        threadId: ThreadId.make("multi-concurrent"),
        runId: RunId.make("run:multi-concurrent"),
        rootNodeId: NodeId.make("node:multi-concurrent"),
        providerThreadId: ProviderThreadId.make("provider:multi-concurrent"),
        cwd: workspace.resources[0]!.checkoutRoot,
        workspace,
        createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
      });
      const fiber = yield* checkpoints
        .captureBaseline({ scope: workspaceScope, ordinalWithinScope: 0 })
        .pipe(Effect.forkChild);
      const roots = workspace.resources.map((resource) => resource.checkoutRoot);
      assert.sameMembers(Array.from(yield* Queue.takeN(started, roots.length)), roots);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(fiber);
      for (const root of roots) assert.equal(refLookups.get(root), 1);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "still captures required workspace baselines during background preparation or after repeated timeouts",
  () =>
    Effect.gen(function* () {
      const workspace = workspaceFixture();
      const slowRoot = workspace.resources[0]!.checkoutRoot;
      const prepareStarted = yield* Deferred.make<void>();
      const releasePrepare = yield* Deferred.make<void>();
      const timeout = new VcsProcessTimeoutError({
        operation: "test.capture",
        command: "git",
        cwd: slowRoot,
        timeoutMs: 30_000,
      });
      let failSlowRoot = true;
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            checkpointStoreTestLayer({
              isGitRepository: () => Effect.succeed(true),
              hasCheckpointRef: () => Effect.succeed(false),
              captureCheckpoint: ({ cwd, onStagingTimeout }) => {
                if (cwd === slowRoot && failSlowRoot) {
                  onStagingTimeout?.(
                    Deferred.succeed(prepareStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(releasePrepare)),
                    ),
                  );
                  return Effect.fail(timeout);
                }
                return Effect.succeed(null);
              },
            }),
          ),
        ),
        Layer.provide(layerNoTrackedFolders),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const workspaceScope = yield* checkpoints.prepareRootRunScope({
          threadId: ThreadId.make("multi-timeout-recovery"),
          runId: RunId.make("run:multi-timeout-recovery"),
          rootNodeId: NodeId.make("node:multi-timeout-recovery"),
          providerThreadId: ProviderThreadId.make("provider:multi-timeout-recovery"),
          cwd: slowRoot,
          workspace,
          createdAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
        });

        // One post-turn staging timeout starts background preparation on slowRoot.
        const postTurn = yield* checkpoints.capture({
          scope: workspaceScope,
          runId: workspaceScope.runId!,
          nodeId: workspaceScope.nodeId!,
          ordinalWithinScope: 1,
          appRunOrdinal: 1,
          capturedAt: workspaceScope.createdAt,
        });
        assert.equal(postTurn.status, "error");
        yield* Deferred.await(prepareStarted);

        // A second timeout pushes captureTimeouts to 2 before the workspace recovers.
        const failedBaseline = yield* checkpoints
          .captureBaseline({ scope: workspaceScope, ordinalWithinScope: 2 })
          .pipe(Effect.result);
        assert.equal(failedBaseline._tag, "Failure");
        if (failedBaseline._tag === "Failure") {
          assert.strictEqual(failedBaseline.failure.cause, timeout);
        }

        // Once the workspace is healthy again, required workspace baselines capture instead of
        // aborting immediately with a synthetic "Missing baseline" error.
        failSlowRoot = false;
        const recovered = yield* checkpoints
          .captureBaseline({ scope: workspaceScope, ordinalWithinScope: 3 })
          .pipe(Effect.result);
        assert.equal(recovered._tag, "Success");

        yield* Deferred.succeed(releasePrepare, undefined);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect(
  "skips unsupported baseline and turn checkpoints without swallowing capture failures",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("capture-failure", "/repo/ignored");
      for (const captureError of [
        new VcsProcessTimeoutError({
          operation: "test.capture",
          command: "git",
          cwd: scope.cwd,
          timeoutMs: 30000,
        }),
        new VcsUnsupportedOperationError({
          operation: "test.capture",
          kind: "git",
          detail: "The workspace directory is ignored by its Git repository.",
        }),
      ]) {
        const layerTest = CheckpointService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              IdAllocator.layer,
              layerNoTrackedFolders,
              checkpointStoreTestLayer({
                isGitRepository: () => Effect.succeed(true),
                hasCheckpointRef: () => Effect.succeed(false),
                captureCheckpoint: () => Effect.fail(captureError),
              }),
            ),
          ),
          Layer.provideMerge(NodeCrypto.layer),
        );
        yield* Effect.gen(function* () {
          const checkpoints = yield* CheckpointService.CheckpointServiceV2;
          const baseline = yield* Effect.result(
            checkpoints.captureBaseline({ scope, ordinalWithinScope: 0 }),
          );
          const checkpoint = yield* checkpoints.capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          });

          assert.deepEqual(
            { baseline: baseline._tag, turn: checkpoint.status, files: checkpoint.files },
            captureError._tag === "VcsUnsupportedOperationError"
              ? { baseline: "Success", turn: "missing", files: [] }
              : { baseline: "Failure", turn: "error", files: [] },
          );
          if (baseline._tag === "Failure") {
            assert.strictEqual(baseline.failure.cause, captureError);
          } else {
            const materialized = yield* checkpoints.materializeBaselineCheckpoint({
              scope,
              ordinalWithinScope: 0,
              nodeId: scope.nodeId,
              capturedAt: scope.createdAt,
            });
            assert.strictEqual(materialized.status, "missing");
          }
        }).pipe(Effect.provide(layerTest));
      }
    }),
);

it.effect(
  "after a turn over the size limit, turns start without a snapshot and files still rewind",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("oversized", "/repo/oversized");
      const repository = scopeFor("oversized-repository", "/repo/oversized/tracked", {
        kind: "manual",
        ordinalWithinParent: 1,
        advancesAppRunCount: false,
      });
      const oversized = yield* Ref.make(true);
      const cleanHead = yield* Ref.make<string | null>(null);
      const captures = yield* Ref.make<ReadonlyArray<string>>([]);
      const headRefs = new Set<string>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            workspaceFoldersTestLayer({
              forThread: () =>
                Effect.succeed({
                  folders: [
                    { name: "fresh", path: "/repo/oversized/fresh", isGitRepository: true },
                  ],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            checkpointStoreTestLayer({
              isGitRepository: () => Effect.succeed(true),
              hasCheckpointRef: ({ checkpointRef }) =>
                Effect.succeed(checkpointRef.endsWith("/0") || headRefs.has(checkpointRef)),
              resolveCleanHead: () => Ref.get(cleanHead),
              copyCheckpointRefIfUnchanged: () => Effect.succeed(false),
              captureHeadCheckpoint: ({ checkpointRef }) =>
                Effect.sync(() => {
                  headRefs.add(checkpointRef);
                }),
              markCheckpointScope: ({ markRef }) =>
                Effect.sync(() => {
                  headRefs.add(markRef);
                }),
              saveIndex: () => Effect.succeed(Effect.void),
              restoreCheckpoint: () => Effect.succeed(true),
              deleteCheckpointRefs: () => Effect.void,
              captureCheckpoint: ({ cwd, checkpointRef, anySize }) =>
                Effect.gen(function* () {
                  const name = checkpointRef.slice(checkpointRef.lastIndexOf("/") + 1);
                  yield* Ref.update(captures, (seen) => [...seen, name]);
                  if ((yield* Ref.get(oversized)) && !anySize) {
                    return yield* new VcsCheckpointSizeLimitError({
                      operation: "test.capture",
                      cwd,
                      limit: 1,
                      observed: 2,
                    });
                  }
                  return null;
                }),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );
      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const endTurn = (ordinal: number) =>
          checkpoints.capture({
            scope,
            ordinalWithinScope: ordinal,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: ordinal,
            capturedAt: scope.createdAt,
          });

        assert.strictEqual((yield* endTurn(1)).status, "error");
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 1 });
        assert.deepEqual(yield* Ref.get(captures), ["1"]);

        const start = yield* checkpoints.materializeBaselineCheckpoint({
          scope,
          ordinalWithinScope: 0,
          nodeId: scope.nodeId,
          capturedAt: scope.createdAt,
        });
        yield* checkpoints.restore({ targets: [{ scope, checkpoint: start }], scopes: [scope] });
        assert.deepEqual(yield* Ref.get(captures), ["1", "pre-rewind"]);

        // A tracked repository's next turn is recorded even when it ends clean, or a rewind past it
        // would take a later turn's start for the state before it.
        let hitSizeLimit = false;
        const endRepositoryTurn = (
          ordinalWithinScope: number,
          scope = repository,
          baselineRecorded = true,
        ) =>
          checkpoints
            .captureRepository({
              scope,
              runId: repository.runId!,
              nodeId: repository.nodeId!,
              ordinalWithinScope,
              capturedAt: repository.createdAt,
              baselineCapturedAt: repository.createdAt,
              baselineRecorded,
            })
            .pipe(
              Effect.tap((recorded) =>
                Effect.gen(function* () {
                  hitSizeLimit = Option.isSome(recorded)
                    ? yield* checkpoints.hitSizeLimit(recorded.value.checkpoint)
                    : false;
                }),
              ),
              Effect.map(Option.map(({ checkpoint }) => checkpoint.status)),
            );
        assert.deepEqual(yield* endRepositoryTurn(2), Option.some("error"));
        yield* Ref.set(cleanHead, "committed");
        assert.deepEqual(yield* endRepositoryTurn(3), Option.some("ready"));

        // So is one whose first refusal in this process came at turn start, as after a restart.
        const thread = { projectId: ProjectId.make("project:oversized"), worktreePath: null };
        const [fresh] = yield* checkpoints.repositoryScopes({ rootScope: scope, ...thread });
        yield* Ref.set(cleanHead, null);
        // The thread's own folder is refused as well, which fails the call.
        yield* Effect.flip(checkpoints.captureBaseline({ scope, ordinalWithinScope: 3, thread }));
        yield* Ref.set(cleanHead, "committed");
        assert.deepEqual(yield* endRepositoryTurn(4, fresh, false), Option.some("ready"));
        // The capture runs again when its events did not commit, and must record the turn again.
        assert.deepEqual(yield* endRepositoryTurn(4, fresh, false), Option.some("ready"));
        assert.isTrue(hitSizeLimit);
        // A turn whose start fit has no such mark.
        assert.deepEqual(yield* endRepositoryTurn(6, fresh, false), Option.none());

        // Turn 8 became a steer and left no record, so turn 9 has only its own mark: its start was
        // not tried again after turn 7 was refused.
        yield* Ref.set(cleanHead, null);
        assert.deepEqual(yield* endRepositoryTurn(7, fresh, false), Option.some("error"));
        yield* Ref.set(captures, []);
        yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 8, thread })
          .pipe(Effect.ignore);
        // Only the thread's own folder tries.
        assert.deepEqual(yield* Ref.get(captures), ["8"]);
        yield* Ref.set(cleanHead, "committed");
        for (const _attempt of ["first", "again"]) {
          assert.deepEqual(yield* endRepositoryTurn(9, fresh, false), Option.some("ready"));
        }

        // After a restart a large file can also run out the baseline's time before its size is
        // known, which leaves only the refused turn's record to go by.
        const restarted = {
          ...repository,
          id: CheckpointScopeId.make("checkpoint-scope:restarted"),
        };
        assert.deepEqual(yield* endRepositoryTurn(3, restarted), Option.some("ready"));
        yield* Ref.set(captures, []);

        // Snapshots at turn start return once a turn fits again.
        yield* Ref.set(oversized, false);
        assert.strictEqual((yield* endTurn(2)).status, "ready");
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 3 });
        assert.deepEqual(yield* Ref.get(captures), ["2", "3"]);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect("a failed background preparation can retry only after a checkpoint succeeds", () =>
  Effect.gen(function* () {
    const cwd = "/repo/slow";
    const timeout = new VcsProcessTimeoutError({
      operation: "test.capture",
      command: "git",
      cwd,
      timeoutMs: 30_000,
    });
    const attempts = yield* Ref.make(0);
    const tooLarge = new VcsCheckpointSizeLimitError({
      operation: "test.capture",
      cwd,
      limit: 1,
      observed: 2,
    });
    const prepare = Ref.updateAndGet(attempts, (n) => n + 1).pipe(
      Effect.flatMap((attempt) => Effect.fail(attempt === 2 ? tooLarge : timeout)),
    );
    let canStage = false;
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            captureCheckpoint: ({ onStagingTimeout }) => {
              if (canStage) return Effect.succeed(null);
              onStagingTimeout?.(prepare);
              return Effect.fail(timeout);
            },
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const rootNodeId = NodeId.make("node:slow");
      const scope = yield* checkpoints.prepareRootRunScope({
        threadId: ThreadId.make("thread:slow"),
        runId: RunId.make("run:slow"),
        rootNodeId,
        providerThreadId: ProviderThreadId.make("provider-thread:slow"),
        cwd,
        createdAt: yield* DateTime.now,
      });
      const capture = (ordinal: number, from = scope) =>
        checkpoints.capture({
          scope: from,
          runId: scope.runId,
          nodeId: rootNodeId,
          ordinalWithinScope: ordinal,
          appRunOrdinal: ordinal,
          capturedAt: scope.createdAt,
        });

      assert.strictEqual((yield* capture(1)).status, "error");
      yield* TestClock.adjust("1 hour");
      assert.strictEqual(yield* Ref.get(attempts), 1);
      const timedOut = yield* capture(2);
      assert.strictEqual(timedOut.status, "error");
      assert.isFalse(yield* checkpoints.hitSizeLimit(timedOut));
      yield* TestClock.adjust(0);
      assert.strictEqual(yield* Ref.get(attempts), 1);

      canStage = true;
      assert.strictEqual((yield* capture(3)).status, "ready");
      canStage = false;
      assert.strictEqual((yield* capture(4)).status, "error");
      yield* TestClock.adjust(0);
      assert.strictEqual(yield* Ref.get(attempts), 2);

      // Only the preparation got to measure the folder, so its refusal explains the next timeout.
      const explained = yield* capture(5);
      assert.strictEqual(explained.status, "error");
      assert.isTrue(yield* checkpoints.hitSizeLimit(explained));
      assert.strictEqual(yield* Ref.get(attempts), 2);
      // Another thread in the folder may save its first checkpoint at any size, so it tries itself.
      const other = scopeFor("slow-other", cwd);
      const first = yield* capture(1, other);
      assert.strictEqual(first.status, "error");
      yield* TestClock.adjust(0);
      assert.isFalse(yield* checkpoints.hitSizeLimit(first));
      assert.strictEqual(yield* Ref.get(attempts), 3);
      canStage = true;
      const saved = yield* capture(6);
      assert.strictEqual(saved.status, "ready");
      assert.isFalse(yield* checkpoints.hitSizeLimit(saved));
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "bounds a slow baseline snapshot but waits for an in-flight capture of the same ref",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("slow-baseline", "/repo/slow");
      const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
      const snapshots = yield* Ref.make(0);
      const firstSnapshotStarted = yield* Deferred.make<void>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            layerNoTrackedFolders,
            checkpointStoreTestLayer({
              isGitRepository: () => Effect.succeed(true),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
              captureCheckpoint: ({ checkpointRef }) =>
                Effect.gen(function* () {
                  yield* Ref.update(snapshots, (count) => count + 1);
                  yield* Deferred.succeed(firstSnapshotStarted, undefined);
                  yield* Effect.sleep("10 seconds");
                  yield* Ref.update(refs, (current) => new Set([...current, checkpointRef]));
                  return null;
                }),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        // A stopped run's post-turn capture writes the next run's baseline ref while holding the lock.
        const postTurn = yield* checkpoints
          .capture({
            scope,
            ordinalWithinScope: 1,
            runId: scope.runId!,
            nodeId: scope.nodeId!,
            appRunOrdinal: 1,
            capturedAt: scope.createdAt,
          })
          .pipe(Effect.forkChild);
        yield* Deferred.await(firstSnapshotStarted);
        const waitingBaseline = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 1 })
          .pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        assert.strictEqual((yield* Fiber.join(postTurn)).status, "ready");
        assert.strictEqual((yield* Fiber.join(waitingBaseline))._tag, "Success");

        for (const ordinalWithinScope of [2, 3]) {
          const slowBaseline = yield* checkpoints
            .captureBaseline({ scope, ordinalWithinScope })
            .pipe(Effect.result, Effect.forkChild);
          yield* TestClock.adjust("5 seconds");
          const result = yield* Fiber.join(slowBaseline);
          assert.strictEqual(result._tag, "Failure");
          if (result._tag === "Failure") {
            assert.isTrue(Cause.isTimeoutError(result.failure.cause));
          }
        }
        const backedOffBaseline = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 4 })
          .pipe(Effect.result, Effect.forkChild);
        yield* TestClock.adjust("5 seconds");
        assert.strictEqual((yield* Fiber.join(backedOffBaseline))._tag, "Success");
        assert.strictEqual(yield* Ref.get(snapshots), 3);
        assert.strictEqual((yield* Ref.get(refs)).size, 1);
      }).pipe(Effect.provide(layerTest));
    }),
);

it.effect.each([
  { label: "a reused checkpoint", source: 2, copy: true, calls: ["copy"] },
  { label: "a declined copy", source: 2, copy: false, calls: ["copy", "snapshot"] },
])("baselines a turn after steered queued messages with $label", (row) =>
  Effect.gen(function* () {
    const scope = scopeFor("queue-gap", "/repo/queue-gap");
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            hasCheckpointRef: () => Effect.succeed(false),
            copyCheckpointRef: () => record("copy").pipe(Effect.as(row.copy)),
            captureCheckpoint: () => record("snapshot").pipe(Effect.as(null)),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const baseline = yield* checkpoints
        .captureBaseline({ scope, ordinalWithinScope: 4, sourceOrdinalWithinScope: row.source })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(baseline);
      assert.deepEqual(yield* Ref.get(calls), row.calls);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect(
  "asks Git about a tracked repository once a turn and snapshots it only when changed",
  () =>
    Effect.gen(function* () {
      const scope = scopeFor("repositories", "/wrapper");
      const thread = { projectId: ProjectId.make("project:repositories"), worktreePath: null };
      const repositories = Array.from({ length: 30 }, (_, index) => `/wrapper/repo-${index}`);
      const [slowRepository, changedRepository] = [repositories[7]!, repositories[3]!];
      const unreadableRepository = repositories[5]!;
      const startHead = "a".repeat(40);
      const heads = yield* Ref.make<ReadonlyMap<string, string>>(new Map());
      const refs = yield* Ref.make<ReadonlySet<string>>(new Set());
      const calls = yield* Ref.make<ReadonlyArray<string>>([]);
      const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
      const slow = yield* Ref.make(true);
      const slowStarted = yield* Deferred.make<void>();
      const othersSeen = yield* Deferred.make<void>();
      const layerTest = CheckpointService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            IdAllocator.layer,
            NodeServices.layer,
            workspaceFoldersTestLayer({
              forThread: () =>
                Effect.succeed({
                  folders: [
                    ...repositories.map((path) => ({
                      name: path,
                      path,
                      isGitRepository: true,
                      // The first is a task folder's worktree of a tracked checkout elsewhere.
                      ...(path === repositories[0] ? { repositoryPath: "/tracked/repo-0" } : {}),
                    })),
                    { name: "notes", path: "/wrapper/notes", isGitRepository: false },
                  ],
                  extraRoots: [],
                }),
              submodules: () => Effect.succeed([]),
            }),
            checkpointStoreTestLayer({
              isGitRepository: (cwd) => record(`probe ${cwd}`).pipe(Effect.as(cwd !== "/wrapper")),
              resolveCleanHead: (cwd) =>
                Effect.gen(function* () {
                  // One repository is too slow for the turn to wait on.
                  if (cwd === slowRepository && (yield* Ref.get(slow))) {
                    yield* Deferred.succeed(slowStarted, undefined);
                    yield* Effect.sleep("1 minute");
                  }
                  yield* record(`status ${cwd}`);
                  if ((yield* Ref.get(calls)).length === repositories.length - 1) {
                    yield* Deferred.succeed(othersSeen, undefined);
                  }
                  return (yield* Ref.get(heads)).get(cwd) ?? startHead;
                }),
              hasCheckpointRef: ({ checkpointRef }) =>
                Ref.get(refs).pipe(Effect.map((current) => current.has(checkpointRef))),
              captureHeadCheckpoint: ({ cwd, head, checkpointRef }) =>
                record(`snapshot ${cwd} at ${head[0]}`).pipe(
                  Effect.andThen(
                    Ref.update(refs, (current) => new Set([...current, checkpointRef])),
                  ),
                ),
              diffCheckpoints: ({ cwd }) =>
                cwd === unreadableRepository
                  ? Effect.fail(
                      new VcsProcessExitError({
                        operation: "test.diff",
                        command: "git",
                        cwd,
                        exitCode: 128,
                        detail: "fatal: unable to read tree",
                      }),
                    )
                  : Effect.succeed("1\t0\tfile.ts\0"),
              listAuthoredPaths: () => Effect.succeed(null),
            }),
          ),
        ),
        Layer.provideMerge(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const checkpoints = yield* CheckpointService.CheckpointServiceV2;
        const scopes = yield* checkpoints.repositoryScopes({ rootScope: scope, ...thread });
        // The plain folder gets no scope.
        assert.deepEqual(
          scopes.map((repository) => repository.cwd),
          repositories,
        );
        // A scope works in the thread's checkout and is known by the tracked folder it stands for.
        assert.deepEqual(
          scopes.slice(0, 2).map((repository) => repository.repositoryPath),
          ["/tracked/repo-0", repositories[1]],
        );
        const captureAll = (ordinalWithinScope: number) =>
          Effect.forEach(scopes, (repository) =>
            checkpoints.captureRepository({
              scope: repository,
              runId: scope.runId!,
              nodeId: scope.nodeId,
              ordinalWithinScope,
              capturedAt: scope.createdAt,
              baselineCapturedAt: scope.createdAt,
              baselineRecorded: false,
            }),
          );

        // Every baseline shares the turn's budget; the slow repository is left without one.
        const firstTurn = yield* checkpoints
          .captureBaseline({ scope, ordinalWithinScope: 0, thread })
          .pipe(Effect.forkChild);
        yield* Deferred.await(slowStarted);
        yield* Deferred.await(othersSeen);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(firstTurn);
        yield* Ref.set(slow, false);

        // A turn that changes nothing writes nothing and records nothing.
        assert.isTrue((yield* captureAll(1)).every(Option.isNone));
        assert.isFalse((yield* Ref.get(calls)).some((call) => call.startsWith("snapshot")));

        // The next turn starts from what each repository's last run ended with, so only the
        // thread's own folder is read.
        yield* Ref.set(calls, []);
        yield* checkpoints.captureBaseline({ scope, ordinalWithinScope: 1, thread });
        assert.deepEqual(yield* Ref.get(calls), ["probe /wrapper"]);

        // The turn commits in two repositories: each baseline is snapshotted from where it started.
        // One of them cannot list what changed, which is not the same as nothing having changed.
        yield* Ref.set(
          heads,
          new Map([
            [changedRepository, "b".repeat(40)],
            [unreadableRepository, "b".repeat(40)],
          ]),
        );
        yield* Ref.set(calls, []);
        const recorded = (yield* captureAll(2)).flatMap(Option.toArray);
        assert.deepEqual(
          recorded.map(({ baseline, checkpoint }) => ({
            cwd: scopes.find((repository) => repository.id === checkpoint.scopeId)?.cwd,
            baseline: baseline?.ordinalWithinScope,
            ordinal: checkpoint.ordinalWithinScope,
            files: checkpoint.files.map((file) => file.path),
          })),
          [
            { cwd: changedRepository, baseline: 1, ordinal: 2, files: ["file.ts"] },
            { cwd: unreadableRepository, baseline: 1, ordinal: 2, files: [] },
          ],
        );
        assert.deepEqual(
          (yield* Ref.get(calls)).filter((call) => call.startsWith("snapshot")),
          [changedRepository, unreadableRepository].flatMap((cwd) => [
            `snapshot ${cwd} at a`,
            `snapshot ${cwd} at b`,
          ]),
        );
        assert.lengthOf(
          (yield* Ref.get(calls)).filter((call) => call.startsWith("status")),
          repositories.length,
        );
      }).pipe(Effect.provide(layerTest));
    }),
);

// A project can hold dozens of repositories with work in progress that a turn never touches.
it.effect("copies the baseline of a repository whose uncommitted work a turn left alone", () =>
  Effect.gen(function* () {
    const repository = scopeFor("untouched", "/wrapper/untouched", {
      kind: "manual",
      ordinalWithinParent: 1,
      advancesAppRunCount: false,
    });
    const untouched = yield* Ref.make(true);
    const calls = yield* Ref.make<ReadonlyArray<string>>([]);
    const record = (call: string) => Ref.update(calls, (current) => [...current, call]);
    const ordinal = (checkpointRef: string) => checkpointRef.slice(checkpointRef.lastIndexOf("/"));
    const layerTest = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          layerNoTrackedFolders,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            resolveCleanHead: () => Effect.succeed(null),
            hasCheckpointRef: () => Effect.succeed(true),
            copyCheckpointRefIfUnchanged: ({ fromCheckpointRef, toCheckpointRef, excludePaths }) =>
              record(
                `copy ${ordinal(fromCheckpointRef)} to ${ordinal(toCheckpointRef)} without ${excludePaths?.join()}`,
              ).pipe(Effect.andThen(Ref.get(untouched))),
            captureCheckpoint: () => record("snapshot").pipe(Effect.as(null)),
          }),
        ),
      ),
      Layer.provideMerge(NodeCrypto.layer),
    );

    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const captureTurn = (ordinalWithinScope: number) =>
        checkpoints.captureRepository({
          scope: repository,
          runId: repository.runId!,
          nodeId: repository.nodeId!,
          ordinalWithinScope,
          capturedAt: repository.createdAt,
          baselineCapturedAt: repository.createdAt,
          baselineRecorded: true,
          excludePaths: ["nested"],
        });

      assert.isTrue(Option.isNone(yield* captureTurn(1)));
      assert.deepEqual(yield* Ref.get(calls), ["copy /0 to /1 without nested"]);

      // Once a turn changes it, the repository is snapshotted as before.
      yield* Ref.set(untouched, false);
      yield* captureTurn(2);
      assert.deepEqual((yield* Ref.get(calls)).slice(1), [
        "copy /1 to /2 without nested",
        "snapshot",
      ]);
    }).pipe(Effect.provide(layerTest));
  }),
);

it.effect("cleans up an interrupted pre-rewind ref when a concurrent target fails", () =>
  Effect.gen(function* () {
    const createdAt = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
    const makeScope = (id: string, cwd: string) =>
      ({
        id: CheckpointScopeId.make(id),
        threadId: ThreadId.make(`thread-${id}`),
        runId: RunId.make(`run-${id}`),
        nodeId: NodeId.make(`node-${id}`),
        parentScopeId: null,
        providerThreadId: ProviderThreadId.make(`provider-${id}`),
        kind: "root_run" as const,
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd,
        createdAt,
      }) as OrchestrationV2CheckpointScope;
    const makeCheckpoint = (scope: OrchestrationV2CheckpointScope, suffix: string) => ({
      id: CheckpointId.make(`checkpoint-${suffix}`),
      threadId: scope.threadId,
      scopeId: scope.id,
      runId: null,
      nodeId: scope.nodeId,
      parentCheckpointId: null,
      ordinalWithinScope: 1,
      appRunOrdinal: null,
      ref: CheckpointRef.make(`refs/t3/${suffix}`),
      status: "ready" as const,
      files: [],
      capturedAt: createdAt,
    });
    const scopeA = makeScope("scope-a", "/tmp/t3-restore-a");
    const scopeB = makeScope("scope-b", "/tmp/t3-restore-b");
    const checkpointA = makeCheckpoint(scopeA, "a");
    const checkpointB = makeCheckpoint(scopeB, "b");
    const aCapturing = yield* Deferred.make<void>();
    const aNeverReleased = yield* Deferred.make<void>();
    const deletedRefs: string[] = [];
    const restoredCwds: string[] = [];
    let aPreRewindRef: string | undefined;
    let bPreRewindRef: string | undefined;
    const layer = CheckpointService.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          IdAllocator.layer,
          checkpointStoreTestLayer({
            isGitRepository: () => Effect.succeed(true),
            isCheckpointUnchanged: () => Effect.succeed(false),
            hasCheckpointRef: ({ checkpointRef }) =>
              Effect.succeed(
                checkpointRef === checkpointA.ref || checkpointRef === checkpointB.ref,
              ),
            captureCheckpoint: ({ cwd, checkpointRef }) =>
              Effect.gen(function* () {
                if (cwd === scopeA.cwd) {
                  aPreRewindRef = checkpointRef;
                  yield* Deferred.succeed(aCapturing, undefined);
                  yield* Deferred.await(aNeverReleased);
                } else {
                  bPreRewindRef = checkpointRef;
                  yield* Deferred.await(aCapturing);
                }
                return null;
              }),
            restoreCheckpoint: ({ cwd, checkpointRef }) =>
              checkpointRef === checkpointB.ref
                ? Effect.fail(
                    new VcsProcessExitError({
                      operation: "restore",
                      command: "git restore",
                      cwd,
                      exitCode: 1,
                      detail: "target B restore failed",
                    }),
                  )
                : Effect.sync(() => {
                    restoredCwds.push(cwd);
                    return true;
                  }),
            deleteCheckpointRefs: ({ checkpointRefs }) =>
              Effect.sync(() => {
                deletedRefs.push(...checkpointRefs);
              }),
            copyCheckpointRef: () => Effect.succeed(true),
            saveIndex: () => Effect.succeed(Effect.void),
            diffCheckpoints: () => Effect.succeed(""),
            listAuthoredPaths: () => Effect.succeed(null),
          }),
        ),
      ),
      Layer.provide(layerNoTrackedFolders),
      Layer.provideMerge(NodeCrypto.layer),
    );
    yield* Effect.gen(function* () {
      const checkpoints = yield* CheckpointService.CheckpointServiceV2;
      const error = yield* checkpoints
        .restore({
          targets: [
            { scope: scopeA, checkpoint: checkpointA },
            { scope: scopeB, checkpoint: checkpointB },
          ],
          scopes: [scopeA, scopeB],
        })
        .pipe(Effect.flip);
      assert.equal(error._tag, "CheckpointRestoreError");
      assert.isDefined(aPreRewindRef);
      assert.isDefined(bPreRewindRef);
      // The interrupted target's freshly created ref is deleted even though it never reached
      // `snapshots`; otherwise the next rewind would treat the folder as already snapshotted.
      assert.include(deletedRefs, aPreRewindRef);
      assert.include(deletedRefs, bPreRewindRef);
      // Target A never mutated its folder, so its pre-rewind snapshot must not be restored.
      assert.notInclude(restoredCwds, scopeA.cwd);
    }).pipe(Effect.provide(layer));
  }),
);
