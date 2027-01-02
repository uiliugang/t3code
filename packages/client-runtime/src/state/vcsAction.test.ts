import {
  AuthFilesystemReadScope,
  AuthOrchestrationReadScope,
  type AuthSessionState,
  EnvironmentId,
  ThreadId,
  WS_METHODS,
  type GitActionProgressEvent,
  type GitRunStackedActionResult,
  type ParallelEditSnapshot,
  type VcsListRefsInput,
  type VcsStatusResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as ConnectionWakeups from "../connection/wakeups.ts";
import * as Persistence from "../platform/persistence.ts";
import type * as RpcSession from "../rpc/session.ts";
import type { AtomCommandResult } from "./runtime.ts";
import { createVcsEnvironmentAtoms, readRefExists, resolveQuickAction } from "./vcs.ts";
import {
  applyVcsActionProgressEvent,
  beginVcsActionState,
  consumeVcsActionProgress,
  createVcsActionManager,
  createVcsActionTransportId,
  VcsActionMissingTerminalEventError,
  VcsActionRemoteFailureError,
} from "./vcsAction.ts";

const actionId = "action-123";
const action = "commit_push" as const;
const cwd = "/repo";
const environmentId = EnvironmentId.make("environment-1");
const result: GitRunStackedActionResult = {
  action,
  branch: {
    status: "skipped_not_requested",
  },
  commit: {
    status: "created",
    commitSha: "abc123",
    subject: "Test commit",
  },
  push: {
    status: "pushed",
    branch: "feature",
  },
  pr: {
    status: "skipped_not_requested",
  },
  toast: {
    title: "Changes pushed",
    cta: {
      kind: "none",
    },
  },
};

function progress<T extends GitActionProgressEvent>(event: T): T {
  return event;
}

function status(overrides: Partial<VcsStatusResult> = {}): VcsStatusResult {
  return {
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "feature/test",
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
    ...overrides,
  };
}

describe("vcsActionState", () => {
  it("projects phase and hook progress without owning the async operation", () => {
    const initial = beginVcsActionState({
      operation: "run_change_request",
      label: "Running source control action",
      actionId,
    });
    const phase = applyVcsActionProgressEvent(
      initial,
      progress({
        actionId,
        action,
        cwd,
        kind: "phase_started",
        phase: "commit",
        label: "Committing...",
      }),
    );
    const hook = applyVcsActionProgressEvent(
      phase,
      progress({
        actionId,
        action,
        cwd,
        kind: "hook_started",
        hookName: "post-commit",
      }),
    );
    const output = applyVcsActionProgressEvent(
      hook,
      progress({
        actionId,
        action,
        cwd,
        kind: "hook_output",
        hookName: "post-commit",
        stream: "stdout",
        text: "hook output",
      }),
    );
    const finished = applyVcsActionProgressEvent(
      output,
      progress({
        actionId,
        action,
        cwd,
        kind: "hook_finished",
        hookName: "post-commit",
        exitCode: 0,
        durationMs: 12,
      }),
    );

    expect(phase).toMatchObject({
      isRunning: true,
      currentLabel: "Committing...",
      currentPhaseLabel: "Committing...",
    });
    expect(output).toMatchObject({
      currentLabel: "Running post-commit...",
      hookName: "post-commit",
      lastOutputLine: "hook output",
    });
    expect(finished).toMatchObject({
      currentLabel: "Committing...",
      hookName: null,
      lastOutputLine: null,
    });
  });

  it.effect("consumes progress through the terminal event and returns its result", () =>
    Effect.gen(function* () {
      const target = { environmentId, cwd };
      const transportActionId = createVcsActionTransportId(target, actionId);
      const observed: GitActionProgressEvent[] = [];
      const events: GitActionProgressEvent[] = [
        {
          actionId: "unrelated-action",
          action,
          cwd,
          kind: "phase_started",
          phase: "commit",
          label: "Ignored",
        },
        {
          actionId: transportActionId,
          action,
          cwd,
          kind: "phase_started",
          phase: "push",
          label: "Pushing...",
        },
        {
          actionId: transportActionId,
          action,
          cwd,
          kind: "action_finished",
          result,
        },
      ];

      let drainedAfterTerminal = false;
      const actual = yield* consumeVcsActionProgress(
        Stream.fromIterable(events).pipe(
          Stream.concat(
            Stream.fromEffect(
              Effect.sync(() => {
                drainedAfterTerminal = true;
              }),
            ).pipe(Stream.drain),
          ),
          Stream.concat(Stream.fail("connection lost")),
        ),
        {
          target,
          transportActionId,
          actionId,
          action,
          onProgress: (event) =>
            Effect.sync(() => {
              observed.push(event);
            }),
        },
      );

      expect(actual).toEqual(result);
      expect(drainedAfterTerminal).toBe(true);
      expect(observed.map((event) => event.actionId)).toEqual([actionId, actionId]);
      expect(observed.map((event) => event.kind)).toEqual(["phase_started", "action_finished"]);
    }),
  );

  it.effect("retains structural remote failure context without copying the remote payload", () =>
    Effect.gen(function* () {
      const target = { environmentId, cwd };
      const transportActionId = createVcsActionTransportId(target, actionId);
      const remoteMessage = "The remote rejected the push with credential=do-not-log.";
      const error = yield* consumeVcsActionProgress(
        Stream.fromIterable<GitActionProgressEvent>([
          {
            actionId: transportActionId,
            action,
            cwd,
            kind: "action_failed",
            phase: "push",
            message: remoteMessage,
          },
        ]),
        {
          target,
          transportActionId,
          actionId,
          action,
          onProgress: () => Effect.void,
        },
      ).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsActionRemoteFailureError);
      expect(error).toMatchObject({
        actionId,
        transportActionId,
        action,
        environmentId,
        cwd,
        phase: "push",
        remoteMessageLength: remoteMessage.length,
      });
      expect(error).not.toHaveProperty("detail");
      expect(error.message).toBe("Source control action 'commit_push' failed during push.");
      expect(error.message).not.toContain(remoteMessage);
    }),
  );

  it.effect("reports a missing terminal event as a protocol failure", () =>
    Effect.gen(function* () {
      const target = { environmentId, cwd };
      const transportActionId = createVcsActionTransportId(target, actionId);
      const error = yield* consumeVcsActionProgress(
        Stream.fromIterable<GitActionProgressEvent>([
          {
            actionId: transportActionId,
            action,
            cwd,
            kind: "phase_started",
            phase: "commit",
            label: "Committing...",
          },
        ]),
        {
          target,
          transportActionId,
          actionId,
          action,
          onProgress: () => Effect.void,
        },
      ).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsActionMissingTerminalEventError);
      expect(error).toMatchObject({
        actionId,
        transportActionId,
        action,
        environmentId,
        cwd,
      });
      expect(error.message).toBe(
        "Source control action 'commit_push' ended without a terminal result.",
      );
    }),
  );

  it("tracks finite mutations without letting an older completion or a refresh clear newer state", async () => {
    const runtime = Atom.runtime(Layer.empty) as unknown as Atom.AtomRuntime<
      EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore,
      never
    >;
    const manager = createVcsActionManager(runtime);
    const registry = AtomRegistry.make();
    const target = { environmentId, cwd };
    let finishFirst!: () => void;
    let failSecond!: (error: Error) => void;
    const firstAction = new Promise<AtomCommandResult<void, never>>((resolve) => {
      finishFirst = () => resolve(AsyncResult.success(undefined));
    });
    const secondAction = new Promise<AtomCommandResult<void, Error>>((resolve) => {
      failSecond = (error) => resolve(AsyncResult.failure(Cause.fail(error)));
    });

    const first = manager.track(
      registry,
      target,
      { operation: "pull", label: "Pulling latest changes" },
      () => firstAction,
    );
    const firstActionId = registry.get(manager.stateAtom(target)).actionId;
    const second = manager.track(
      registry,
      target,
      { operation: "switch_ref", label: "Switching branch" },
      () => secondAction,
    );
    const secondActionId = registry.get(manager.stateAtom(target)).actionId;

    let finishRefresh!: () => void;
    const refresh = manager.track(
      registry,
      target,
      { operation: "refresh_status", label: "Refreshing source control status" },
      () =>
        new Promise<AtomCommandResult<string, never>>((resolve) => {
          finishRefresh = () => resolve(AsyncResult.success("refreshed"));
        }),
    );
    expect(registry.get(manager.stateAtom(target)).operation).toBe("switch_ref");
    finishRefresh();
    expect(await refresh).toMatchObject({ _tag: "Success", value: "refreshed" });

    finishFirst();
    await first;
    expect(registry.get(manager.stateAtom(target))).toMatchObject({
      actionId: secondActionId,
      isRunning: true,
      operation: "switch_ref",
    });
    expect(secondActionId).not.toBe(firstActionId);

    failSecond(new Error("switch failed"));
    const secondFailure = await second;
    expect(AsyncResult.isFailure(secondFailure)).toBe(true);
    expect(registry.get(manager.stateAtom(target))).toMatchObject({
      actionId: secondActionId,
      error: "switch failed",
      isRunning: false,
      operation: "switch_ref",
    });

    registry.dispose();
  });
});

