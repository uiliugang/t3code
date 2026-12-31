import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  WS_METHODS,
  type IssueComment,
  type IssueCommentsPage,
  type IssueListEntry,
  type IssueListInput,
  type IssueListResult,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";
import {
  createIssueCommentPager,
  createMergedIssueListAtoms,
  mergeIssueListPage,
  normalizeIssueDetailInput,
  type IssueListTarget,
  createIssueEnvironmentAtoms,
  issueEntryKey,
} from "./issues.ts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import { queryPersistenceKey, environmentConnectionAtom } from "./runtime.ts";

function entry(overrides: Partial<IssueListEntry> & { key: string }): IssueListEntry {
  return {
    tracker: "github" as IssueTrackerKind,
    host: "github.com",
    scope: "acme/app",
    displayKey: `#${overrides.key}`,
    title: `Issue ${overrides.key}`,
    url: `https://github.com/acme/app/issues/${overrides.key}`,
    author: null,
    state: { category: "open", name: "open" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
    projectId: "project-1" as ProjectId,
    projectTitle: "App",
    ...overrides,
  };
}

it("refreshes the same issue detail regardless of how a surface orders the reference fields", () => {
  const issues = createIssueEnvironmentAtoms(
    Atom.runtime(
      Layer.effect(
        EnvironmentRegistry.EnvironmentRegistry,
        Effect.die("No connection should be opened"),
      ),
    ),
  );
  const { projectId, tracker, host, scope, key } = entry({ key: "23" });
  const environmentId = EnvironmentId.make("local");
  const opened = issues.detail({ environmentId, input: { projectId, host, scope, key, tracker } });
  const legacy = { projectId, tracker, host: "GitHub.com:443", scope, key };
  expect(normalizeIssueDetailInput(legacy)).toEqual({ ...legacy, host: "github.com" });
  expect(issues.detail({ environmentId, input: legacy })).toBe(opened);
  expect(
    opened === issues.detail({ environmentId, input: { projectId, tracker, host, scope, key } }),
  ).toBe(true);
  expect(
    opened ===
      issues.detail({ environmentId, input: { projectId, tracker, host, scope: "another", key } }),
  ).toBe(false);
  // Git-hosted issues share the same detail atom with or without a URL; Linear workspaces stay apart.
  expect(
    opened ===
      issues.detail({
        environmentId,
        input: {
          projectId,
          tracker,
          host,
          scope,
          key,
          url: "https://github.com/acme/app/issues/23",
        },
      }),
  ).toBe(true);
  const linear = IssueTrackerKind.make("linear");
  const acmeLinear = issues.detail({
    environmentId,
    input: {
      projectId,
      tracker: linear,
      host: "linear.app",
      scope: "ENG",
      key: "ENG-1",
      url: "https://linear.app/acme/issue/ENG-1/slug-one",
    },
  });
  const acmeLinearSlugTwo = issues.detail({
    environmentId,
    input: {
      projectId,
      tracker: linear,
      host: "linear.app",
      scope: "ENG",
      key: "ENG-1",
      url: "https://linear.app/acme/issue/ENG-1/slug-two",
    },
  });
  const globexLinear = issues.detail({
    environmentId,
    input: {
      projectId,
      tracker: linear,
      host: "linear.app",
      scope: "ENG",
      key: "ENG-1",
      url: "https://linear.app/globex/issue/ENG-1/slug-one",
    },
  });
  expect(acmeLinear === acmeLinearSlugTwo).toBe(true);
  // Even when `input.key` was typed in lowercase (`eng-1`), a valid uppercase `/issue/ENG-1` URL
  // must stay uppercase (`https://linear.app/acme/issue/ENG-1`) so `parseLinearIssueUrl` accepts it.
  expect(
    normalizeIssueDetailInput({
      projectId,
      tracker: linear,
      host: "linear.app",
      scope: "ENG",
      key: "eng-1",
      url: "https://linear.app/acme/issue/ENG-1/slug-two",
    }).url,
  ).toBe("https://linear.app/acme/issue/ENG-1");
  expect(acmeLinear === globexLinear).toBe(false);
});

it("keeps hostless GitHub links on distinct HTTPS authorities", () => {
  const { projectId, tracker, scope, key } = entry({ key: "7" });
  const reference = { projectId, tracker, scope, key };
  expect(
    normalizeIssueDetailInput({ ...reference, url: "https://forge.test/acme/app/issues/7" }),
  ).toEqual({ ...reference, host: "forge.test" });
  expect(
    normalizeIssueDetailInput({ ...reference, url: "https://forge.test:8443/acme/app/issues/7" }),
  ).toEqual({ ...reference, host: "forge.test:8443" });
});

describe("mergeIssueListPage", () => {
  it("keeps rows from scopes the page did not continue and orders by update", () => {
    const held = [
      entry({ key: "1", updatedAt: "2026-10-03T00:00:00.000Z" }),
      entry({ key: "9", scope: "acme/other", updatedAt: "2026-10-02T00:00:00.000Z" }),
    ];
    const page = [entry({ key: "2", updatedAt: "2026-10-04T00:00:00.000Z" })];
    expect(mergeIssueListPage(held, page).map((row) => row.key)).toEqual(["2", "1", "9"]);
  });

  it("replaces a repeated row with the page's newer words", () => {
    const held = [entry({ key: "1", title: "Old title" })];
    const page = [
      entry({ key: "1", title: "New title", state: { category: "closed", name: "closed" } }),
    ];
    const merged = mergeIssueListPage(held, page);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.title).toBe("New title");
    expect(merged[0]?.state.category).toBe("closed");
  });

  it("keys rows case-insensitively by host and scope, exactly by key, and apart across Linear workspaces", () => {
    expect(issueEntryKey(entry({ key: "1", host: "GitHub.com", scope: "Acme/App" }))).toBe(
      issueEntryKey(entry({ key: "1" })),
    );
    expect(issueEntryKey(entry({ key: "ENG-1" }))).not.toBe(issueEntryKey(entry({ key: "eng-1" })));
    const linear = IssueTrackerKind.make("linear");
    expect(
      issueEntryKey(
        entry({
          tracker: linear,
          host: "linear.app",
          scope: "ENG",
          key: "ENG-1",
          url: "https://linear.app/acme/issue/ENG-1/slug",
        }),
      ),
    ).not.toBe(
      issueEntryKey(
        entry({
          tracker: linear,
          host: "linear.app",
          scope: "ENG",
          key: "ENG-1",
          url: "https://linear.app/globex/issue/ENG-1/slug",
        }),
      ),
    );
  });
});

