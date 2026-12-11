import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  IsoDateTime,
  ProviderDriverKind,
  ProviderInstanceId,
  ProjectId,
  ThreadId,
  type IssueListEntry,
  type IssueListInput,
  type IssueListResult,
  type OrchestrationProjectShell,
  type ServerProvider,
  type ServerSettings as ServerSettingsType,
  type WorkItem,
} from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as ServerConfig from "../config.ts";
import * as IssueService from "../issue/IssueService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { ServerSettingsError } from "@t3tools/contracts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as WorkItemService from "../work-items/WorkItemService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { BotIssueTriageService, canonicalizeIssueUrl } from "./BotIssueTriageService.ts";
import * as TriageModule from "./BotIssueTriageService.ts";

const PROJECT_ID = ProjectId.make("project-app");
const BOT_THREAD_ID = ThreadId.make("thread-bot");
const INSTANCE_ID = ProviderInstanceId.make("codex");
const DRIVER = ProviderDriverKind.make("codex");
const T0 = Date.parse("2026-01-01T00:00:00.000Z");
const HOUR = 3_600_000;
const NOW_ISO = IsoDateTime.make("2026-01-01T00:00:00.000Z");

const projectShell = (workspaceRoot: string): OrchestrationProjectShell =>
  ({
    id: PROJECT_ID,
    title: "App",
    workspaceRoot,
    repositoryIdentity: null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  }) as unknown as OrchestrationProjectShell;

