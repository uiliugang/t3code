// oxlint-disable effecttsgo/node-builtin-import -- CLI online status uses a real loopback HTTP server.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type AuthEnvironmentScope,
  BotDiagnosticsSummary,
  EnvironmentAuthInvalidError,
  EnvironmentAuthenticatedAuth,
  EnvironmentAuthenticatedPrincipal,
  EnvironmentHttpApi,
  EnvironmentId,
  LocalBotDiagnosticsNoiseReply,
  LocalBotDiagnosticsNoiseRequest,
  type BotMemorySummarySnapshot,
  type BotRouterInboxItem,
  type BotRouterOverviewSnapshot,
  type BotSupervisionLaneSummary,
  type BotWatchdogSnapshot,
  type BotWatchdogTargetSnapshot,
  DEFAULT_SERVER_SETTINGS,
  type OrchestrationV2ThreadShell,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  VerificationRunId,
  WorkItem,
  WorkItemId,
  botLaneThreadIdFor,
  isNoiseHttpRoute,
  isSafeBotDiagnosticsIdentifier,
  sanitizeIsoDateTime,
  sanitizeServerVersion,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as Etag from "effect/http/Etag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import { HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { verificationCheckpoints } from "../../testkit/VerificationFixtures.ts";
import * as BotHttp from "../assistant/http.ts";
import { readLocalBotDiagnostics } from "../assistant/botDiagnosticsLocal.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as AuthHttp from "../auth/http.ts";
import * as ConnectNoise from "../auth/connectNoise.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { serveLocalBotDiagnostics } from "../auth/noiseHttp.ts";
import * as NoiseIngress from "../auth/noiseIngress.ts";
import { noiseHostIdentity } from "../auth/noiseHostIdentity.ts";
import { openPinnedNoiseClient } from "../auth/pinnedNoiseClient.ts";
import { LOCAL_NOISE_BOT_DIAGNOSTICS_SUBJECT } from "../auth/SessionStore.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  readBotDiagnostics,
  sanitizeBotDiagnostics,
  type BotDeliveryBlockerSummary,
  type BotDiagnosticsSanitizeInput,
  type BotSupervisedThreadSummary,
  type BotTodoSummary,
} from "../assistant/botStatus.ts";
import * as BotLaneStateStore from "../assistant/BotLaneStateStore.ts";
import * as BotMemoryService from "../assistant/BotMemoryService.ts";
import * as BotMemoryStore from "../assistant/BotMemoryStore.ts";
import * as BotService from "../assistant/BotService.ts";
import * as BotSupervisionLaneService from "../assistant/BotSupervisionLaneService.ts";
import { decodeInboxState } from "../assistant/botPersistedSchemas.ts";
import * as BotWatchdogService from "../assistant/BotWatchdogService.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as WorkItems from "../work-items/WorkItemService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { botCommand, botStatusCommand, formatBotDiagnosticsText } from "./bot.ts";
import { resolveCliAuthConfig } from "./config.ts";

const NOW_ISO = "2026-12-30T00:00:00.000Z";
const FUTURE_MUTED_UNTIL = "2100-01-01T00:00:00.000Z";
const FUTURE_MUTED_UNTIL_MS = Date.parse(FUTURE_MUTED_UNTIL);
const PAST_MUTED_UNTIL_MS = 0;

const SECRET_TITLE = "Fix secret API key sk-123456";
const SECRET_LANE_PATH = "/Users/alice/secret/lanes/thread-1.md";
const SECRET_ERROR = "boom at /Users/alice/secret/app.ts:42 sk-987654";
const SECRET_MEMORY = "TOP_SECRET_MEMORY_MARKDOWN_CONTENT";
const SECRET_APPROVAL_PROMPT = "approval prompt sk-approval-777";
const SECRET_USER_MESSAGE = "user message sk-user-555";
const SECRET_ISSUE_URL = "https://tracker.invalid/secret/issue/42";
const SECRET_BRANCH = "feat/secret-branch-987";
const SECRET_LANE_GOAL = "secret goal body sk-goal-333";
const SECRET_LANE_CONSTRAINT = "secret constraint body";
const SECRET_LANE_PROGRESS = "secret progress body";
const SECRET_DELIVERY_SUMMARY = "delivery blocker secret summary";
const ALL_SECRETS = [
  SECRET_TITLE,
  SECRET_LANE_PATH,
  SECRET_ERROR,
  SECRET_MEMORY,
  SECRET_APPROVAL_PROMPT,
  SECRET_USER_MESSAGE,
  SECRET_ISSUE_URL,
  SECRET_BRANCH,
  SECRET_LANE_GOAL,
  SECRET_LANE_CONSTRAINT,
  SECRET_LANE_PROGRESS,
  SECRET_DELIVERY_SUMMARY,
  "sk-123456",
  "sk-987654",
  "/Users/alice/secret",
];

const assertNoSecrets = (value: string, label: string) => {
  for (const secret of ALL_SECRETS) {
    assert.notInclude(value, secret, `${label} must not leak ${secret}`);
  }
};

function makeWatchdogTarget(
  overrides: Partial<BotWatchdogTargetSnapshot> = {},
): BotWatchdogTargetSnapshot {
  return {
    threadId: ThreadId.make("thread:1"),
    title: SECRET_TITLE,
    targetKind: "supervised_thread",
    healthStatus: "healthy",
    circuitState: "closed",
    faultKind: null,
    recoveryCount: 0,
    maxRecoveryAttempts: 3,
    lastErrorFingerprint: "fingerprint-secret",
    lastErrorSummary: SECRET_ERROR,
    nextRetryAt: null,
    mutedUntil: null,
    lastCheckedAt: NOW_ISO,
    lastRecoveredAt: null,
    lanePath: SECRET_LANE_PATH,
    confirmationReason: null,
    tier2Status: "idle",
    tier2CheckedAt: null,
    tier2Summary: `tier2 ${SECRET_ERROR}`,
    ...overrides,
  };
}

function makeWatchdogSnapshot(): BotWatchdogSnapshot {
  return {
    enabled: true,
    tier1IntervalSeconds: 45,
    tier2Enabled: true,
    updatedAt: NOW_ISO,
    botTarget: makeWatchdogTarget({
      threadId: ThreadId.make("bot:main"),
      targetKind: "bot_router",
      healthStatus: "degraded",
      faultKind: "bot_self_unhealthy",
      confirmationReason: `confirm ${SECRET_ERROR}`,
    }),
    targets: [
      makeWatchdogTarget({ threadId: ThreadId.make("thread:1") }),
      makeWatchdogTarget({
        threadId: ThreadId.make("thread:2"),
        healthStatus: "degraded",
        circuitState: "open",
        faultKind: "silent_stall",
        recoveryCount: 2,
      }),
      makeWatchdogTarget({
        threadId: ThreadId.make("thread:3"),
        healthStatus: "muted",
        mutedUntil: FUTURE_MUTED_UNTIL,
      }),
    ],
    logs: [
      {
        id: "log:1",
        at: NOW_ISO,
        threadId: ThreadId.make("thread:2"),
        targetKind: "supervised_thread",
        action: "probe",
        faultKind: null,
        fingerprint: "fp-secret",
        message: SECRET_ERROR,
      },
      {
        id: "log:2",
        at: NOW_ISO,
        threadId: ThreadId.make("thread:2"),
        targetKind: "supervised_thread",
        action: "auto_resume",
        faultKind: "silent_stall",
        fingerprint: "fp-secret",
        message: SECRET_ERROR,
      },
    ],
  };
}

function makeInboxItem(
  index: number,
  overrides: Partial<BotRouterInboxItem> = {},
): BotRouterInboxItem {
  const targetThreadId = ThreadId.make(`thread:${index}`);
  return {
    id: `bot-router-inbox:${index}`,
    kind: "approval",
    targetThreadId,
    targetTitle: SECRET_TITLE,
    laneThreadId: botLaneThreadIdFor(targetThreadId),
    summary: SECRET_ERROR,
    detail: SECRET_USER_MESSAGE,
    requestId: RuntimeRequestId.make(`request:${index}`),
    createdAt: NOW_ISO,
    resolvedAt: null,
    recentMessages: [{ role: "user", text: SECRET_USER_MESSAGE, createdAt: NOW_ISO }],
    approval: {
      requestId: RuntimeRequestId.make(`request:${index}`),
      requestKind: "permission",
      prompt: SECRET_APPROVAL_PROMPT,
      responseCapability: "live",
    },
    ...overrides,
  };
}

function makeLaneSummary(
  targetThreadId: string,
  overrides: Partial<BotSupervisionLaneSummary> = {},
): BotSupervisionLaneSummary {
  const target = ThreadId.make(targetThreadId);
  return {
    targetThreadId: target,
    laneThreadId: botLaneThreadIdFor(target),
    targetTitle: SECRET_TITLE,
    laneStatus: "running",
    laneExists: true,
    bypassedEventCount: 3,
    escalatedEventCount: 1,
    lastEventAt: NOW_ISO,
    lastEventSummary: SECRET_ERROR,
    lanePath: SECRET_LANE_PATH,
    targetStatus: "running",
    targetHasPendingApprovals: false,
    targetHasPendingUserInput: false,
    ...overrides,
  };
}

function makeRouterOverview(): BotRouterOverviewSnapshot {
  const inboxItems: Array<BotRouterInboxItem> = [];
  for (let index = 0; index < 21; index += 1) {
    inboxItems.push(
      makeInboxItem(index, {
        kind: index === 0 ? "lane_attention" : "watchdog_circuit_open",
        ...(index === 0
          ? {
              watchdog: { faultKind: "silent_stall" },
              laneAttention: { reason: "lane_blocker", detail: SECRET_ERROR },
            }
          : {}),
      }),
    );
  }
  inboxItems.push(makeInboxItem(99, { kind: "mention", resolvedAt: "2026-12-30T00:01:00.000Z" }));
  return {
    enabled: true,
    botThreadId: ThreadId.make("bot:main"),
    routerContextTokens: 120,
    routerContextWindowTokens: 200,
    totalBypassedEventCount: 3,
    totalEscalatedEventCount: 2,
    inboxItems,
    lanes: [
      makeLaneSummary("thread:1"),
      makeLaneSummary("thread:2", {
        laneThreadId: botLaneThreadIdFor(ThreadId.make("thread:2")),
        laneStatus: "failed",
        laneExists: false,
        targetStatus: "failed",
        bypassedEventCount: 0,
        lastEventAt: null,
      }),
    ],
    updatedAt: NOW_ISO,
  };
}