describe("readRefExists", () => {
  it.each([
    { listed: ["main", "release"], exists: true },
    { listed: ["main"], exists: false },
    { listed: [], exists: null },
  ])("answers $exists for release when the machine lists $listed", async ({ listed, exists }) => {
    const readRefs = {
      label: "readRefs",
      run: (_registry: AtomRegistry.AtomRegistry, { input }: { input: VcsListRefsInput }) => {
        const refs = listed
          .filter((name) => name.includes(input.query ?? ""))
          .map((name) => ({
            name,
            current: name === "main",
            isDefault: name === "main",
            worktreePath: null,
          }));
        return Effect.succeed({
          refs,
          isRepo: true,
          hasPrimaryRemote: false,
          nextCursor: null,
          totalCount: refs.length,
        });
      },
    };
    const registry = AtomRegistry.make();
    expect(await readRefExists(registry, readRefs, { environmentId, cwd, name: "release" })).toBe(
      exists,
    );
  });
});

describe("resolveQuickAction", () => {
  it("commits local changes without pushing when the branch is behind upstream", () => {
    const behind = status({ hasWorkingTreeChanges: true, behindCount: 2 });
    const commit = { label: "Commit", disabled: false, kind: "run_action", action: "commit" };
    expect(resolveQuickAction(behind, false)).toEqual(commit);
    expect(
      resolveQuickAction(
        {
          ...behind,
          pr: {
            number: 13,
            title: "Open PR",
            url: "https://example.com/pr/13",
            baseRef: "main",
            headRef: "feature/test",
            state: "open",
          },
        },
        false,
      ),
    ).toEqual(commit);
  });
});