function makeProvider(): ServerProvider {
  return {
    instanceId: INSTANCE_ID,
    driver: DRIVER,
    displayName: "Codex",
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: NOW_ISO,
    models: [{ slug: "gpt-5.4", name: "gpt-5.4", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    supportedRuntimeModes: ["auto", "full-access", "approval-required"],
  };
}

function entry(overrides: {
  key: string;
  createdAt: string;
  updatedAt?: string;
  tracker?: string;
  url?: string;
  title?: string;
}): IssueListEntry {
  const tracker = overrides.tracker ?? "github";
  const url =
    overrides.url ??
    (tracker === "meituan"
      ? `https://mep.sankuai.com/app/ones/space/1/workItem/requirement/detail/${overrides.key}`
      : `https://github.com/acme/app/issues/${overrides.key}`);
  return {
    projectId: PROJECT_ID,
    projectTitle: "App",
    tracker,
    host: tracker === "meituan" ? "mep.sankuai.com" : "github.com",
    scope: tracker === "meituan" ? "1" : "acme/app",
    key: overrides.key,
    displayKey: tracker === "meituan" ? `W-${overrides.key}` : `#${overrides.key}`,
    title: overrides.title ?? `Issue ${overrides.key}`,
    url,
    author: null,
    state: { name: "open", boardCategory: "todo" },
    createdAt: overrides.createdAt,
    updatedAt: overrides.updatedAt ?? overrides.createdAt,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
  } as unknown as IssueListEntry;
}

function listResult(entries: ReadonlyArray<IssueListEntry>): IssueListResult {
  return {
    viewers: {},
    trackers: [],
    entries: [...entries],
    errors: [],
    nextCursors: {},
  };
}

const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

interface Harness {
  readonly layer: Layer.Layer<
    BotIssueTriageService | ServerSettings.ServerSettingsService,
    PlatformError.PlatformError | ServerSettingsError,
    FileSystem.FileSystem | Path.Path
  >;
  readonly settings: Partial<ServerSettingsType>;
  readonly listCalls: Array<IssueListInput>;
  readonly mutations: Array<Record<string, unknown>>;
  readonly launches: Array<Record<string, unknown>>;
  readonly links: Array<Record<string, unknown>>;
  readonly associations: Array<Record<string, unknown>>;
  readonly baseDir: string;
}

function makeHarness(input: {
  baseDir: string;
  settings: Partial<ServerSettingsType>;
  list: (call: IssueListInput, index: number) => IssueListResult;
  detailBody?: string;
  trackedItems?: ReadonlyArray<WorkItem>;
  nonGit?: boolean;
  textReply?: {
    problemSummary: string;
    suspectedFiles: ReadonlyArray<string>;
    missingInfo: string;
    clarificationPrompt: string;
  } | null;
  withTextGenerator?: boolean;
  launches?: Array<Record<string, unknown>>;
  mutations?: Array<Record<string, unknown>>;
  /** Holds issue detail reads so a test can change settings mid-sweep. */
  detailGate?: Deferred.Deferred<void>;
  detailEntered?: Deferred.Deferred<void>;
  /** Holds the thread launch so a test can race a second action against it. */
  launchGate?: Deferred.Deferred<void>;
  launchEntered?: Deferred.Deferred<void>;
}): Harness {
  const listCalls: Array<IssueListInput> = [];
  const mutations = input.mutations ?? [];
  const launches = input.launches ?? [];
  const links: Array<Record<string, unknown>> = [];
  const associations: Array<Record<string, unknown>> = [];
  const shell = projectShell(input.baseDir + "/app");

  const layer = TriageModule.layer.pipe(
    Layer.provide(ServerConfig.ServerConfig.layerTest(input.baseDir, input.baseDir)),
    Layer.provideMerge(
      ServerSettings.layerTest({
        ...input.settings,
        textGenerationModelSelection: {
          instanceId: INSTANCE_ID,
          model: "gpt-5.4",
        },
        ...(input.withTextGenerator
          ? {
              textGenerators: {
                [INSTANCE_ID]: {
                  kind: "openaiCompatible" as const,
                  baseUrl: "https://models.example/v1",
                  apiKey: "test-key",
                  enabled: true,
                },
              },
            }
          : {}),
      }),
    ),
    Layer.provide(
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunHostWork: Effect.succeed(true),
      }),
    ),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        listShells: () => Effect.succeed([shell]),
        getShell: () => Effect.succeedSome(shell),
      }),
    ),
    Layer.provide(
      Layer.mock(IssueService.IssueService)({
        list: (call) =>
          Effect.sync(() => {
            const result = input.list(call, listCalls.length);
            listCalls.push(call);
            return result;
          }),
        detail: () =>
          Effect.gen(function* () {
            if (input.detailEntered !== undefined)
              yield* Deferred.succeed(input.detailEntered, undefined);
            if (input.detailGate !== undefined) yield* Deferred.await(input.detailGate);
            return { body: input.detailBody ?? "" } as never;
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(WorkItemService.WorkItemService)({
        listActiveFull: () => Effect.succeed(input.trackedItems ?? []),
        mutate: (mutation) =>
          Effect.sync(() => {
            mutations.push(mutation as unknown as Record<string, unknown>);
            return { item: { id: "work-item-created" } } as never;
          }),
        associateIssue: (association) =>
          Effect.sync(() => {
            associations.push(association as unknown as Record<string, unknown>);
            return { id: "work-item-associated" } as never;
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({
        isNonGitProject: () => Effect.succeed(input.nonGit ?? false),
        launch: (launch) =>
          Effect.gen(function* () {
            launches.push(launch as unknown as Record<string, unknown>);
            if (input.launchEntered !== undefined)
              yield* Deferred.succeed(input.launchEntered, undefined);
            if (input.launchGate !== undefined) yield* Deferred.await(input.launchGate);
            return { threadId: ThreadId.make("thread-launched") } as never;
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadIssueService.ThreadIssueService)({
        link: (link) =>
          Effect.sync(() => {
            links.push(link as unknown as Record<string, unknown>);
            return { alreadyLinked: false };
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        namedProjectsRoot: "/projects",
        scratchRoot: Effect.succeedNone,
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([makeProvider()]),
      }),
    ),
    Layer.provide(
      Layer.mock(TextGenerators.TextGenerators)({
        runner: () =>
          Effect.succeed(
            input.textReply === undefined || input.textReply === null
              ? undefined
              : ((() => Effect.succeed(input.textReply)) as never),
          ),
      }),
    ),
    Layer.provide(
      Layer.mock(GitVcsDriver.GitVcsDriver)({
        readCurrentBranch: () => Effect.succeed("main"),
      }),
    ),
    Layer.provide(NodeCrypto.layer),
  );

  return {
    layer,
    settings: input.settings,
    listCalls,
    mutations,
    launches,
    links,
    associations,
    baseDir: input.baseDir,
  };
}

const enabledSettings = {
  botEnabled: true,
  botThreadId: BOT_THREAD_ID,
  botAutoTriageNewIssues: true,
  botModelSelection: { instanceId: INSTANCE_ID, model: "gpt-5.4" },
  botGlobalSupervision: true,
} satisfies Partial<ServerSettingsType>;

describe("BotIssueTriageService", () => {
  it.effect("does nothing while the switch is off", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-off-" });
      const harness = makeHarness({
        baseDir,
        settings: { ...enabledSettings, botAutoTriageNewIssues: false },
        list: () => listResult([entry({ key: "1", createdAt: iso(T0) })]),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* triage.sweepNewIssues();
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(harness.layer));

      assert.equal(harness.listCalls.length, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("records a watermark when first enabled and never backfills the backlog", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-baseline-" });
      yield* TestClock.setTime(T0);
      const history = [
        entry({ key: "1", createdAt: iso(T0 - 5 * HOUR) }),
        entry({ key: "2", createdAt: iso(T0 - 4 * HOUR) }),
        entry({ key: "3", createdAt: iso(T0 - 3 * HOUR) }),
        entry({ key: "4", createdAt: iso(T0 - 2 * HOUR) }),
        entry({ key: "5", createdAt: iso(T0 - HOUR) }),
      ];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: () => listResult(history),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        // The baseline read is the only listing, and it proposes nothing.
        assert.equal(harness.listCalls.length, 1);
        assert.equal(harness.listCalls[0]!.limit, 100);
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
        yield* triage.sweepNewIssues();
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("proposes only new issues, one sort for ONES and GitHub, and skips tracked ones", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-sweep-" });
      yield* TestClock.setTime(T0);
      const history = [entry({ key: "1", createdAt: iso(T0 - 9 * HOUR) })];
      const fresh = [
        entry({ key: "10", tracker: "meituan", createdAt: iso(T0 + 2 * HOUR) }),
        entry({ key: "11", tracker: "github", createdAt: iso(T0 + HOUR) }),
        entry({
          key: "12",
          createdAt: iso(T0 + 3 * HOUR),
          url: "https://github.com/acme/app/issues/12/",
        }),
        entry({
          key: "13",
          createdAt: iso(T0 + 4 * HOUR),
          url: "https://github.com/acme/app/issues/13#issuecomment-1",
        }),
      ];
      const trackedItems = [
        {
          id: "work-item-1",
          delivery: {
            issue: { provider: "github", id: "13", url: fresh[3]!.url, repository: "acme/app" },
          },
        },
      ] as unknown as ReadonlyArray<WorkItem>;
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult(history) : listResult(fresh)),
        trackedItems,
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();

        const proposals = yield* triage.listPendingInboxItems(new Set());
        // Three per sweep, oldest first; the tracked issue (#13) and the duplicate are absent.
        assert.equal(proposals.length, 3);
        assert.deepEqual(
          proposals.map((proposal) => proposal.triage?.issueKey),
          ["11", "10", "12"],
        );
        for (const proposal of proposals) {
          assert.equal(proposal.kind, "triage_proposal");
          assert.isAtMost(proposal.triage!.problemSummary.length, 320);
          assert.isAtMost(proposal.triage!.missingInfo.length, 320);
          assert.isTrue(proposal.triage!.clarificationPrompt.length > 0);
        }

        const sweepCall = harness.listCalls.find((call) => call.limit === 30);
        assert.isDefined(sweepCall);
        assert.equal(sweepCall!.sort, "updated");
        assert.isTrue(harness.listCalls.every((call) => call.sort !== "created"));
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resets the watermark when switched off, so the gap never arrives later", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-reset-" });
      yield* TestClock.setTime(T0);
      const history = [entry({ key: "1", createdAt: iso(T0 - 9 * HOUR) })];
      const duringOff = entry({ key: "20", createdAt: iso(T0 + HOUR) });
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult(history) : listResult([duringOff])),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        const settingsService = yield* ServerSettings.ServerSettingsService;
        yield* triage.syncSettings(yield* settingsService.getSettings);

        // Off: the watermark is cleared while pending cards and ignores stay.
        yield* settingsService.updateSettings({ botAutoTriageNewIssues: false });
        yield* TestClock.adjust(2 * HOUR);
        yield* triage.syncSettings(yield* settingsService.getSettings);

        // On again at T0+2h: the issue created during the off period is older than the new
        // watermark, so neither the snapshot nor the sweep proposes it.
        yield* settingsService.updateSettings({ botAutoTriageNewIssues: true });
        yield* TestClock.adjust(HOUR);
        yield* triage.syncSettings(yield* settingsService.getSettings);
        yield* triage.sweepNewIssues();
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotIssueTriageService actions", () => {
  it.effect("clarifies without side effects and adds a zero-form Todo", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-actions-" });
      yield* TestClock.setTime(T0);
      const fresh = [
        entry({ key: "30", createdAt: iso(T0 + HOUR), title: "Login fails" }),
        entry({ key: "31", createdAt: iso(T0 + 2 * HOUR), title: "Checkout is slow" }),
      ];
      const mutations: Array<Record<string, unknown>> = [];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        detailBody: "Users cannot log in after the last release.",
        mutations,
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const proposals = yield* triage.listPendingInboxItems(new Set());
        assert.equal(proposals.length, 2);
        const login = proposals.find((proposal) => proposal.triage?.issueKey === "30");
        const checkout = proposals.find((proposal) => proposal.triage?.issueKey === "31");
        assert.isDefined(login);
        assert.isDefined(checkout);

        const clarify = yield* triage.actOnProposal(login!.id, "clarify");
        assert.isTrue(clarify.ok);
        assert.equal(clarify.threadId, BOT_THREAD_ID);
        assert.isTrue((clarify.clarificationPrompt ?? "").includes("Login fails"));
        assert.deepEqual(harness.mutations, []);
        assert.deepEqual(harness.launches, []);

        const todo = yield* triage.actOnProposal(checkout!.id, "add_todo");
        assert.isTrue(todo.ok);
        assert.equal(todo.workItemId, "work-item-created");
        assert.equal(harness.mutations.length, 1);
        const mutation = harness.mutations[0]!;
        assert.equal(mutation.type, "create");
        assert.isUndefined(mutation.delivery);
        assert.isTrue(
          String(mutation.description).includes("https://github.com/acme/app/issues/31"),
        );
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps an ignored issue ignored after a restart", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-ignore-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "70", createdAt: iso(T0 + HOUR), title: "Noisy alert" })];

      const first = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
      });
      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...first.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        const ignored = yield* triage.actOnProposal(proposal!.id, "ignore");
        assert.isTrue(ignored.ok);
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(first.layer));

      const stateFile = `${baseDir}/bot/triage-state.json`;
      const persisted = yield* fs.readFileString(stateFile);
      assert.include(persisted, "ignoredUrls");
      assert.include(persisted, "https://github.com/acme/app/issues/70");
      // Drop the seen set so only the persisted ignore can keep this issue out of the next sweep.
      const tampered = JSON.parse(persisted) as { seenUrls: Record<string, string> };
      tampered.seenUrls = {};
      yield* fs.writeFileString(stateFile, JSON.stringify(tampered));

      // A fresh process reads the stored ignore and never proposes that issue again.
      const second = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
      });
      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...second.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(2 * HOUR);
        yield* triage.sweepNewIssues();
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(second.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("starts a supervised lane without ever launching twice", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-lane-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "40", createdAt: iso(T0 + HOUR), title: "Crash on save" })];
      const mutations: Array<Record<string, unknown>> = [];
      const launches: Array<Record<string, unknown>> = [];
      const harness = makeHarness({
        baseDir,
        settings: { ...enabledSettings, botGlobalSupervision: false },
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        launches,
        mutations,
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        const settingsService = yield* ServerSettings.ServerSettingsService;
        yield* triage.syncSettings(yield* settingsService.getSettings);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);

        const started = yield* triage.actOnProposal(proposal!.id, "start_lane");
        assert.isTrue(started.ok);
        assert.equal(started.threadId, ThreadId.make("thread-launched"));
        assert.equal(started.workItemId, "work-item-associated");
        assert.equal(harness.launches.length, 1);
        assert.deepEqual(harness.mutations, []);
        const strategy = harness.launches[0]!.workspaceStrategy as {
          type: string;
          baseRef?: string;
        };
        assert.equal(strategy.type, "worktree");
        assert.equal(strategy.baseRef, "main");
        assert.equal(harness.links.length, 1);
        assert.equal(harness.associations.length, 1);
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);

        // The card is gone, so a second click cannot launch another thread.
        const again = yield* triage.actOnProposal(proposal!.id, "start_lane");
        assert.isFalse(again.ok);
        assert.equal(harness.launches.length, 1);

        const settings = yield* settingsService.getSettings;
        assert.isTrue(settings.botWatchedThreadIds.includes(ThreadId.make("thread-launched")));
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotIssueTriageService scout", () => {
  it.effect("falls back to a deterministic three-line summary without a text generator", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-fallback-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "50", createdAt: iso(T0 + HOUR), title: "Slow dashboard" })];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        detailBody: "",
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        assert.equal(proposal!.triage!.problemSummary, "Slow dashboard");
        assert.deepEqual(proposal!.triage!.suspectedFiles, []);
        assert.isTrue(proposal!.triage!.missingInfo.length > 0);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses structured generator output when a text generator is configured", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-generate-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "60", createdAt: iso(T0 + HOUR), title: "Broken upload" })];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        withTextGenerator: true,
        textReply: {
          problemSummary: "Uploads fail with a 500 after the storage change.",
          suspectedFiles: ["src/upload.ts"],
          missingInfo: "Which file sizes reproduce it?",
          clarificationPrompt: "Which upload sizes fail?",
        },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        assert.equal(
          proposal!.triage!.problemSummary,
          "Uploads fail with a 500 after the storage change.",
        );
        assert.deepEqual(proposal!.triage!.suspectedFiles, ["src/upload.ts"]);
        assert.equal(proposal!.triage!.clarificationPrompt, "Which upload sizes fail?");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotIssueTriageService boundaries", () => {
  it.effect("detects a newly assigned old issue only while the baseline is complete", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-assigned-" });
      yield* TestClock.setTime(T0);
      const assigned = entry({
        key: "80",
        createdAt: iso(T0 - 5 * HOUR),
        updatedAt: iso(T0 + 30 * 60 * 1000),
        title: "Reassigned to me",
      });
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult([assigned])),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const proposals = yield* triage.listPendingInboxItems(new Set());
        assert.deepEqual(
          proposals.map((proposal) => proposal.triage?.issueKey),
          ["80"],
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("never backfills a newly assigned issue when the baseline is incomplete", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-incomplete-" });
      yield* TestClock.setTime(T0);
      const assigned = entry({
        key: "81",
        createdAt: iso(T0 - 5 * HOUR),
        updatedAt: iso(T0 + 30 * 60 * 1000),
      });
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        // A next page on the last allowed page proves the snapshot is incomplete.
        list: (call) =>
          call.limit === 100
            ? { ...listResult([]), nextCursors: { github: "cursor-1" } }
            : listResult([assigned]),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("drops newly-assigned detection once the seen set overflows its cap", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-overflow-" });
      yield* TestClock.setTime(T0);
      const seenUrls: Record<string, string> = {};
      for (let index = 0; index < 500; index += 1) {
        seenUrls[`https://github.com/acme/app/issues/seen-${index}`] = iso(T0);
      }
      const stateFile = `${baseDir}/bot/triage-state.json`;
      yield* fs.makeDirectory(`${baseDir}/bot`, { recursive: true });
      yield* fs.writeFileString(
        stateFile,
        JSON.stringify({
          version: 1,
          watermarkIso: iso(T0),
          baselineComplete: true,
          seenUrls,
          ignoredUrls: {},
          pendingProposals: [],
        }),
      );

      const sweeps = [
        entry({ key: "82", createdAt: iso(T0 - 5 * HOUR), updatedAt: iso(T0 + HOUR) }),
        entry({ key: "83", createdAt: iso(T0 - 5 * HOUR), updatedAt: iso(T0 + 2 * HOUR) }),
      ];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult([sweeps.shift()!])),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        assert.deepEqual(
          (yield* triage.listPendingInboxItems(new Set())).map(
            (proposal) => proposal.triage?.issueKey,
          ),
          ["82"],
        );
        const persisted = JSON.parse(yield* fs.readFileString(stateFile)) as {
          baselineComplete: boolean;
        };
        assert.isFalse(persisted.baselineComplete);

        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        assert.deepEqual(
          (yield* triage.listPendingInboxItems(new Set())).map(
            (proposal) => proposal.triage?.issueKey,
          ),
          ["82"],
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("does not persist a proposal when the switch turns off mid-analysis", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-race-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "84", createdAt: iso(T0 + HOUR), title: "Racy issue" })];
      const detailGate = yield* Deferred.make<void>();
      const detailEntered = yield* Deferred.make<void>();
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult(fresh)),
        detailGate,
        detailEntered,
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        const settingsService = yield* ServerSettings.ServerSettingsService;
        yield* triage.syncSettings(yield* settingsService.getSettings);
        yield* TestClock.adjust(HOUR);

        const sweep = yield* triage.sweepNewIssues().pipe(Effect.forkChild);
        yield* Deferred.await(detailEntered);
        yield* settingsService.updateSettings({ botAutoTriageNewIssues: false });
        yield* triage.syncSettings(yield* settingsService.getSettings);
        yield* Deferred.succeed(detailGate, undefined);
        yield* Fiber.join(sweep);

        assert.deepEqual(yield* triage.listPendingInboxItems(new Set()), []);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("resets the watermark when the whole Bot is switched off", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-bot-off-" });
      yield* TestClock.setTime(T0);
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: () => listResult([]),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        const settingsService = yield* ServerSettings.ServerSettingsService;
        yield* triage.syncSettings(yield* settingsService.getSettings);
        yield* settingsService.updateSettings({ botEnabled: false });
        yield* TestClock.adjust(HOUR);
        yield* triage.syncSettings(yield* settingsService.getSettings);

        const persisted = JSON.parse(
          yield* fs.readFileString(`${baseDir}/bot/triage-state.json`),
        ) as { watermarkIso: string | null };
        assert.isNull(persisted.watermarkIso);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("links a non-GitHub tracker when starting a lane", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-linear-" });
      yield* TestClock.setTime(T0);
      const linear = {
        ...entry({ key: "ABC-1", createdAt: iso(T0 + HOUR), title: "Linear issue" }),
        tracker: "linear",
        host: "linear.app",
        scope: "acme",
        displayKey: "ABC-1",
        url: "https://linear.app/acme/issue/ABC-1/linear-issue",
      } as IssueListEntry;
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult([linear])),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        const started = yield* triage.actOnProposal(proposal!.id, "start_lane");
        assert.isTrue(started.ok);
        assert.equal(harness.links.length, 1);
        assert.deepEqual((harness.links[0]!.ref as { tracker: string }).tracker, "linear");
        assert.equal(harness.associations.length, 0);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("skips unsafe or oversized persisted proposals instead of failing the inbox", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-decode-" });
      yield* TestClock.setTime(T0);
      const proposal = (overrides: Record<string, unknown>) => ({
        id: "triage:1",
        createdAt: iso(T0),
        projectId: "project-app",
        projectTitle: "App",
        tracker: "github",
        host: "github.com",
        scope: "acme/app",
        issueKey: "1",
        displayKey: "#1",
        issueUrl: "https://github.com/acme/app/issues/1",
        title: "Issue 1",
        problemSummary: "Problem",
        suspectedFiles: [],
        missingInfo: "Missing",
        clarificationPrompt: "Prompt",
        ...overrides,
      });
      yield* fs.makeDirectory(`${baseDir}/bot`, { recursive: true });
      yield* fs.writeFileString(
        `${baseDir}/bot/triage-state.json`,
        JSON.stringify({
          version: 1,
          watermarkIso: iso(T0),
          baselineComplete: true,
          seenUrls: {},
          ignoredUrls: {},
          pendingProposals: [
            proposal({ id: "triage:valid" }),
            proposal({ id: "triage:blank-project", projectId: "" }),
            proposal({ id: "triage:js", issueUrl: "javascript:alert(1)" }),
            proposal({ id: "triage:big", problemSummary: "x".repeat(321) }),
          ],
        }),
      );
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: () => listResult([]),
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        const items = yield* triage.listPendingInboxItems(new Set());
        assert.deepEqual(
          items.map((item) => item.id),
          ["triage:valid"],
        );
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the deterministic lines when the model returns blank fields", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-blank-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "85", createdAt: iso(T0 + HOUR), title: "Blank model fields" })];
      const harness = makeHarness({
        baseDir,
        settings: enabledSettings,
        list: (call) => (call.limit === 100 ? listResult([]) : listResult([fresh[0]!])),
        withTextGenerator: true,
        textReply: {
          problemSummary: "   ",
          suspectedFiles: [],
          missingInfo: "",
          clarificationPrompt: "  ",
        },
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);
        assert.equal(proposal!.triage!.problemSummary, "Blank model fields");
        assert.isAtLeast(proposal!.triage!.missingInfo.length, 1);
        assert.include(proposal!.triage!.clarificationPrompt, "Blank model fields");
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.skipIf(!symlinksSupported)(
    "ignores workspace symlinks that point outside the project",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-symlink-" });
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-outside-" });
        yield* TestClock.setTime(T0);
        yield* fs.makeDirectory(`${baseDir}/app/src`, { recursive: true });
        yield* fs.writeFileString(`${baseDir}/app/src/login-handler.ts`, "export {};\n");
        yield* fs.writeFileString(`${outside}/login-secret.ts`, "export {};\n");
        yield* fs.symlink(outside, `${baseDir}/app/leaked`);
        const fresh = [entry({ key: "86", createdAt: iso(T0 + HOUR), title: "Login is broken" })];
        const harness = makeHarness({
          baseDir,
          settings: enabledSettings,
          list: (call) => (call.limit === 100 ? listResult([]) : listResult([fresh[0]!])),
        });

        yield* Effect.gen(function* () {
          const triage = yield* BotIssueTriageService;
          yield* triage.syncSettings({
            ...DEFAULT_SERVER_SETTINGS,
            ...harness.settings,
          } as ServerSettingsType);
          yield* TestClock.adjust(HOUR);
          yield* triage.sweepNewIssues();
          const [proposal] = yield* triage.listPendingInboxItems(new Set());
          assert.isDefined(proposal);
          assert.include(proposal!.triage!.suspectedFiles, "src/login-handler.ts");
          assert.isFalse(
            proposal!.triage!.suspectedFiles.some((file) => file.includes("login-secret")),
          );
        }).pipe(Effect.provide(harness.layer));
      }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("BotIssueTriageService concurrency", () => {
  it.effect("rejects a second start_lane while the first launch is still running", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "bot-triage-double-" });
      yield* TestClock.setTime(T0);
      const fresh = [entry({ key: "87", createdAt: iso(T0 + HOUR), title: "Double click" })];
      const launchGate = yield* Deferred.make<void>();
      const launchEntered = yield* Deferred.make<void>();
      const harness = makeHarness({
        baseDir,
        settings: { ...enabledSettings, botGlobalSupervision: false },
        list: (call) => (call.limit === 100 ? listResult([]) : listResult([fresh[0]!])),
        launchGate,
        launchEntered,
      });

      yield* Effect.gen(function* () {
        const triage = yield* BotIssueTriageService;
        yield* triage.syncSettings({
          ...DEFAULT_SERVER_SETTINGS,
          ...harness.settings,
        } as ServerSettingsType);
        yield* TestClock.adjust(HOUR);
        yield* triage.sweepNewIssues();
        const [proposal] = yield* triage.listPendingInboxItems(new Set());
        assert.isDefined(proposal);

        const firstFiber = yield* triage
          .actOnProposal(proposal!.id, "start_lane")
          .pipe(Effect.forkChild);
        yield* Deferred.await(launchEntered);
        assert.equal(harness.launches.length, 1);

        const second = yield* triage.actOnProposal(proposal!.id, "start_lane");
        assert.isFalse(second.ok);
        assert.include(second.message ?? "", "already being handled");

        yield* Deferred.succeed(launchGate, undefined);
        const first = yield* Fiber.join(firstFiber);
        assert.isTrue(first.ok);
        assert.equal(harness.launches.length, 1);
      }).pipe(Effect.provide(harness.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("canonicalizeIssueUrl", () => {
  it("normalizes tracker URLs for deduplication", () => {
    assert.equal(
      canonicalizeIssueUrl("https://GitHub.com/acme/app/issues/7/"),
      "https://github.com/acme/app/issues/7",
    );
    assert.equal(
      canonicalizeIssueUrl("https://github.com/acme/app/issues/7#comment"),
      "https://github.com/acme/app/issues/7",
    );
    assert.equal(
      canonicalizeIssueUrl(
        "https://mep.sankuai.com/app/ones/space/1/workItem/requirement/detail/9/",
      ),
      "https://mep.sankuai.com/app/ones/space/1/workItem/requirement/detail/9",
    );
  });
});