function makeSupervisedThread(
  overrides: Partial<BotSupervisedThreadSummary> = {},
): BotSupervisedThreadSummary {
  return {
    threadId: ThreadId.make("thread:1"),
    projectId: ProjectId.make("project:1"),
    title: SECRET_TITLE,
    link: `https://t3.invalid/${SECRET_BRANCH}`,
    branch: SECRET_BRANCH,
    status: "running",
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    watchedPullRequests: [],
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeDeliveryBlocker(
  overrides: Partial<BotDeliveryBlockerSummary> = {},
): BotDeliveryBlockerSummary {
  return {
    workItemId: "work:1",
    projectId: ProjectId.make("project:1"),
    title: SECRET_TITLE,
    provider: "github",
    issueId: "issue:1",
    issueUrl: SECRET_ISSUE_URL,
    reason: "needs_confirmation",
    progress: "needs_confirmation",
    summary: SECRET_DELIVERY_SUMMARY,
    version: 1,
    scopeRevision: 1,
    requiredPullRequests: 1,
    mergedPullRequests: 1,
    changedServices: 0,
    releasedServices: 0,
    threadIds: [ThreadId.make("thread:1")],
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeTodo(overrides: Partial<BotTodoSummary> = {}): BotTodoSummary {
  return {
    workItemId: "work:todo",
    projectId: ProjectId.make("project:1"),
    title: SECRET_TITLE,
    status: "todo",
    priority: "P1",
    threadIds: [],
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function makeMemorySummary(): BotMemorySummarySnapshot {
  return {
    totalActive: 5,
    pinnedCount: 2,
    scopeCounts: { global: 1, tag: 1, repo: 2, env: 1 },
    pinnedItems: [
      {
        id: "memory:1" as never,
        scopeKind: "global",
        scopeKey: "global",
        kind: "fact" as never,
        summary: SECRET_MEMORY,
        pinned: true,
        trust: "verified" as never,
        confidence: 1,
        sourceThreadId: null,
        updatedAt: NOW_ISO,
      },
    ],
    lastDreamAt: null,
  };
}

function makeSanitizeInput(): BotDiagnosticsSanitizeInput {
  return {
    source: "live-server",
    generatedAt: NOW_ISO,
    server: { running: true, pid: 1234, version: "1.2.3" },
    settings: {
      botEnabled: true,
      botThreadId: ThreadId.make("bot:main"),
      botGlobalSupervision: true,
      botAutoRemediate: true,
      botWatchedThreadIds: [ThreadId.make("thread:1"), ThreadId.make("thread:2")],
      botExcludedThreadIds: [ThreadId.make("thread:3")],
    },
    supervisedThreads: [
      makeSupervisedThread({
        threadId: ThreadId.make("thread:1"),
        hasPendingApprovals: true,
        watchedPullRequests: [
          {
            repository: "owner/repo",
            number: 7,
            url: "https://github.com/owner/repo/pull/7",
          },
        ],
      }),
      makeSupervisedThread({
        threadId: ThreadId.make("thread:2"),
        status: "failed",
        hasPendingUserInput: true,
      }),
    ],
    deliveryBlockers: [makeDeliveryBlocker()],
    todos: [makeTodo()],
    memorySummary: makeMemorySummary(),
    memoryExists: true,
    watchdog: makeWatchdogSnapshot(),
    routerOverview: makeRouterOverview(),
  };
}

const encodeNoiseRequest = Schema.encodeEffect(
  Schema.fromJsonString(LocalBotDiagnosticsNoiseRequest),
);
const decodeNoiseReply = Schema.decodeEffect(Schema.fromJsonString(LocalBotDiagnosticsNoiseReply));
const decodeSummary = Schema.decodeUnknownSync(Schema.toCodecJson(BotDiagnosticsSummary));

describe("sanitizeBotDiagnostics", () => {
  it("aggregates redacted counts and never leaks secrets", () => {
    const summary = sanitizeBotDiagnostics(makeSanitizeInput());
    assert.doesNotThrow(() => decodeSummary(summary));

    assert.equal(summary.source, "live-server");
    assert.deepStrictEqual(summary.server, { running: true, pid: 1234, version: "1.2.3" });
    assert.equal(summary.bot.enabled, true);
    assert.equal(summary.bot.configured, true);
    assert.equal(summary.bot.botThreadId, ThreadId.make("bot:main"));
    assert.equal(summary.bot.watchedThreadCount, 2);
    assert.equal(summary.bot.excludedThreadCount, 1);
    assert.equal(summary.bot.supervisedThreadCount, 2);
    assert.deepStrictEqual(summary.bot.supervisedStatusCounts, { running: 1, failed: 1 });
    assert.equal(summary.bot.pendingApprovalCount, 1);
    assert.equal(summary.bot.pendingUserInputCount, 1);
    assert.equal(summary.bot.watchedPullRequestCount, 1);
    assert.equal(summary.bot.openDeliveryBlockerCount, 1);
    assert.deepStrictEqual(summary.bot.deliveryBlockerReasonCounts, { needs_confirmation: 1 });
    assert.equal(summary.bot.openTodoCount, 1);
    assert.deepStrictEqual(summary.bot.memory, { exists: true, totalActive: 5, pinnedCount: 2 });

    assert.isNotNull(summary.watchdog);
    const watchdog = summary.watchdog!;
    assert.equal(watchdog.targetCount, 3);
    assert.deepStrictEqual(watchdog.healthCounts, { healthy: 1, degraded: 1, muted: 1 });
    assert.equal(watchdog.openCircuitCount, 1);
    assert.equal(watchdog.mutedCount, 1);
    assert.deepStrictEqual(
      watchdog.unhealthyTargets.map((target) => target.threadId),
      [ThreadId.make("thread:2"), ThreadId.make("thread:3")],
    );
    assert.equal(watchdog.botTarget?.threadId, ThreadId.make("bot:main"));
    assert.equal(watchdog.botTarget?.hasConfirmationReason, true);
    assert.equal(watchdog.recentLogCount, 2);
    assert.deepStrictEqual(watchdog.recentLogActionCounts, { probe: 1, auto_resume: 1 });
    assert.equal(watchdog.tier2Enabled, true);

    assert.isNotNull(summary.inbox);
    const inbox = summary.inbox!;
    assert.equal(inbox.unresolvedCount, 21);
    assert.equal(inbox.resolvedCount, null);
    assert.equal(inbox.items.length, 20);
    assert.deepStrictEqual(inbox.byKind, {
      lane_attention: 1,
      watchdog_circuit_open: 20,
    });
    const firstItem = inbox.items[0]!;
    assert.equal(firstItem.kind, "lane_attention");
    assert.equal(firstItem.watchdogFaultKind, "silent_stall");
    assert.equal(firstItem.laneAttentionReason, "lane_blocker");

    assert.isNotNull(summary.lanes);
    const lanes = summary.lanes!;
    assert.equal(lanes.routerContextTokens, 120);
    assert.equal(lanes.routerContextWindowTokens, 200);
    assert.equal(lanes.totalLaneCount, 2);
    assert.equal(lanes.activeLaneCount, 1);
    assert.equal(lanes.failedLaneCount, 1);
    assert.equal(lanes.failedTargetCount, 1);
    assert.equal(lanes.totalBypassedEventCount, 3);
    assert.equal(lanes.totalEscalatedEventCount, 2);
    assert.deepStrictEqual(lanes.byLaneStatus, { running: 1, failed: 1 });
    assert.equal(lanes.items.length, 2);

    assertNoSecrets(JSON.stringify(summary), "summary JSON");
    assertNoSecrets(formatBotDiagnosticsText(summary), "formatted text");
    const text = formatBotDiagnosticsText(summary);
    assert.include(text, "source: live-server");
    assert.include(text, "Watchdog");
    assert.include(text, "Inbox");
    assert.include(text, "Lanes");
  });

  it("does not count expired watchdog mutes as muted or unhealthy", () => {
    const input = {
      ...makeSanitizeInput(),
      watchdog: {
        ...makeWatchdogSnapshot(),
        targets: [
          makeWatchdogTarget({
            threadId: ThreadId.make("thread:expired"),
            healthStatus: "muted",
            mutedUntil: "2026-12-29T23:59:59.000Z",
          }),
          makeWatchdogTarget({
            threadId: ThreadId.make("thread:expired-open"),
            healthStatus: "muted",
            circuitState: "open",
            mutedUntil: "2026-12-29T00:00:00.000Z",
          }),
        ],
      },
    };
    const summary = sanitizeBotDiagnostics(input);
    const watchdog = summary.watchdog!;
    assert.deepStrictEqual(watchdog.healthCounts, { healthy: 1, circuit_open: 1 });
    assert.equal(watchdog.mutedCount, 0);
    assert.deepStrictEqual(
      watchdog.unhealthyTargets.map((target) => [
        target.threadId,
        target.healthStatus,
        target.muted,
        target.mutedUntil,
      ]),
      [[ThreadId.make("thread:expired-open"), "circuit_open", false, null]],
    );
  });
  it("never marks targets muted for invalid future mutedUntil values", () => {
    for (const dirtyMutedUntil of ["2099-02-31T00:00:00.000Z", "2099-01-02 (PRIVATE-abc123)"]) {
      const dirtyBotTarget = makeWatchdogTarget({
        threadId: ThreadId.make("bot:main"),
        targetKind: "bot_router",
        healthStatus: "muted",
        mutedUntil: dirtyMutedUntil,
      });
      const input = {
        ...makeSanitizeInput(),
        watchdog: {
          ...makeWatchdogSnapshot(),
          botTarget: dirtyBotTarget,
          targets: [
            dirtyBotTarget,
            makeWatchdogTarget({
              threadId: ThreadId.make("thread:dirty"),
              healthStatus: "muted",
              mutedUntil: dirtyMutedUntil,
            }),
          ],
        },
      };
      const summary = sanitizeBotDiagnostics(input);
      assert.doesNotThrow(() => decodeSummary(summary));
      const watchdog = summary.watchdog!;
      assert.equal(watchdog.botTarget?.healthStatus, "healthy", dirtyMutedUntil);
      assert.equal(watchdog.botTarget?.muted, false, dirtyMutedUntil);
      assert.equal(watchdog.botTarget?.mutedUntil, null, dirtyMutedUntil);
      assert.equal(watchdog.mutedCount, 0, dirtyMutedUntil);
      assert.deepStrictEqual(watchdog.healthCounts, { healthy: 1 }, dirtyMutedUntil);
      assert.notInclude(JSON.stringify(summary), "PRIVATE-abc123");
    }
  });
  it("filters unsafe identifiers and arbitrary status strings at the boundary", () => {
    const base = makeSanitizeInput();
    const overview = makeRouterOverview();
    const summary = sanitizeBotDiagnostics({
      ...base,
      settings: {
        ...base.settings,
        botThreadId: ThreadId.make("/Users/alice/private"),
      },
      watchdog: {
        ...makeWatchdogSnapshot(),
        botTarget: makeWatchdogTarget({
          threadId: ThreadId.make("https://tracker.invalid/private"),
        }),
        targets: [
          ...makeWatchdogSnapshot().targets,
          makeWatchdogTarget({ threadId: ThreadId.make("/Users/alice/private") }),
        ],
      },
      routerOverview: {
        ...overview,
        inboxItems: [
          makeInboxItem(1, { id: "/Users/alice/private" }),
          makeInboxItem(2, {
            targetThreadId: ThreadId.make("/Users/alice/private"),
            laneThreadId: ThreadId.make("https://tracker.invalid/private"),
          }),
        ],
        lanes: [
          makeLaneSummary("thread:1", {
            targetStatus: "https://tracker.invalid/private" as never,
          }),
          makeLaneSummary("thread:2", {
            targetThreadId: ThreadId.make("/Users/alice/private"),
          }),
        ],
      },
    });
    assert.doesNotThrow(() => decodeSummary(summary));
    assert.equal(summary.bot.botThreadId, null);
    assert.equal(summary.bot.configured, false);
    assert.equal(summary.watchdog?.targetCount, 4);
    assert.equal(summary.watchdog?.botTarget, null);
    assert.equal(summary.inbox?.unresolvedCount, 2);
    assert.equal(summary.inbox?.items.length, 1);
    assert.deepStrictEqual(summary.inbox?.byKind, { approval: 2 });
    assert.equal(summary.inbox?.items[0]?.targetThreadId, null);
    assert.equal(summary.inbox?.items[0]?.laneThreadId, null);
    assert.equal(summary.lanes?.totalLaneCount, 2);
    assert.equal(summary.lanes?.items.length, 1);
    assert.equal(summary.lanes?.items[0]?.targetStatus, null);
    const serialized = `${JSON.stringify(summary)} ${formatBotDiagnosticsText(summary)}`;
    for (const leak of ["/Users/alice/private", "tracker.invalid/private"]) {
      assert.notInclude(serialized, leak);
    }
  });

  it("rejects credential-like identifiers and tampered server versions", () => {
    const base = makeSanitizeInput();
    const overview = makeRouterOverview();
    const summary = sanitizeBotDiagnostics({
      ...base,
      server: {
        running: true,
        pid: 1234,
        version: "secret-build /Users/alice" as never,
      },
      settings: {
        ...base.settings,
        botThreadId: ThreadId.make("ghp_EXAMPLE000"),
      },
      watchdog: {
        ...makeWatchdogSnapshot(),
        botTarget: makeWatchdogTarget({ threadId: ThreadId.make("sk-test-value") }),
        targets: [makeWatchdogTarget({ threadId: ThreadId.make("sk-test-value") })],
      },
      routerOverview: {
        ...overview,
        inboxItems: [
          makeInboxItem(1, { id: "ghp_EXAMPLE000" }),
          makeInboxItem(2, { id: "sk-test-value" }),
          makeInboxItem(3, { id: "thread:allowed" }),
        ],
        lanes: [makeLaneSummary("thread:ok"), makeLaneSummary("sk-test-value")],
      },
    });
    assert.doesNotThrow(() => decodeSummary(summary));
    assert.equal(summary.server.version, null);
    assert.equal(summary.bot.botThreadId, null);
    assert.equal(summary.bot.configured, false);
    assert.equal(summary.watchdog?.targetCount, 1);
    assert.equal(summary.watchdog?.unhealthyTargets.length, 0);
    assert.equal(summary.watchdog?.botTarget, null);
    assert.equal(summary.inbox?.unresolvedCount, 3);
    assert.equal(summary.inbox?.items.length, 1);
    assert.equal(summary.inbox?.items[0]?.id, "thread:allowed");
    assert.equal(summary.lanes?.totalLaneCount, 2);
    assert.equal(summary.lanes?.items.length, 1);
    const serialized = `${JSON.stringify(summary)} ${formatBotDiagnosticsText(summary)}`;
    for (const leak of ["ghp_EXAMPLE000", "sk-test-value", "secret-build", "/Users/alice"]) {
      assert.notInclude(serialized, leak);
    }
  });

  it("enforces calendar-valid timestamps, strict SemVer and credential blocking", () => {
    assert.equal(sanitizeIsoDateTime("2026-02-31T00:00:00.000Z"), null);
    assert.equal(sanitizeIsoDateTime("2026-02-29T00:00:00.000Z"), null);
    assert.equal(sanitizeIsoDateTime("2026-01-02 (PRIVATE-abc123)"), null);
    assert.equal(sanitizeIsoDateTime("2026-01-02T24:00:00.000Z"), null);
    assert.equal(sanitizeIsoDateTime("2026-01-02T00:00:00.000+24:00"), null);
    assert.equal(sanitizeIsoDateTime("2024-02-29T12:34:56.789+02:00"), "2024-02-29T10:34:56.789Z");

    for (const rejected of [
      "1.2.3+sk-test-value",
      "1.2.3-ghp_abc",
      "1.2.3+bearer.xyz",
      "1.2.3+AKIAIOSFODNN7EXAMPLE",
      "01.02.03",
      "1.2.3-alpha..bad",
      "1.2.3-",
      "1.2.3+",
      `1.2.3-${"a".repeat(60)}`,
    ]) {
      assert.equal(sanitizeServerVersion(rejected), null, rejected);
    }
    for (const accepted of ["0.1.14", "1.2.3-rc.1+build.42", "1.2.3-beta.1+build.5"]) {
      assert.equal(sanitizeServerVersion(accepted), accepted);
    }
  });

  it("accepts real production identifiers while counting unsafe inbox cards", () => {
    const longPendingId =
      "pending:thread:delegated-task:mcp%3A550e8400-e29b-41d4-a716-446655440000:runtime-request:provider:codex:provider-turn:turn%3A1:native-request:req%3A1:550e8400-e29b-41d4-a716-446655440000";
    const longLaneId = `pending:bot:lane:thread:delegated-task:mcp%3Alaunch%3A${"a".repeat(64)}:runtime-request:provider:claudeAgent:provider-turn:provider-turn%3Aprovider%3AclaudeAgent%3Anative-turn%3A550e8400-e29b-41d4-a716-446655440000:native-request:toolu_01ABC12345678901234567890:550e8400-e29b-41d4-a716-446655440000`;
    const longLaneIdShort = `pending:bot:lane:thread:delegated-task:mcp%3Alaunch%3A${"b".repeat(64)}:runtime-request:provider:claudeAgent:provider-turn:provider-turn%3Aprovider%3AclaudeAgent%3Anative-turn%3A550e8400-e29b-41d4-a716-446655440000:native-request:550e8400-e29b-41d4-a716-446655440000`;
    assert.isAtLeast(longLaneIdShort.length, 285);
    assert.isAtLeast(longLaneId.length, 340);
    const safeIds = [
      "pending:thread:1:req:1",
      longPendingId,
      longLaneId,
      longLaneIdShort,
      "mcp:550e8400-e29b-41d4-a716-446655440000",
      "import:codex-asia:550e8400-e29b-41d4-a716-446655440000",
    ];
    for (const id of safeIds) {
      assert.equal(isSafeBotDiagnosticsIdentifier(id), true, id);
    }
    assert.equal(isSafeBotDiagnosticsIdentifier("pending:thread"), false);
    assert.equal(isSafeBotDiagnosticsIdentifier("pending:abc"), false);
    for (const rejected of [
      "thread:foo%3Ask-test-value",
      "thread:foo%253Ask-test-value",
      "thread:sk%2D1234567890",
      "thread:%2FUsers%2Falice",
      "thread:%252FUsers%252Falice",
      "thread:https%3A%2F%2Fexample.test",
      "thread:hello%20world",
    ]) {
      assert.equal(isSafeBotDiagnosticsIdentifier(rejected), false, rejected);
    }

    const base = makeSanitizeInput();
    const summary = sanitizeBotDiagnostics({
      ...base,
      routerOverview: {
        ...makeRouterOverview(),
        inboxItems: [
          makeInboxItem(1, {
            id: "pending:thread:1:req:1",
            kind: "approval",
            createdAt: "2026-01-02 (PRIVATE-abc123)",
          }),
          makeInboxItem(2, {
            id: longPendingId,
            kind: "user_input",
            createdAt: "2026-02-31T00:00:00.000Z",
          }),
          makeInboxItem(3, {
            id: "mcp:550e8400-e29b-41d4-a716-446655440000",
            kind: "triage_proposal",
            createdAt: "2024-02-29T12:34:56.789+02:00",
          }),
          makeInboxItem(4, {
            id: "import:codex-asia:550e8400-e29b-41d4-a716-446655440000",
            kind: "triage_proposal",
            createdAt: "2026-01-02T00:00:00.000Z",
          }),
          makeInboxItem(5, { id: "/Users/alice/private", kind: "triage_proposal" }),
          makeInboxItem(6, { id: "ghp_EXAMPLE000", kind: "triage_proposal" }),
          makeInboxItem(7, { id: longLaneId, kind: "user_input" }),
          makeInboxItem(8, { id: longLaneIdShort, kind: "triage_proposal" }),
        ],
      },
    });
    assert.doesNotThrow(() => decodeSummary(summary));
    const inbox = summary.inbox!;
    assert.equal(inbox.unresolvedCount, 8);
    assert.deepStrictEqual(inbox.byKind, {
      approval: 1,
      user_input: 2,
      triage_proposal: 5,
    });
    assert.deepStrictEqual(
      inbox.items.map((item) => [item.id, item.kind, item.createdAt]),
      [
        ["pending:thread:1:req:1", "approval", null],
        [longPendingId, "user_input", null],
        ["mcp:550e8400-e29b-41d4-a716-446655440000", "triage_proposal", "2024-02-29T10:34:56.789Z"],
        [
          "import:codex-asia:550e8400-e29b-41d4-a716-446655440000",
          "triage_proposal",
          "2026-01-02T00:00:00.000Z",
        ],
        [longLaneId, "user_input", NOW_ISO],
        [longLaneIdShort, "triage_proposal", NOW_ISO],
      ],
    );
    const serialized = `${JSON.stringify(summary)} ${formatBotDiagnosticsText(summary)}`;
    for (const leak of ["PRIVATE-abc123", "/Users/alice/private", "ghp_EXAMPLE000"]) {
      assert.notInclude(serialized, leak);
    }
  });

  it("counts lane failures and target failures separately without dropping the lane", () => {
    const base = makeSanitizeInput();
    const summary = sanitizeBotDiagnostics({
      ...base,
      routerOverview: {
        ...makeRouterOverview(),
        lanes: [
          makeLaneSummary("thread:running-target-failed", {
            laneStatus: "running",
            targetStatus: "failed",
          }),
        ],
      },
    });
    const lanes = summary.lanes!;
    assert.equal(lanes.totalLaneCount, 1);
    assert.equal(lanes.activeLaneCount, 1);
    assert.equal(lanes.failedLaneCount, 0);
    assert.equal(lanes.failedTargetCount, 1);
    assert.deepStrictEqual(lanes.byLaneStatus, { running: 1 });
    assert.equal(lanes.items.length, 1);
    assert.equal(lanes.items[0]?.targetThreadId, "thread:running-target-failed");
  });

  it("reports unavailable work-item and resolved counts as null instead of zeroes", () => {
    const base = makeSanitizeInput();
    const summary = sanitizeBotDiagnostics({
      ...base,
      workItemCounts: null,
      deliveryBlockers: [],
      todos: [],
    });
    assert.doesNotThrow(() => decodeSummary(summary));
    assert.equal(summary.bot.openDeliveryBlockerCount, null);
    assert.equal(summary.bot.openTodoCount, null);
    assert.equal(summary.bot.deliveryBlockerReasonCounts, null);
    assert.equal(summary.inbox?.resolvedCount, null);
  });
});

function makeServiceLayers(input: {
  readonly baseDir: string;
  readonly shell?: OrchestrationV2ThreadShell;
  readonly shells?: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly watchdog: BotWatchdogSnapshot;
  readonly overview: BotRouterOverviewSnapshot;
  readonly memory: BotMemorySummarySnapshot;
  readonly config?: ServerConfig.ServerConfig["Service"];
  readonly settings?: {
    readonly botThreadId?: ThreadId | null;
    readonly botGlobalSupervision?: boolean;
    readonly botWatchedThreadIds?: ReadonlyArray<ThreadId>;
    readonly botExcludedThreadIds?: ReadonlyArray<ThreadId>;
  };
}) {
  const configLayer = Layer.succeed(
    ServerConfig.ServerConfig,
    input.config ?? ({ baseDir: input.baseDir } as never),
  );
  const shells = input.shells ?? (input.shell === undefined ? [] : [input.shell]);
  const settingsLayer = ServerSettings.layerTest({
    botEnabled: true,
    botThreadId: ThreadId.make("bot:main"),
    botGlobalSupervision: true,
    botAutoRemediate: true,
    botWatchedThreadIds: [ThreadId.make("thread:1")],
    botExcludedThreadIds: [ThreadId.make("thread:3")],
    ...input.settings,
  });
  const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
    getShellSnapshot: () =>
      Effect.succeed({
        schemaVersion: 1,
        snapshotSequence: 0,
        threads: [...shells],
        archivedThreads: [],
      }),
  } as never);
  const watchdogLayer = Layer.succeed(
    BotWatchdogService.BotWatchdogService,
    BotWatchdogService.BotWatchdogService.of({
      start: () => Effect.void,
      probeOnce: () => Effect.void,
      handleThreadMilestone: () => Effect.void,
      getSnapshot: () => Effect.succeed(input.watchdog),
      performAction: () => Effect.die("unused"),
      isCircuitOpen: () => Effect.succeed(false),
      isMuted: () => Effect.succeed(false),
      getLaneWatchdogState: () => Effect.succeed(null),
    }),
  );
  const laneLayer = Layer.succeed(
    BotSupervisionLaneService.BotSupervisionLaneService,
    BotSupervisionLaneService.BotSupervisionLaneService.of({
      getRouterOverview: () => Effect.succeed(input.overview),
      getRouterOverviewReadOnly: () => Effect.succeed(input.overview),
    } as never),
  );
  const memoryLayer = Layer.succeed(
    BotMemoryService.BotMemoryService,
    BotMemoryService.BotMemoryService.of({
      getL0Summary: () => Effect.succeed(input.memory),
      getScopeCountsReadOnly: () =>
        Effect.succeed({
          totalActive: input.memory.totalActive,
          pinnedCount: input.memory.pinnedCount,
        }),
    } as never),
  );
  return Layer.mergeAll(
    configLayer,
    settingsLayer,
    threadsLayer,
    watchdogLayer,
    laneLayer,
    memoryLayer,
    NodeServices.layer,
  );
}

function makeShell(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  const id = ThreadId.make("thread:1");
  return {
    id,
    projectId: ProjectId.make("project:1"),
    title: SECRET_TITLE,
    branch: SECRET_BRANCH,
    status: "running",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("request:1"),
      kind: "permission",
      createdAt: DateTime.makeUnsafe(0),
    },
    pullRequests: [],
    linkedPullRequest: null,
    lineage: {
      rootThreadId: id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    deletedAt: null,
    archivedAt: null,
    settledAt: null,
    settledOverride: null,
    worktreePath: null,
    updatedAt: DateTime.makeUnsafe(0),
    ...overrides,
  } as unknown as OrchestrationV2ThreadShell;
}

describe("readBotDiagnostics", () => {
  it.effect("returns redacted live diagnostics from server services", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-diagnostics-live-" });
      const layers = makeServiceLayers({
        baseDir,
        shell: makeShell(),
        watchdog: makeWatchdogSnapshot(),
        overview: makeRouterOverview(),
        memory: makeMemorySummary(),
      });
      const summary = yield* readBotDiagnostics().pipe(Effect.provide(layers));

      assert.doesNotThrow(() => decodeSummary(summary));
      assert.equal(summary.source, "live-server");
      assert.equal(summary.server.running, true);
      assert.equal(summary.server.pid, process.pid);
      assert.equal(summary.bot.supervisedThreadCount, 1);
      assert.equal(summary.bot.pendingApprovalCount, 1);
      assert.deepStrictEqual(summary.bot.memory, {
        exists: true,
        totalActive: 5,
        pinnedCount: 2,
      });
      assert.equal(summary.watchdog?.targetCount, 3);
      assert.equal(summary.inbox?.unresolvedCount, 21);
      assert.equal(summary.inbox?.resolvedCount, null);
      assert.equal(summary.lanes?.totalLaneCount, 2);
      assert.equal(summary.bot.openDeliveryBlockerCount, null);
      assert.equal(summary.bot.openTodoCount, null);
      assert.equal(summary.bot.deliveryBlockerReasonCounts, null);

      assertNoSecrets(JSON.stringify(summary), "readBotDiagnostics JSON");
      assertNoSecrets(formatBotDiagnosticsText(summary), "readBotDiagnostics text");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect(
    "keeps out-of-range persisted watchdog millis from crashing snapshot and diagnostics",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-bot-watchdog-huge-millis-",
        });
        const botDir = path.join(baseDir, "scratch", "bot");
        yield* fs.makeDirectory(botDir, { recursive: true });
        const targetRow = (threadId: string, targetKind: string) => ({
          threadId,
          title: SECRET_TITLE,
          targetKind,
          healthStatus: "muted",
          circuitState: "closed",
          faultKind: null,
          recoveryCount: 0,
          lastErrorFingerprint: null,
          lastErrorSummary: null,
          fingerprintCounts: {},
          nextRetryAtMs: 1e20,
          mutedUntilMs: 1e20,
          confirmationReason: null,
          lastObservedFailureRunId: null,
          lastRecoveredAtMs: 1e20,
        });
        yield* fs.writeFileString(
          path.join(botDir, "watchdog-state.json"),
          JSON.stringify({
            version: 1,
            targets: [
              targetRow("bot:main", "bot_router"),
              targetRow("thread:1", "supervised_thread"),
            ],
          }),
        );
        const deps = Layer.mergeAll(
          NodeCrypto.layer,
          ServerConfig.ServerConfig.layerTest(baseDir, baseDir),
          ServerSettings.layerTest({
            botEnabled: true,
            botThreadId: ThreadId.make("bot:main"),
            botGlobalSupervision: true,
          }),
          Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
            namedProjectsRoot: "/projects",
            scratchRoot: Effect.succeedSome(path.join(baseDir, "scratch")),
          } as never),
          Layer.succeed(ProjectionStore.ProjectionStoreV2, {
            getThreadShell: () => Effect.succeed(null),
            getShellSnapshot: () =>
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 1,
                threads: [],
                archivedThreads: [],
              }),
            getThreadRecords: () => Effect.succeed(null as never),
            getThread: () => Effect.succeed(null as never),
            getMessagesById: () => Effect.succeed(new Map()),
          } as never),
          Layer.succeed(Orchestrator.OrchestratorV2, {
            streamDomainEvents: Stream.empty,
            dispatch: () => Effect.succeed({ sequence: 1, storedEvents: [] } as never),
          } as never),
          Layer.succeed(BackgroundPolicy.BackgroundPolicy, {
            shouldRunHostWork: Effect.succeed(false),
          } as never),
          Layer.succeed(BotService.BotService, {
            ensure: () =>
              Effect.succeed({
                projectId: ProjectId.make("project:bot-watchdog"),
                threadId: ThreadId.make("bot:main"),
                created: false,
              }),
          } as never),
          Layer.succeed(ThreadManagementService.ThreadManagementService, {
            getShellSnapshot: () =>
              Effect.succeed({
                schemaVersion: 1,
                snapshotSequence: 1,
                threads: [],
                archivedThreads: [],
              }),
          } as never),
        ).pipe(Layer.provideMerge(NodeServices.layer));
        const layers = Layer.mergeAll(
          BotWatchdogService.layer.pipe(
            Layer.provide(BotLaneStateStore.layer.pipe(Layer.provide(deps))),
            Layer.provide(deps),
          ),
          deps,
        );
        yield* Effect.gen(function* () {
          const watchdog = yield* BotWatchdogService.BotWatchdogService;
          const snapshot = yield* watchdog.getSnapshot();
          assert.equal(snapshot.botTarget?.healthStatus, "healthy");
          assert.equal(snapshot.botTarget?.mutedUntil, null);
          assert.equal(snapshot.botTarget?.nextRetryAt, null);
          assert.equal(snapshot.botTarget?.lastRecoveredAt, null);
          assert.equal(snapshot.targets[0]?.healthStatus, "healthy");
          assert.equal(snapshot.targets[0]?.mutedUntil, null);
          assert.equal(snapshot.targets[0]?.nextRetryAt, null);

          const summary = yield* readBotDiagnostics();
          assert.equal(summary.watchdog?.botTarget?.healthStatus, "healthy");
          assert.equal(summary.watchdog?.botTarget?.muted, false);
          assert.equal(summary.watchdog?.botTarget?.mutedUntil, null);
          assert.equal(summary.watchdog?.botTarget?.nextRetryAt, null);
          assert.equal(summary.watchdog?.targetCount, 1);
          assert.deepStrictEqual(summary.watchdog?.healthCounts, { healthy: 1 });
        }).pipe(Effect.provide(layers));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect("counts all open todos past the 100-item list window", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-workitem-counts-" });
      const userdata = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(userdata, { recursive: true });
      const configLayer = ServerConfig.layerTest(baseDir, baseDir);
      const settingsLayer = ServerSettings.layerTest(DEFAULT_SERVER_SETTINGS);
      const sqliteLayer = SqlitePersistence.layerFromPath(path.join(userdata, "statev2.sqlite"));
      const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
      const workItemsLayer = WorkItems.layer.pipe(
        Layer.provide(verificationCheckpoints),
        Layer.provide(
          Layer.mergeAll(
            settingsLayer,
            Layer.succeed(ThreadLaunchService.ThreadLaunchService, {} as never),
            Layer.succeed(ThreadManagementService.ThreadManagementService, {
              streamDomainEvents: Stream.empty,
            } as never),
            Layer.succeed(ThreadIssueService.ThreadIssueService, {} as never),
            Layer.succeed(ProjectStore.ProjectStoreV2, {} as never),
            Layer.succeed(TextGeneration.TextGeneration, {} as never),
          ),
        ),
        Layer.provide(DocumentText.layer),
        Layer.provide(configLayer),
        Layer.provide(nodeLayer),
        Layer.provide(sqliteLayer.pipe(Layer.provide(nodeLayer))),
      );
      const layers = Layer.mergeAll(
        makeServiceLayers({
          baseDir,
          shell: makeShell(),
          watchdog: makeWatchdogSnapshot(),
          overview: makeRouterOverview(),
          memory: makeMemorySummary(),
        }),
        workItemsLayer,
        sqliteLayer.pipe(Layer.provide(nodeLayer)),
      );

      yield* Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const encodeItem = Schema.encodeEffect(Schema.fromJsonString(WorkItem));
        const projectId = ProjectId.make("project:1");
        const makeTodoItem = (id: string, status: "todo" | "done", updatedAt: string) => ({
          id: WorkItemId.make(id),
          projectId,
          title: `Todo ${id}`,
          description: "Goal",
          constraints: [],
          acceptanceCriteria: [],
          specRevision: 1,
          version: 1,
          status,
          priority: "P1" as const,
          archived: false,
          sources: [],
          executions: [],
          submission: null,
          acceptedAt: null,
          createdAt: updatedAt,
          updatedAt,
        });
        const olderOpen = makeTodoItem("work:open", "todo", "2020-01-01T00:00:00.000Z");
        const insert = (item: ReturnType<typeof makeTodoItem>) =>
          Effect.gen(function* () {
            const json = yield* encodeItem(item);
            yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json)
              VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
          });
        yield* insert(olderOpen);
        for (let index = 0; index < 101; index += 1) {
          yield* insert(
            makeTodoItem(
              `work:done:${index}`,
              "done",
              `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
            ),
          );
        }

        const summary = yield* readBotDiagnostics();
        assert.equal(summary.bot.openTodoCount, 1);
        assert.equal(summary.bot.openDeliveryBlockerCount, 0);
      }).pipe(Effect.provide(layers));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "aligns supervised thread counts with lane eligibility: null bot thread, settled, workflow and verification runs",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-eligibility-" });
        const shared = {
          baseDir,
          watchdog: makeWatchdogSnapshot(),
          overview: makeRouterOverview(),
          memory: makeMemorySummary(),
        };
        const pendingShell = makeShell({ id: ThreadId.make("thread:1") });
        const toolShell = makeShell({
          id: ThreadId.make("thread:tool"),
          pendingRuntimeRequest: {
            id: RuntimeRequestId.make("request:tool"),
            kind: "dynamic_tool_call",
            createdAt: DateTime.makeUnsafe(0),
          },
        });
        const settledShell = makeShell({
          id: ThreadId.make("thread:settled"),
          settledAt: DateTime.makeUnsafe(0),
        } as Partial<OrchestrationV2ThreadShell>);
        const workflowShell = makeShell({
          id: ThreadId.make("thread:workflow"),
          workflowRun: { runId: "run:1" } as never,
        } as Partial<OrchestrationV2ThreadShell>);
        const verificationShell = makeShell({
          id: ThreadId.make("thread:verification"),
          verificationRun: {
            runId: VerificationRunId.make("verification:1"),
            workItemId: WorkItemId.make("work:1"),
          },
        });

        const mixed = yield* readBotDiagnostics().pipe(
          Effect.provide(
            makeServiceLayers({
              ...shared,
              shells: [pendingShell, toolShell, settledShell, workflowShell, verificationShell],
            }),
          ),
        );
        assert.equal(mixed.bot.supervisedThreadCount, 2);
        assert.equal(mixed.bot.pendingApprovalCount, 1);

        const unconfigured = yield* readBotDiagnostics().pipe(
          Effect.provide(
            makeServiceLayers({
              ...shared,
              shell: pendingShell,
              settings: { botThreadId: null },
            }),
          ),
        );
        assert.equal(unconfigured.bot.supervisedThreadCount, 0);
        assert.equal(unconfigured.bot.pendingApprovalCount, 0);
        assert.equal(unconfigured.bot.pendingUserInputCount, 0);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "scans delivery blockers across the 199/200/201 page boundaries with a stable cursor",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-delivery-pages-" });
        const userdata = path.join(baseDir, "userdata");
        yield* fs.makeDirectory(userdata, { recursive: true });
        const configLayer = ServerConfig.layerTest(baseDir, baseDir);
        const settingsLayer = ServerSettings.layerTest(DEFAULT_SERVER_SETTINGS);
        const sqliteLayer = SqlitePersistence.layerFromPath(path.join(userdata, "statev2.sqlite"));
        const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
        const workItemsLayer = WorkItems.layer.pipe(
          Layer.provide(verificationCheckpoints),
          Layer.provide(
            Layer.mergeAll(
              settingsLayer,
              Layer.succeed(ThreadLaunchService.ThreadLaunchService, {} as never),
              Layer.succeed(ThreadManagementService.ThreadManagementService, {
                streamDomainEvents: Stream.empty,
              } as never),
              Layer.succeed(ThreadIssueService.ThreadIssueService, {} as never),
              Layer.succeed(ProjectStore.ProjectStoreV2, {} as never),
              Layer.succeed(TextGeneration.TextGeneration, {} as never),
            ),
          ),
          Layer.provide(DocumentText.layer),
          Layer.provide(configLayer),
          Layer.provide(nodeLayer),
          Layer.provide(sqliteLayer.pipe(Layer.provide(nodeLayer))),
        );
        const layers = Layer.mergeAll(
          makeServiceLayers({
            baseDir,
            shell: makeShell(),
            watchdog: makeWatchdogSnapshot(),
            overview: makeRouterOverview(),
            memory: makeMemorySummary(),
          }),
          workItemsLayer,
          sqliteLayer.pipe(Layer.provide(nodeLayer)),
        );

        yield* Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const encodeItem = Schema.encodeEffect(Schema.fromJsonString(WorkItem));
          const projectId = ProjectId.make("project:1");
          const makeDeliveryItem = (
            id: string,
            issueNumber: number,
            blocker: boolean,
            syncError: string | undefined,
            updatedAt: string,
          ) => ({
            id: WorkItemId.make(id),
            projectId,
            title: `Delivery ${id}`,
            description: "Goal",
            constraints: [],
            acceptanceCriteria: [],
            specRevision: 1,
            version: 1,
            status: "todo" as const,
            priority: "P1" as const,
            archived: false,
            sources: [],
            executions: [],
            submission: null,
            acceptedAt: null,
            createdAt: updatedAt,
            updatedAt,
            delivery: {
              issue: {
                provider: "github" as const,
                repository: "acme/app",
                id: String(issueNumber),
                url: `https://github.com/acme/app/issues/${issueNumber}`,
              },
              scope: {
                revision: 1,
                confirmedRevision: blocker ? null : 1,
                requiredPullRequests: ["https://github.com/acme/app/pull/1"],
                changedServices: [],
              },
              evidence: {
                pullRequests: [],
                releases: [],
                planIds: [],
                anomaly: null,
              },
              ...(syncError === undefined ? {} : { syncError }),
            },
          });
          let expectedNeedsConfirmation = 0;
          let expectedSyncError = 0;
          for (let index = 0; index < 205; index += 1) {
            const blocker = index % 3 === 0 || index === 199 || index === 200 || index === 201;
            const syncError =
              blocker && index % 2 === 0 ? "sync timeout at /Users/alice/secret" : undefined;
            if (blocker) {
              if (syncError === undefined) expectedNeedsConfirmation += 1;
              else expectedSyncError += 1;
            }
            const item = makeDeliveryItem(
              `work:delivery:${String(index).padStart(3, "0")}`,
              index,
              blocker,
              syncError,
              `2026-01-01T00:00:${String(index % 60).padStart(2, "0")}.000Z`,
            );
            const json = yield* encodeItem(item);
            yield* sql`INSERT INTO work_items (id, project_id, updated_at, active_count, item_json)
            VALUES (${item.id}, ${item.projectId}, ${item.updatedAt}, 0, ${json})`;
          }

          const summary = yield* readBotDiagnostics();
          assert.isAbove(expectedNeedsConfirmation, 0);
          assert.isAbove(expectedSyncError, 0);
          assert.equal(
            summary.bot.openDeliveryBlockerCount,
            expectedNeedsConfirmation + expectedSyncError,
          );
          assert.deepStrictEqual(summary.bot.deliveryBlockerReasonCounts, {
            needs_confirmation: expectedNeedsConfirmation,
            sync_error: expectedSyncError,
          });
        }).pipe(Effect.provide(layers));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const collectPaths = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const out: Array<string> = [];
  const walk = (dir: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const entries = (yield* fs
        .readDirectory(dir)
        .pipe(Effect.orElseSucceed(() => []))).toSorted();
      for (const entry of entries) {
        const full = path.join(dir, entry);
        const stat = yield* fs.stat(full).pipe(Effect.orElseSucceed(() => null));
        if (stat === null) continue;
        out.push(`${path.relative(root, full)}|${stat.type}`);
        if (stat.type === "Directory") yield* walk(full);
      }
    });
  yield* walk(root);
  return out;
});