const comment = (id: string): IssueComment => ({
  id,
  author: null,
  body: id,
  createdAt: "2026-10-01T00:00:00.000Z",
  url: null,
});

describe("createIssueCommentPager", () => {
  it("drops older pages once a refresh lands, including one still loading, and pauses paging until it ends", async () => {
    // The refreshed detail hands back the same cursor, so only the refresh itself can tell pages apart.
    const detail = Atom.make(
      AsyncResult.success({ comments: [comment("newest")], commentsCursor: "first-page" }),
    );
    const pager = createIssueCommentPager(detail);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(pager.view);
    const ids = () => registry.get(pager.view).comments.map(({ id }) => id);
    const cursors: string[] = [];
    const page = AsyncResult.success<IssueCommentsPage>({
      comments: [comment("older"), comment("newest")],
      nextCursor: "second-page",
    });
    const read = async (cursor: string) => {
      cursors.push(cursor);
      return page;
    };
    try {
      await pager.loadOlder(registry, read);
      expect(ids()).toEqual(["older", "newest"]);

      const pending = Promise.withResolvers<typeof page>();
      const inFlight = pager.loadOlder(registry, () => pending.promise);
      const refreshed = Promise.withResolvers<void>();
      const refresh = pager.refresh(registry, async () => {
        await refreshed.promise;
        registry.set(
          detail,
          AsyncResult.success({ comments: [comment("newest")], commentsCursor: "first-page" }),
        );
      });
      pending.resolve(page);
      await inFlight;

      await pager.loadOlder(registry, read);
      expect(registry.get(pager.view).canLoadOlder).toBe(false);
      refreshed.resolve();
      await refresh;
      expect(ids()).toEqual(["newest"]);
      await pager.loadOlder(registry, read);
      expect(cursors).toEqual(["first-page", "first-page"]);
      expect(ids()).toEqual(["older", "newest"]);
    } finally {
      unmount();
      registry.dispose();
    }
  });
});

const QUERY_ENVIRONMENT = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("issues-environment"),
  label: "Issues environment",
  httpBaseUrl: "https://issues.example.test",
  wsBaseUrl: "wss://issues.example.test",
});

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

const makeIssueListHarness = Effect.fn("TestIssueList.makeHarness")(function* (options: {
  readonly rpc: (input: IssueListInput) => Effect.Effect<IssueListResult, never>;
  readonly queryStore: NonNullable<typeof EnvironmentQueryStore.Service>;
  readonly initialState?: SupervisorConnectionState;
}) {
  const supervisorState = yield* SubscriptionRef.make(
    options.initialState ?? queryConnectionState(),
  );
  const session = {
    client: { [WS_METHODS.issuesList]: options.rpc },
  } as unknown as RpcSession.RpcSession;
  const supervisorSession = yield* SubscriptionRef.make(Option.some(session));
  const streamGeneration = yield* SubscriptionRef.make(0);
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: QUERY_ENVIRONMENT,
    state: supervisorState,
    session: supervisorSession,
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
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
    run,
    followStream,
    stateChanges: () => SubscriptionRef.changes(supervisorState),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      Layer.succeed(EnvironmentQueryStore, options.queryStore),
    ),
  );
  return { issues: createIssueEnvironmentAtoms(runtime), runtime, supervisorState };
});

const mountWithFinalizer = <A>(atom: Atom.Atom<A>) =>
  Effect.gen(function* () {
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

const readIssueList = <E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<IssueListResult, E>>,
) =>
  AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
    Effect.tap(() => Effect.yieldNow),
  );

