import {
  AuthSessionId,
  EnvironmentId,
  MessageId,
  ProjectId,
  ThreadId,
  type AuthSessionState,
  type PersonalPromptResult,
  type PersonalPromptWrite,
  type OrchestrationSearchThreadsResult,
  type OrchestrationV2SearchThreadsInput,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { createPersonalPromptBrowser } from "./personalPrompts.ts";
import { EMPTY_SHELL_STATE } from "./shell.ts";
import { searchThreadList } from "./threadList.ts";

import {
  createThreadSearchResultsAtomFamily,
  filterSearchableThreads,
  groupProjectIdsByEnvironment,
  makeThreadSearchKey,
  nextShownOrder,
  threadSearchMatchKey,
  threadSearchSubject,
  threadTitleMatchesQuery,
} from "./threadSearch.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

function promptBrowser(
  search: (id: EnvironmentId, offset: number) => PersonalPromptResult,
  save: (input: PersonalPromptWrite) => PersonalPromptResult,
  preview = (): PersonalPromptResult => ({ ...emptyPrompts, body: "before" }),
) {
  const registry = AtomRegistry.make();
  const sessionId = AuthSessionId.make("session");
  const session = (id: AuthSessionId) =>
    AsyncResult.success<AuthSessionState>({
      authenticated: true,
      sessionId: id,
      scopes: ["orchestration:read", "orchestration:operate"],
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "session",
      },
    });
  const sessionStateAtom = Atom.family((_id: EnvironmentId) => Atom.make(session(sessionId)));
  const presentation = {
    entry: { enabled: true, target: { label: "test" } },
    connection: { phase: "connected" },
    serverConfig: { environment: { capabilities: { personalPrompts: true } } },
  } as unknown as EnvironmentPresentation;
  const presentationsAtom = Atom.make(
    new Map([
      [envA, presentation],
      [envB, presentation],
    ]),
  );
  const writable = Atom.family((_id: EnvironmentId | null) => Atom.make(true));
  const readable = Atom.family((_id: EnvironmentId | null) => Atom.make(true));
  const shell = Atom.family((_id: EnvironmentId) => Atom.make(EMPTY_SHELL_STATE));
  const browser = createPersonalPromptBrowser({
    registry,
    sessionId,
    environmentId: envA,
    projectId: ProjectId.make("project"),
    draft: "",
    enabled: () => true,
    subscribeSettings: () => () => undefined,
    presentations: { presentationsAtom },
    sessions: { sessionStateAtom },
    shell,
    commands: {
      readPersonalPrompts: {
        requiredScopes: () => [],
        permissionAtom: readable,
        label: "read",
        run: (_registry, { environmentId, input }) =>
          Effect.succeed(
            input.request.type === "search"
              ? search(environmentId, input.request.offset)
              : preview(),
          ),
      },
      writePersonalPrompt: {
        requiredScopes: () => [],
        permissionAtom: writable,
        label: "write",
        run: (_registry, { input }) => Effect.succeed(save(input)),
      },
    },
  });
  const unsubscribe = browser.subscribe(() => undefined);
  return {
    ...browser,
    disconnectB: () =>
      registry.set(
        presentationsAtom,
        new Map([
          [envA, presentation],
          [envB, { ...presentation, connection: { phase: "offline", error: null, traceId: null } }],
        ]),
      ),
    refresh: (id: EnvironmentId) =>
      registry.update(shell(id), (state) => ({ ...state, generation: state.generation + 1 })),
    revokeWrite: (id: EnvironmentId) => registry.set(writable(id), false),
    revokeRead: (id: EnvironmentId) => registry.set(readable(id), false),
    changeSession: (id: EnvironmentId) =>
      registry.set(sessionStateAtom(id), session(AuthSessionId.make("replacement"))),
    [Symbol.dispose]() {
      unsubscribe();
      registry.dispose();
    },
  };
}

const emptyPrompts: PersonalPromptResult = {
  rows: [],
  more: false,
  body: null,
  unavailable: false,
};
const promptRow = {
  projectId: ProjectId.make("project"),
  project: "Project",
  messageId: MessageId.make("sent"),
  digest: "digest",
  revision: "v1",
  time: "2026-12-31T00:00:00Z",
  snippet: "before",
  name: "first",
  favorite: true,
  omitted: false,
};