const settingsFixture = {
  botEnabled: true,
  botThreadId: "bot:main",
  botGlobalSupervision: true,
  botAutoRemediate: false,
  botWatchedThreadIds: ["thread:1", "thread:2"],
  botExcludedThreadIds: ["thread:3"],
};

const watchdogStateFixture = {
  version: 1,
  targets: [
    {
      threadId: "thread:healthy",
      title: SECRET_TITLE,
      targetKind: "supervised_thread",
      healthStatus: "healthy",
      circuitState: "closed",
      faultKind: null,
      recoveryCount: 0,
      lastErrorFingerprint: "fp-secret",
      lastErrorSummary: SECRET_ERROR,
      fingerprintCounts: {},
      nextRetryAtMs: null,
      mutedUntilMs: null,
      confirmationReason: null,
      lastObservedFailureRunId: null,
      lastRecoveredAtMs: null,
    },
    {
      threadId: "thread:degraded",
      title: SECRET_TITLE,
      targetKind: "supervised_thread",
      healthStatus: "degraded",
      circuitState: "open",
      faultKind: "silent_stall",
      recoveryCount: 2,
      lastErrorFingerprint: "fp-secret",
      lastErrorSummary: SECRET_ERROR,
      fingerprintCounts: { "fp-secret": 2 },
      nextRetryAtMs: 1_700_000_000_000,
      mutedUntilMs: null,
      confirmationReason: `confirm ${SECRET_ERROR}`,
      lastObservedFailureRunId: null,
      lastRecoveredAtMs: null,
    },
    {
      threadId: "thread:muted",
      title: SECRET_TITLE,
      targetKind: "supervised_thread",
      healthStatus: "muted",
      circuitState: "closed",
      faultKind: null,
      recoveryCount: 0,
      lastErrorFingerprint: null,
      lastErrorSummary: null,
      fingerprintCounts: {},
      nextRetryAtMs: null,
      mutedUntilMs: FUTURE_MUTED_UNTIL_MS,
      confirmationReason: null,
      lastObservedFailureRunId: null,
      lastRecoveredAtMs: null,
    },
    {
      threadId: "thread:expired-mute",
      title: SECRET_TITLE,
      targetKind: "supervised_thread",
      healthStatus: "muted",
      circuitState: "closed",
      faultKind: null,
      recoveryCount: 0,
      lastErrorFingerprint: null,
      lastErrorSummary: null,
      fingerprintCounts: {},
      nextRetryAtMs: null,
      mutedUntilMs: PAST_MUTED_UNTIL_MS,
      confirmationReason: null,
      lastObservedFailureRunId: null,
      lastRecoveredAtMs: null,
    },
    {
      threadId: "bot:main",
      title: SECRET_TITLE,
      targetKind: "bot_router",
      healthStatus: "degraded",
      circuitState: "closed",
      faultKind: "bot_self_unhealthy",
      recoveryCount: 1,
      lastErrorFingerprint: "fp-secret",
      lastErrorSummary: SECRET_ERROR,
      fingerprintCounts: {},
      nextRetryAtMs: null,
      mutedUntilMs: null,
      confirmationReason: null,
      lastObservedFailureRunId: null,
      lastRecoveredAtMs: 1_700_000_000_000,
    },
  ],
};