describe("createVcsEnvironmentAtoms parallelEdits visibility", () => {
  it.live(
    "unsubscribes subscribeParallelEdits while hidden and resubscribes when visible again",
    () =>
      Effect.gen(function* () {
        let visible = true;
        const listeners = new Set<(next: boolean) => void>();
        const setVisible = (next: boolean) => {
          visible = next;
          for (const listener of listeners) listener(next);
        };
        const visibility: ConnectionWakeups.ClientVisibilitySource = {
          current: () => visible,
          onChange: (listener) => {
            listeners.add(listener);
            return () => {
              listeners.delete(listener);
            };
          },
        };

        const subscriptions = yield* Queue.unbounded<{
          readonly items: Queue.Queue<ParallelEditSnapshot>;
          readonly stopped: Deferred.Deferred<void>;
        }>();
        const connectionState: SupervisorConnectionState = {
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        };
        const stateRef = yield* SubscriptionRef.make(connectionState);
        const target = new PrimaryConnectionTarget({
          environmentId,
          label: "Local",
          httpBaseUrl: "http://127.0.0.1:4321",
          wsBaseUrl: "ws://127.0.0.1:4321",
        });
        const authSessionState: AuthSessionState = {
          authenticated: true,
          auth: {
            policy: "desktop-managed-local",
            bootstrapMethods: [],
            sessionMethods: [],
            sessionCookieName: "t3-session",
          },
          scopes: [AuthOrchestrationReadScope, AuthFilesystemReadScope],
        };
        const rpcSession = {
          transport: "noise",
          closed: Effect.never,
          authSessionState,
          client: {
            [WS_METHODS.subscribeParallelEdits]: () =>
              Stream.unwrap(
                Effect.gen(function* () {
                  const items = yield* Queue.unbounded<ParallelEditSnapshot>();
                  const stopped = yield* Deferred.make<void>();
                  yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined));
                  yield* Queue.offer(subscriptions, { items, stopped });
                  return Stream.fromQueue(items);
                }),
              ),
          },
        } as unknown as RpcSession.RpcSession;
        const preparedRef = yield* SubscriptionRef.make(
          Option.some({
            environmentId,
            label: "Local",
            httpBaseUrl: target.httpBaseUrl,
            socketUrl: `${target.wsBaseUrl}/ws`,
            httpAuthorization: { _tag: "Bearer", token: "test-token" },
            target,
            transport: "noise",
          } as unknown as PreparedConnection),
        );
        const sessionRef = yield* SubscriptionRef.make(Option.some(rpcSession));
        const supervisor = {
          target,
          state: stateRef,
          prepared: preparedRef,
          session: sessionRef,
        } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"];

        const registryService = EnvironmentRegistry.EnvironmentRegistry.of({
          run: (_id, effect) =>
            Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          followStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          runStream: (_id, stream) =>
            Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          stateChanges: () => SubscriptionRef.changes(stateRef),
        } as Pick<
          EnvironmentRegistry.EnvironmentRegistry["Service"],
          "run" | "followStream" | "runStream" | "stateChanges"
        > as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const runtimeLayer = Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registryService),
          Layer.succeed(
            Persistence.EnvironmentCacheStore,
            {} as unknown as Persistence.EnvironmentCacheStore["Service"],
          ),
          Layer.succeed(ConnectionWakeups.ConnectionWakeups, {
            changes: Stream.never,
            visibility,
          }),
        );
        const runtime = Atom.runtime(runtimeLayer);
        const vcs = createVcsEnvironmentAtoms(runtime);
        const registry = AtomRegistry.make();
        const atom = vcs.parallelEdits({
          environmentId,
          input: { threadId: ThreadId.make("thread-1") },
        });
        const received = yield* Queue.unbounded<ParallelEditSnapshot | null>();
        const unmount = registry.subscribe(
          atom,
          (value) => {
            Queue.offerUnsafe(received, value);
          },
          { immediate: true },
        );

        const takeSnapshot = Effect.fnUntraced(function* () {
          while (true) {
            const next = yield* Queue.take(received);
            if (next !== null) return next;
          }
        });

        try {
          const firstSub = yield* Queue.take(subscriptions);
          yield* Queue.offer(firstSub.items, { limited: false, edits: [], detail: null });
          const first = yield* takeSnapshot();
          expect(first.limited).toBe(false);

          setVisible(false);
          yield* Deferred.await(firstSub.stopped);
          expect(registry.get(atom)).toBeNull();

          setVisible(true);
          const secondSub = yield* Queue.take(subscriptions);
          yield* Queue.offer(secondSub.items, { limited: true, edits: [], detail: null });
          const second = yield* takeSnapshot();
          expect(second.limited).toBe(true);
        } finally {
          unmount();
          registry.dispose();
        }
      }),
  );
});