it("keeps a local favorite edit for a revision retry but clears it on lost access", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const conflict = { name: "latest", body: "remote", revision: "v2" };
    const mine = { name: "mine", body: "local" };
    using browser = promptBrowser(
      () => ({ ...emptyPrompts, rows: [promptRow] }),
      ({ revision }) =>
        revision === "v1" ? { ...emptyPrompts, conflict } : { ...emptyPrompts, unavailable: true },
    );
    browser.search("first", "favorites");
    await vi.runAllTimersAsync();
    browser.edit(mine);
    await browser.apply({ type: "edit", ...mine }, () => true);
    expect(browser.snapshot()).toMatchObject({ editing: mine, conflict, busy: false });
    expect(browser.snapshot().rows[0]?.revision).toBe("v2");
    browser.reloadFavorite();
    expect(browser.snapshot()).toMatchObject({
      editing: { name: "latest", body: "remote" },
      conflict: null,
    });
    browser.edit(mine);
    await browser.apply({ type: "edit", ...mine }, () => true);
    expect(browser.snapshot()).toMatchObject({
      status: "failed",
      rows: [],
      editing: null,
      body: null,
      conflict: null,
    });
    browser.retry();
    expect(browser.snapshot()).toMatchObject({ query: "first", scope: "favorites" });
  } finally {
    vi.useRealTimers();
  }
});

it("rechecks the source before showing a conflict that arrived after a removal", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let removed = false;
    using browser = promptBrowser(
      () => ({ ...emptyPrompts, rows: [promptRow] }),
      () => ({ ...emptyPrompts, conflict: { name: "latest", body: "remote", revision: "v2" } }),
      () => ({ ...emptyPrompts, body: removed ? null : "before", unavailable: removed }),
    );
    browser.search("", "favorites");
    await vi.runAllTimersAsync();
    const mine = { name: "mine", body: "local" };
    browser.edit(mine);
    const saving = browser.apply({ type: "edit", ...mine }, () => true);
    removed = true;
    browser.refresh(envA);
    await saving;
    expect(browser.snapshot()).toMatchObject({
      rows: [],
      editing: null,
      body: null,
      conflict: null,
    });
  } finally {
    vi.useRealTimers();
  }
});

it("keeps a favorite edit across unrelated changes until its source becomes unavailable", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let unavailable = false;
    const conflict = { name: "latest", body: "remote", revision: "v2" };
    let changed = false;
    using browser = promptBrowser(
      (id) => ({
        ...emptyPrompts,
        rows: [id === envA ? promptRow : { ...promptRow, digest: "other", time: "2027" }],
      }),
      () => emptyPrompts,
      () =>
        changed && !unavailable
          ? { ...emptyPrompts, conflict }
          : { ...emptyPrompts, body: unavailable ? null : "before", unavailable },
    );
    browser.search("", "favorites");
    await vi.advanceTimersByTimeAsync(0);
    await browser.preview(1);
    const mine = { name: "mine", body: "unsaved" };
    browser.edit(mine);
    changed = true;
    browser.disconnectB();
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.snapshot()).toMatchObject({
      status: "partial",
      rows: [{ target: { environmentId: envA } }],
      selected: 0,
      editing: mine,
      conflict,
      body: "remote",
    });
    browser.refresh(envA);
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.snapshot().editing).toEqual(mine);
    unavailable = true;
    browser.refresh(envA);
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.snapshot()).toMatchObject({
      status: "failed",
      rows: [],
      editing: null,
      body: null,
      scope: "favorites",
    });
  } finally {
    vi.useRealTimers();
  }
});

it.each(["revokeWrite", "revokeRead", "changeSession"] as const)(
  "clears a remote edit immediately on %s at the source",
  async (change) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      using browser = promptBrowser(
        (id) => (id === envB ? { ...emptyPrompts, rows: [promptRow] } : emptyPrompts),
        () => emptyPrompts,
      );
      browser.search("", "favorites");
      await vi.advanceTimersByTimeAsync(0);
      browser.edit({ name: "mine", body: "unsaved" });
      browser.refresh(envB);
      browser[change](envB);
      expect(browser.snapshot()).toMatchObject({ rows: [], editing: null, body: null });
      await vi.advanceTimersByTimeAsync(0);
      expect(browser.snapshot().editing).toBeNull();
      if (change !== "revokeWrite")
        expect(browser.snapshot()).toMatchObject({ rows: [], body: null });
      if (change === "changeSession") expect(browser.snapshot().status).toBe("expired");
    } finally {
      vi.useRealTimers();
    }
  },
);