const inboxStateFixture = {
  version: 1,
  entries: [
    {
      id: "bot-router-inbox:1",
      kind: "lane_attention",
      dedupeKey: "lane:1",
      targetThreadId: "thread:1",
      targetTitle: SECRET_TITLE,
      laneThreadId: "bot:lane:thread:1",
      summary: SECRET_ERROR,
      detail: SECRET_USER_MESSAGE,
      requestId: null,
      createdAtMs: 1_700_000_000_000,
      resolvedAtMs: null,
      updatedSeq: 1,
      watchdog: { faultKind: "silent_stall", withheldReason: SECRET_ERROR },
      laneAttention: { reason: "lane_blocker", detail: SECRET_ERROR },
    },
    {
      id: "bot-router-inbox:2",
      kind: "watchdog_circuit_open",
      dedupeKey: "watchdog:2",
      targetThreadId: "thread:2",
      targetTitle: SECRET_TITLE,
      laneThreadId: null,
      summary: SECRET_ERROR,
      detail: null,
      requestId: null,
      createdAtMs: 1_700_000_001_000,
      resolvedAtMs: null,
      updatedSeq: 2,
    },
    {
      id: "bot-router-inbox:3",
      kind: "mention",
      dedupeKey: "mention:3",
      targetThreadId: "thread:3",
      targetTitle: SECRET_TITLE,
      laneThreadId: null,
      summary: SECRET_USER_MESSAGE,
      detail: null,
      requestId: null,
      createdAtMs: 1_700_000_002_000,
      resolvedAtMs: 1_700_000_003_000,
      updatedSeq: 3,
    },
  ],
};

const laneMarkdown = (input: {
  readonly targetThreadId: string;
  readonly laneThreadId: string;
  readonly status: string;
  readonly updatedAt?: string;
}) =>
  [
    `# Bot Lane: ${SECRET_TITLE}`,
    "",
    `- Thread ID: ${input.targetThreadId}`,
    `- Lane Thread ID: ${input.laneThreadId}`,
    "- Project ID: project:1",
    `- Branch: ${SECRET_BRANCH}`,
    `- Status: ${input.status}`,
    `- Updated At: ${input.updatedAt ?? "2026-12-30T00:00:00.000Z"}`,
    "",
    "## Goal",
    "",
    SECRET_LANE_GOAL,
    "",
    "## User Constraints",
    "",
    SECRET_LANE_CONSTRAINT,
    "",
    "## Checkpoints & Progress",
    "",
    `- Progress: ${SECRET_LANE_PROGRESS}`,
    "",
    "## Watchdog State",
    "",
    `- Last error summary: ${SECRET_ERROR}`,
    "",
  ].join("\n");