describe("persisted issue list", () => {
  const cached: IssueListResult = {
    viewers: { "github.com": "julius" },
    trackers: [],
    entries: [entry({ key: "1", title: "Cached issue" })],
    errors: [],
    nextCursors: {},
  };
  const fresh: IssueListResult = {
    ...cached,
    entries: [entry({ key: "2", title: "Fresh issue" })],
  };
  const input: IssueListInput = { state: "all" };
  const environmentId = QUERY_ENVIRONMENT.environmentId;
  const expectedKey = queryPersistenceKey("environment-data:issues:list", input);

  it.effect(
    "emits a persisted list before the RPC answers and writes back the refreshed list",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const reply = yield* Deferred.make<IssueListResult>();
        const saved = yield* Queue.unbounded<{ readonly key: string; readonly payload: string }>();
        const harness = yield* makeIssueListHarness({
          queryStore: {
            load: (id, key) =>
              id === environmentId && key === expectedKey
                ? Effect.succeedSome(JSON.stringify(cached))
                : Effect.succeedNone,
            save: (_id, key, payload) => Queue.offer(saved, { key, payload }).pipe(Effect.asVoid),
          },
          rpc: () =>
            Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(reply))),
        });
        const atom = harness.issues.list({ environmentId, input });
        const registry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const connection = environmentConnectionAtom(harness.runtime, environmentId);
        const ready = yield* Queue.unbounded<void>();
        const stopConnection = registry.subscribe(connection, (result) => {
          if (AsyncResult.getOrElse(result, () => null) !== null) {
            Queue.offerUnsafe(ready, undefined);
          }
        });
        yield* Effect.addFinalizer(() => Effect.sync(stopConnection));
        const unmountConnection = registry.mount(connection);
        yield* Effect.addFinalizer(() => Effect.sync(unmountConnection));
        yield* Queue.take(ready);

        const answers = yield* Queue.unbounded<IssueListResult>();
        const unsubscribe = registry.subscribe(atom, (result) => {
          if (AsyncResult.isSuccess(result) && !result.waiting) {
            Queue.offerUnsafe(answers, result.value);
          }
        });
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        const unmount = registry.mount(atom);
        yield* Effect.addFinalizer(() => Effect.sync(unmount));

        yield* Deferred.await(started);
        const provisional = registry.get(atom);
        expect(provisional).toMatchObject({ _tag: "Success", waiting: true });
        expect(AsyncResult.getOrElse(provisional, () => null)).toEqual(cached);

        yield* Deferred.succeed(reply, fresh);
        expect(yield* Queue.take(answers)).toEqual(fresh);
        const written = yield* Queue.take(saved);
        expect(written.key).toBe(expectedKey);
        expect(JSON.parse(written.payload)).toEqual(fresh);
      }),
  );

  it.effect("keeps the persisted list visible while offline", () =>
    Effect.gen(function* () {
      let rpcCalls = 0;
      const harness = yield* makeIssueListHarness({
        initialState: queryConnectionState({ phase: "offline", network: "offline" }),
        queryStore: {
          load: () => Effect.succeedSome(JSON.stringify(cached)),
          save: () => Effect.void,
        },
        rpc: () => {
          rpcCalls++;
          return Effect.succeed(fresh);
        },
      });
      const atom = harness.issues.list({ environmentId, input });
      const registry = yield* mountWithFinalizer(atom);
      expect(yield* readIssueList(registry, atom)).toEqual(cached);
      expect(rpcCalls).toBe(0);
    }),
  );
});

describe("createMergedIssueListAtoms", () => {
  const answer: IssueListResult = {
    viewers: {},
    trackers: [],
    entries: [],
    errors: [],
    nextCursors: {},
  };

  it("refreshes the open listings of the environment written to", () => {
    const reads = new Map<string, number>();
    const lists = new Map<string, Atom.Atom<AsyncResult.AsyncResult<IssueListResult>>>();
    const list = (target: IssueListTarget) => {
      const key = `${target.environmentId}:${target.input.query}`;
      const existing = lists.get(key);
      if (existing !== undefined) return existing;
      const atom = Atom.make(() => {
        reads.set(key, (reads.get(key) ?? 0) + 1);
        return AsyncResult.success(answer);
      });
      lists.set(key, atom);
      return atom;
    };
    const listings = createMergedIssueListAtoms({
      list,
      refreshList: (registry, target) => registry.refresh(list(target)),
    });
    const registry = AtomRegistry.make();
    const written = EnvironmentId.make("written");
    const other = EnvironmentId.make("other");
    try {
      const listing = listings.atom([
        { environmentId: written, input: { state: "open", query: "bug" } },
        { environmentId: other, input: { state: "open", query: "bug" } },
      ]);
      registry.mount(listing);

      listings.refreshEnvironment(registry, written);
      registry.get(listing);
      expect(Object.fromEntries(reads)).toEqual({ "written:bug": 2, "other:bug": 1 });
    } finally {
      registry.dispose();
    }
  });
});