it("keeps personal prompt results partial through pagination until all sources answer", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    let offline = true;
    using browser = promptBrowser(
      (id, offset) =>
        id === envB
          ? { ...emptyPrompts, unavailable: offline }
          : {
              ...emptyPrompts,
              rows: [{ ...promptRow, digest: String(offset) }],
              more: offset === 0,
            },
      () => emptyPrompts,
    );
    browser.search("", "all");
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.snapshot()).toMatchObject({ status: "partial", more: true });
    browser.more();
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.snapshot()).toMatchObject({ status: "partial", more: false });
    expect(browser.snapshot().rows).toHaveLength(2);
    offline = false;
    browser.retry();
    await vi.advanceTimersByTimeAsync(0);
    expect(browser.snapshot().status).toBe("ready");
  } finally {
    vi.useRealTimers();
  }
});

it("sends each environment only its selected project IDs", () => {
  const envC = EnvironmentId.make("env-c");
  const inputs: Array<readonly [EnvironmentId, OrchestrationV2SearchThreadsInput]> = [];
  const search = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (environmentId, input) => {
      inputs.push([environmentId, input]);
      return Atom.make(AsyncResult.success({ matches: [] }));
    },
    labelPrefix: "test:thread-search",
  });
  const registry = AtomRegistry.make();
  const projectIdsByEnvironment = {
    [envA]: [ProjectId.make("a-one"), ProjectId.make("a-two")],
    [envB]: [ProjectId.make("b-one")],
  };
  const key = makeThreadSearchKey([envC, envB, envA], "needle", { projectIdsByEnvironment });

  registry.get(search.results(key));
  expect(inputs).toEqual([
    [envA, { query: "needle", projectIds: projectIdsByEnvironment[envA] }],
    [envB, { query: "needle", projectIds: projectIdsByEnvironment[envB] }],
  ]);
  registry.dispose();
});

it("creates keys without array methods unavailable in Hermes", () => {
  const descriptor = Object.getOwnPropertyDescriptor(Array.prototype, "toSorted");
  Reflect.deleteProperty(Array.prototype, "toSorted");

  try {
    expect(makeThreadSearchKey([envB, envA], "needle")).toBe('[["env-a","env-b"],"needle"]');
  } finally {
    if (descriptor !== undefined) {
      Reflect.defineProperty(Array.prototype, "toSorted", descriptor);
    }
  }
});

it("encodes scoped thread keys without delimiter collisions", () => {
  const first = threadSearchMatchKey({
    environmentId: EnvironmentId.make("env\u0000thread"),
    threadId: ThreadId.make("id"),
  });
  const second = threadSearchMatchKey({
    environmentId: EnvironmentId.make("env"),
    threadId: ThreadId.make("thread\u0000id"),
  });

  expect(first).not.toBe(second);
});

it("ignores invalid search keys", () => {
  let searchCount = 0;
  const searchAtom = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: () => {
      searchCount += 1;
      return Atom.make(AsyncResult.success({ matches: [] }));
    },
    labelPrefix: "test:thread-search",
  }).results;
  const registry = AtomRegistry.make();

  try {
    const state = registry.get(searchAtom(makeThreadSearchKey([envA], "a".repeat(201))));
    const malformedState = registry.get(searchAtom("not json{{"));

    expect(state).toEqual({ matches: [], isLoading: false, failed: false, rows: [] });
    expect(malformedState).toEqual({ matches: [], isLoading: false, failed: false, rows: [] });
    expect(searchCount).toBe(0);
  } finally {
    registry.dispose();
  }
});