describe("readLocalBotDiagnostics", () => {
  it.effect("degrades safely on an empty directory without creating any files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-local-empty-" });
      const before = yield* collectPaths(baseDir);

      const summary = yield* readLocalBotDiagnostics({
        baseDir,
        settingsPath: path.join(baseDir, "userdata", "settings.json"),
        server: { running: false, pid: null, version: null },
      });

      assert.doesNotThrow(() => decodeSummary(summary));
      assert.equal(summary.source, "local-files");
      assert.equal(summary.bot.enabled, true);
      assert.equal(summary.bot.configured, false);
      assert.equal(summary.bot.botThreadId, null);
      assert.equal(summary.bot.memory.exists, false);
      assert.equal(summary.watchdog, null);
      assert.equal(summary.inbox, null);
      assert.equal(summary.lanes, null);
      assert.deepStrictEqual(yield* collectPaths(baseDir), before);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("parses persisted files read-only without leaking secrets or writing", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-local-full-" });
      const settingsDir = path.join(baseDir, "userdata");
      const settingsPath = path.join(settingsDir, "settings.json");
      yield* fs.makeDirectory(settingsDir, { recursive: true });
      yield* fs.writeFileString(settingsPath, JSON.stringify(settingsFixture, null, 2));

      const botDir = path.join(baseDir, "scratch", "bot");
      const lanesDir = path.join(botDir, "lanes");
      yield* fs.makeDirectory(lanesDir, { recursive: true });
      yield* fs.writeFileString(path.join(botDir, "MEMORY.md"), `# Memory\n${SECRET_MEMORY}\n`);
      yield* fs.writeFileString(
        path.join(botDir, "watchdog-state.json"),
        JSON.stringify(watchdogStateFixture, null, 2),
      );
      yield* fs.writeFileString(
        path.join(botDir, "router-inbox-state.json"),
        JSON.stringify(inboxStateFixture, null, 2),
      );
      yield* fs.writeFileString(
        path.join(lanesDir, "thread-a.md"),
        laneMarkdown({
          targetThreadId: "thread:a",
          laneThreadId: "bot:lane:thread:a",
          status: "running",
        }),
      );
      yield* fs.writeFileString(
        path.join(lanesDir, "thread-b.md"),
        laneMarkdown({
          targetThreadId: "thread:b",
          laneThreadId: "-",
          status: "failed",
        }),
      );

      const before = yield* collectPaths(baseDir);
      const settingsBefore = yield* fs.readFileString(settingsPath);

      const summary = yield* readLocalBotDiagnostics({
        baseDir,
        settingsPath,
        server: { running: false, pid: null, version: null },
      });

      assert.doesNotThrow(() => decodeSummary(summary));
      assert.equal(summary.source, "local-files");
      assert.equal(summary.bot.enabled, true);
      assert.equal(summary.bot.configured, true);
      assert.equal(summary.bot.botThreadId, ThreadId.make("bot:main"));
      assert.equal(summary.bot.globalSupervision, true);
      assert.equal(summary.bot.autoRemediate, false);
      assert.equal(summary.bot.watchedThreadCount, 2);
      assert.equal(summary.bot.excludedThreadCount, 1);
      assert.equal(summary.bot.supervisedThreadCount, null);
      assert.equal(summary.bot.supervisedStatusCounts, null);
      assert.equal(summary.bot.pendingApprovalCount, null);
      assert.equal(summary.bot.pendingUserInputCount, null);
      assert.equal(summary.bot.watchedPullRequestCount, null);
      assert.equal(summary.bot.openDeliveryBlockerCount, null);
      assert.equal(summary.bot.deliveryBlockerReasonCounts, null);
      assert.equal(summary.bot.openTodoCount, null);
      assert.equal(summary.bot.memory.exists, true);
      assert.equal(summary.bot.memory.totalActive, null);
      assert.equal(summary.bot.memory.pinnedCount, null);

      assert.isNotNull(summary.watchdog);
      const watchdog = summary.watchdog!;
      assert.equal(watchdog.enabled, true);
      assert.equal(watchdog.targetCount, 4);
      assert.equal(watchdog.recentLogCount, null);
      assert.equal(watchdog.recentLogActionCounts, null);
      assert.deepStrictEqual(watchdog.healthCounts, { healthy: 2, degraded: 1, muted: 1 });
      assert.equal(watchdog.openCircuitCount, 1);
      assert.equal(watchdog.mutedCount, 1);
      assert.equal(watchdog.unhealthyTargets.length, 2);
      assert.equal(watchdog.unhealthyTargets[0]?.threadId, ThreadId.make("thread:degraded"));
      assert.equal(watchdog.unhealthyTargets[0]?.hasConfirmationReason, true);
      assert.equal(watchdog.unhealthyTargets[1]?.threadId, ThreadId.make("thread:muted"));
      assert.equal(watchdog.unhealthyTargets[1]?.muted, true);
      assert.equal(watchdog.unhealthyTargets[1]?.mutedUntil, FUTURE_MUTED_UNTIL);
      assert.equal(watchdog.botTarget?.threadId, ThreadId.make("bot:main"));
      assert.equal(watchdog.botTarget?.faultKind, "bot_self_unhealthy");
      assert.equal(watchdog.botTarget?.lastRecoveredAt, "2023-11-14T22:13:20.000Z");
      assert.equal(watchdog.updatedAt !== null, true);

      assert.isNotNull(summary.inbox);
      const inbox = summary.inbox!;
      assert.equal(inbox.unresolvedCount, 2);
      assert.equal(inbox.resolvedCount, 1);
      assert.deepStrictEqual(inbox.byKind, {
        lane_attention: 1,
        watchdog_circuit_open: 1,
      });
      assert.equal(inbox.items.length, 2);
      assert.equal(inbox.items[0]?.kind, "watchdog_circuit_open");
      assert.equal(inbox.items[1]?.kind, "lane_attention");
      assert.equal(inbox.items[1]?.watchdogFaultKind, "silent_stall");
      assert.equal(inbox.items[1]?.laneAttentionReason, "lane_blocker");
      assert.equal(inbox.items[1]?.createdAt, "2023-11-14T22:13:20.000Z");

      assert.isNotNull(summary.lanes);
      const lanes = summary.lanes!;
      assert.equal(lanes.totalLaneCount, 2);
      assert.equal(lanes.activeLaneCount, null);
      assert.equal(lanes.failedLaneCount, null);
      assert.equal(lanes.failedTargetCount, 1);
      assert.equal(lanes.totalBypassedEventCount, null);
      assert.equal(lanes.totalEscalatedEventCount, null);
      assert.equal(lanes.byLaneStatus, null);
      assert.equal(lanes.items.length, 2);
      assert.equal(lanes.items[0]?.targetThreadId, ThreadId.make("thread:a"));
      assert.equal(lanes.items[0]?.laneThreadId, ThreadId.make("bot:lane:thread:a"));
      assert.equal(lanes.items[0]?.laneExists, null);
      assert.equal(lanes.items[0]?.laneStatus, null);
      assert.equal(lanes.items[0]?.targetStatus, "running");
      assert.equal(lanes.items[0]?.bypassedEventCount, null);
      assert.equal(lanes.items[0]?.escalatedEventCount, null);
      assert.equal(lanes.items[0]?.lastEventAt, null);
      assert.equal(lanes.items[0]?.fileUpdatedAt, "2026-12-30T00:00:00.000Z");
      assert.equal(lanes.items[1]?.laneThreadId, null);
      assert.equal(lanes.items[1]?.laneExists, null);
      assert.equal(lanes.items[1]?.laneStatus, null);
      assert.equal(lanes.items[1]?.targetStatus, "failed");
      assert.equal(lanes.items[1]?.fileUpdatedAt, "2026-12-30T00:00:00.000Z");

      assertNoSecrets(JSON.stringify(summary), "local diagnostics JSON");
      assertNoSecrets(formatBotDiagnosticsText(summary), "local diagnostics text");
      assert.deepStrictEqual(yield* collectPaths(baseDir), before);
      assert.equal(yield* fs.readFileString(settingsPath), settingsBefore);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("fails closed on corrupt persisted settings and state files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-local-corrupt-" });
      const settingsDir = path.join(baseDir, "userdata");
      const settingsPath = path.join(settingsDir, "settings.json");
      yield* fs.makeDirectory(settingsDir, { recursive: true });
      yield* fs.writeFileString(settingsPath, "{not valid json");
      const botDir = path.join(baseDir, "scratch", "bot");
      yield* fs.makeDirectory(botDir, { recursive: true });
      yield* fs.writeFileString(path.join(botDir, "watchdog-state.json"), "{broken");
      yield* fs.writeFileString(path.join(botDir, "router-inbox-state.json"), "[not json");

      const summary = yield* readLocalBotDiagnostics({
        baseDir,
        settingsPath,
        server: { running: false, pid: null, version: null },
      });

      assert.doesNotThrow(() => decodeSummary(summary));
      assert.equal(summary.source, "local-files");
      assert.equal(summary.bot.enabled, false);
      assert.equal(summary.bot.configured, false);
      assert.equal(summary.watchdog, null);
      assert.equal(summary.inbox, null);
      const text = formatBotDiagnosticsText(summary);
      assert.include(text, "Watchdog: unavailable");
      assert.include(text, "Inbox: unavailable");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "accepts lenient settings with comments and trailing commas, and fails closed otherwise",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-local-settings-" });
        const readWithSettings = (baseDir: string) =>
          readLocalBotDiagnostics({
            baseDir,
            settingsPath: path.join(baseDir, "settings.json"),
            server: { running: false, pid: null, version: null },
          });

        const lenientDir = path.join(root, "lenient");
        yield* fs.makeDirectory(lenientDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(lenientDir, "settings.json"),
          `{
          // Bot config with comments and a trailing comma
          "botEnabled": true,
          "botThreadId": "bot:main",
          "botGlobalSupervision": true,
        }`,
        );
        const lenient = yield* readWithSettings(lenientDir);
        assert.doesNotThrow(() => decodeSummary(lenient));
        assert.equal(lenient.bot.enabled, true);
        assert.equal(lenient.bot.botThreadId, "bot:main");
        assert.equal(lenient.bot.globalSupervision, true);

        const invalidDir = path.join(root, "invalid");
        yield* fs.makeDirectory(invalidDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(invalidDir, "settings.json"),
          JSON.stringify({
            botEnabled: true,
            botThreadId: "bot:main",
            continueThreadsAfterServerUpdate: "not-a-boolean",
          }),
        );
        const invalid = yield* readWithSettings(invalidDir);
        assert.doesNotThrow(() => decodeSummary(invalid));
        assert.equal(invalid.bot.enabled, false);
        assert.equal(invalid.bot.botThreadId, null);

        const unreadableDir = path.join(root, "unreadable");
        yield* fs.makeDirectory(path.join(unreadableDir, "settings.json"), {
          recursive: true,
        });
        const unreadable = yield* readWithSettings(unreadableDir);
        assert.doesNotThrow(() => decodeSummary(unreadable));
        assert.equal(unreadable.bot.enabled, false);
        assert.equal(unreadable.bot.configured, false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("treats unsupported state versions and missing required fields as unavailable", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-local-schema-" });
      const botDir = path.join(baseDir, "scratch", "bot");
      yield* fs.makeDirectory(botDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(botDir, "watchdog-state.json"),
        JSON.stringify({ version: 999, targets: [] }),
      );
      yield* fs.writeFileString(
        path.join(botDir, "router-inbox-state.json"),
        JSON.stringify({
          version: 1,
          entries: [
            {
              id: "bot-router-inbox:1",
              kind: "mention",
              dedupeKey: "mention:1",
              targetThreadId: "thread:1",
              targetTitle: SECRET_TITLE,
              laneThreadId: null,
              summary: SECRET_ERROR,
              detail: null,
              requestId: null,
              createdAtMs: 1_700_000_000_000,
              updatedSeq: 1,
            },
          ],
        }),
      );
      const summary = yield* readLocalBotDiagnostics({
        baseDir,
        settingsPath: path.join(baseDir, "settings.json"),
        server: { running: false, pid: null, version: null },
      });
      assert.doesNotThrow(() => decodeSummary(summary));
      assert.equal(summary.watchdog, null);
      assert.equal(summary.inbox, null);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("orders inbox items by priority then newest first before trimming", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-local-inbox-order-" });
      const botDir = path.join(baseDir, "scratch", "bot");
      yield* fs.makeDirectory(botDir, { recursive: true });
      const entries = Array.from({ length: 21 }, (_, index) => ({
        id: `bot-router-inbox:${index + 1}`,
        kind: "mention",
        dedupeKey: `mention:${index + 1}`,
        targetThreadId: "thread:1",
        targetTitle: SECRET_TITLE,
        laneThreadId: null,
        summary: SECRET_ERROR,
        detail: null,
        requestId: null,
        createdAtMs: 1_700_000_000_000 + index,
        resolvedAtMs: null,
        updatedSeq: index + 1,
      }));
      yield* fs.writeFileString(
        path.join(botDir, "router-inbox-state.json"),
        JSON.stringify({ version: 1, entries }),
      );
      const summary = yield* readLocalBotDiagnostics({
        baseDir,
        settingsPath: path.join(baseDir, "settings.json"),
        server: { running: false, pid: null, version: null },
      });
      const inbox = summary.inbox!;
      assert.equal(inbox.unresolvedCount, 21);
      assert.equal(inbox.items.length, 20);
      assert.equal(inbox.items[0]?.id, "bot-router-inbox:21");
      assert.equal(inbox.items[19]?.id, "bot-router-inbox:2");
      assert.notInclude(
        inbox.items.map((item) => item.id),
        "bot-router-inbox:1",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("filters unsafe identifiers and unknown statuses in local files", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-local-unsafe-" });
      const botDir = path.join(baseDir, "scratch", "bot");
      const lanesDir = path.join(botDir, "lanes");
      yield* fs.makeDirectory(lanesDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(lanesDir, "good.md"),
        laneMarkdown({
          targetThreadId: "thread:good",
          laneThreadId: "bot:lane:thread:good",
          status: "https://tracker.invalid/private",
        }),
      );
      yield* fs.writeFileString(
        path.join(lanesDir, "bad-id.md"),
        laneMarkdown({
          targetThreadId: "/Users/alice/private",
          laneThreadId: "-",
          status: "running",
        }),
      );
      yield* fs.writeFileString(
        path.join(lanesDir, "bad-lane-id.md"),
        laneMarkdown({
          targetThreadId: "thread:good2",
          laneThreadId: "https://tracker.invalid/lane",
          status: "running",
        }),
      );
      yield* fs.writeFileString(
        path.join(lanesDir, "bad-failed.md"),
        laneMarkdown({
          targetThreadId: "/Users/alice/private",
          laneThreadId: "-",
          status: "failed",
        }),
      );
      yield* fs.writeFileString(
        path.join(botDir, "router-inbox-state.json"),
        JSON.stringify({
          version: 1,
          entries: [
            {
              id: "../secret",
              kind: "mention",
              dedupeKey: "mention:bad",
              targetThreadId: "thread:1",
              targetTitle: SECRET_TITLE,
              laneThreadId: null,
              summary: SECRET_ERROR,
              detail: null,
              requestId: null,
              createdAtMs: 1_700_000_000_000,
              resolvedAtMs: null,
              updatedSeq: 1,
            },
            {
              id: "bot-router-inbox:ok",
              kind: "mention",
              dedupeKey: "mention:ok",
              targetThreadId: "/Users/alice/private",
              targetTitle: SECRET_TITLE,
              laneThreadId: "https://tracker.invalid/lane",
              summary: SECRET_ERROR,
              detail: null,
              requestId: null,
              createdAtMs: 1_700_000_001_000,
              resolvedAtMs: null,
              updatedSeq: 2,
            },
          ],
        }),
      );
      const summary = yield* readLocalBotDiagnostics({
        baseDir,
        settingsPath: path.join(baseDir, "settings.json"),
        server: { running: false, pid: null, version: null },
      });
      assert.doesNotThrow(() => decodeSummary(summary));
      const lanes = summary.lanes!;
      assert.equal(lanes.totalLaneCount, 4);
      assert.equal(lanes.failedTargetCount, 1);
      assert.equal(lanes.items.length, 2);
      assert.equal(lanes.items[0]?.targetThreadId, "thread:good2");
      assert.equal(lanes.items[0]?.laneThreadId, null);
      assert.equal(lanes.items[0]?.targetStatus, "running");
      assert.equal(lanes.items[1]?.targetThreadId, "thread:good");
      assert.equal(lanes.items[1]?.targetStatus, null);
      assert.notInclude(
        lanes.items.map((item) => item.targetThreadId),
        "/Users/alice/private",
      );
      assert.equal(summary.inbox?.unresolvedCount, 2);
      assert.deepStrictEqual(summary.inbox?.byKind, { mention: 2 });
      assert.equal(summary.inbox?.items.length, 1);
      assert.equal(summary.inbox?.items[0]?.targetThreadId, null);
      assert.equal(summary.inbox?.items[0]?.laneThreadId, null);
      const serialized = `${JSON.stringify(summary)} ${formatBotDiagnosticsText(summary)}`;
      for (const leak of [
        "/Users/alice/private",
        "tracker.invalid/private",
        "tracker.invalid/lane",
        "../secret",
      ]) {
        assert.notInclude(serialized, leak);
      }
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects out-of-range mutedUntilMs instead of marking targets muted", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-local-muted-" });
      const botDir = path.join(baseDir, "scratch", "bot");
      yield* fs.makeDirectory(botDir, { recursive: true });
      const target = (threadId: string, targetKind: string) => ({
        threadId,
        title: SECRET_TITLE,
        targetKind,
        healthStatus: "muted",
        circuitState: "closed",
        faultKind: null,
        recoveryCount: 0,
        lastErrorFingerprint: null,
        lastErrorSummary: null,
        fingerprintCounts: {},
        nextRetryAtMs: null,
        mutedUntilMs: 1e20,
        confirmationReason: null,
        lastObservedFailureRunId: null,
        lastRecoveredAtMs: null,
      });
      yield* fs.writeFileString(
        path.join(botDir, "watchdog-state.json"),
        JSON.stringify({
          version: 1,
          targets: [
            target("bot:main", "bot_router"),
            target("thread:huge-mute", "supervised_thread"),
          ],
        }),
      );
      const summary = yield* readLocalBotDiagnostics({
        baseDir,
        settingsPath: path.join(baseDir, "settings.json"),
        server: { running: false, pid: null, version: null },
      });
      assert.doesNotThrow(() => decodeSummary(summary));
      const watchdog = summary.watchdog!;
      assert.equal(watchdog.botTarget?.healthStatus, "healthy");
      assert.equal(watchdog.botTarget?.muted, false);
      assert.equal(watchdog.botTarget?.mutedUntil, null);
      assert.equal(watchdog.mutedCount, 0);
      assert.deepStrictEqual(watchdog.healthCounts, { healthy: 1 });
      assert.equal(watchdog.unhealthyTargets.length, 0);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("canonicalizes ISO timestamps and rejects tampered dates and server versions", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-local-iso-" });
      const botDir = path.join(baseDir, "scratch", "bot");
      const lanesDir = path.join(botDir, "lanes");
      yield* fs.makeDirectory(lanesDir, { recursive: true });
      const lanes = [
        {
          file: "offset.md",
          targetThreadId: "thread:offset",
          updatedAt: "2026-12-30T08:00:00+08:00",
          expected: "2026-12-30T00:00:00.000Z",
        },
        {
          file: "tampered.md",
          targetThreadId: "thread:tampered",
          updatedAt: "2026-01-02 (PRIVATE-abc123)",
          expected: null,
        },
      ] as const;
      for (const lane of lanes) {
        yield* fs.writeFileString(
          path.join(lanesDir, lane.file),
          laneMarkdown({
            targetThreadId: lane.targetThreadId,
            laneThreadId: "-",
            status: "running",
            updatedAt: lane.updatedAt,
          }),
        );
      }
      const summary = yield* readLocalBotDiagnostics({
        baseDir,
        settingsPath: path.join(baseDir, "settings.json"),
        server: {
          running: true,
          pid: 123,
          version: "secret-build /Users/alice" as never,
        },
      });
      assert.doesNotThrow(() => decodeSummary(summary));
      assert.equal(summary.server.version, null);
      const laneItems = summary.lanes?.items ?? [];
      assert.deepStrictEqual(
        laneItems.map((item) => [item.targetThreadId, item.fileUpdatedAt]),
        [
          ["thread:offset", lanes[0].expected],
          ["thread:tampered", lanes[1].expected],
        ],
      );
      const serialized = `${JSON.stringify(summary)} ${formatBotDiagnosticsText(summary)}`;
      for (const leak of ["PRIVATE-abc123", "secret-build", "/Users/alice"]) {
        assert.notInclude(serialized, leak);
      }

      const validVersion = yield* readLocalBotDiagnostics({
        baseDir,
        settingsPath: path.join(baseDir, "settings.json"),
        server: { running: true, pid: 123, version: "1.2.3-beta.1+build.5" },
      });
      assert.equal(validVersion.server.version, "1.2.3-beta.1+build.5");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

class BotTestApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.bot) {}

describe("BotHttp diagnostics endpoint", () => {
  it.effect("requires auth and orchestration read scope and returns redacted JSON", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-http-" });
      let mode: "ok" | "noScope" | "noAuth" = "ok";

      const authLayer = Layer.succeed(EnvironmentAuthenticatedAuth, (effect) =>
        Effect.gen(function* () {
          if (mode === "noAuth") {
            return yield* new EnvironmentAuthInvalidError({
              code: "auth_invalid",
              reason: "missing_credential",
              traceId: "test-trace",
            });
          }
          const scopes: ReadonlyArray<AuthEnvironmentScope> =
            mode === "ok" ? [AuthOrchestrationReadScope] : [];
          return yield* effect.pipe(
            Effect.provideService(EnvironmentAuthenticatedPrincipal, {
              sessionId: AuthSessionId.make("test-session"),
              subject: "test",
              method: "bearer-access-token",
              scopes: new Set(scopes),
            }),
          );
        }),
      );
      const services = makeServiceLayers({
        baseDir,
        shell: makeShell(),
        watchdog: makeWatchdogSnapshot(),
        overview: makeRouterOverview(),
        memory: makeMemorySummary(),
      });
      const routes = HttpApiBuilder.layer(BotTestApi).pipe(
        Layer.provide(BotHttp.layer),
        Layer.provideMerge(services),
        Layer.provide(authLayer),
        Layer.provide(HttpPlatform.layer),
        Layer.provide(Etag.layerWeak),
        Layer.provide(NodeServices.layer),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));

      const getDiagnostics = () =>
        Effect.promise(() => handler(new Request("http://localhost/api/bot/diagnostics")));

      const okResponse = yield* getDiagnostics();
      assert.equal(okResponse.status, 200);
      const body = yield* Effect.promise(() => okResponse.json());
      const summary = decodeSummary(body);
      assert.equal(summary.source, "live-server");
      assert.equal(summary.bot.supervisedThreadCount, 1);
      assertNoSecrets(JSON.stringify(body), "HTTP diagnostics JSON");

      mode = "noScope";
      const forbidden = yield* getDiagnostics();
      assert.equal(forbidden.status, 403);

      mode = "noAuth";
      const unauthorized = yield* getDiagnostics();
      assert.equal(unauthorized.status, 401);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const unexpectedNetworkProbe = Effect.die("unexpected network probe");
const noNetworkLayer = Layer.succeed(NetService.NetService, {
  canListenOnHost: () => unexpectedNetworkProbe,
  probeListenOnHost: () => unexpectedNetworkProbe,
  isPortAvailableOnLoopback: () => unexpectedNetworkProbe,
  hasListenerOnHost: () => unexpectedNetworkProbe,
  reserveLoopbackPort: () => unexpectedNetworkProbe,
  findAvailablePort: () => unexpectedNetworkProbe,
} satisfies NetService.NetServiceShape);

const layerCliRuntime = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, noNetworkLayer);

const runBotCli = (
  args: ReadonlyArray<string>,
  env: Record<string, string> = {},
  httpClient = FetchHttpClient.layer,
) =>
  Effect.gen(function* () {
    yield* Command.runWith(botCommand, { version: "0.0.0" })(args);
    return (yield* TestConsole.logLines).filter((line): line is string => typeof line === "string");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerCliRuntime,
        httpClient,
        Layer.fresh(TestConsole.layer),
        ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
      ),
    ),
  );

const assertProbeFallback = Effect.fnUntraced(function* (
  port: number,
  httpClient = FetchHttpClient.layer,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-cli-probe-" });
  const auth = yield* Layer.build(
    EnvironmentAuth.layerRuntime.pipe(
      Layer.provide(ServerConfig.layerTest(baseDir, baseDir)),
      Layer.provide(NodeCrypto.layer),
    ),
  );
  const sql = Context.get(auth, SqlClient.SqlClient);
  const sessions = sql<{ count: number }>`SELECT COUNT(*) AS count FROM auth_sessions`;
  assert.equal((yield* sessions)[0]?.count, 0);
  const state = yield* makePersistedServerRuntimeState({
    config: { host: "127.0.0.1", devUrl: undefined },
    port,
  });
  yield* persistServerRuntimeState({
    path: path.join(baseDir, "userdata", "server-runtime.json"),
    state: { ...state, pid: process.pid, serverVersion: "secret-build /Users/alice" },
  });

  const before = yield* collectPaths(baseDir);
  const files = new Map<string, Uint8Array>();
  for (const entry of yield* fs.readDirectory(baseDir, { recursive: true })) {
    const file = path.join(baseDir, entry);
    if ((yield* fs.stat(file)).type === "File") files.set(file, yield* fs.readFile(file));
  }
  const lines = yield* runBotCli(["status", "--base-dir", baseDir, "--json"], {}, httpClient);
  for (const [file, bytes] of files) {
    assert.isTrue(Buffer.from(yield* fs.readFile(file)).equals(bytes), file);
  }
  assert.equal((yield* sessions)[0]?.count, 0);
  assert.deepStrictEqual(yield* collectPaths(baseDir), before);
  const jsonText = lines.findLast((line) => line.trimStart().startsWith("{")) ?? "";
  const parsed = decodeSummary(JSON.parse(jsonText));
  assert.equal(parsed.source, "local-files");
  assert.equal(parsed.server.running, true);
  assert.equal(parsed.server.version, null);
  assert.notInclude(jsonText, "secret-build");
  assert.equal(parsed.bot.enabled, true);
  assert.equal(parsed.watchdog, null);
});

describe("t3 bot status CLI", () => {
  it.effect("prints offline JSON and text without secrets or writes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-cli-" });
      const settingsDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(settingsDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(settingsDir, "settings.json"),
        JSON.stringify(settingsFixture, null, 2),
      );
      const botDir = path.join(baseDir, "scratch", "bot");
      const lanesDir = path.join(botDir, "lanes");
      yield* fs.makeDirectory(lanesDir, { recursive: true });
      yield* fs.writeFileString(path.join(botDir, "MEMORY.md"), SECRET_MEMORY);
      yield* fs.writeFileString(
        path.join(botDir, "watchdog-state.json"),
        JSON.stringify(watchdogStateFixture, null, 2),
      );
      yield* fs.writeFileString(
        path.join(botDir, "router-inbox-state.json"),
        JSON.stringify(inboxStateFixture, null, 2),
      );
      yield* fs.writeFileString(
        path.join(lanesDir, "thread-a.md"),
        laneMarkdown({
          targetThreadId: "thread:a",
          laneThreadId: "bot:lane:thread:a",
          status: "running",
        }),
      );
      const before = yield* collectPaths(baseDir);

      const jsonLines = yield* runBotCli(["status", "--base-dir", baseDir, "--offline", "--json"]);
      const jsonText = jsonLines.findLast((line) => line.trimStart().startsWith("{")) ?? "";
      assert.isTrue(jsonText.length > 0);
      const parsed = decodeSummary(JSON.parse(jsonText));
      assert.equal(parsed.source, "local-files");
      assert.equal(parsed.server.running, false);
      assert.equal(parsed.bot.botThreadId, ThreadId.make("bot:main"));
      assert.equal(parsed.watchdog?.targetCount, 4);
      assert.equal(parsed.inbox?.unresolvedCount, 2);
      assert.equal(parsed.lanes?.totalLaneCount, 1);
      assertNoSecrets(jsonText, "CLI JSON output");

      const textLines = yield* runBotCli(["status", "--base-dir", baseDir, "--offline"]);
      const text = textLines.find((line) => line.includes("Bot diagnostics")) ?? "";
      assert.include(text, "source: local-files");
      assert.include(text, "Watchdog");
      assert.include(text, "Inbox");
      assert.include(text, "Lanes");
      assertNoSecrets(text, "CLI text output");

      assert.deepStrictEqual(yield* collectPaths(baseDir), before);
      assert.isFalse(yield* fs.exists(path.join(settingsDir, "statev2.sqlite")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("--offline and stopped-server status never probe the network", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-cli-no-network-" });
      const userdata = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(userdata, { recursive: true });
      const state = yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 49152,
      });
      yield* persistServerRuntimeState({
        path: path.join(userdata, "server-runtime.json"),
        state: { ...state, pid: process.pid },
      });

      const offlineLines = yield* runBotCli([
        "status",
        "--base-dir",
        baseDir,
        "--offline",
        "--json",
      ]);
      const offlineJson = offlineLines.findLast((line) => line.trimStart().startsWith("{")) ?? "";
      const offline = decodeSummary(JSON.parse(offlineJson));
      assert.equal(offline.source, "local-files");
      assert.equal(offline.server.running, true);
      assert.equal(offline.server.pid, process.pid);

      yield* fs.remove(path.join(userdata, "server-runtime.json"));
      const stoppedLines = yield* runBotCli(["status", "--base-dir", baseDir, "--json"]);
      const stoppedJson = stoppedLines.findLast((line) => line.trimStart().startsWith("{")) ?? "";
      const stopped = decodeSummary(JSON.parse(stoppedJson));
      assert.equal(stopped.source, "local-files");
      assert.equal(stopped.server.running, false);
      assert.equal(stopped.server.pid, null);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("formatBotDiagnosticsText renders empty sections cleanly", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-format-" });
      const summary = yield* readLocalBotDiagnostics({
        baseDir,
        settingsPath: path.join(baseDir, "settings.json"),
        server: { running: false, pid: null, version: null },
      });
      const text = formatBotDiagnosticsText(summary);
      assert.include(text, "Watchdog: unavailable");
      assert.include(text, "Inbox: unavailable");
      assert.include(text, "Lanes: unavailable");
      assert.isDefined(botStatusCommand);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("falls back without issuing a session when the recorded live server is unreachable", () =>
    Effect.gen(function* () {
      const port = yield* Effect.callback<number>((resume) => {
        const probe = NodeHttp.createServer();
        probe.listen(0, "127.0.0.1", () => {
          const address = probe.address();
          if (address === null || typeof address === "string") {
            probe.close();
            resume(Effect.die(new Error("Expected a TCP address")));
            return;
          }
          const { port: freePort } = address;
          probe.close(() => resume(Effect.succeed(freePort)));
        });
      });
      yield* assertProbeFallback(port);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([200, 404, 302])(
    "falls back after HTTP %s without credentials, redirects or writes",
    (status) =>
      Effect.gen(function* () {
        const requests: Array<{ url: string; authenticated: boolean }> = [];
        const server = yield* Layer.build(
          HttpRouter.serve(
            HttpRouter.add("GET", "/*", (request) => {
              requests.push({
                url: request.url,
                authenticated: request.headers.authorization !== undefined,
              });
              return Effect.succeed(
                request.url === "/redirect-target"
                  ? HttpServerResponse.empty({ status: 401 })
                  : HttpServerResponse.empty({
                      status,
                      headers: status === 302 ? { location: "/redirect-target" } : {},
                    }),
              );
            }),
            { disableListenLog: true, disableLogger: true },
          ).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
        );
        const origin = HttpServer.formatAddress(Context.get(server, HttpServer.HttpServer).address);
        yield* assertProbeFallback(Number(new URL(origin).port));
        assert.deepStrictEqual(requests, [{ url: "/api/bot/diagnostics", authenticated: false }]);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("falls back after a two-second probe timeout without credentials or writes", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const authenticated: Array<boolean> = [];
      const client = HttpClient.make((request) => {
        authenticated.push(request.headers.authorization !== undefined);
        return Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never));
      });
      const running = yield* assertProbeFallback(
        5733,
        Layer.succeed(HttpClient.HttpClient, client),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(running);
      assert.deepStrictEqual(authenticated, [false]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each(["zero-byte", "unmigrated", "open WAL", "closed WAL"] as const)(
    "leaves the %s database untouched after an unauthenticated diagnostics probe",
    (database) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-unmigrated-" });
        const stateDir = path.join(baseDir, "userdata");
        const secretsDir = path.join(stateDir, "secrets");
        yield* fs.makeDirectory(secretsDir, { recursive: true });
        yield* fs.writeFileString(path.join(stateDir, "environment-id"), "test-environment");
        yield* fs.writeFile(path.join(secretsDir, "server-signing-key.bin"), new Uint8Array(32));
        const dbPath = path.join(stateDir, "statev2.sqlite");
        if (database === "zero-byte") {
          yield* fs.writeFile(dbPath, new Uint8Array());
        } else {
          const setup = Effect.gen(function* () {
            const db = yield* Layer.build(NodeSqliteClient.layer({ filename: dbPath }));
            const sql = Context.get(db, SqlClient.SqlClient);
            if (database !== "unmigrated") yield* sql`PRAGMA journal_mode = WAL`;
            yield* sql`CREATE TABLE sentinel (id INTEGER)`;
          });
          yield* database === "open WAL" ? setup : Effect.scoped(setup);
        }

        const authenticated: Array<boolean> = [];
        const server = yield* Layer.build(
          HttpRouter.serve(
            HttpRouter.add("GET", "/api/bot/diagnostics", (request) => {
              authenticated.push(request.headers.authorization !== undefined);
              return Effect.succeed(HttpServerResponse.empty({ status: 401 }));
            }),
            { disableListenLog: true, disableLogger: true },
          ).pipe(Layer.provideMerge(NodeHttpServer.layerTest)),
        );
        const origin = HttpServer.formatAddress(Context.get(server, HttpServer.HttpServer).address);
        const state = yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: Number(new URL(origin).port),
        });
        yield* persistServerRuntimeState({
          path: path.join(stateDir, "server-runtime.json"),
          state: { ...state, pid: process.pid },
        });
        const before = yield* collectPaths(baseDir);
        const bytes = yield* fs.readFile(dbPath);
        const lines = yield* runBotCli(["status", "--base-dir", baseDir, "--json"]);
        const json = lines.findLast((line) => line.trimStart().startsWith("{")) ?? "";
        assert.equal(decodeSummary(JSON.parse(json)).source, "local-files");
        assert.deepStrictEqual(authenticated, [false]);
        assert.deepStrictEqual(yield* collectPaths(baseDir), before);
        assert.deepStrictEqual(yield* fs.readFile(dbPath), bytes);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each(["userdata", "dev"] as const)(
    "uses %s for offline and live HTTP diagnostics without probing ports",
    (directory) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-cli-live-" });
        const baseDir = path.join(home, ".t3");
        const stateDir = path.join(baseDir, directory);
        const explicit = directory === "userdata";
        const flags = explicit ? ["--base-dir", baseDir] : [];
        const env = {
          VITE_DEV_SERVER_URL: "http://127.0.0.1:5733",
          T3CODE_DEV_AUTH_TOKEN: "server-token-for-dev-diagnostics-tests",
        };
        yield* fs.makeDirectory(stateDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(stateDir, "settings.json"),
          JSON.stringify(settingsFixture),
        );
        const config = yield* resolveCliAuthConfig(
          { baseDir: explicit ? Option.some(baseDir) : Option.none() },
          Option.none(),
          {
            quietLogs: true,
            prepareDirectories: false,
            selectAutomaticPort: Effect.succeed,
          },
        ).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provide(
            Layer.merge(noNetworkLayer, ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
          ),
        );
        assert.equal(config.stateDir, stateDir);
        if (explicit) {
          const target = path.join(home, "linked.sqlite");
          yield* fs.writeFile(target, new Uint8Array());
          yield* fs.symlink(target, config.dbPath);
        }
        const services = makeServiceLayers({
          baseDir,
          config,
          shell: makeShell(),
          watchdog: makeWatchdogSnapshot(),
          overview: makeRouterOverview(),
          memory: makeMemorySummary(),
        });
        const environmentAuthLayer = EnvironmentAuth.layer.pipe(
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provide(SqlitePersistence.layerConfig),
          Layer.provide(ServerSecretStore.layer),
          Layer.provide(ServerEnvironment.layerIdentity),
          Layer.provide(ServerConfig.layer(config)),
        );
        const routes = HttpApiBuilder.layer(BotTestApi).pipe(
          Layer.provide(BotHttp.layer),
          Layer.provideMerge(services),
          Layer.provide(AuthHttp.layerAuthenticatedAuth),
          Layer.provideMerge(environmentAuthLayer),
          Layer.provideMerge(
            HttpPlatform.layer.pipe(
              Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
              Layer.provideMerge(Etag.layerWeak),
            ),
          ),
          Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        );
        const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
        yield* Effect.addFinalizer(() => Effect.promise(dispose));
        // The web handler builds its auth layer lazily on the first request.
        const unauthorized = yield* Effect.promise(() =>
          handler(new Request("http://localhost/api/bot/diagnostics")),
        );
        assert.equal(unauthorized.status, 401);
        assert.isTrue(yield* fs.exists(config.dbPath));
        assert.isTrue(yield* fs.exists(config.secretsDir));
        const server = yield* Effect.acquireRelease(
          Effect.callback<NodeHttp.Server>((resume) => {
            const listening = NodeHttp.createServer((request, response) => {
              const host = request.headers.host ?? "127.0.0.1";
              const headers = new Headers();
              for (const [key, value] of Object.entries(request.headers)) {
                if (typeof value === "string") headers.set(key, value);
                else if (Array.isArray(value)) {
                  for (const entry of value) headers.append(key, entry);
                }
              }
              const webRequest = new Request(`http://${host}${request.url ?? "/"}`, {
                method: request.method ?? "GET",
                headers,
              });
              void handler(webRequest).then(
                async (webResponse) => {
                  response.writeHead(
                    webResponse.status,
                    Object.fromEntries(webResponse.headers.entries()),
                  );
                  response.end(Buffer.from(await webResponse.arrayBuffer()));
                },
                (error: unknown) => {
                  response.writeHead(500);
                  response.end(String(error));
                },
              );
            });
            listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
          }),
          (listening) =>
            Effect.sync(() => {
              listening.closeAllConnections();
              listening.close();
            }),
        );
        const address = server.address();
        assert.isTrue(address !== null && typeof address !== "string");
        const port = address !== null && typeof address !== "string" ? address.port : 0;
        const state = yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: config.devUrl },
          port,
        });
        yield* persistServerRuntimeState({
          path: path.join(stateDir, "server-runtime.json"),
          state: { ...state, pid: process.pid },
        });

        const status = (args: ReadonlyArray<string>, overrides: Record<string, string> = {}) =>
          runBotCli(["status", ...flags, ...args, "--json"], { ...env, ...overrides }).pipe(
            Effect.provideService(HostProcess.HomeDirectory, home),
          );
        const offlineLines = yield* status(["--offline"]);
        const offline = decodeSummary(
          JSON.parse(offlineLines.findLast((line) => line.trimStart().startsWith("{")) ?? ""),
        );
        assert.equal(offline.source, "local-files");
        assert.equal(offline.server.running, true);
        assert.equal(offline.bot.botThreadId, ThreadId.make("bot:main"));

        const db = yield* Layer.build(
          NodeSqliteClient.layer({ filename: config.dbPath, readonly: true }),
        );
        const sql = Context.get(db, SqlClient.SqlClient);
        const reusable = sql`SELECT session_id FROM auth_sessions WHERE subject = 'reusable-dev-token' OR expires_at LIKE '9999-%'`;
        const originalSessions = yield* reusable;
        assert.lengthOf(originalSessions, 1);
        const lines = yield* status([], {
          T3CODE_DEV_AUTH_TOKEN: "different-cli-token-for-dev-diagnostics",
        });
        assert.deepStrictEqual(yield* reusable, originalSessions);
        assert.isFalse(yield* fs.exists(path.join(baseDir, explicit ? "dev" : "userdata")));
        const jsonText = lines.findLast((line) => line.trimStart().startsWith("{")) ?? "";
        assert.isTrue(jsonText.length > 0);
        const parsed = decodeSummary(JSON.parse(jsonText));
        assert.equal(parsed.source, "live-server");
        assert.equal(parsed.server.running, true);
        assert.equal(parsed.bot.supervisedThreadCount, 1);
        assert.equal(parsed.inbox?.unresolvedCount, 21);
        assertNoSecrets(jsonText, "live CLI JSON output");

        const tracePath = path.join(stateDir, "logs", "collision.ndjson");
        const fallback = yield* status([], {
          T3CODE_TRACE_FILE: tracePath,
          T3CODE_CLIENT_TRACE_FILE: tracePath,
        });
        const local = decodeSummary(
          JSON.parse(fallback.findLast((line) => line.trimStart().startsWith("{")) ?? ""),
        );
        assert.equal(local.source, "local-files");

        yield* fs.writeFileString(config.environmentIdPath, "\n");
        const before = yield* collectPaths(baseDir);
        const blankId = yield* status([]);
        const json = blankId.findLast((line) => line.trimStart().startsWith("{")) ?? "";
        assert.equal(decodeSummary(JSON.parse(json)).source, "local-files");
        assert.equal(yield* fs.readFileString(config.environmentIdPath), "\n");
        assert.deepStrictEqual(yield* collectPaths(baseDir), before);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("reads live diagnostics over pinned Noise on a Noise-only server", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-noise-only-" });
      yield* fs.makeDirectory(path.join(baseDir, "userdata"), { recursive: true });
      const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none(), {
        quietLogs: true,
        prepareDirectories: false,
      }).pipe(
        Effect.provide(
          Layer.merge(NetService.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))),
        ),
      );
      const services = makeServiceLayers({
        baseDir,
        config,
        shell: makeShell(),
        watchdog: makeWatchdogSnapshot(),
        overview: makeRouterOverview(),
        memory: makeMemorySummary(),
      });
      const infra = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
      const environmentAuthLayer = EnvironmentAuth.layer.pipe(
        Layer.provideMerge(ManagedPolicy.layerTest()),
        Layer.provideMerge(SqlitePersistence.layerConfig),
        Layer.provideMerge(ServerSecretStore.layer),
        Layer.provideMerge(ServerEnvironment.layerIdentity),
        Layer.provideMerge(ServerConfig.layer(config)),
        Layer.provideMerge(infra),
      );

      const routesLayer = Layer.unwrap(
        Effect.gen(function* () {
          const router = yield* HttpRouter.HttpRouter;
          return Layer.mergeAll(
            HttpApiBuilder.layer(BotTestApi).pipe(
              Layer.provide(BotHttp.layer),
              Layer.provide(AuthHttp.layerAuthenticatedAuth),
            ),
            ConnectNoise.routeLayer(
              () => Effect.die("unused"),
              undefined,
              undefined,
              serveLocalBotDiagnostics(router),
            ),
            NoiseIngress.layer.pipe(
              Layer.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({ env: { T3CODE_NOISE_ONLY: "true" } }),
                ),
              ),
            ),
          ).pipe(Layer.provideMerge(environmentAuthLayer), Layer.provideMerge(services));
        }),
      );
      const runtimes = yield* Layer.build(
        HttpRouter.serve(routesLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provideMerge(infra),
        ),
      ).pipe(Effect.provide(Layer.mergeAll(environmentAuthLayer, services)));
      const origin = HttpServer.formatAddress(Context.get(runtimes, HttpServer.HttpServer).address);
      const port = Number(new URL(origin).port);

      const forbidden = yield* HttpClient.execute(
        HttpClientRequest.get(`${origin}/api/bot/diagnostics`).pipe(
          HttpClientRequest.bearerToken("plain-bearer-token"),
        ),
      ).pipe(Effect.provide(FetchHttpClient.layer));
      assert.equal(forbidden.status, 403);

      const state = yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port,
        noiseOnly: true,
      });
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: { ...state, pid: process.pid },
      });

      assert.isTrue(yield* fs.exists(config.dbPath));
      assert.isTrue(yield* fs.exists(config.secretsDir));
      const before = yield* collectPaths(baseDir);
      const missingKey = yield* runBotCli(["status", "--base-dir", baseDir, "--json"]);
      assert.deepStrictEqual(yield* collectPaths(baseDir), before);
      const local = decodeSummary(
        JSON.parse(missingKey.findLast((line) => line.trimStart().startsWith("{")) ?? ""),
      );
      assert.equal(local.source, "local-files");

      const { env, pin } = yield* noiseHostIdentity.pipe(Effect.provide(environmentAuthLayer));
      const lines = yield* runBotCli(["status", "--base-dir", baseDir, "--json"]);
      const jsonText = lines.findLast((line) => line.trimStart().startsWith("{")) ?? "";
      assert.isTrue(jsonText.length > 0);
      const parsed = decodeSummary(JSON.parse(jsonText));
      assert.equal(parsed.source, "live-server");
      assert.equal(parsed.server.running, true);
      assert.equal(parsed.bot.supervisedThreadCount, 1);
      assert.equal(parsed.inbox?.unresolvedCount, 21);
      assertNoSecrets(jsonText, "Noise-only CLI JSON output");

      yield* Effect.gen(function* () {
        const client = yield* openPinnedNoiseClient(origin, env, pin);
        const session = yield* (yield* EnvironmentAuth.EnvironmentAuth).issueSession({
          subject: LOCAL_NOISE_BOT_DIAGNOSTICS_SUBJECT,
          scopes: [AuthOrchestrationReadScope],
        });
        const request = yield* encodeNoiseRequest({
          mode: "local-bot-diagnostics",
          token: session.token,
        });
        const reply = yield* client.exchange(Buffer.from(request));
        assert.deepStrictEqual(yield* decodeNoiseReply(new TextDecoder().decode(reply)), {
          status: "ready",
        });
        yield* (yield* client.socket.writer).write(new Uint8Array([1]));
        const response = yield* (yield* client.socket.reader).pull.pipe(
          Effect.catchReason("SocketError", "SocketCloseError", () => Effect.succeed(null)),
        );
        assert.isNull(response, "a non-empty trigger must close the socket without diagnostics");
      }).pipe(Effect.scoped, Effect.provide(environmentAuthLayer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("treats a stale owner record as stopped without sending credentials", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-stale-owner-" });
      const userdata = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(userdata, { recursive: true });
      let requestCount = 0;
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const listening = NodeHttp.createServer((_request, response) => {
            requestCount += 1;
            response.writeHead(200, { "content-type": "application/json" });
            response.end("{}");
          });
          listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
        }),
        (listening) =>
          Effect.sync(() => {
            listening.closeAllConnections();
            listening.close();
          }),
      );
      const address = server.address();
      assert.isTrue(address !== null && typeof address !== "string");
      const port = address !== null && typeof address !== "string" ? address.port : 0;
      const state = yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port,
      });
      yield* persistServerRuntimeState({
        path: path.join(userdata, "server-runtime.json"),
        state: { ...state, pid: process.pid, ownerId: "stale-owner-id" },
      });
      const lockPath = path.join(userdata, "server-owner.sqlite");

      const lines = yield* runBotCli(["status", "--base-dir", baseDir, "--json"]);
      const jsonText = lines.findLast((line) => line.trimStart().startsWith("{")) ?? "";
      assert.isTrue(jsonText.length > 0);
      const parsed = decodeSummary(JSON.parse(jsonText));
      assert.equal(requestCount, 0);
      assert.equal(parsed.source, "local-files");
      assert.equal(parsed.server.running, false);
      assert.equal(parsed.server.pid, null);
      assert.isFalse(yield* fs.exists(lockPath));

      const offlineLines = yield* runBotCli([
        "status",
        "--base-dir",
        baseDir,
        "--offline",
        "--json",
      ]);
      const offlineJson = offlineLines.findLast((line) => line.trimStart().startsWith("{")) ?? "";
      const offline = decodeSummary(JSON.parse(offlineJson));
      assert.equal(requestCount, 0);
      assert.equal(offline.source, "local-files");
      assert.equal(offline.server.running, true);
      assert.equal(offline.server.pid, process.pid);
      assert.isFalse(yield* fs.exists(lockPath));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("allows only the read-only bot diagnostics route over Noise HTTP", () => {
    assert.isTrue(isNoiseHttpRoute("GET", new URL("https://noise.invalid/api/bot/diagnostics")));
    assert.isFalse(isNoiseHttpRoute("POST", new URL("https://noise.invalid/api/bot/diagnostics")));
  });

  it.effect("does not leak corrupt server-runtime.json paths or decode errors in text mode", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-cli-corrupt-runtime-" });
      const userdata = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(userdata, { recursive: true });
      yield* fs.writeFileString(path.join(userdata, "server-runtime.json"), "{ not valid json");
      const logged: Array<string> = [];
      const logger = Logger.make(({ message }) => logged.push(String(message)));
      const lines = yield* Effect.gen(function* () {
        yield* Command.runWith(botCommand, { version: "0.0.0" })([
          "status",
          "--base-dir",
          baseDir,
          "--offline",
        ]);
        return yield* TestConsole.logLines;
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerCliRuntime,
            FetchHttpClient.layer,
            Layer.fresh(TestConsole.layer),
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Logger.layer([logger], { mergeWithExisting: false }),
          ),
        ),
      );
      const output = lines.filter((line): line is string => typeof line === "string").join("\n");
      assert.include(output, "Bot diagnostics");
      const combined = `${output}\n${logged.join("\n")}`;
      for (const leak of [baseDir, "server-runtime", "decode", "decoding", "Unexpected token"]) {
        assert.notInclude(combined, leak);
      }
      assert.deepStrictEqual(logged, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

const diagnosticsNoiseAuthLayer = (environmentId: string) =>
  EnvironmentAuth.layer.pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make(environmentId)),
      }),
    ),
    Layer.provideMerge(ManagedPolicy.layerTest()),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "bot-diagnostics-noise-" })),
    Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
  );