it("matches thread titles regardless of accents and case, like the server search", () => {
  expect(threadTitleMatchesQuery("Résumé draft", "resume")).toBe(true);
  expect(threadTitleMatchesQuery("Resume draft", " RÉSUMÉ ")).toBe(true);
  expect(threadTitleMatchesQuery("Cafe\u0301 menu", "café")).toBe(true);
  expect(threadTitleMatchesQuery("Anything", "")).toBe(true);
  expect(threadTitleMatchesQuery("Résumé draft", "invoice")).toBe(false);
  expect(threadTitleMatchesQuery("Fix mobile sidebar scroll", "fix scroll")).toBe(true);
  expect(threadTitleMatchesQuery("Fix mobile sidebar scroll", "sidebar  fix")).toBe(true);
  expect(threadTitleMatchesQuery("Fix mobile sidebar scroll", '"mobile  sidebar"')).toBe(true);
  expect(threadTitleMatchesQuery("Fix mobile sidebar scroll", '"fix scroll"')).toBe(false);
  expect(threadTitleMatchesQuery("Fix mobile sidebar scroll", "fix invoice")).toBe(false);
  expect(threadTitleMatchesQuery("Julius\u2019s PR", "julius's")).toBe(true);

  const toLocaleLowerCase = String.prototype.toLocaleLowerCase;
  String.prototype.toLocaleLowerCase = function () {
    return toLocaleLowerCase.call(this, "tr");
  };
  try {
    expect(threadTitleMatchesQuery("İstanbul trip", "istanbul")).toBe(true);
  } finally {
    String.prototype.toLocaleLowerCase = toLocaleLowerCase;
  }
});

it("merges successful environments, and reports a failure only when none answered", () => {
  const result: OrchestrationSearchThreadsResult = {
    matches: [
      {
        threadId: ThreadId.make("thread-a"),
        projectId: ProjectId.make("project-a"),
        source: "user",
        snippet: "needle",
        messageCreatedAt: "2026-07-30T00:00:00.000Z",
      },
    ],
  };
  const searchAtom = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (environmentId) =>
      environmentId === envA
        ? Atom.make(AsyncResult.success(result))
        : Atom.make(
            AsyncResult.failure<OrchestrationSearchThreadsResult, Error>(
              Cause.fail(new Error("unsupported rpc")),
            ),
          ),
    labelPrefix: "test:thread-search",
  }).results;
  const registry = AtomRegistry.make();

  const state = registry.get(searchAtom(makeThreadSearchKey([envB, envA], "needle")));
  expect(state).toEqual({
    matches: [{ ...result.matches[0], environmentId: envA }],
    isLoading: false,
    failed: false,
    rows: [],
  });
  expect(threadSearchMatchKey(state.matches[0]!)).toBe('["env-a","thread-a"]');
  // With no environment answering, an empty result must not read as "no matches".
  expect(registry.get(searchAtom(makeThreadSearchKey([envB], "needle")))).toEqual({
    matches: [],
    isLoading: false,
    failed: true,
    rows: [],
  });

  registry.dispose();
});

it("asks environments that omit older settled threads for their rows, with the caller's scope", () => {
  const inputs: Array<readonly [EnvironmentId, OrchestrationV2SearchThreadsInput]> = [];
  const row = { id: ThreadId.make("thread-old") } as OrchestrationV2ThreadShell;
  const search = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (environmentId, input) => {
      inputs.push([environmentId, input]);
      return Atom.make(AsyncResult.success({ matches: [], snapshotSequence: 9, threads: [row] }));
    },
    olderSettledBefore: (environmentId) =>
      Atom.make(environmentId === envA ? "2026-10-01T00:00:00.000Z" : null),
    labelPrefix: "test:thread-search",
  });
  const registry = AtomRegistry.make();
  const projectA = ProjectId.make("project-a");
  const projectB = ProjectId.make("project-b");
  const scope = {
    projectIdsByEnvironment: { [envA]: [projectA], [envB]: [projectB] },
    environmentLabels: { [envA]: "Laptop" },
  };

  // Too short to match messages: only the environment with older rows is asked, for titles.
  const key = makeThreadSearchKey([envA, envB], "ui", scope);
  expect(registry.get(search.results(key)).rows).toEqual([
    { environmentId: envA, read: { snapshotSequence: 9, threads: [row] } },
  ]);
  expect(registry.get(search.rows(key, envA))).toEqual([{ snapshotSequence: 9, threads: [row] }]);
  expect(inputs).toEqual([
    [
      envA,
      {
        query: "ui",
        olderSettledBefore: "2026-10-01T00:00:00.000Z",
        projectIds: [projectA],
        environmentLabel: "Laptop",
        titlesOnly: true,
      },
    ],
  ]);
  inputs.length = 0;
  registry.get(search.results(makeThreadSearchKey([envB], "needle")));
  expect(inputs).toEqual([[envB, { query: "needle" }]]);
  inputs.length = 0;
  // Message hits stay in the caller's projects without an older settled cut too.
  registry.get(search.results(makeThreadSearchKey([envB], "needle", scope)));
  expect(inputs).toEqual([[envB, { query: "needle", projectIds: [projectB] }]]);

  registry.dispose();
});