describe("local bot diagnostics security boundary", () => {
  it.live("rejects diagnostics-subject credentials on plain HTTP and WebSocket transports", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-diagnostics-auth-" });
      const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
      const issued = yield* environmentAuth.issueSession({
        subject: LOCAL_NOISE_BOT_DIAGNOSTICS_SUBJECT,
        scopes: [AuthOrchestrationReadScope],
      });
      const services = makeServiceLayers({
        baseDir,
        shell: makeShell(),
        watchdog: makeWatchdogSnapshot(),
        overview: makeRouterOverview(),
        memory: makeMemorySummary(),
      });
      const routes = HttpApiBuilder.layer(BotTestApi).pipe(
        Layer.provide(BotHttp.layer),
        Layer.provideMerge(services),
        Layer.provide(AuthHttp.layerAuthenticatedAuth),
        Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, environmentAuth)),
        Layer.provideMerge(
          HttpPlatform.layer.pipe(
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            Layer.provideMerge(Etag.layerWeak),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(routes, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));

      const response = yield* Effect.promise(() =>
        handler(
          new Request("http://localhost/api/bot/diagnostics", {
            headers: { authorization: `Bearer ${issued.token}` },
          }),
        ),
      );
      assert.equal(response.status, 401);
      const body = (yield* Effect.promise(() => response.json())) as { readonly code?: string };
      assert.equal(body.code, "auth_invalid");

      const httpFailure = yield* Effect.flip(
        environmentAuth.authenticateHttpRequest(
          HttpServerRequest.fromWeb(
            new Request("http://localhost/api/bot/diagnostics", {
              headers: { authorization: `Bearer ${issued.token}` },
            }),
          ),
        ),
      );
      assert.equal(httpFailure._tag, "ServerAuthInvalidCredentialError");

      const websocketFailure = yield* Effect.flip(
        environmentAuth.authenticateWebSocketUpgrade(
          HttpServerRequest.fromWeb(
            new Request("http://localhost/api/connect", {
              headers: {
                authorization: `Bearer ${issued.token}`,
                upgrade: "websocket",
              },
            }),
          ),
          "rpc",
        ),
      );
      assert.equal(websocketFailure._tag, "ServerAuthInvalidCredentialError");
    }).pipe(Effect.scoped, Effect.provide(diagnosticsNoiseAuthLayer("bot-diagnostics-auth"))),
  );

  it.live(
    "rejects Noise diagnostics requests without the matching subject, scope or server handler",
    () =>
      Effect.gen(function* () {
        const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
        const { env, pin } = yield* noiseHostIdentity;
        const startNoiseServer = (withDiagnosticsHandler: boolean) =>
          Effect.gen(function* () {
            const services = yield* Layer.build(
              HttpRouter.serve(
                ConnectNoise.routeLayer(
                  () => Effect.succeed(HttpServerResponse.empty()),
                  undefined,
                  undefined,
                  withDiagnosticsHandler
                    ? () => Effect.die("diagnostics handler should not be reached")
                    : undefined,
                ),
                { disableListenLog: true, disableLogger: true },
              ).pipe(
                Layer.provideMerge(
                  NodeHttpServer.layer(NodeHttp.createServer, {
                    port: 0,
                    host: "127.0.0.1",
                    websocket: { perMessageDeflate: true },
                  }),
                ),
              ),
            );
            return HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address);
          });
        const sendNoiseRequest = (origin: string, token: string) =>
          Effect.gen(function* () {
            const client = yield* openPinnedNoiseClient(origin, env, pin);
            const payload = yield* encodeNoiseRequest({
              mode: "local-bot-diagnostics",
              token,
            });
            const reply = yield* client.exchange(Buffer.from(payload));
            return yield* decodeNoiseReply(new TextDecoder().decode(reply));
          }).pipe(Effect.scoped);

        const servedOrigin = yield* startNoiseServer(true);
        const unservedOrigin = yield* startNoiseServer(false);

        const ordinary = yield* environmentAuth.issueSession({
          subject: "cli",
          scopes: [AuthOrchestrationReadScope],
        });
        assert.deepStrictEqual(yield* sendNoiseRequest(servedOrigin, ordinary.token), {
          status: "rejected",
        });

        const wrongScope = yield* environmentAuth.issueSession({
          subject: LOCAL_NOISE_BOT_DIAGNOSTICS_SUBJECT,
          scopes: [AuthAccessWriteScope],
        });
        assert.deepStrictEqual(yield* sendNoiseRequest(servedOrigin, wrongScope.token), {
          status: "rejected",
        });

        const valid = yield* environmentAuth.issueSession({
          subject: LOCAL_NOISE_BOT_DIAGNOSTICS_SUBJECT,
          scopes: [AuthOrchestrationReadScope],
        });
        assert.deepStrictEqual(yield* sendNoiseRequest(unservedOrigin, valid.token), {
          status: "rejected",
        });
      }).pipe(Effect.scoped, Effect.provide(diagnosticsNoiseAuthLayer("bot-diagnostics-noise"))),
  );
});