describe("searchThreadList", () => {
  const searchThread = (id: string, title: string, latestUserMessageAt: string) => ({
    environmentId: envA,
    id: ThreadId.make(id),
    title,
    branch: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: latestUserMessageAt,
    latestUserMessageAt,
    opens: null,
  });
  const threads = [
    searchThread("thread-1", "Fix workspace search", "2026-10-20T00:00:00.000Z"),
    searchThread("thread-2", "Review providers", "2026-10-22T00:00:00.000Z"),
    searchThread("thread-3", "WORKTREE cleanup", "2026-09-01T00:00:00.000Z"),
    searchThread("thread-4", "Homework notes", "2026-10-22T00:00:00.000Z"),
  ];
  const now = Date.parse("2026-10-23T00:00:00.000Z");
  const contentKeys = (...ids: ReadonlyArray<string>) =>
    new Set(
      ids.map((id) => threadSearchMatchKey({ environmentId: envA, threadId: ThreadId.make(id) })),
    );

  it("ranks word matches by recent use, then lists message matches once", () => {
    expect(searchThreadList(threads, "work", contentKeys("thread-1", "thread-2"), now)).toEqual({
      titleMatches: [threads[0], threads[2], threads[3]],
      contentMatches: [threads[1]],
    });
  });

  it("matches project titles and environment labels when provided", () => {
    const multiEnvThreads = [
      searchThread("thread-local", "Fix auth", "2026-10-20T00:00:00.000Z"),
      {
        ...searchThread("thread-remote", "Fix auth", "2026-10-20T00:00:00.000Z"),
        environmentId: envB,
      },
    ];
    const result = searchThreadList(multiEnvThreads, "beebox auth", new Set(), now, {
      projectTitleOf: () => "t3code",
      environmentLabelOf: (thread) => (thread.environmentId === envB ? "BeeBox" : "MacBook"),
    });
    expect(result.titleMatches.map((thread) => thread.id)).toEqual(["thread-remote"]);
  });

  it("keeps message matches visible when titleLimit trims overflow title matches", () => {
    const result = searchThreadList(threads, "work", contentKeys("thread-4", "thread-2"), now, {
      titleLimit: 1,
    });
    expect(result.titleMatches.map((thread) => thread.id)).toEqual(["thread-1"]);
    expect(result.contentMatches.map((thread) => thread.id)).toEqual(["thread-4", "thread-2"]);
  });
});

it("filters out subagents, remote delegates, side chats, workflow steps, archived, and departed threads", () => {
  const listedLineage = {
    rootThreadId: ThreadId.make("root"),
    parentThreadId: null,
    relationshipToParent: null,
  } as const;
  const rows = [
    { id: "ok", archivedAt: null, lineage: listedLineage },
    { id: "archived", archivedAt: "2026-10-01T00:00:00.000Z", lineage: listedLineage },
    {
      id: "subagent",
      archivedAt: null,
      lineage: {
        rootThreadId: ThreadId.make("root"),
        parentThreadId: ThreadId.make("root"),
        relationshipToParent: "subagent" as const,
      },
    },
    {
      id: "side-chat",
      archivedAt: null,
      lineage: {
        rootThreadId: ThreadId.make("root"),
        parentThreadId: ThreadId.make("root"),
        relationshipToParent: "fork" as const,
        sideChat: true,
      },
    },
    {
      id: "workflow",
      archivedAt: null,
      lineage: { ...listedLineage, workflowStep: true },
    },
    {
      id: "remote-delegate",
      archivedAt: null,
      lineage: listedLineage,
      delegatedFrom: {
        environmentId: envB,
        threadId: ThreadId.make("parent"),
        title: "Parent",
      },
    },
    { id: "stale-copy", archivedAt: null, lineage: listedLineage },
    {
      id: "moved-here",
      archivedAt: null,
      lineage: listedLineage,
      movedFrom: { environmentId: envA, threadId: ThreadId.make("stale-copy") },
    },
    {
      id: "departed",
      archivedAt: null,
      lineage: listedLineage,
      handoff: {
        handoffId: "h-1",
        state: "departed" as const,
        environmentId: envB,
        label: "Other",
        threadId: ThreadId.make("continued"),
      },
    },
  ];
  const threads = rows.map((row) => ({
    ...row,
    id: ThreadId.make(row.id),
    environmentId: row.id === "moved-here" ? envB : envA,
  }));
  expect(filterSearchableThreads(threads).map((thread) => thread.id)).toEqual(["ok", "moved-here"]);
});