describe("Bot diagnostics read-only integration", () => {
  it.effect("never resolves stale inbox entries or triggers legacy memory import", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-real-readonly-" });
      const userdata = path.join(baseDir, "userdata");
      const botDir = path.join(baseDir, "bot");
      yield* fs.makeDirectory(userdata, { recursive: true });
      yield* fs.makeDirectory(path.join(botDir, "lanes"), { recursive: true });
      yield* fs.writeFileString(
        path.join(botDir, "MEMORY.md"),
        [
          "# Bot Memory",
          "",
          "Persistent coordination notes.",
          "",
          "## Preferences",
          "- PR 评论保持简短直给",
          "",
        ].join("\n"),
      );
      const botThreadId = ThreadId.make("bot:reader");
      const staleTargetId = ThreadId.make("thread:archived");
      const inboxPath = path.join(botDir, "router-inbox-state.json");
      const inboxContents = JSON.stringify(
        {
          version: 1,
          entries: [
            {
              id: "bot-router-inbox:stale",
              kind: "mention",
              dedupeKey: "stale:1",
              targetThreadId: staleTargetId,
              targetTitle: SECRET_TITLE,
              laneThreadId: null,
              summary: SECRET_USER_MESSAGE,
              detail: null,
              requestId: null,
              createdAtMs: Date.parse(NOW_ISO),
              resolvedAtMs: null,
              updatedSeq: 1,
            },
          ],
        },
        null,
        2,
      );
      yield* fs.writeFileString(inboxPath, inboxContents);

      const configLayer = ServerConfig.layerTest(baseDir, baseDir);
      const settingsLayer = ServerSettings.layerTest({
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botGlobalSupervision: false,
        botWatchedThreadIds: [],
        botExcludedThreadIds: [],
      });
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- real lane/memory services need an isolated empty scratch root.
      const managedFoldersLayer = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: "/projects",
      });
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- isolates the real lane service from the projection store.
      const projectionLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: () => Effect.succeed(null),
        getThreadRecords: () => Effect.succeed(null as never),
        getShellSnapshot: () =>
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 1,
            threads: [],
            archivedThreads: [],
          }),
      });
      const botShell = {
        ...makeShell(),
        id: botThreadId,
        worktreePath: null,
      } as unknown as OrchestrationV2ThreadShell;
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- supplies only the bot thread shell the real services read.
      const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getShellSnapshot: () =>
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 1,
            threads: [botShell],
            archivedThreads: [],
          }),
        dispatch: () => Effect.die("unused"),
        sendToThread: () => Effect.die("unused"),
      } as never);
      const envLayer = Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getDescriptor: Effect.succeed({
          environmentId: "env:bot-readonly" as never,
          label: "Test Host",
          platform: { os: "darwin", arch: "arm64" },
          serverVersion: "0.0.0",
          capabilities: {},
        }),
      } as never);

      const sqliteLayer = SqlitePersistence.layerFromPath(path.join(userdata, "statev2.sqlite"));
      const storeLayer = BotMemoryStore.layer.pipe(Layer.provide(sqliteLayer));
      const memoryServiceLayer = BotMemoryService.layer.pipe(
        Layer.provideMerge(storeLayer),
        Layer.provide(settingsLayer),
        Layer.provide(envLayer),
        Layer.provide(configLayer),
        Layer.provide(NodeServices.layer),
        Layer.provide(NodeCrypto.layer),
      );

      const laneStoreLayer = BotLaneStateStore.layer.pipe(
        Layer.provide(configLayer),
        Layer.provide(managedFoldersLayer),
        Layer.provide(projectionLayer),
        Layer.provide(NodeCrypto.layer),
      );
      const laneLayer = BotSupervisionLaneService.layer.pipe(
        Layer.provideMerge(laneStoreLayer),
        Layer.provide(configLayer),
        Layer.provide(managedFoldersLayer),
        Layer.provide(projectionLayer),
        Layer.provide(settingsLayer),
        Layer.provide(
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the read-only path never launches a provider.
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
          }),
        ),
        Layer.provide(
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the read-only path never launches a thread.
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () => Effect.die("unused"),
          }),
        ),
        Layer.provide(threadsLayer),
        Layer.provide(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const summary = yield* readBotDiagnostics();
        assert.doesNotThrow(() => decodeSummary(summary));
        assert.equal(summary.source, "live-server");
        assert.equal(summary.inbox?.unresolvedCount, 0);
        assert.deepStrictEqual(summary.inbox?.items, []);
        assert.equal(summary.bot.memory.totalActive, 0);
        assert.equal(summary.bot.memory.pinnedCount, 0);

        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const staleKeys = yield* lane.listUnresolvedInboxDedupeKeys({
          targetThreadId: staleTargetId,
          kinds: ["mention"],
        });
        assert.deepStrictEqual(staleKeys, ["stale:1"]);

        assert.equal(yield* fs.readFileString(inboxPath), inboxContents);

        const store = yield* BotMemoryStore.BotMemoryStore;
        const counts = yield* store.getScopeCounts();
        assert.equal(counts.totalActive, 0);
        assert.equal(counts.pinnedCount, 0);
        const meta = yield* store.getMeta();
        assert.equal(meta.legacyImportedAt, null);

        // A second read has the same read-only result and still leaves the disk untouched.
        const second = yield* readBotDiagnostics();
        assert.equal(second.inbox?.unresolvedCount, 0);
        assert.equal(yield* fs.readFileString(inboxPath), inboxContents);
        assert.equal((yield* store.getMeta()).legacyImportedAt, null);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            configLayer,
            settingsLayer,
            managedFoldersLayer,
            threadsLayer,
            memoryServiceLayer,
            laneLayer,
          ).pipe(Layer.provideMerge(NodeServices.layer), Layer.provideMerge(NodeCrypto.layer)),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores out-of-range persisted inbox timestamps without defects", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bot-inbox-epoch-" });
      const userdata = path.join(baseDir, "userdata");
      const botDir = path.join(baseDir, "bot");
      yield* fs.makeDirectory(userdata, { recursive: true });
      yield* fs.makeDirectory(path.join(botDir, "lanes"), { recursive: true });
      const botThreadId = ThreadId.make("bot:epoch-reader");
      const watchedTargetId = ThreadId.make("thread:overflow");
      const inboxPath = path.join(botDir, "router-inbox-state.json");
      yield* fs.writeFileString(
        inboxPath,
        JSON.stringify({
          version: 1,
          entries: [
            {
              id: "bot-router-inbox:overflow",
              kind: "mention",
              dedupeKey: "overflow:1",
              targetThreadId: watchedTargetId,
              targetTitle: SECRET_TITLE,
              laneThreadId: null,
              summary: SECRET_USER_MESSAGE,
              detail: null,
              requestId: null,
              createdAtMs: 1e20,
              resolvedAtMs: null,
              updatedSeq: 1,
            },
            {
              id: "bot-router-inbox:valid",
              kind: "mention",
              dedupeKey: "valid:1",
              targetThreadId: watchedTargetId,
              targetTitle: SECRET_TITLE,
              laneThreadId: null,
              summary: SECRET_USER_MESSAGE,
              detail: null,
              requestId: null,
              createdAtMs: 1_700_000_000_000,
              resolvedAtMs: null,
              updatedSeq: 2,
            },
          ],
          deferredLocalThreadIds: [watchedTargetId],
        }),
      );

      const configLayer = ServerConfig.layerTest(baseDir, baseDir);
      const settingsLayer = ServerSettings.layerTest({
        ...DEFAULT_SERVER_SETTINGS,
        botEnabled: true,
        botThreadId,
        botGlobalSupervision: false,
        botWatchedThreadIds: [watchedTargetId],
        botExcludedThreadIds: [],
      });
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- real lane service needs an isolated empty scratch root.
      const managedFoldersLayer = Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
        scratchRoot: Effect.succeedNone,
        namedProjectsRoot: "/projects",
      });
      const botShell = {
        ...makeShell(),
        id: botThreadId,
        worktreePath: null,
      } as unknown as OrchestrationV2ThreadShell;
      const watchedShell = {
        ...makeShell(),
        id: watchedTargetId,
        pendingRuntimeRequest: null,
        worktreePath: null,
      } as unknown as OrchestrationV2ThreadShell;
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- isolates the real lane service from the projection store.
      const projectionLayer = Layer.mock(ProjectionStore.ProjectionStoreV2)({
        getThreadShell: () => Effect.succeed(null),
        getThreadRecords: () => Effect.succeed(null as never),
        getShellSnapshot: () =>
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 1,
            threads: [botShell, watchedShell],
            archivedThreads: [],
          }),
      });
      // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- supplies only the supervised thread shells the real services read.
      const threadsLayer = Layer.succeed(ThreadManagementService.ThreadManagementService, {
        getShellSnapshot: () =>
          Effect.succeed({
            schemaVersion: 1,
            snapshotSequence: 1,
            threads: [botShell, watchedShell],
            archivedThreads: [],
          }),
        dispatch: () => Effect.die("unused"),
        sendToThread: () => Effect.die("unused"),
      } as never);
      const laneStoreLayer = BotLaneStateStore.layer.pipe(
        Layer.provide(configLayer),
        Layer.provide(managedFoldersLayer),
        Layer.provide(projectionLayer),
        Layer.provide(NodeCrypto.layer),
      );
      const laneLayer = BotSupervisionLaneService.layer.pipe(
        Layer.provideMerge(laneStoreLayer),
        Layer.provide(configLayer),
        Layer.provide(managedFoldersLayer),
        Layer.provide(projectionLayer),
        Layer.provide(settingsLayer),
        Layer.provide(
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the read-only path never launches a provider.
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed([]),
          }),
        ),
        Layer.provide(
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- the read-only path never launches a thread.
          Layer.mock(ThreadLaunchService.ThreadLaunchService)({
            launch: () => Effect.die("unused"),
          }),
        ),
        Layer.provide(threadsLayer),
        Layer.provide(NodeCrypto.layer),
      );

      yield* Effect.gen(function* () {
        const lane = yield* BotSupervisionLaneService.BotSupervisionLaneService;
        const unresolvedKeys = yield* lane.listUnresolvedInboxDedupeKeys({
          targetThreadId: watchedTargetId,
          kinds: ["mention"],
        });
        assert.deepStrictEqual(unresolvedKeys, ["valid:1"]);
        assert.equal(yield* lane.isLocalDeliveryDeferred(watchedTargetId), true);

        const decoded = Option.getOrThrow(decodeInboxState(yield* fs.readFileString(inboxPath)));
        assert.deepStrictEqual(decoded.deferredLocalThreadIds, [watchedTargetId]);

        const overview = yield* lane.getRouterOverviewReadOnly();
        assert.deepStrictEqual(
          overview.inboxItems.map((item) => item.id),
          ["bot-router-inbox:valid"],
        );

        const summary = yield* readBotDiagnostics();
        assert.doesNotThrow(() => decodeSummary(summary));
        assert.equal(summary.inbox?.unresolvedCount, 1);
        assert.deepStrictEqual(
          summary.inbox?.items.map((item) => item.id),
          ["bot-router-inbox:valid"],
        );

        const localSummary = yield* readLocalBotDiagnostics({
          baseDir,
          settingsPath: path.join(userdata, "settings.json"),
          server: { running: false, pid: null, version: null },
        });
        assert.doesNotThrow(() => decodeSummary(localSummary));
        assert.equal(localSummary.inbox?.unresolvedCount, 1);
        assert.deepStrictEqual(
          localSummary.inbox?.items.map((item) => item.id),
          ["bot-router-inbox:valid"],
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            configLayer,
            settingsLayer,
            managedFoldersLayer,
            threadsLayer,
            laneLayer,
          ).pipe(Layer.provideMerge(NodeServices.layer), Layer.provideMerge(NodeCrypto.layer)),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