it("skips environments outside projectIdsByEnvironment", () => {
  const envC = EnvironmentId.make("env-c");
  const projA = ProjectId.make("proj-a");
  const projB = ProjectId.make("proj-b");
  const inputs: Array<readonly [EnvironmentId, OrchestrationV2SearchThreadsInput]> = [];
  const search = createThreadSearchResultsAtomFamily<Error>({
    getSearchAtom: (environmentId, input) => {
      inputs.push([environmentId, input]);
      return Atom.make(AsyncResult.success({ matches: [] }));
    },
    labelPrefix: "test:thread-search-scoped",
  });
  const registry = AtomRegistry.make();

  try {
    const projectIdsByEnvironment = groupProjectIdsByEnvironment([
      { environmentId: envA, projectId: projA },
      { environmentId: envA, projectId: projB },
    ]);
    registry.get(
      search.results(
        makeThreadSearchKey([envA, envB, envC], "compaction", {
          projectIdsByEnvironment,
        }),
      ),
    );
    expect(inputs).toEqual([[envA, { query: "compaction", projectIds: [projA, projB] }]]);
  } finally {
    registry.dispose();
  }
});

it("reranks freely while nextShownOrder is unlocked, then locks on settlement", () => {
  const fast = Array.from({ length: 12 }, (_, index) => `a${index}`);
  const first = nextShownOrder(null, "rust", fast, 10, { locked: false });
  expect(first.keys.slice(0, first.shown)).toEqual(fast.slice(0, 10));

  // While unlocked, slower environments can take top slots instead of being pushed past the limit.
  const slow = ["b0", "b1", "b2", "b3"];
  const unlocked = nextShownOrder(first, "rust", [...slow, ...fast], 10, { locked: false });
  expect(unlocked.keys.slice(0, unlocked.shown)).toEqual([...slow, ...fast.slice(0, 6)]);

  // Unchanged ranking reuses the previous object reference.
  expect(nextShownOrder(unlocked, "rust", [...slow, ...fast], 10, { locked: false })).toBe(
    unlocked,
  );

  // Once locked, shown rows hold their places.
  const locked = nextShownOrder(unlocked, "rust", ["c0", ...slow, ...fast], 10, { locked: true });
  expect(locked.keys.slice(0, 10)).toEqual(unlocked.keys.slice(0, 10));
  expect(locked.keys[10]).toBe("c0");
});

it("marks untouched automated threads and settled/pinned flags in subjects", () => {
  const base = {
    environmentId: envA,
    id: ThreadId.make("thread-flags"),
    title: "Automated run",
    branch: null,
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    latestUserMessageAt: "2026-10-01T00:05:00.000Z",
    latestUserAuthoredMessageAt: null,
    opens: null,
    projectId: ProjectId.make("proj-active"),
    settledOverride: "settled" as const,
    pinnedAt: "2026-10-02T00:00:00.000Z",
  };
  const subject = threadSearchSubject(base, "App", "Laptop");
  expect(subject.untouchedAutomated).toBe(true);
  expect(subject.settled).toBe(true);
  expect(subject.pinned).toBe(true);

  // An empty brand-new thread or a human-authored thread is not marked untouched automated.
  expect(
    threadSearchSubject({ ...base, latestUserMessageAt: null }, "App", "Laptop").untouchedAutomated,
  ).toBeUndefined();
  expect(
    threadSearchSubject(
      { ...base, latestUserAuthoredMessageAt: "2026-10-01T00:05:00.000Z" },
      "App",
      "Laptop",
    ).untouchedAutomated,
  ).toBeUndefined();
});
