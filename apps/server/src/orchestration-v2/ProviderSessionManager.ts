import { AgentScope } from "@t3tools/shared/AgentScope";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { routineSpan } from "@t3tools/shared/observability";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import {
  canonicalJsonDigest,
  CommandId,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  isOrchestrationV2WorkActive,
  ModelSelection,
  nativePromptSuggestionsEnabled,
  type OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderSession,
  type OrchestrationV2PromptSuggestion,
  type OrchestrationV2RestartCancelledBackgroundWork as Work,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2Subagent,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  type RepositoryIdentity,
  type RunId,
  type ServerProvider,
  type ServerSettings as ServerSettingsValue,
  type ServerProviderSkill,
  type ServerProviderWorkspaceSnapshot,
  type SkillDigest,
  type SkillId,
  type TagRegistrySnapshot,
  ThreadId,
  type OrchestrationV2TurnItem,
  type ProviderThreadId,
  type ProviderTurnId,
  type ThreadPullRequestWatch,
  managedCapabilityDenial,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberSet from "effect/FiberSet";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as RcMap from "effect/RcMap";
import * as TxReentrantLock from "effect/TxReentrantLock";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { normalizeModelMetricLabel } from "../observability/Attributes.ts";
import {
  providerSessionsTotal,
  providerTurnDuration,
  providerTurnsTotal,
  withMetrics,
} from "../observability/Metrics.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import { ProviderWorkspaceMissingError } from "../provider/Errors.ts";
import * as ProviderInstallationGate from "../provider/ProviderInstallationGate.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import type { ProviderSyncedUserSkillsSnapshot } from "@t3tools/provider-core/server/driver";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as PortScanner from "../preview/PortScanner.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { isUnreachableFolder } from "../workspace/WorkspacePaths.ts";
import { isNetworkPath } from "@t3tools/shared/path";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  EMPTY_MCP_PROVIDER_SESSION_TOOLS,
  type McpProviderManagedSkillsPlan,
  type McpProviderSessionConfig,
  type McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveOptionalSelfInvocation } from "../meituan/meituanSsoMcpRegistration.ts";
import * as CommandRelay from "../mcp/CommandRelay.ts";
import * as McpGateway from "../mcp/McpGateway.ts";
import {
  agentTools,
  agentToolsContextFromSnapshot,
  collectAvailableSkillNames,
  normalizeToolScopeForKey,
  resolveAgentTools,
} from "../mcp/resolveAgentTools.ts";
import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "../mcp/mcpEnvironmentReferences.ts";
import { readLoginShellVariables } from "../os-jank.ts";
import * as ServerSettings from "../serverSettings.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import {
  evaluateManagedSkillsForSession,
  leaseManagedSkillsPlan,
} from "../skills/EffectiveSkillResolver.ts";
import * as SkillManager from "../skills/SkillManager.ts";
import * as SkillProjectionRegistry from "../skills/SkillProjectionRegistry.ts";
import * as TagService from "../tags/TagService.ts";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventSink from "./EventSink.ts";
import {
  awaitingProviderThreadId,
  cancelledRosterTaskWork,
  cancelledTurnItemWork,
  latestStartedRun,
  mergeRestartCancelledBackgroundWork,
} from "./RestartBackgroundNote.ts";
import * as CommandOutputHub from "./CommandOutputHub.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import {
  endOrphanedNativeSubagent,
  endRunlessRootTurns,
} from "@t3tools/provider-core/server/subagentProjection";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import { pullRequestWatchWillWake } from "./pullRequestWatch.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";
import * as ThreadViewers from "./ThreadViewers.ts";

const DEFAULT_IDLE_TIMEOUT_MS = 2 * 60 * 1000;
// A runtime that cannot restore its session comes back as a summary of the thread, so it stays longer.
const NO_RESUME_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_MAX_IDLE_PIN_MS = 4 * 60 * 60 * 1000;
const RELEASE_SCOPE_CLOSE_TIMEOUT_MS = 30 * 1000;
/** Leaves restart recovery room to write within the launcher's 5 s stop deadline. */
const SHUTDOWN_DRAIN_TIMEOUT_MS = 3 * 1000;
/** Past adapters' own 10 s stop fallbacks, so they settle first when the provider answers at all. */
const PROVIDER_INTERRUPT_TIMEOUT_MS = 15 * 1000;

const busyTurnPrefix = (providerThreadId: ProviderThreadId) => `${providerThreadId}#`;
const busyTurnKey = (providerThreadId: ProviderThreadId, runOrdinal: number) =>
  `${busyTurnPrefix(providerThreadId)}${runOrdinal}`;
interface OwnBusyTurns {
  readonly providerThreadIds: ReadonlyArray<ProviderThreadId>;
  readonly throughRunOrdinal: number;
}
const isOwnBusyTurn = (turnKey: string, own: OwnBusyTurns) =>
  own.providerThreadIds.some((id) => {
    const prefix = busyTurnPrefix(id);
    return (
      turnKey.startsWith(prefix) && Number(turnKey.slice(prefix.length)) <= own.throughRunOrdinal
    );
  });
const UNLOAD_THREAD_TIMEOUT_MS = 10 * 1000;
// Providers can announce a retry and never resume. Longer than any adapter's own stall handling.
const PROVIDER_RETRY_STALL_TIMEOUT = Duration.minutes(15);
type ProviderErrorItem = Extract<OrchestrationV2TurnItem, { readonly type: "error" }>;
type ProviderRetryItem = ProviderErrorItem & {
  readonly providerTurnId: ProviderTurnId;
  readonly providerThreadId: ProviderThreadId;
  readonly retry: NonNullable<ProviderErrorItem["retry"]>;
};
/** Suggestions outlive their sessions, so keep only the most recently updated threads. */
const MAX_PROMPT_SUGGESTIONS = 256;
const WORKING_RUN_STATUSES: ReadonlyArray<OrchestrationV2Run["status"]> = [
  "preparing",
  "starting",
  "running",
  "waiting",
];

const ACTIVE_SUBAGENT_STATUSES = OrchestrationV2Subagent.fields.status.literals.filter(
  isOrchestrationV2WorkActive,
);

/** Matches planDelegatedCompletionDelivery: true while a delegated task's result still wakes the thread. */
const delegatedTaskWillWake = (records: {
  readonly thread: Pick<OrchestrationV2AppThread, "archivedAt" | "deletedAt">;
  readonly runs: ReadonlyArray<Pick<OrchestrationV2Run, "id" | "delegatedCompletion">>;
  readonly subagents: ReadonlyArray<
    Pick<
      OrchestrationV2Subagent,
      "origin" | "status" | "runId" | "completionWake" | "completionDelivery"
    >
  >;
}): boolean =>
  records.thread.archivedAt === null &&
  records.thread.deletedAt === null &&
  records.subagents.some((task) => {
    const run = records.runs.find((candidate) => candidate.id === task.runId);
    const delivery = task.completionDelivery?.state;
    return (
      task.origin === "app_owned" &&
      task.completionWake !== "never" &&
      isOrchestrationV2WorkActive(task.status) &&
      run !== undefined &&
      (run.delegatedCompletion?.disposition ?? "open") === "open" &&
      delivery !== "acknowledged" &&
      delivery !== "delivered" &&
      delivery !== "disposed"
    );
  });

/** An older watch still wakes the thread, but the current goal is not waiting for it. */
const watchRequestedSince = (watch: ThreadPullRequestWatch, since: number) =>
  Date.parse(watch.requestedAt ?? watch.startedAt) >= since;

export const ProviderSessionReleaseReason = Schema.Literals([
  "idle_timeout",
  "runtime_error",
  "manual_shutdown",
  "server_shutdown",
]);
export type ProviderSessionReleaseReason = typeof ProviderSessionReleaseReason.Type;

// Tool calls that only a live provider process can end.
const releasedToolCallTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  "command_execution",
  "dynamic_tool",
];
const lostWorkItemTypes: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  ...releasedToolCallTypes,
  "subagent",
];
const lostTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "interrupted",
  "failed",
  "cancelled",
];
const activeTurnItemStatuses: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "pending",
  "running",
  "waiting",
];

export class ProviderSessionOpenError extends Schema.TaggedError<
  ProviderSessionOpenError,
  { readonly brand: unique symbol }
>()("ProviderSessionOpenError", {
  instanceId: ProviderInstanceId,
  providerSessionId: ProviderSessionId,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Failed to open provider instance ${this.instanceId} session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionLookupError extends Schema.TaggedError<
  ProviderSessionLookupError,
  { readonly brand: unique symbol }
>()("ProviderSessionLookupError", {
  providerSessionId: ProviderSessionId,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Failed to look up provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionCloseError extends Schema.TaggedError<
  ProviderSessionCloseError,
  { readonly brand: unique symbol }
>()("ProviderSessionCloseError", {
  providerSessionId: ProviderSessionId,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Failed to close provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionReleaseError extends Schema.TaggedError<
  ProviderSessionReleaseError,
  { readonly brand: unique symbol }
>()("ProviderSessionReleaseError", {
  providerSessionId: ProviderSessionId,
  reason: ProviderSessionReleaseReason,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Failed to release provider session ${this.providerSessionId}.`;
  }
}

export class ProviderSessionActivityError extends Schema.TaggedError<
  ProviderSessionActivityError,
  { readonly brand: unique symbol }
>()("ProviderSessionActivityError", {
  providerSessionId: ProviderSessionId,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Failed to update provider session activity for ${this.providerSessionId}.`;
  }
}

export const ProviderSessionManagerV2Error = Schema.Union([
  ProviderSessionOpenError,
  ProviderWorkspaceMissingError,
  ProviderSessionLookupError,
  ProviderSessionCloseError,
  ProviderSessionReleaseError,
  ProviderSessionActivityError,
]);
export type ProviderSessionManagerV2Error = typeof ProviderSessionManagerV2Error.Type;

export interface ProviderSessionManagerV2Shape {
  readonly shutdown: Effect.Effect<void>;
  readonly open: (input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
    readonly expectedDriver?: ProviderDriverKind;
    readonly resumeFromSession?: OrchestrationV2ProviderSession;
    readonly initialNativeThreadId?: string;
    readonly requireExistingSession?: boolean;
    readonly initialProviderItemIdentityVersion?: 2;
  }) => Effect.Effect<
    ProviderAdapter.ProviderAdapterSessionRuntime,
    ProviderSessionManagerV2Error,
    // Until it closes, another thread's open keeps this process, even after an outside update.
    Scope.Scope
  >;
  /** Refuses, before any workspace change, a session `open` would refuse for its driver. */
  readonly checkCompatible: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly instanceId: ProviderInstanceId;
    readonly expectedDriver: ProviderDriverKind;
  }) => Effect.Effect<void, ProviderSessionOpenError>;
  readonly get: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<
    Option.Option<ProviderAdapter.ProviderAdapterSessionRuntime>,
    ProviderSessionManagerV2Error
  >;
  /** The running session, or the released one reopened, unless its thread was deleted by then. */
  readonly getOrReopen: <E>(input: {
    readonly threadId: ThreadId;
    readonly providerSessionId: ProviderSessionId;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: Effect.Effect<ProviderAdapter.ProviderAdapterRuntimePolicy, E>;
    readonly expectedDriver: ProviderDriverKind;
  }) => Effect.Effect<
    ProviderAdapter.ProviderAdapterSessionRuntime,
    ProviderSessionManagerV2Error | E,
    Scope.Scope
  >;
  readonly isLive: (providerSessionId: ProviderSessionId) => Effect.Effect<boolean>;
  readonly releaseIfIdle: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<boolean, ProviderSessionManagerV2Error>;
  readonly close: (
    providerSessionId: ProviderSessionId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly closeInstance: (
    instanceId: ProviderInstanceId,
  ) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly withInstanceClosed: <A, E, R>(
    instanceId: ProviderInstanceId,
    effect: Effect.Effect<A, E, R>,
    requireIdle?: boolean,
  ) => Effect.Effect<A, E | ProviderSessionManagerV2Error, R>;
  readonly release: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  readonly detach: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly detail?: string;
    readonly revokeMcpCredential?: boolean;
    readonly handoffProviderThread?: OrchestrationV2ProviderThread;
  }) => Effect.Effect<void, ProviderSessionManagerV2Error>;
  /**
   * Holds the session busy for the run's turn while `effect` runs, so a start still waiting on
   * its native fork or checkpoint baseline is not released as idle.
   */
  readonly holdForTurnStart: <A, E, R>(
    input: {
      readonly providerSessionId: ProviderSessionId;
      readonly providerThreadId: ProviderThreadId;
      readonly runOrdinal: number;
    },
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  /**
   * Releases the session unless, at the moment of removal, a turn is busy on it other than one
   * of `ownProviderThreadIds` from a run up to `throughRunOrdinal`. Checked atomically with turn
   * starts. Succeeds with whether it was released.
   */
  readonly releaseUnlessBusy: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly ownProviderThreadIds: ReadonlyArray<ProviderThreadId>;
    readonly throughRunOrdinal: number;
    /** Keeps the session when it succeeds with true, checked atomically with the removal. */
    readonly keepIf?: Effect.Effect<boolean>;
    /** Also ends a process the provider would keep for its next session. */
    readonly retireProcess?: boolean;
    readonly reason: ProviderSessionReleaseReason;
    readonly detail?: string;
  }) => Effect.Effect<boolean, ProviderSessionManagerV2Error>;
  /**
   * Other threads with a run or background work on this session's shared process; empty when
   * it serves one thread.
   */
  readonly otherWorkingThreads: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<ReadonlyArray<ThreadId>>;
  /**
   * Forgets that the thread has this provider thread loaded, so its next resume reaches the
   * adapter. Leaves the attachment, idle unload and MCP credential alone, unlike detach.
   */
  readonly forgetLoadedProviderThread: (input: {
    readonly providerSessionId: ProviderSessionId;
    readonly threadId: ThreadId;
    readonly providerThread: OrchestrationV2ProviderThread;
    readonly modelSelection: ModelSelection;
    readonly runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy;
  }) => Effect.Effect<void>;
  /** The thread's latest predicted next prompt, then each replacement. */
  readonly subscribePromptSuggestion: (
    threadId: ThreadId,
  ) => Stream.Stream<OrchestrationV2PromptSuggestion>;
}

export class ProviderSessionManagerV2 extends Context.Service<
  ProviderSessionManagerV2,
  ProviderSessionManagerV2Shape
>()("t3/orchestration-v2/ProviderSessionManager/ProviderSessionManagerV2") {}

interface LiveSessionEntry {
  readonly attachedThreadIds: ReadonlySet<ThreadId>;
  readonly loadedProviderThreadKeyByThread: ReadonlyMap<ThreadId, string>;
  /** Scope revocation to recorded credential ids so superseded sessions cannot revoke replacements opened before detach. */
  readonly mcpCredentialIdByThread: ReadonlyMap<ThreadId, string>;
  readonly supportsMultipleProviderThreads: boolean;
  readonly isCurrent: Effect.Effect<boolean>;
  readonly isRetired: Effect.Effect<boolean>;
  readonly isSuperseded: Effect.Effect<boolean>;
  readonly viewedIdlePolicy: ProviderAdapter.ViewedIdlePolicy | undefined;
  readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly exposedRuntime: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly eventSubscribers: Ref.Ref<ReadonlyMap<number, SessionSubscriber>>;
  readonly requestEventPermit: Semaphore.Semaphore;
  readonly scope: Scope.Closeable;
  /** Increases with every open, so a late release can tell a replacement took its session id. */
  readonly openGeneration: number;
  readonly requestIdleRelease: Deferred.Deferred<void> | undefined;
  /** The MCP tools this process was opened with, so a deferred reopen is retried on the next idle open. */
  readonly openedToolsKey: string;
  readonly busyTurns: ReadonlyMap<string, ThreadId | undefined>;
  readonly idleFiber: Fiber.Fiber<unknown, unknown> | null;
  readonly pinnedSinceMs: number | null;
  /** Keyed by native thread: a fresh session leaves the replaced one to unload on its own timer. */
  readonly idleThreadUnloads: ReadonlyMap<ProviderThreadId, IdleThreadUnload>;
  /** The machine's address each thread's connection was opened from, to notice that it is dead. */
  readonly internetAddressByThread: Map<ThreadId, string | undefined>;
  /** Scopes of the starts and rollbacks using this session, which do not count as busy turns. */
  readonly openScopes: Set<Scope.Scope>;
}

function sessionToolsKey(session: McpProviderSessionConfig | undefined): string {
  return `${session?.providerSessionId ?? ""}\0${session?.tools?.fingerprint ?? ""}`;
}

function isThreadIdleForMcpRefresh(entry: LiveSessionEntry, threadId: ThreadId): boolean {
  if (!entry.supportsMultipleProviderThreads) return entry.busyTurns.size === 0;
  return ![...entry.busyTurns.values()].some((owner) => owner === undefined || owner === threadId);
}

interface IdleThreadUnload {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly generation: number;
  readonly fiber: Fiber.Fiber<void, never> | null;
}

interface SessionSubscriber {
  readonly queue: Queue.Queue<ProviderSessionEventSignal, Cause.Done>;
  readonly accept: ((event: ProviderAdapter.ProviderAdapterEvent) => boolean) | undefined;
  /** Resolves when the consumer closes its subscription, after storing what it took. */
  readonly closed: Deferred.Deferred<void>;
  consuming: boolean;
}

type ProviderSessionEventSignal =
  | { readonly type: "event"; readonly event: ProviderAdapter.ProviderAdapterEvent }
  | {
      readonly type: "failure";
      readonly cause: Cause.Cause<ProviderAdapter.ProviderAdapterError>;
    };

export interface ProviderSessionManagerV2LayerOptions {
  readonly idleTimeoutMs?: number;
  readonly maxIdlePinMs?: number;
}

function releaseStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2ProviderSession["status"] {
  return reason === "runtime_error" ? "error" : "stopped";
}

function releasedRuntimeRequestStatusFor(
  reason: ProviderSessionReleaseReason,
): OrchestrationV2RuntimeRequest["status"] {
  return reason === "manual_shutdown" || reason === "server_shutdown" ? "cancelled" : "expired";
}

function sessionKey(providerSessionId: ProviderSessionId): string {
  return String(providerSessionId);
}

function sessionScopedArtifactThreadId(
  event: ProviderAdapter.ProviderAdapterEvent,
): ThreadId | undefined {
  switch (event.type) {
    case "provider_thread.updated":
      return event.sessionScoped === true
        ? (event.providerThread.appThreadId ?? undefined)
        : undefined;
    case "runtime_request.updated":
      return event.runtimeRequest.providerTurnId === null ? event.threadId : undefined;
    case "node.updated":
      return event.node.runId === null && event.node.runtimeRequestId !== null
        ? event.node.threadId
        : undefined;
    case "subagent.updated":
      return event.sessionScoped === true ? event.subagent.threadId : undefined;
    case "turn_item.updated":
      if (event.sessionScoped === true) return event.turnItem.threadId;
      return event.turnItem.runId === null &&
        (event.turnItem.type === "approval_request" || event.turnItem.type === "user_input_request")
        ? event.turnItem.threadId
        : undefined;
    default:
      return undefined;
  }
}

function providerThreadRuntimeKey(
  providerThread: Parameters<
    ProviderAdapter.ProviderAdapterSessionRuntime["resumeThread"]
  >[0]["providerThread"],
): string {
  const nativeThreadRef = providerThread.nativeThreadRef;
  return nativeThreadRef === null
    ? String(providerThread.id)
    : `${nativeThreadRef.driver}:${nativeThreadRef.nativeId}`;
}

function isLoadKeyFor(
  loadKey: string | undefined,
  providerThread: Parameters<typeof providerThreadRuntimeKey>[0],
): boolean {
  return (
    loadKey === undefined ||
    (JSON.parse(loadKey) as { providerThread: string }).providerThread ===
      providerThreadRuntimeKey(providerThread)
  );
}

function providerThreadLoadKey(input: {
  readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
  readonly providerThread: Parameters<
    ProviderAdapter.ProviderAdapterSessionRuntime["resumeThread"]
  >[0]["providerThread"];
  readonly modelSelection?: ModelSelection;
  readonly runtimePolicy?: ProviderAdapter.ProviderAdapterRuntimePolicy;
}): string {
  const modelSelection =
    input.modelSelection === undefined
      ? undefined
      : (input.runtime.normalizeThreadLoadModelSelection?.(input.modelSelection) ??
        input.modelSelection);
  return JSON.stringify({
    providerThread: providerThreadRuntimeKey(input.providerThread),
    modelSelection: modelSelection ?? null,
    runtimePolicy: input.runtimePolicy ?? null,
  });
}

export const layerWithOptions = (
  options: ProviderSessionManagerV2LayerOptions = {},
): Layer.Layer<
  ProviderSessionManagerV2,
  never,
  | CommandOutputHub.CommandOutputHub
  | EventSink.EventSinkV2
  | FileSystem.FileSystem
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | McpSessionRegistry.McpSessionRegistry
  | ProjectionStore.ProjectionStoreV2
  | ProviderEventIngestor.ProviderEventIngestorV2
  | ProviderAdapterRegistry.ProviderAdapterRegistryV2
  | ProviderInstallationGate.ProviderInstallationGate
  | ThreadCommandExecutor.ThreadCommandExecutor
  | AgentPullRequestEnds.AgentPullRequestEnds
  | ThreadViewers.ThreadViewers
> =>
  Layer.effect(
    ProviderSessionManagerV2,
    Effect.gen(function* () {
      const registry = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
      const fileSystem = yield* FileSystem.FileSystem;
      const prepareTextCache = yield* DocumentText.makeAttachmentTextPreparer();
      const mcpSessionRegistry = yield* McpSessionRegistry.McpSessionRegistry;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const agentPullRequestEnds = yield* AgentPullRequestEnds.AgentPullRequestEnds;
      /** Unreadable settings must preserve explicit browser-access opt-outs. */
      const serverSettings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
      const projectService = yield* Effect.serviceOption(ProjectService.ProjectService);
      const pathService = yield* Effect.serviceOption(Path.Path);
      const serverConfig = yield* Effect.serviceOption(ServerConfig.ServerConfig);
      const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
      const serverIdentity = yield* Effect.serviceOption(
        ServerEnvironment.ServerEnvironmentIdentity,
      );
      const skillManager = yield* Effect.serviceOption(SkillManager.SkillManager);
      const skillProjectionRegistry = yield* Effect.serviceOption(
        SkillProjectionRegistry.SkillProjectionRegistry,
      );
      const tagService = yield* Effect.serviceOption(TagService.TagService);
      const providerRegistry = yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry);
      const providerInstanceRegistry = yield* Effect.serviceOption(
        ProviderInstanceRegistry.ProviderInstanceRegistry,
      );
      const repositoryIdentityResolver = yield* Effect.serviceOption(
        RepositoryIdentityResolver.RepositoryIdentityResolver,
      );
      const managedFolders = yield* Effect.serviceOption(
        ManagedProjectFolders.ManagedProjectFolders,
      );
      const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
      const selfInvocation = yield* resolveOptionalSelfInvocation;
      const withEnvironmentReferences = Effect.fn(
        "ProviderSessionManagerV2.withEnvironmentReferences",
      )(function* (threadId: ThreadId, tools: McpProviderSessionTools) {
        const names = environmentReferenceNames(tools.servers);
        if (names.length === 0) return tools;
        const environment = yield* HostProcess.Environment;
        // Read each time, so a token rotated in the shell profile reaches the next session.
        const unset = names.filter((name) => environment[name] === undefined);
        const shell: Partial<Record<string, string>> =
          unset.length === 0 || Option.isNone(spawner)
            ? {}
            : yield* readLoginShellVariables(unset).pipe(
                Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
              );
        const expanded = expandEnvironmentReferences(
          tools.servers,
          (name) => environment[name] ?? shell[name],
        );
        if (expanded.missing.length > 0) {
          yield* Effect.logWarning("Left out MCP servers whose environment variables aren't set.", {
            threadId,
            missing: expanded.missing,
          });
        }
        return agentTools(
          expanded.servers,
          tools.disabledSkills,
          tools.disabledAgentMcpServers,
          tools.managedSkills,
        );
      });
      const eventSink = yield* EventSink.EventSinkV2;
      const commandOutput = yield* CommandOutputHub.CommandOutputHub;
      const promptSuggestionStore = yield* SubscriptionRef.make<
        ReadonlyMap<ThreadId, NonNullable<OrchestrationV2PromptSuggestion>>
      >(new Map());
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const providerEventIngestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
      const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
      const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const threadViewers = yield* ThreadViewers.ThreadViewers;
      const agentScope = yield* AgentScope;
      const internetAddress = yield* HostProcess.InternetAddress;
      const networkInterfaces = yield* HostProcess.NetworkInterfaces;
      const portDiscovery = yield* Effect.serviceOption(PortScanner.PortDiscovery);
      const providerHost = yield* Effect.serviceOption(ProviderHost.ProviderHost);
      const hasListeningAgentServerFor = (threadIds: ReadonlySet<ThreadId>) =>
        Option.isNone(portDiscovery) || threadIds.size === 0
          ? Effect.succeed(false)
          : portDiscovery.value
              .hasAgentServerForThreads(threadIds)
              .pipe(Effect.catchCause(() => Effect.succeed(false)));
      const installationGate = yield* ProviderInstallationGate.ProviderInstallationGate;
      // Read live: Codex per turn (its shared session outlives a toggle), Claude per query.
      // Unreadable settings keep it off.
      const promptSuggestionsEnabled = Option.isNone(serverSettings)
        ? Effect.succeed(false)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) =>
              nativePromptSuggestionsEnabled(settings, {
                fallback: true,
                policy: serverSettings.value.managedPolicy,
              }),
            ),
            Effect.orElseSucceed(() => false),
          );
      // Read live: Codex picks it up when a thread loads, the others at once.
      const backgroundCompactionEnabled = Option.isNone(serverSettings)
        ? Effect.succeed(false)
        : serverSettings.value.getSettings.pipe(
            Effect.map((settings) => settings.backgroundCompactionEnabled),
            Effect.orElseSucceed(() => false),
          );
      const mcpProjectFor = (settings: ServerSettingsValue, thread: OrchestrationV2AppThread) => ({
        id: thread.projectId,
        servers: new Set(
          Object.entries(
            settings.projectSettingsOverrides[thread.projectId]?.mcpServers ?? {},
          ).flatMap(([name, config]) => (config.transport ? [name] : [])),
        ),
        toolOverrides: thread.toolOverrides,
      });
      interface ThreadManagedSkillLease {
        readonly providerInstanceId: ProviderInstanceId;
        readonly warmKey: string;
        readonly plan: McpProviderManagedSkillsPlan;
        readonly scope: Scope.Closeable;
      }
      interface PreparedSkillsState {
        readonly providerInstanceId: ProviderInstanceId;
        readonly skillsRevision: number;
        readonly baseToolsFingerprint: string;
        readonly skillsInputKey: string;
        readonly activeLeasedKey: string;
        readonly providerSkillsRef: ReadonlyArray<ServerProviderSkill> | undefined;
        readonly providerWorkspaceSnapshotsRef:
          | ReadonlyArray<ServerProviderWorkspaceSnapshot>
          | undefined;
        readonly projectWorkspaceRoot: string | undefined;
        readonly projectRepoIdentityKey: string;
        readonly hasNativeLease: boolean;
        readonly plan: McpProviderManagedSkillsPlan;
      }
      type ResolvedThreadManagedSkills =
        | {
            readonly _tag: "unchanged";
            readonly plan: McpProviderManagedSkillsPlan | undefined;
            readonly preparedSkills?: PreparedSkillsState | undefined;
          }
        | {
            readonly _tag: "leased";
            readonly lease: ThreadManagedSkillLease;
            readonly preparedSkills?: PreparedSkillsState | undefined;
          };
      const threadSkillLeases = new Map<ThreadId, ThreadManagedSkillLease>();
      const preparedSkillsStateByThread = new Map<ThreadId, PreparedSkillsState>();
      const activeLeasedVersionsKey = (versions: ReadonlySet<string>): string =>
        Array.from(versions).toSorted().join("\0");
      const repositoryIdentityKey = (identity: RepositoryIdentity | null | undefined): string =>
        identity == null ? "" : JSON.stringify(identity);
      const planHasNativeLease = (plan: McpProviderManagedSkillsPlan): boolean =>
        plan.claudePluginDir !== undefined ||
        plan.piProjectionDir !== undefined ||
        (plan.codexExtraRoots !== undefined && plan.codexExtraRoots.length > 0);
      const recordPreparedSkillsState = Effect.fnUntraced(function* (
        threadId: ThreadId,
        state: PreparedSkillsState | undefined,
      ) {
        if (state === undefined) return;
        const session = yield* mcpSessions.read(threadId);
        if (session?.tools?.managedSkills !== state.plan) return;
        preparedSkillsStateByThread.set(threadId, state);
      });
      // Old scopes retired while a live session may still run on them (e.g. Claude background work).
      const retiredSkillScopesByThread = new Map<ThreadId, Set<Scope.Closeable>>();
      const discardUncommittedSkillLease = (resolved: ResolvedThreadManagedSkills | undefined) =>
        resolved?._tag === "leased"
          ? Scope.close(resolved.lease.scope, Exit.void).pipe(Effect.ignore)
          : Effect.void;
      const releaseRetiredSkillScopes = Effect.fn(
        "ProviderSessionManagerV2.releaseRetiredSkillScopes",
      )(function* (threadId: ThreadId) {
        const retired = retiredSkillScopesByThread.get(threadId);
        if (retired === undefined || retired.size === 0) return;
        retiredSkillScopesByThread.delete(threadId);
        yield* Effect.forEach(
          retired,
          (scope) => Scope.close(scope, Exit.void).pipe(Effect.ignore),
          { concurrency: "unbounded", discard: true },
        );
      });
      const releaseThreadSkillLease = Effect.fn("ProviderSessionManagerV2.releaseThreadSkillLease")(
        function* (threadId: ThreadId) {
          preparedSkillsStateByThread.delete(threadId);
          const lease = threadSkillLeases.get(threadId);
          if (lease !== undefined) {
            threadSkillLeases.delete(threadId);
            yield* Scope.close(lease.scope, Exit.void).pipe(Effect.ignore);
          }
          yield* releaseRetiredSkillScopes(threadId);
        },
      );
      const releaseAllThreadSkillLeases = Effect.gen(function* () {
        preparedSkillsStateByThread.clear();
        const scopes: Array<Scope.Closeable> = [];
        for (const lease of threadSkillLeases.values()) scopes.push(lease.scope);
        threadSkillLeases.clear();
        for (const retired of retiredSkillScopesByThread.values()) {
          for (const scope of retired) scopes.push(scope);
        }
        retiredSkillScopesByThread.clear();
        yield* Effect.forEach(
          scopes,
          (scope) => Scope.close(scope, Exit.void).pipe(Effect.ignore),
          {
            concurrency: "unbounded",
            discard: true,
          },
        );
      });
      const skillsDependencyRevision = yield* Ref.make(0);
      const agentInstructionsFromThread = (
        thread: OrchestrationV2AppThread | undefined,
      ): McpProviderSessionConfig["agentInstructions"] => {
        const text = thread?.agent?.instructions?.trim();
        if (!thread?.agent || !text) return undefined;
        return {
          name: thread.agent.name,
          revision: thread.agent.revision,
          text,
        };
      };
      const availableSkillNamesForThread = Effect.fnUntraced(function* (
        thread: OrchestrationV2AppThread,
      ) {
        if (thread.agent?.skills === undefined || Option.isNone(providerRegistry)) {
          return undefined;
        }
        const providers = yield* providerRegistry.value.getProviders.pipe(
          Effect.orElseSucceed(() => []),
        );
        const cwd = thread.worktreePath ?? thread.projectWorkspaceRoot ?? undefined;
        return collectAvailableSkillNames(providers, cwd);
      });
      const readProviderSyncedUserSkills = (
        providerInstanceId: ProviderInstanceId,
      ): Effect.Effect<ProviderSyncedUserSkillsSnapshot | undefined> =>
        Option.isNone(providerInstanceRegistry)
          ? Effect.undefined
          : providerInstanceRegistry.value.getInstance(providerInstanceId).pipe(
              Effect.flatMap((instance) =>
                instance?.syncedUserSkills === undefined
                  ? Effect.undefined
                  : instance.syncedUserSkills,
              ),
              Effect.orElseSucceed(() => undefined),
            );
      const formatProviderSkillsKey = (skills: ServerProvider["skills"]): string =>
        skills
          .map(
            (skill) =>
              `${skill.name}|${skill.path}|${skill.enabled}|${skill.scope ?? ""}|${skill.userInvocationOnly === true}|${skill.userInvocable ?? true}`,
          )
          .join(",");
      const providerSkillsChangeKey = (providers: ReadonlyArray<ServerProvider>): string =>
        providers
          .map(
            (provider) =>
              `${provider.instanceId}:${formatProviderSkillsKey(provider.skills)}|${(provider.workspaceSnapshots ?? []).map((ws) => `${ws.cwd}=${formatProviderSkillsKey(ws.skills)}`).join(";")}`,
          )
          .join("\n");
      const managedSkillsInputKey = (
        settings: ServerSettingsValue,
        thread: OrchestrationV2AppThread,
        providerSyncedSkills?: ProviderSyncedUserSkillsSnapshot,
      ): string => {
        const projectOverrides = settings.projectSettingsOverrides[thread.projectId];
        const agent = thread.agent;
        const trimmedInstructions = agent?.instructions?.trim();
        return JSON.stringify({
          projectId: thread.projectId,
          worktreePath: thread.worktreePath,
          bridge: settings.skillSyncBridgeOptIn === true,
          envDisabled: [...settings.disabledManagedSkillIds].toSorted(),
          projectDisabled: Object.entries(projectOverrides?.disabledManagedSkillIds ?? {}).toSorted(
            ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
          ),
          scratchTags:
            thread.scratchTags?.source === "manual"
              ? [...thread.scratchTags.tagIds].toSorted()
              : undefined,
          inheritedTagIds:
            thread.inheritedTagIds === undefined
              ? undefined
              : [...thread.inheritedTagIds].toSorted(),
          threadManagedOverrides: Object.entries(
            thread.toolOverrides?.managedSkillIds ?? {},
          ).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          ...(agent === undefined
            ? {}
            : {
                agent: {
                  revision: agent.revision,
                  ...(trimmedInstructions
                    ? { instructionsDigest: canonicalJsonDigest(trimmedInstructions) }
                    : {}),
                  skills: normalizeToolScopeForKey(agent.skills),
                  mcp: normalizeToolScopeForKey(agent.mcp),
                },
              }),
          bindings: thread.workspace?.bindings.map((binding) => binding.sourcePathAtBind),
          roots: thread.workspaceConfiguration?.roots.map((root) => root.sourcePath),
          providerSyncedSkills:
            providerSyncedSkills === undefined
              ? undefined
              : {
                  entries: providerSyncedSkills.entries.map((entry) => [
                    entry.sourceRoot,
                    entry.destinationRoot,
                    entry.entryName,
                    entry.packageDigest,
                  ]),
                  userSkills: formatProviderSkillsKey(providerSyncedSkills.userSkills),
                },
        });
      };
      const resolveThreadManagedSkills = Effect.fn(
        "ProviderSessionManagerV2.resolveThreadManagedSkills",
      )(function* (input: {
        readonly threadId: ThreadId;
        readonly providerInstanceId: ProviderInstanceId;
        readonly settings: ServerSettingsValue;
        readonly thread: OrchestrationV2AppThread;
        readonly preserveWarmLease: boolean;
        readonly baseToolsFingerprint: string;
        readonly providerSyncedSkills?: ProviderSyncedUserSkillsSnapshot | undefined;
      }): Effect.fn.Return<ResolvedThreadManagedSkills> {
        if (
          Option.isNone(skillManager) ||
          Option.isNone(skillProjectionRegistry) ||
          Option.isNone(serverConfig) ||
          Option.isNone(pathService)
        ) {
          return { _tag: "unchanged", plan: undefined } as const;
        }
        const adapter = yield* registry
          .get(input.providerInstanceId)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (adapter === undefined) return { _tag: "unchanged", plan: undefined } as const;

        const skillsRevision = yield* Ref.get(skillsDependencyRevision);
        const providerSyncedSkills =
          input.providerSyncedSkills ??
          (yield* readProviderSyncedUserSkills(input.providerInstanceId));
        const skillsInputKey = managedSkillsInputKey(
          input.settings,
          input.thread,
          providerSyncedSkills,
        );
        const existingSession = input.preserveWarmLease
          ? yield* mcpSessions.read(input.threadId)
          : undefined;
        const cachedSkillsState = input.preserveWarmLease
          ? preparedSkillsStateByThread.get(input.threadId)
          : undefined;
        if (
          cachedSkillsState !== undefined &&
          existingSession !== undefined &&
          cachedSkillsState.providerInstanceId === input.providerInstanceId &&
          cachedSkillsState.skillsRevision === skillsRevision &&
          cachedSkillsState.baseToolsFingerprint === input.baseToolsFingerprint &&
          cachedSkillsState.skillsInputKey === skillsInputKey &&
          existingSession.tools?.managedSkills === cachedSkillsState.plan &&
          (!cachedSkillsState.hasNativeLease ||
            threadSkillLeases.get(input.threadId)?.providerInstanceId === input.providerInstanceId)
        ) {
          const currentActiveLeasedVersions =
            yield* skillProjectionRegistry.value.activeLeasedVersions;
          if (
            activeLeasedVersionsKey(currentActiveLeasedVersions) ===
            cachedSkillsState.activeLeasedKey
          ) {
            const currentProviders = Option.isSome(providerRegistry)
              ? yield* providerRegistry.value.getProviders.pipe(
                  Effect.orElseSucceed(() => undefined),
                )
              : undefined;
            const currentProvider = currentProviders?.find(
              (entry) => entry.instanceId === input.providerInstanceId,
            );
            if (
              currentProvider?.skills === cachedSkillsState.providerSkillsRef &&
              currentProvider?.workspaceSnapshots ===
                cachedSkillsState.providerWorkspaceSnapshotsRef
            ) {
              const currentProject = Option.isSome(projectService)
                ? Option.getOrUndefined(
                    yield* projectService.value
                      .getById(input.thread.projectId)
                      .pipe(Effect.orElseSucceed(() => Option.none())),
                  )
                : undefined;
              if (
                currentProject?.workspaceRoot === cachedSkillsState.projectWorkspaceRoot &&
                repositoryIdentityKey(currentProject?.repositoryIdentity) ===
                  cachedSkillsState.projectRepoIdentityKey
              ) {
                return {
                  _tag: "unchanged",
                  plan: cachedSkillsState.plan,
                  preparedSkills: cachedSkillsState,
                } as const;
              }
            }
          }
        }

        const syncedState = yield* skillManager.value.listSyncedState.pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Could not load synced skills state for provider session.", {
              threadId: input.threadId,
              cause,
            }).pipe(Effect.as(undefined)),
          ),
        );
        if (syncedState === undefined) {
          return {
            _tag: "unchanged",
            plan: threadSkillLeases.get(input.threadId)?.plan,
          } as const;
        }
        const tagSnapshot: TagRegistrySnapshot = Option.isSome(tagService)
          ? yield* tagService.value.snapshot.pipe(
              Effect.orElseSucceed((): TagRegistrySnapshot => ({ tags: [], repositoryTags: [] })),
            )
          : { tags: [], repositoryTags: [] };
        const fallbackEnvId = Option.isSome(serverEnvironment)
          ? yield* serverEnvironment.value.getEnvironmentId.pipe(
              Effect.orElseSucceed(() => EnvironmentId.make("local")),
            )
          : Option.isSome(serverIdentity)
            ? yield* serverIdentity.value.getEnvironmentId.pipe(
                Effect.orElseSucceed(() => EnvironmentId.make("local")),
              )
            : EnvironmentId.make("local");
        const environmentId = syncedState.environmentId ?? fallbackEnvId;
        const project = Option.isSome(projectService)
          ? Option.getOrUndefined(
              yield* projectService.value
                .getById(input.thread.projectId)
                .pipe(Effect.orElseSucceed(() => Option.none())),
            )
          : undefined;
        const isScratch = Option.isSome(managedFolders)
          ? yield* managedFolders.value
              .isScratchProject(input.thread.projectId)
              .pipe(Effect.orElseSucceed(() => false))
          : project !== undefined &&
              (project.workspaceConfig === undefined ||
                project.workspaceConfig.roots.length === 0) &&
              Option.isSome(pathService)
            ? yield* ManagedProjectFolders.isScratchWorkspaceRoot(
                project.workspaceRoot,
                serverConfig.value.baseDir,
                pathService.value,
                fileSystem,
              ).pipe(Effect.orElseSucceed(() => false))
            : false;
        const providers = Option.isSome(providerRegistry)
          ? yield* providerRegistry.value.getProviders.pipe(Effect.orElseSucceed(() => undefined))
          : undefined;
        const activeLeasedVersions = yield* skillProjectionRegistry.value.activeLeasedVersions;
        const provider = providers?.find((entry) => entry.instanceId === input.providerInstanceId);
        const projectWorkspaceRoot = project?.workspaceRoot;
        const projectRepoIdentityKey = repositoryIdentityKey(project?.repositoryIdentity);
        const activeLeasedKey = activeLeasedVersionsKey(activeLeasedVersions);
        const buildPreparedSkillsState = (
          plan: McpProviderManagedSkillsPlan,
          activeLeasedKeyForState: string,
        ): PreparedSkillsState => ({
          providerInstanceId: input.providerInstanceId,
          skillsRevision,
          baseToolsFingerprint: input.baseToolsFingerprint,
          skillsInputKey,
          activeLeasedKey: activeLeasedKeyForState,
          providerSkillsRef: provider?.skills,
          providerWorkspaceSnapshotsRef: provider?.workspaceSnapshots,
          projectWorkspaceRoot,
          projectRepoIdentityKey,
          hasNativeLease: planHasNativeLease(plan),
          plan,
        });
        const evaluated = yield* evaluateManagedSkillsForSession({
          environmentId,
          providerInstanceId: input.providerInstanceId,
          providerKind: adapter.driver,
          thread: input.thread,
          settings: input.settings,
          syncedState,
          tagSnapshot,
          stateDir: serverConfig.value.stateDir,
          project,
          isScratch,
          providers,
          providerSyncedSkills,
          activeLeasedVersions,
          resolveRepositoryIdentity: Option.isSome(repositoryIdentityResolver)
            ? (workspaceRoot) => repositoryIdentityResolver.value.resolve(workspaceRoot)
            : undefined,
          fileSystem,
          path: pathService.value,
        });

        const existingLease = threadSkillLeases.get(input.threadId);
        if (
          evaluated.nativeProjectionEntries.length > 0 &&
          input.preserveWarmLease &&
          existingLease !== undefined &&
          existingLease.providerInstanceId === input.providerInstanceId &&
          existingLease.warmKey === evaluated.warmKey
        ) {
          // Pure digest upgrades keep the warm session's existing native projection/version lease intact.
          return {
            _tag: "unchanged",
            plan: existingLease.plan,
            preparedSkills: buildPreparedSkillsState(existingLease.plan, activeLeasedKey),
          } as const;
        }

        const nextScope = yield* Scope.make();
        const leasedPlan =
          evaluated.nativeProjectionEntries.length === 0
            ? evaluated.previewPlan
            : yield* leaseManagedSkillsPlan(evaluated, skillProjectionRegistry.value).pipe(
                Effect.provideService(Scope.Scope, nextScope),
                Effect.onError(() => Scope.close(nextScope, Exit.void).pipe(Effect.ignore)),
              );
        // leaseManagedSkillsPlan adds this thread's native versions to the registry after the
        // pre-evaluation snapshot; fold only those own versions in so a concurrent third-party
        // lease still invalidates the cached state on the next prepare.
        const postLeaseActiveLeasedVersions = new Set(activeLeasedVersions);
        if (planHasNativeLease(leasedPlan)) {
          for (const skill of leasedPlan.enabledManaged) {
            if (skill.deliveryMode === "native-projection" && skill.digest !== null) {
              postLeaseActiveLeasedVersions.add(`${skill.skillId}/${skill.digest}`);
            }
          }
        }
        return {
          _tag: "leased",
          lease: {
            providerInstanceId: input.providerInstanceId,
            warmKey: evaluated.warmKey,
            plan: leasedPlan,
            scope: nextScope,
          },
          preparedSkills: buildPreparedSkillsState(
            leasedPlan,
            activeLeasedVersionsKey(postLeaseActiveLeasedVersions),
          ),
        } as const;
      });
      const agentAccessSettings = Effect.fn("ProviderSessionManagerV2.agentAccessSettings")(
        function* (
          threadId: ThreadId,
          providerInstanceId?: ProviderInstanceId,
          preserveWarmLease = false,
        ) {
          if (Option.isNone(serverSettings)) {
            if (providerInstanceId !== undefined && Option.isSome(skillManager)) {
              const thread = yield* projectionStore
                .getThread(threadId)
                .pipe(Effect.orElseSucceed(() => undefined));
              const providerSyncedSkills =
                thread === undefined
                  ? undefined
                  : yield* readProviderSyncedUserSkills(providerInstanceId);
              const skillLease: ResolvedThreadManagedSkills =
                thread === undefined
                  ? { _tag: "unchanged", plan: undefined }
                  : yield* resolveThreadManagedSkills({
                      threadId,
                      providerInstanceId,
                      settings: DEFAULT_SERVER_SETTINGS,
                      thread,
                      preserveWarmLease,
                      baseToolsFingerprint: EMPTY_MCP_PROVIDER_SESSION_TOOLS.fingerprint,
                      providerSyncedSkills,
                    });
              const managedSkills =
                skillLease._tag === "leased" ? skillLease.lease.plan : skillLease.plan;
              const agentContext = agentToolsContextFromSnapshot(thread?.agent);
              const agentInstructions = agentInstructionsFromThread(thread);
              return {
                mcpProject: undefined,
                skillsInputKey:
                  thread === undefined
                    ? undefined
                    : managedSkillsInputKey(DEFAULT_SERVER_SETTINGS, thread, providerSyncedSkills),
                skillLease,
                agentInstructions,
                agentContext,
                browser: true,
                device: false,
                tools:
                  managedSkills === undefined && agentContext === undefined
                    ? EMPTY_MCP_PROVIDER_SESSION_TOOLS
                    : agentTools([], [], [], managedSkills, agentContext),
              };
            }
            return {
              mcpProject: undefined,
              skillsInputKey: undefined,
              skillLease: { _tag: "unchanged", plan: undefined } as ResolvedThreadManagedSkills,
              agentInstructions: undefined,
              agentContext: undefined,
              browser: true,
              device: false,
              tools: EMPTY_MCP_PROVIDER_SESSION_TOOLS,
            };
          }
          let settingsRead: ServerSettingsValue | undefined;
          let pendingSkillLease: ResolvedThreadManagedSkills | undefined;
          return yield* Effect.gen(function* () {
            const settings = yield* serverSettings.value.getSettings;
            settingsRead = settings;
            const thread = yield* projectionStore.getThread(threadId);
            const agentContext = agentToolsContextFromSnapshot(thread.agent);
            const agentInstructions = agentInstructionsFromThread(thread);
            const availableSkillNames = yield* availableSkillNamesForThread(thread);
            const baseTools = resolveAgentTools(settings, thread.projectId, thread.toolOverrides, {
              selfInvocation,
              ...(thread.agent === undefined ? {} : { agentSnapshot: thread.agent }),
              ...(availableSkillNames === undefined ? {} : { availableSkillNames }),
            });
            const providerSyncedSkills =
              providerInstanceId === undefined || Option.isNone(skillManager)
                ? undefined
                : yield* readProviderSyncedUserSkills(providerInstanceId);
            const skillLease: ResolvedThreadManagedSkills =
              providerInstanceId === undefined
                ? { _tag: "unchanged", plan: undefined }
                : yield* resolveThreadManagedSkills({
                    threadId,
                    providerInstanceId,
                    settings,
                    thread,
                    preserveWarmLease,
                    baseToolsFingerprint: baseTools.fingerprint,
                    providerSyncedSkills,
                  });
            pendingSkillLease = skillLease;
            const managedSkills =
              skillLease._tag === "leased" ? skillLease.lease.plan : skillLease.plan;
            const mcp = {
              mcpProject: mcpProjectFor(settings, thread),
              skillsInputKey: managedSkillsInputKey(settings, thread, providerSyncedSkills),
              skillLease,
              agentInstructions,
              agentContext,
              tools:
                managedSkills === undefined
                  ? baseTools
                  : agentTools(
                      baseTools.servers,
                      baseTools.disabledSkills,
                      baseTools.disabledAgentMcpServers,
                      managedSkills,
                      agentContext,
                    ),
            };
            const entries = Object.values(settings.projectSettingsOverrides);
            const browserOverridden = entries.some(
              (entry) => entry.enableAgentBrowserAccess !== undefined,
            );
            const deviceOverridden = entries.some(
              (entry) => entry.enableAgentDeviceAccess !== undefined,
            );
            if (browserOverridden || deviceOverridden) {
              const project = Option.isSome(projectService)
                ? yield* projectService.value.getById(thread.projectId)
                : Option.none();
              if (Option.isNone(project))
                return {
                  // Tool settings are keyed by id, so they apply without the project.
                  ...mcp,
                  browser: browserOverridden ? false : settings.enableAgentBrowserAccess,
                  device:
                    settings.enableDeviceSupport &&
                    !deviceOverridden &&
                    settings.enableAgentDeviceAccess,
                };
            }
            const effective = resolveProjectSettings(settings, thread.projectId).settings;
            return {
              ...mcp,
              browser: effective.enableAgentBrowserAccess,
              device: settings.enableDeviceSupport && effective.enableAgentDeviceAccess,
            };
          }).pipe(
            Effect.onError(() => {
              const toDiscard = pendingSkillLease;
              pendingSkillLease = undefined;
              return discardUncommittedSkillLease(toDiscard);
            }),
            Effect.catch((cause) =>
              Effect.gen(function* () {
                yield* Effect.logWarning(
                  "Could not resolve agent access; withholding browser, device and user MCP servers.",
                  { threadId, cause },
                );
                // Servers can be withheld, but skills and the agent's own servers belong to the
                // provider: every one still known to be off stays off.
                const lastTools = (yield* mcpSessions.read(threadId))?.tools;
                const lastKnown = lastTools?.disabledSkills ?? [];
                // The agent's own servers turned off don't depend on the project or thread.
                const serversOff =
                  settingsRead === undefined
                    ? lastTools?.disabledAgentMcpServers
                    : resolveAgentTools(settingsRead, null, undefined, { selfInvocation })
                        .disabledAgentMcpServers;
                const threadOff = yield* projectionStore.getThread(threadId).pipe(
                  Effect.map((thread) =>
                    Object.entries(thread.toolOverrides?.skills ?? {}).flatMap(([name, on]) =>
                      on ? [] : [name],
                    ),
                  ),
                  Effect.orElseSucceed(() => []),
                );
                return {
                  browser: false,
                  device: false,
                  mcpProject: undefined,
                  skillsInputKey: undefined,
                  agentInstructions: undefined,
                  agentContext: undefined,
                  skillLease: {
                    _tag: "unchanged",
                    plan: lastTools?.managedSkills,
                  } as ResolvedThreadManagedSkills,
                  tools: agentTools(
                    [],
                    [...lastKnown, ...threadOff],
                    serversOff,
                    lastTools?.managedSkills,
                  ),
                };
              }),
            ),
          );
        },
      );
      const layerScope = yield* Effect.scope;
      const watcherRetrySchedule = Schedule.exponential("250 millis").pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, Duration.seconds(5))),
        ),
      );
      const startDependencyWatcher = <A, E>(label: string, stream: Stream.Stream<A, E>) => {
        let firstRun = true;
        return Effect.suspend(() => {
          const initial = firstRun;
          firstRun = false;
          return (initial ? stream.pipe(Stream.drop(1)) : stream).pipe(
            Stream.runForEach(() => Ref.update(skillsDependencyRevision, (n) => n + 1)),
          );
        }).pipe(
          Effect.tapError((cause) => Effect.logWarning(`${label} failed; retrying.`, { cause })),
          // oxlint-disable-next-line t3code/no-unbounded-retry -- background sync watcher must survive transient SQLite errors until layerScope closes
          Effect.retry({ schedule: watcherRetrySchedule }),
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(layerScope),
        );
      };
      if (Option.isSome(skillManager)) {
        yield* startDependencyWatcher(
          "Managed skills sync watcher",
          skillManager.value.syncedChanges,
        );
      }
      if (Option.isSome(tagService)) {
        yield* startDependencyWatcher("Tag registry change watcher", tagService.value.changes);
      }
      if (Option.isSome(skillManager) && Option.isSome(providerRegistry)) {
        // Seed with the current providers snapshot before streamChanges (a PubSub with no replay)
        // so startDependencyWatcher's drop(1) absorbs the baseline instead of the first real change.
        const initialProvidersStream = Stream.fromEffect(
          providerRegistry.value.getProviders.pipe(Effect.orElseSucceed(() => [])),
        );
        yield* startDependencyWatcher(
          "Provider native skills change watcher",
          Stream.concat(initialProvidersStream, providerRegistry.value.streamChanges).pipe(
            Stream.map(providerSkillsChangeKey),
            Stream.changes,
          ),
        );
      }
      // Group signals stop providers before restart capture; drop post-signal events so recovery owns that state.
      const shutdownSignal = { received: false };
      const onShutdownSignal = () => {
        shutdownSignal.received = true;
      };
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          process.on("SIGINT", onShutdownSignal);
          process.on("SIGTERM", onShutdownSignal);
        }),
        () =>
          Effect.sync(() => {
            process.off("SIGINT", onShutdownSignal);
            process.off("SIGTERM", onShutdownSignal);
          }),
      );
      const sessions = yield* Ref.make(new Map<string, LiveSessionEntry>());
      const hasLiveSessionForThread = (
        threadId: ThreadId,
        excludeRuntime?: ProviderAdapter.ProviderAdapterSessionRuntime,
      ) =>
        Ref.get(sessions).pipe(
          Effect.map((current) =>
            Array.from(current.values()).some(
              (entry) =>
                (excludeRuntime === undefined || entry.runtime !== excludeRuntime) &&
                entry.attachedThreadIds.has(threadId),
            ),
          ),
        );
      const commitThreadSkillLease = Effect.fn("ProviderSessionManagerV2.commitThreadSkillLease")(
        function* (
          threadId: ThreadId,
          resolved: ResolvedThreadManagedSkills | undefined,
          options?: { readonly retainPreviousWhileActive?: boolean },
        ) {
          if (resolved === undefined || resolved._tag !== "leased") return;
          const previous = threadSkillLeases.get(threadId);
          threadSkillLeases.set(threadId, resolved.lease);
          const liveSessionActive = yield* hasLiveSessionForThread(threadId);
          if (previous !== undefined && previous.scope !== resolved.lease.scope) {
            if (options?.retainPreviousWhileActive === true && liveSessionActive) {
              let retired = retiredSkillScopesByThread.get(threadId);
              if (retired === undefined) {
                retired = new Set();
                retiredSkillScopesByThread.set(threadId, retired);
              }
              retired.add(previous.scope);
              return;
            }
            yield* Scope.close(previous.scope, Exit.void).pipe(Effect.ignore);
          }
          if (!liveSessionActive) {
            yield* releaseRetiredSkillScopes(threadId);
          }
        },
      );
      // Retry per released entry; reusing ids must not lose cleanup for earlier threads.
      const releaseRecordRetries = yield* FiberSet.make();
      const releaseCleanups = yield* FiberSet.make();
      const nextSubscriberId = yield* Ref.make(0);
      const sessionOpen = yield* KeyedLock.make<ProviderSessionId>();
      const instanceLifecycle = yield* RcMap.make({
        lookup: (_instanceId: ProviderInstanceId) => TxReentrantLock.make(),
      });
      const withInstanceLock = Effect.fn("ProviderSessionManager.withInstanceLock")(function* <
        A,
        E,
        R,
      >(instanceId: ProviderInstanceId, mode: "read" | "write", effect: Effect.Effect<A, E, R>) {
        const lock = yield* RcMap.get(instanceLifecycle, instanceId);
        return yield* mode === "read"
          ? TxReentrantLock.withReadLock(lock, effect)
          : TxReentrantLock.withWriteLock(lock, effect);
      }, Effect.scoped);
      const openGenerations = yield* Ref.make(0);
      /** Kept until the latest open records its release, so an older release still sees it was replaced. */
      const latestOpenGeneration = new Map<string, number>();
      const threadAttachment = yield* KeyedLock.make<string>();
      const threadAttachmentKey = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }) => `${input.providerSessionId}\u0000${input.threadId}`;
      const isViewed = (entry: LiveSessionEntry, providerThreadId?: ProviderThreadId) => {
        if (providerThreadId === undefined) {
          return [...entry.loadedProviderThreadKeyByThread.keys()].some(threadViewers.isViewed);
        }
        const pending = entry.idleThreadUnloads.get(providerThreadId);
        if (pending === undefined || !threadViewers.isViewed(pending.threadId)) return false;
        // A fresh start can leave several native threads attached to the same app thread.
        const loaded = entry.loadedProviderThreadKeyByThread.get(pending.threadId);
        return loaded !== undefined && isLoadKeyFor(loaded, pending.providerThread);
      };
      const checkWhenIdle = Effect.fnUntraced(function* (
        runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
        check: Effect.Effect<void | "retry">,
        providerThreadId?: ProviderThreadId,
        requestIdleRelease?: Deferred.Deferred<void>,
      ) {
        const override = options.idleTimeoutMs ?? runtime.idleTimeoutMs;
        const canResume =
          runtime.canResumeAfterRestart ??
          runtime.providerSession.capabilities.turns.supportsNativeResume === true;
        const timeout = Math.max(
          1,
          override ?? (canResume ? DEFAULT_IDLE_TIMEOUT_MS : NO_RESUME_IDLE_TIMEOUT_MS),
        );
        const startedAt =
          override === undefined && canResume ? yield* Clock.currentTimeMillis : undefined;
        const wait = Effect.gen(function* () {
          yield* Effect.sleep(Duration.millis(timeout));
          while (true) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(runtime.providerSessionId));
            if (entry?.runtime !== runtime) return false;
            const policy = entry.viewedIdlePolicy;
            if (startedAt === undefined || !policy || !isViewed(entry, providerThreadId)) break;
            // A requested update closes this process anyway, so a viewer no longer keeps it warm.
            if (requestIdleRelease && (yield* Deferred.isDone(requestIdleRelease))) break;
            const remaining = startedAt + policy.timeoutMs - (yield* Clock.currentTimeMillis);
            if (remaining <= 0) break;
            const invalidated = yield* policy.invalidated.pipe(
              Effect.timeoutOption(Math.min(timeout, remaining)),
            );
            if (Option.isSome(invalidated)) break;
          }
          return true;
        });
        let update = requestIdleRelease;
        do {
          const ready =
            update === undefined
              ? yield* wait
              : yield* Effect.raceFirst(
                  wait,
                  Deferred.await(update).pipe(Effect.as("update" as const)),
                );
          if (!ready) return;
          // Keep listening across timer retries, but consume the update only once while pinned.
          if (ready === "update") update = undefined;
        } while ((yield* check) === "retry");
      });
      const readDelegatedTaskWait = Effect.fn("ProviderSessionManager.readDelegatedTaskWait")(
        function* (threadId: ThreadId) {
          const { thread, subagents } = yield* projectionStore.getThreadRecords(
            threadId,
            ["subagents"],
            { subagentStatuses: ACTIVE_SUBAGENT_STATUSES },
          );
          const runIds = subagents.flatMap((task) =>
            task.origin === "app_owned" && task.runId !== null ? [task.runId] : [],
          );
          if (runIds.length === 0) return { thread, waiting: false };
          const { runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], { runIds });
          return { thread, waiting: delegatedTaskWillWake({ thread, runs, subagents }) };
        },
      );
      const maxIdlePinMs = Math.max(0, options.maxIdlePinMs ?? DEFAULT_MAX_IDLE_PIN_MS);
      interface PreparedMcpCredential {
        readonly mcpCredentialId: string | undefined;
        readonly issued: boolean;
      }
      /** ACP and OpenCode consume credentials during openSession; reserve them against revocation until publication. */
      const mcpCredentialReservations = new Map<string, number>();
      const mcpReservationKey = (threadId: ThreadId, mcpCredentialId: string) =>
        `${threadId}\0${mcpCredentialId}`;
      const reserveMcpCredential = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        mcpCredentialReservations.set(key, (mcpCredentialReservations.get(key) ?? 0) + 1);
      };
      const dropMcpCredentialReservation = (threadId: ThreadId, mcpCredentialId: string) => {
        const key = mcpReservationKey(threadId, mcpCredentialId);
        const count = mcpCredentialReservations.get(key) ?? 0;
        if (count <= 1) {
          mcpCredentialReservations.delete(key);
        } else {
          mcpCredentialReservations.set(key, count - 1);
        }
      };
      const isMcpCredentialReserved = (threadId: ThreadId, mcpCredentialId: string) =>
        (mcpCredentialReservations.get(mcpReservationKey(threadId, mcpCredentialId)) ?? 0) > 0;
      const hasReservedMcpCredentialForThread = (threadId: ThreadId) => {
        const prefix = `${threadId}\0`;
        for (const [key, count] of mcpCredentialReservations.entries()) {
          if (count > 0 && key.startsWith(prefix)) return true;
        }
        return false;
      };
      const mcpGateway = yield* Effect.serviceOption(McpGateway.McpGateway);
      const commandRelay = yield* Effect.serviceOption(CommandRelay.CommandRelay);
      const mcpGatewayEnabled =
        Option.isSome(serverSettings) &&
        managedCapabilityDenial(serverSettings.value.managedPolicy, "mcpGateway") === undefined;
      const routeThroughGateway = Effect.fn("ProviderSessionManagerV2.routeThroughGateway")(
        function* (credential: McpProviderSessionConfig, tools: McpProviderSessionTools) {
          if (Option.isNone(mcpGateway)) return tools;
          return yield* mcpGateway.value.route({
            enabled: mcpGatewayEnabled,
            providerInstanceId: credential.providerInstanceId,
            threadId: credential.threadId,
            credentialId: credential.providerSessionId,
            endpoint: credential.endpoint,
            authorizationHeader: credential.authorizationHeader,
            tools,
          });
        },
      );
      const mcpPrepareLock = yield* KeyedLock.make<ThreadId>();
      const clearMcpSession = (threadId: ThreadId, mcpCredentialId?: string) =>
        Effect.sync(() => {
          preparedSkillsStateByThread.delete(threadId);
        }).pipe(
          Effect.andThen(
            mcpCredentialId === undefined
              ? mcpSessionRegistry.revokeThread(threadId).pipe(
                  Effect.tap(() => mcpSessions.clear(threadId)),
                  Effect.tap(() => releaseThreadSkillLease(threadId)),
                  Effect.tap(() =>
                    Option.isSome(mcpGateway)
                      ? mcpGateway.value.forgetThread(threadId)
                      : Effect.void,
                  ),
                )
              : mcpSessionRegistry.revokeProviderSession(mcpCredentialId).pipe(
                  Effect.tap(() =>
                    Option.isSome(mcpGateway)
                      ? mcpGateway.value.revokeCredential(mcpCredentialId)
                      : Effect.void,
                  ),
                  Effect.tap(() =>
                    Effect.gen(function* () {
                      if (
                        (yield* mcpSessions.read(threadId))?.providerSessionId === mcpCredentialId
                      ) {
                        yield* mcpSessions.clear(threadId);
                        yield* releaseThreadSkillLease(threadId);
                      }
                    }),
                  ),
                ),
          ),
        );
      const gatewayHooks = (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
        fingerprint: string | undefined,
        skillsInputKey: string | undefined,
        skillsRevision: number,
      ) => {
        if (Option.isNone(mcpGateway) && Option.isNone(skillManager)) return {};
        const refreshGatewayTools = Effect.fn("ProviderSessionManagerV2.refreshGatewayTools")(
          function* (
            thread: OrchestrationV2AppThread,
          ): Effect.fn.Return<McpProviderSessionConfig | undefined> {
            const session = yield* mcpSessions.read(threadId);
            if (!session) return session;
            const currentSkillsRevision = yield* Ref.get(skillsDependencyRevision);
            const settings = Option.isSome(serverSettings)
              ? yield* serverSettings.value.getSettings.pipe(Effect.orElseSucceed(() => undefined))
              : Option.isSome(skillManager)
                ? DEFAULT_SERVER_SETTINGS
                : undefined;
            if (settings === undefined) return session;
            const agentContext = agentToolsContextFromSnapshot(thread.agent);
            const agentInstructions = agentInstructionsFromThread(thread);
            const availableSkillNames = yield* availableSkillNamesForThread(thread);
            const baseConfigured = Option.isSome(serverSettings)
              ? resolveAgentTools(settings, thread.projectId, thread.toolOverrides, {
                  selfInvocation,
                  ...(thread.agent === undefined ? {} : { agentSnapshot: thread.agent }),
                  ...(availableSkillNames === undefined ? {} : { availableSkillNames }),
                })
              : agentContext === undefined
                ? EMPTY_MCP_PROVIDER_SESSION_TOOLS
                : agentTools([], [], [], undefined, agentContext);
            const providerSyncedSkills = Option.isSome(skillManager)
              ? yield* readProviderSyncedUserSkills(providerInstanceId)
              : undefined;
            const currentSkillsInputKey = Option.isSome(skillManager)
              ? managedSkillsInputKey(settings, thread, providerSyncedSkills)
              : undefined;
            const agentInstructionsChanged =
              (session.agentInstructions?.revision ?? undefined) !==
              (agentInstructions?.revision ?? undefined);
            const gatewayCanRefresh = Option.isSome(mcpGateway) && mcpGatewayEnabled;
            const gatewayChanged =
              (gatewayCanRefresh && baseConfigured.fingerprint !== fingerprint) ||
              agentInstructionsChanged;
            const skillsMaybeChanged =
              Option.isSome(skillManager) &&
              (currentSkillsRevision !== skillsRevision ||
                baseConfigured.fingerprint !== fingerprint ||
                currentSkillsInputKey !== skillsInputKey ||
                agentInstructionsChanged);
            // Compare before shell expansion, skill evaluation, and OAuth routing so unchanged turns skip all three.
            if (!gatewayChanged && !skillsMaybeChanged) return session;
            let pendingSkillLease: ResolvedThreadManagedSkills | undefined;
            let skillLeaseCommitted = false;
            return yield* Effect.gen(function* () {
              const resolvedManaged: ResolvedThreadManagedSkills = Option.isSome(skillManager)
                ? yield* resolveThreadManagedSkills({
                    threadId,
                    providerInstanceId,
                    settings,
                    thread,
                    preserveWarmLease: true,
                    baseToolsFingerprint: baseConfigured.fingerprint,
                    providerSyncedSkills,
                  })
                : { _tag: "unchanged", plan: session.tools?.managedSkills };
              pendingSkillLease = resolvedManaged;
              const managedSkills =
                resolvedManaged._tag === "leased"
                  ? resolvedManaged.lease.plan
                  : resolvedManaged.plan;
              const configured =
                managedSkills === undefined
                  ? baseConfigured
                  : agentTools(
                      baseConfigured.servers,
                      baseConfigured.disabledSkills,
                      baseConfigured.disabledAgentMcpServers,
                      managedSkills,
                      agentContext,
                    );
              const nextHooks = gatewayHooks(
                threadId,
                providerInstanceId,
                baseConfigured.fingerprint,
                currentSkillsInputKey,
                currentSkillsRevision,
              );
              const mcpFallbackSignature = (plan: McpProviderManagedSkillsPlan | undefined) =>
                plan === undefined
                  ? ""
                  : JSON.stringify({
                      contentFingerprint: plan.contentFingerprint,
                      nativeIndexedSkillIds: plan.nativeIndexedSkillIds ?? [],
                      mcpFallbackSkills: plan.mcpFallbackSkills.map((skill) => [
                        skill.skillId,
                        skill.digest,
                        skill.declaredName,
                        skill.invocationName,
                        skill.description,
                        skill.disableModelInvocation,
                        skill.userInvocable,
                      ]),
                    });
              const mcpFallbackChanged =
                mcpFallbackSignature(session.tools?.managedSkills) !==
                mcpFallbackSignature(managedSkills);
              if (!gatewayChanged && configured.fingerprint === session.tools?.fingerprint) {
                if (mcpFallbackChanged) {
                  const baseTools = session.tools ?? configured;
                  const nextTools: McpProviderSessionTools =
                    managedSkills === undefined
                      ? (() => {
                          const { managedSkills: _removed, ...rest } = baseTools;
                          return { ...rest, fingerprint: configured.fingerprint };
                        })()
                      : { ...baseTools, managedSkills, fingerprint: configured.fingerprint };
                  const updated = {
                    ...session,
                    ...nextHooks,
                    agentInstructions,
                    tools: nextTools,
                  };
                  yield* mcpSessions.set(updated);
                  yield* Effect.uninterruptible(
                    commitThreadSkillLease(threadId, resolvedManaged, {
                      retainPreviousWhileActive: true,
                    }).pipe(
                      Effect.tap(() =>
                        Effect.sync(() => {
                          skillLeaseCommitted = true;
                        }),
                      ),
                    ),
                  );
                  yield* recordPreparedSkillsState(threadId, resolvedManaged.preparedSkills);
                  return updated;
                }
                const updated = { ...session, ...nextHooks, agentInstructions };
                yield* mcpSessions.set(updated);
                yield* Effect.uninterruptible(
                  resolvedManaged._tag === "leased" && !threadSkillLeases.has(threadId)
                    ? commitThreadSkillLease(threadId, resolvedManaged, {
                        retainPreviousWhileActive: true,
                      }).pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            skillLeaseCommitted = true;
                          }),
                        ),
                      )
                    : discardUncommittedSkillLease(resolvedManaged).pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            pendingSkillLease = undefined;
                          }),
                        ),
                      ),
                );
                yield* recordPreparedSkillsState(threadId, resolvedManaged.preparedSkills);
                return updated;
              }
              const tools = yield* withEnvironmentReferences(threadId, configured);
              const routedTools = gatewayCanRefresh
                ? yield* routeThroughGateway(session, tools)
                : tools;
              const updated = {
                ...session,
                ...(Option.isSome(serverSettings)
                  ? { mcpProject: mcpProjectFor(settings, thread) }
                  : {}),
                ...nextHooks,
                agentInstructions,
                tools: routedTools,
              };
              yield* mcpSessions.set(updated);
              yield* Effect.uninterruptible(
                commitThreadSkillLease(threadId, resolvedManaged, {
                  retainPreviousWhileActive: true,
                }).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      skillLeaseCommitted = true;
                    }),
                  ),
                ),
              );
              yield* recordPreparedSkillsState(threadId, resolvedManaged.preparedSkills);
              return updated;
            }).pipe(
              Effect.onExit((exit) =>
                Exit.isFailure(exit) && !skillLeaseCommitted
                  ? discardUncommittedSkillLease(pendingSkillLease)
                  : Effect.void,
              ),
            );
          },
          (effect) => mcpPrepareLock.withLock(threadId, effect),
        );
        return {
          ...(Option.isSome(mcpGateway)
            ? {
                gatewaySignInRequired: (server: string) =>
                  mcpGateway.value.signInRequired(threadId, server),
              }
            : {}),
          refreshGatewayTools,
          ...(Option.isSome(skillManager)
            ? {
                readManagedSkill: (input: {
                  readonly skillId: SkillId;
                  readonly digest?: SkillDigest | undefined;
                  readonly file?: string | undefined;
                }) =>
                  skillManager.value
                    .readPackageFile({
                      skillId: input.skillId,
                      ...(input.digest === undefined ? {} : { digest: input.digest }),
                      file: input.file ?? "SKILL.md",
                    })
                    .pipe(
                      Effect.map((result) => ({
                        text: result.text,
                        directory: result.directory,
                      })),
                      Effect.orElseSucceed(() => undefined),
                    ),
              }
            : {}),
          ...(Option.isSome(mcpGateway) && mcpGatewayEnabled && Option.isSome(commandRelay)
            ? { relayCommands: commandRelay.value.relay }
            : {}),
        };
      };
      /** Serialize prepares per thread so concurrent rotations cannot revoke each other's credentials. */
      const prepareMcpSession = (
        threadId: ThreadId,
        providerInstanceId: ProviderInstanceId,
        options?: { readonly shouldPrepare?: Effect.Effect<boolean> },
      ): Effect.Effect<PreparedMcpCredential> =>
        mcpPrepareLock.withLock(
          threadId,
          Effect.suspend(() => {
            let pendingSkillLease: ResolvedThreadManagedSkills | undefined;
            let skillLeaseCommitted = false;
            let revokedExistingCredential = false;
            return Effect.gen(function* () {
              if (options?.shouldPrepare !== undefined && !(yield* options.shouldPrepare)) {
                return { mcpCredentialId: undefined, issued: false };
              }
              const existing = yield* mcpSessions.read(threadId);
              const currentSkillsRevision = yield* Ref.get(skillsDependencyRevision);
              // Live providers build MCP clients once; reuse credentials across workspace handoffs.
              const {
                mcpProject,
                skillsInputKey,
                skillLease,
                agentInstructions,
                agentContext,
                browser: browserToolsAvailable,
                device: deviceToolsAvailable,
                tools: configured,
              } = yield* agentAccessSettings(threadId, providerInstanceId, existing !== undefined);
              pendingSkillLease = skillLease;
              const routedFingerprint = agentTools(
                configured.servers,
                configured.disabledSkills,
                configured.disabledAgentMcpServers,
                undefined,
                agentContext,
              ).fingerprint;
              const tools = yield* withEnvironmentReferences(threadId, configured);
              const capabilities = new Set<import("../mcp/McpInvocationContext.ts").McpCapability>([
                "orchestration",
                "worktree",
                "pull-requests",
                "issues",
              ]);
              if (browserToolsAvailable) capabilities.add("preview");
              if (deviceToolsAvailable) capabilities.add("device");
              const backgroundWait = yield* registry.get(providerInstanceId).pipe(
                Effect.flatMap((adapter) => adapter.getCapabilities()),
                Effect.map((adapter) => adapter.tools.supportsBackgroundWait === true),
                Effect.option,
              );
              if (Option.getOrElse(backgroundWait, () => false)) {
                capabilities.add("background-wait");
              }
              const subagent = yield* projectionStore.getThread(threadId).pipe(
                Effect.map((thread) => thread.lineage.relationshipToParent === "subagent"),
                Effect.orElseSucceed(() => false),
              );
              if (existing !== undefined) {
                // Reserve before async validation so release cannot revoke between validation and reservation.
                reserveMcpCredential(threadId, existing.providerSessionId);
                const rawToken = existing.authorizationHeader.replace(/^Bearer\s+/, "");
                // Interrupted resolution must release the reservation before the caller learns of it.
                const resolved = yield* mcpSessionRegistry
                  .resolve(rawToken)
                  .pipe(
                    Effect.onInterrupt(() =>
                      Effect.sync(() =>
                        dropMcpCredentialReservation(threadId, existing.providerSessionId),
                      ),
                    ),
                  );
                if (
                  resolved !== undefined &&
                  resolved.thread.threadId === threadId &&
                  resolved.thread.providerInstanceId === providerInstanceId &&
                  resolved.capabilities.has("preview") === browserToolsAvailable &&
                  resolved.capabilities.has("device") === deviceToolsAvailable &&
                  // A failed capability read cannot tell that the live credential is wrong.
                  (Option.isNone(backgroundWait) ||
                    resolved.capabilities.has("background-wait") === backgroundWait.value) &&
                  // A credential issued while the lineage read failed is replaced once it works.
                  (resolved.thread.subagent === true) === subagent
                ) {
                  // The credential stays; the user's tools are re-read on
                  // every prepare so a reopened process picks up an edit. Routing reads the
                  // secret store, so an interruption before the caller gets the credential
                  // releases the reservation, as during resolution.
                  yield* Effect.gen(function* () {
                    const routedTools = yield* routeThroughGateway(existing, tools);
                    yield* mcpSessions.set({
                      ...existing,
                      mcpProject,
                      agentInstructions,
                      ...gatewayHooks(
                        threadId,
                        providerInstanceId,
                        routedFingerprint,
                        skillsInputKey,
                        currentSkillsRevision,
                      ),
                      tools: routedTools,
                    });
                    yield* Effect.uninterruptible(
                      commitThreadSkillLease(threadId, pendingSkillLease, {
                        retainPreviousWhileActive: true,
                      }).pipe(
                        Effect.tap(() =>
                          Effect.sync(() => {
                            skillLeaseCommitted = true;
                          }),
                        ),
                      ),
                    );
                    yield* recordPreparedSkillsState(threadId, pendingSkillLease?.preparedSkills);
                  }).pipe(
                    Effect.onInterrupt(() =>
                      Effect.sync(() =>
                        dropMcpCredentialReservation(threadId, existing.providerSessionId),
                      ),
                    ),
                  );
                  return { mcpCredentialId: existing.providerSessionId, issued: false };
                }
                dropMcpCredentialReservation(threadId, existing.providerSessionId);
              }
              // The old bearer's gateway routes end with it, before routing the new one can be
              // interrupted, so its open relays don't outlive the revocation.
              yield* mcpSessionRegistry.revokeThread(threadId).pipe(
                Effect.andThen(
                  Option.isSome(mcpGateway) ? mcpGateway.value.forgetThread(threadId) : Effect.void,
                ),
                Effect.tap(() =>
                  Effect.sync(() => {
                    revokedExistingCredential = true;
                  }),
                ),
                Effect.uninterruptible,
              );
              const credential = yield* mcpSessionRegistry.issue({
                threadId,
                providerInstanceId,
                browserToolsAvailable,
                capabilities,
                subagent,
              });
              const issuedCredentialId = credential.config.providerSessionId;
              // The caller only learns of this credential once prepare returns; end it here if
              // an interrupt lands while publishing it so no issued bearer is left behind.
              yield* Effect.gen(function* () {
                const routedTools = yield* routeThroughGateway(credential.config, tools);
                yield* mcpSessions.set({
                  ...credential.config,
                  subagent,
                  mcpProject,
                  ...(agentInstructions === undefined ? {} : { agentInstructions }),
                  ...gatewayHooks(
                    threadId,
                    providerInstanceId,
                    routedFingerprint,
                    skillsInputKey,
                    currentSkillsRevision,
                  ),
                  tools: routedTools,
                  hasPendingWake: Effect.gen(function* () {
                    // Before the watches: a command gone from here has already ended its watch.
                    const agentEnds = [
                      ...(agentPullRequestEnds.byThread.get(threadId)?.values() ?? []),
                    ];
                    const { thread, waiting } = yield* readDelegatedTaskWait(threadId);
                    if (waiting) return true;
                    if (thread.archivedAt !== null || thread.deletedAt !== null) return false;
                    const watches = threadPullRequestsOf(thread).flatMap((link) =>
                      link.watch !== undefined &&
                      pullRequestWatchWillWake(link) &&
                      !agentEnds.some((end) =>
                        AgentPullRequestEnds.endsPullRequest(end, link.number),
                      )
                        ? [link.watch]
                        : [],
                    );
                    if (watches.length === 0) return false;
                    const { runs, providerThreads } = yield* projectionStore.getThreadRecords(
                      threadId,
                      ["runs", "providerThreads"],
                      {
                        latestStartedRunOnly: true,
                        providerThreadIds:
                          thread.activeProviderThreadId === null
                            ? []
                            : [thread.activeProviderThreadId],
                      },
                    );
                    // A goal can span several runs, so its own start decides when the provider reports it.
                    const goalStartedAt = providerThreads[0]?.goal?.startedAt;
                    const runStartedAt = runs[0]?.startedAt;
                    const since =
                      goalStartedAt !== undefined
                        ? Date.parse(goalStartedAt)
                        : runStartedAt == null
                          ? undefined
                          : DateTime.toEpochMillis(runStartedAt);
                    return (
                      since !== undefined &&
                      watches.some((watch) => watchRequestedSince(watch, since))
                    );
                  }).pipe(Effect.orElseSucceed(() => false)),
                });
                yield* Effect.uninterruptible(
                  Effect.sync(() => reserveMcpCredential(threadId, issuedCredentialId)).pipe(
                    Effect.andThen(
                      commitThreadSkillLease(threadId, pendingSkillLease, {
                        retainPreviousWhileActive: true,
                      }),
                    ),
                    Effect.tap(() =>
                      Effect.sync(() => {
                        skillLeaseCommitted = true;
                      }),
                    ),
                  ),
                );
              }).pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() =>
                    dropMcpCredentialReservation(threadId, issuedCredentialId),
                  ).pipe(
                    Effect.andThen(clearMcpSession(threadId, issuedCredentialId)),
                    Effect.andThen(
                      Effect.gen(function* () {
                        const currentConfig = yield* mcpSessions.read(threadId);
                        if (
                          currentConfig === undefined ||
                          currentConfig.providerSessionId === issuedCredentialId ||
                          currentConfig.providerSessionId === existing?.providerSessionId
                        ) {
                          yield* mcpSessions.clear(threadId);
                        }
                        if (
                          !hasReservedMcpCredentialForThread(threadId) &&
                          !(yield* hasLiveSessionForThread(threadId))
                        ) {
                          yield* releaseThreadSkillLease(threadId);
                        }
                      }),
                    ),
                  ),
                ),
              );
              yield* recordPreparedSkillsState(threadId, pendingSkillLease?.preparedSkills);
              return { mcpCredentialId: issuedCredentialId, issued: true };
            }).pipe(
              Effect.onExit((exit) =>
                Exit.isFailure(exit) && !skillLeaseCommitted
                  ? discardUncommittedSkillLease(pendingSkillLease).pipe(
                      Effect.andThen(
                        revokedExistingCredential
                          ? Effect.gen(function* () {
                              if (
                                !hasReservedMcpCredentialForThread(threadId) &&
                                !(yield* hasLiveSessionForThread(threadId))
                              ) {
                                yield* releaseThreadSkillLease(threadId);
                              }
                            })
                          : Effect.void,
                      ),
                    )
                  : Effect.void,
              ),
            );
          }),
        );
      const subscriberReleaseCleanup = new WeakMap<
        Queue.Queue<ProviderSessionEventSignal, Cause.Done>,
        Effect.Effect<void>
      >();

      // Queued events can persist tool calls after the release-time scan, so sweep once the last subscriber drains.
      const shareAfterDrain = (afterDrain: Effect.Effect<void>, subscriberCount: number) => {
        let remaining = subscriberCount;
        return Effect.suspend(() => (--remaining === 0 ? afterDrain : Effect.void));
      };

      // The pump sees every text chunk. Reject unrelated snapshots before waking other runs.
      const publishToSubscribers = Effect.fnUntraced(function* (
        subscribers: LiveSessionEntry["eventSubscribers"],
        event: ProviderAdapter.ProviderAdapterEvent,
      ) {
        const signal = { type: "event", event } as const;
        for (const { queue, accept } of (yield* Ref.get(subscribers)).values()) {
          if (accept === undefined || accept(event)) yield* Queue.offer(queue, signal);
        }
      });

      const failSubscribers = Effect.fn("ProviderSessionManager.failSubscribers")(function* (
        entry: LiveSessionEntry,
        detail: string,
        afterDrain: Effect.Effect<void>,
        cause?: Cause.Cause<ProviderAdapter.ProviderAdapterError>,
        detachedThreadId?: ThreadId,
      ) {
        const error = new ProviderAdapter.ProviderAdapterEventStreamError({
          driver: entry.runtime.driver,
          providerSessionId: entry.runtime.providerSessionId,
          raisedByT3: true,
          ...(detachedThreadId === undefined ? {} : { detachedThreadId }),
          cause: detail,
        });
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        const cleanup = shareAfterDrain(afterDrain, subscribers.size);
        yield* Effect.forEach(
          subscribers.values(),
          ({ queue }) => {
            subscriberReleaseCleanup.set(queue, cleanup);
            return Queue.offer(queue, {
              type: "failure",
              cause: cause ?? Cause.fail(error),
            });
          },
          { discard: true },
        );
      });

      // Server shutdown interrupts subscribers rather than ending them: a
      // cleanly ended stream without a terminal fails its run, while an
      // interrupted one leaves run settlement to restart recovery. Consumers
      // store what was already queued first, since it can hold the finished answer.
      const interruptSubscribers = Effect.fn("ProviderSessionManager.interruptSubscribers")(
        function* (entry: LiveSessionEntry) {
          const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
          return yield* Effect.forEach(subscribers.values(), (subscriber) =>
            (subscriber.consuming ? Effect.void : Queue.clear(subscriber.queue)).pipe(
              Effect.andThen(Queue.interrupt(subscriber.queue)),
              Effect.as(subscriber),
            ),
          );
        },
      );

      const awaitInterruptedSubscribers = Effect.fn(
        "ProviderSessionManager.awaitInterruptedSubscribers",
      )(function* (entry: LiveSessionEntry, subscribers: ReadonlyArray<SessionSubscriber>) {
        const consuming = subscribers.filter((subscriber) => subscriber.consuming);
        const drained = yield* Effect.forEach(consuming, ({ closed }) => Deferred.await(closed), {
          discard: true,
        }).pipe(Effect.timeoutOption(SHUTDOWN_DRAIN_TIMEOUT_MS));
        if (Option.isSome(drained)) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-shutdown-drain-timeout", {
          providerSessionId: entry.runtime.providerSessionId,
          timeoutMs: SHUTDOWN_DRAIN_TIMEOUT_MS,
        });
        // Restart recovery settles the run from what was stored so far.
        yield* Effect.forEach(consuming, ({ queue }) => Effect.exit(Queue.clear(queue)), {
          discard: true,
        });
      });

      // A provider-announced Stop lets consumers drain queued events before the stream completes.
      const endSubscribers = Effect.fn("ProviderSessionManager.endSubscribers")(function* (
        entry: LiveSessionEntry,
        afterDrain: Effect.Effect<void>,
      ) {
        const subscribers = yield* Ref.getAndSet(entry.eventSubscribers, new Map());
        const cleanup = shareAfterDrain(afterDrain, subscribers.size);
        yield* Effect.forEach(
          subscribers.values(),
          ({ queue }) => {
            subscriberReleaseCleanup.set(queue, cleanup);
            return Queue.end(queue);
          },
          { discard: true },
        );
      });

      const cancelIdleFiber = (fiber: LiveSessionEntry["idleFiber"]) =>
        fiber === null ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);

      const writeProviderSessionEvents = Effect.fn(
        "ProviderSessionManager.writeProviderSessionEvents",
      )(function* (input: {
        readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
        readonly threadIds: Iterable<ThreadId>;
        readonly type: "provider-session.attached" | "provider-session.updated";
        readonly payload: OrchestrationV2ProviderSession;
        readonly onlyIf?: Effect.Effect<boolean>;
      }) {
        const now = yield* DateTime.now;
        const events = yield* Effect.forEach(input.threadIds, (threadId) =>
          Effect.gen(function* () {
            return {
              id: yield* idAllocator.allocate.event({
                threadId,
                providerSessionId: input.runtime.providerSessionId,
              }),
              type: input.type,
              threadId,
              driver: input.runtime.driver,
              providerInstanceId: input.runtime.instanceId,
              occurredAt: now,
              payload: input.payload,
            } satisfies OrchestrationV2DomainEvent;
          }),
        );
        if (events.length > 0) {
          yield* eventSink.write({
            events,
            ...(input.onlyIf === undefined ? {} : { onlyIf: input.onlyIf }),
          });
        }
      });

      const writeIdleDetachEvent = Effect.fn("ProviderSessionManager.writeIdleDetachEvent")(
        function* (input: {
          readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
          readonly threadId: ThreadId;
        }) {
          const now = yield* DateTime.now;
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({
                  threadId: input.threadId,
                  providerSessionId: input.runtime.providerSessionId,
                }),
                type: "provider-session.detached",
                threadId: input.threadId,
                driver: input.runtime.driver,
                providerInstanceId: input.runtime.instanceId,
                occurredAt: now,
                payload: {
                  providerSessionId: input.runtime.providerSessionId,
                  detachedAt: now,
                  reason: "Idle thread unloaded from the shared provider session.",
                },
              },
            ],
          });
        },
      );

      const writeReleasedSessionEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedSessionEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
      }) {
        const now = yield* DateTime.now;
        const {
          startupPhase: _startupPhase,
          startupPhaseThreadId: _startupPhaseThreadId,
          ...providerSession
        } = input.entry.runtime.providerSession;
        const payload: OrchestrationV2ProviderSession = {
          ...providerSession,
          status: releaseStatusFor(input.reason),
          ...(providerSession.extensionStatuses === undefined ? {} : { extensionStatuses: [] }),
          updatedAt: now,
          lastError:
            input.reason === "runtime_error" ? (input.detail ?? "Provider runtime failed.") : null,
        };
        // The scope close runs outside the open lock, so the id may have reopened meanwhile. The
        // projection keeps one status per session id: only the latest open records its release,
        // checked in the write transaction so a replacement's status cannot commit in between.
        const key = sessionKey(input.entry.runtime.providerSessionId);
        const isLatestOpen = Effect.sync(
          () => latestOpenGeneration.get(key) === input.entry.openGeneration,
        );
        yield* writeProviderSessionEvents({
          runtime: input.entry.runtime,
          threadIds: input.entry.attachedThreadIds,
          type: "provider-session.updated",
          payload,
          onlyIf: isLatestOpen,
        });
        // Compare and clear in one step: a replacement may publish its generation if this fiber yields.
        yield* Effect.sync(() => {
          if (latestOpenGeneration.get(key) === input.entry.openGeneration) {
            latestOpenGeneration.delete(key);
          }
        });
      });

      // A detach removes its thread before releasing, but that thread's records still need releasing.
      const releasedThreadIds = (input: {
        readonly entry: LiveSessionEntry;
        readonly detachedThreadId?: ThreadId;
      }) => {
        const threadIds = new Set(input.entry.attachedThreadIds);
        if (input.detachedThreadId !== undefined) threadIds.add(input.detachedThreadId);
        return threadIds;
      };

      const writeReleasedRuntimeRequestEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedRuntimeRequestEvents",
      )(function* (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
      }) {
        const providerSessionId = input.entry.runtime.providerSessionId;
        const now = yield* DateTime.now;
        const status = releasedRuntimeRequestStatusFor(input.reason);
        const reason =
          input.reason === "runtime_error"
            ? "Provider session failed before this runtime request was resolved."
            : "Provider session was closed before this runtime request was resolved.";

        const events: Array<OrchestrationV2DomainEvent> = [];
        for (const threadId of releasedThreadIds(input)) {
          const projection = yield* projectionStore.getThreadRecords(
            threadId,
            ["runtimeRequests"],
            { runtimeRequestStatuses: ["pending"] },
          );
          const releasedRequests = projection.runtimeRequests.filter(
            (request) =>
              request.status === "pending" &&
              request.responseCapability.type === "live" &&
              request.responseCapability.providerSessionId === providerSessionId &&
              DateTime.isLessThanOrEqualTo(request.createdAt, input.releasedAt) &&
              // Shutdown reconciliation decides which questions can survive the lost callback.
              !(input.reason === "server_shutdown" && request.kind === "user_input"),
          );

          if (releasedRequests.length === 0) continue;
          const records = yield* projectionStore.getThreadRecords(
            threadId,
            ["nodes", "turnItems"],
            {
              nodeIds: releasedRequests.map((request) => request.nodeId),
              turnItemRequestIds: releasedRequests.map((request) => request.id),
              turnItemTypes: ["approval_request", "user_input_request"],
            },
          );
          for (const request of releasedRequests) {
            events.push({
              id: yield* idAllocator.allocate.event({
                threadId,
                providerSessionId,
              }),
              type: "runtime-request.updated",
              threadId,
              nodeId: request.nodeId,
              driver: input.entry.runtime.driver,
              occurredAt: now,
              payload: {
                ...request,
                status,
                responseCapability: {
                  type: "not_resumable",
                  reason,
                },
                resolvedAt: now,
              },
            });

            const requestNode = records.nodes.find((node) => node.id === request.nodeId);
            if (requestNode !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event({
                  threadId,
                  providerSessionId,
                }),
                type: "node.updated",
                threadId,
                ...(requestNode.runId === null ? {} : { runId: requestNode.runId }),
                nodeId: requestNode.id,
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...requestNode,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                },
              });
            }

            const turnItem = records.turnItems.find(
              (item) =>
                (item.type === "approval_request" || item.type === "user_input_request") &&
                item.requestId === request.id,
            );
            if (turnItem !== undefined) {
              events.push({
                id: yield* idAllocator.allocate.event({
                  threadId,
                  providerSessionId,
                }),
                type: "turn-item.updated",
                threadId,
                ...(turnItem.runId === null ? {} : { runId: turnItem.runId }),
                ...(turnItem.nodeId === null ? {} : { nodeId: turnItem.nodeId }),
                driver: input.entry.runtime.driver,
                occurredAt: now,
                payload: {
                  ...turnItem,
                  status: input.reason === "runtime_error" ? "failed" : "cancelled",
                  completedAt: now,
                  updatedAt: now,
                },
              });
            }
          }
        }

        if (events.length > 0) {
          yield* eventSink.write({ events });
        }
      });

      // Read the session's provider threads as soon as it leaves the live map, before a
      // replacement reports its own tasks. Keep OpenCode's background work: its background
      // subagents share a server and can outlive the session.
      const readReleasedProviderThreads = Effect.fn(
        "ProviderSessionManager.readReleasedProviderThreads",
      )(
        function* (input: {
          readonly entry: LiveSessionEntry;
          readonly reason: ProviderSessionReleaseReason;
          readonly detachedThreadId?: ThreadId;
        }) {
          if (
            input.reason === "server_shutdown" ||
            input.entry.runtime.backgroundTasksEndWithProcess !== true
          ) {
            return [];
          }
          const providerSessionId = input.entry.runtime.providerSessionId;
          const released = [];
          for (const threadId of releasedThreadIds(input)) {
            // Without the filter this also reads the provider thread of every subagent the thread ever had.
            const { providerThreads: sessionThreads } = yield* projectionStore.getThreadRecords(
              threadId,
              ["providerThreads"],
              { providerThreadSessionId: providerSessionId },
            );
            // Read before subscribers fail: a run's consumer may end this work first.
            const openItems =
              input.reason === "runtime_error" && sessionThreads.length > 0
                ? (yield* projectionStore.getThreadRecords(threadId, ["turnItems"], {
                    turnItemTypes: lostWorkItemTypes,
                    turnItemStatuses: activeTurnItemStatuses,
                  })).turnItems
                : [];
            for (const providerThread of sessionThreads) {
              const noteLostWork =
                input.reason === "runtime_error" && providerThread.ownerNodeId === null;
              released.push({
                threadId,
                providerSessionId,
                providerThreadId: providerThread.id,
                driver: providerThread.driver,
                taskIds: new Set(
                  (providerThread.pendingBackgroundTasks ?? []).map((task) => task.taskId),
                ),
                lostTasks: noteLostWork ? (providerThread.pendingBackgroundTasks ?? []) : [],
                lostItems: noteLostWork
                  ? openItems.filter(
                      (item) =>
                        item.providerThreadId === providerThread.id &&
                        (item.type !== "subagent" || item.origin === "provider_native"),
                    )
                  : [],
              });
            }
          }
          return released;
        },
        (effect, input) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-roster-read-failed", {
                providerSessionId: input.entry.runtime.providerSessionId,
                cause,
              }).pipe(Effect.as([])),
            ),
          ),
      );
      type ReleasedProviderThread = Effect.Success<
        ReturnType<typeof readReleasedProviderThreads>
      >[number];

      // Dead processes cannot report task endings; stale rosters keep threads Waiting.
      const writeReleasedRosterEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedRosterEvents",
      )(function* ({
        threadId,
        providerSessionId,
        providerThreadId,
        taskIds,
      }: ReleasedProviderThread) {
        if (taskIds.size === 0) return;
        for (let attempt = 0; attempt < 3; attempt++) {
          const projection = yield* projectionStore.getThreadRecords(
            threadId,
            ["providerThreads"],
            { providerThreadIds: [providerThreadId] },
          );
          const providerThread = projection.providerThreads.find(
            (candidate) => candidate.id === providerThreadId,
          );
          const tasks = providerThread?.pendingBackgroundTasks ?? [];
          const remaining = tasks.filter((task) => !taskIds.has(task.taskId));
          if (providerThread === undefined || remaining.length === tasks.length) return;
          const now = yield* DateTime.now;
          const { committed } = yield* eventSink.writeIfProviderThreadUnchanged({
            expected: providerThread,
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "provider-thread.updated",
                threadId,
                driver: providerThread.driver,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...providerThread,
                  pendingBackgroundTasks: remaining,
                  updatedAt: now,
                },
              },
            ],
          });
          if (committed) return;
        }
        yield* Effect.logWarning("orchestration-v2.provider-session-release-roster-conflict", {
          providerSessionId,
          providerThreadId,
        });
      });

      // Tool calls the dead process started never report an end either, and run finalization
      // keeps them open for a late result. Items started after the release belong to a
      // replacement session.
      const writeReleasedToolCallEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedToolCallEvents",
      )(function* (released: ReleasedProviderThread, releasedAt: DateTime.Utc) {
        const { threadId, providerSessionId, providerThreadId, driver } = released;
        const readCutOff = projectionStore
          .getThreadRecords(threadId, ["turnItems"], {
            turnItemTypes: releasedToolCallTypes,
            turnItemStatuses: activeTurnItemStatuses,
          })
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.filter(
                (item) =>
                  item.providerThreadId === providerThreadId &&
                  DateTime.isLessThanOrEqualTo(item.startedAt ?? item.updatedAt, releasedAt),
              ),
            ),
          );
        // One write per item: a late completion from the dead session's queued events rejects
        // only the interrupt of its own item, and that item then is no longer open. Read again
        // after each pass: queued events can also store more cut-off items.
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.length > 0; pass++) {
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: pending.flatMap((item) => (item.nodeId === null ? [] : [item.nodeId])),
          });
          for (const item of pending) {
            const now = yield* DateTime.now;
            const node = nodes.find((candidate) => candidate.id === item.nodeId);
            const events: Array<OrchestrationV2DomainEvent> = [];
            if (node !== undefined && isOrchestrationV2WorkActive(node.status)) {
              events.push({
                id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
                type: "node.updated",
                threadId,
                ...(node.runId === null ? {} : { runId: node.runId }),
                nodeId: node.id,
                driver,
                occurredAt: now,
                payload: { ...node, status: "interrupted", completedAt: now },
              });
            }
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "turn-item.updated",
              threadId,
              ...(item.runId === null ? {} : { runId: item.runId }),
              ...(item.nodeId === null ? {} : { nodeId: item.nodeId }),
              driver,
              occurredAt: now,
              payload: { ...item, status: "interrupted", completedAt: now, updatedAt: now },
            });
            yield* eventSink.writeIfTurnItemUnchanged({ expected: item, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-release-tool-call-conflict", {
          providerSessionId,
          providerThreadId,
          openToolCalls: pending.length,
        });
      });

      // Background native subagents die with the process too, often after their run completed,
      // so run finalization does not end them. One started or resumed after the release belongs
      // to a replacement session.
      const writeReleasedSubagentEvents = Effect.fn(
        "ProviderSessionManager.writeReleasedSubagentEvents",
      )(function* (
        released: Pick<
          ReleasedProviderThread,
          "threadId" | "providerSessionId" | "providerThreadId" | "driver"
        >,
        releasedAt: DateTime.Utc,
        ended?: {
          readonly subagentId: string;
          readonly outcome: ProviderAdapter.ProviderAdapterSubagentOutcome;
        },
      ) {
        const { threadId, providerSessionId, providerThreadId, driver } = released;
        const readCutOff = Effect.gen(function* () {
          const { subagents, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["subagents", "turnItems"],
            {
              omitSettledSubagents: true,
              turnItemTypes: ["subagent"],
              turnItemStatuses: activeTurnItemStatuses,
            },
          );
          const cutOff = subagents.filter((subagent) => {
            if (
              (ended !== undefined && subagent.id !== ended.subagentId) ||
              subagent.origin !== "provider_native" ||
              subagent.driver !== driver ||
              (subagent.parked !== true && !isOrchestrationV2WorkActive(subagent.status)) ||
              DateTime.isGreaterThan(
                subagent.parked ? subagent.updatedAt : (subagent.startedAt ?? subagent.updatedAt),
                releasedAt,
              )
            ) {
              return false;
            }
            // Record and item are written together; a record without a live item lost its end.
            const item = turnItems.find(
              (candidate) => candidate.type === "subagent" && candidate.subagentId === subagent.id,
            );
            return item === undefined || item.providerThreadId === providerThreadId;
          });
          if (cutOff.length === 0) return { subagents: [], turnItems, nodes: [] };
          const { nodes } = yield* projectionStore.getThreadRecords(threadId, ["nodes"], {
            nodeIds: cutOff.map((subagent) => subagent.id),
          });
          // A parked worker's item is idle. Its parent-side node still identifies the owner.
          const owned = cutOff.filter(
            (subagent) =>
              !subagent.parked ||
              nodes.some(
                (node) => node.id === subagent.id && node.providerThreadId === providerThreadId,
              ),
          );
          return { subagents: owned, turnItems, nodes };
        });
        let pending = yield* readCutOff;
        for (let pass = 0; pass < 3 && pending.subagents.length > 0; pass++) {
          for (const subagent of pending.subagents) {
            const now = yield* DateTime.now;
            const allocateEventId = () =>
              idAllocator.allocate.event({ threadId, providerSessionId });
            const events = yield* endOrphanedNativeSubagent({
              projection: pending,
              subagentId: subagent.id,
              status: "interrupted",
              ...ended?.outcome,
              now,
              emitted: [],
              allocateEventId,
            });
            if (!subagent.parked && subagent.childThreadId !== null) {
              const child = yield* projectionStore
                .getThreadRecords(subagent.childThreadId, ["nodes", "providerTurns", "turnItems"], {
                  turnItemRunIds: [null],
                  turnItemStatuses: activeTurnItemStatuses,
                })
                .pipe(
                  Effect.catchTags({
                    ProjectionStoreThreadNotFoundError: () => Effect.succeed(null),
                  }),
                );
              if (child !== null) {
                events.push(
                  ...(yield* endRunlessRootTurns({
                    threadId: subagent.childThreadId,
                    providerInstanceId: subagent.providerInstanceId,
                    // A root started later belongs to the subagent's next run.
                    projection:
                      ended === undefined
                        ? child
                        : {
                            ...child,
                            nodes: child.nodes.filter(
                              ({ startedAt }) =>
                                startedAt === null ||
                                DateTime.isLessThanOrEqualTo(startedAt, ended.outcome.completedAt),
                            ),
                          },
                    status: ended?.outcome.status ?? "interrupted",
                    ...(ended === undefined ? {} : { completedAt: ended.outcome.completedAt }),
                    now,
                    emitted: events,
                    allocateEventId,
                  })),
                );
              }
            }
            // A late update from the dead session's queued events or a resume rejects only this write.
            yield* eventSink.writeIfSubagentUnchanged({ expected: subagent, events });
          }
          pending = yield* readCutOff;
        }
        if (pending.subagents.length === 0) return;
        yield* Effect.logWarning("orchestration-v2.provider-session-release-subagent-conflict", {
          providerSessionId,
          providerThreadId,
          openSubagents: pending.subagents.length,
        });
      });

      // A subagent can outlive the session that watched it. Its end is asked for once its thread
      // is loaded again.
      const settleLeftoverSubagents = Effect.fn("ProviderSessionManager.settleLeftoverSubagents")(
        function* (
          runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
          threadId: ThreadId,
          providerThread: OrchestrationV2ProviderThread,
          loadedAt: DateTime.Utc,
        ) {
          const { subagentOutcome, driver, providerSessionId } = runtime;
          if (subagentOutcome === undefined) return;
          const { subagents } = yield* projectionStore.getThreadRecords(threadId, ["subagents"], {
            subagentStatuses: ACTIVE_SUBAGENT_STATUSES,
          });
          const settle = Effect.fnUntraced(function* (subagent: OrchestrationV2Subagent) {
            const { childThreadId, providerThreadId, startedAt } = subagent;
            if (
              subagent.origin !== "provider_native" ||
              subagent.providerInstanceId !== runtime.instanceId ||
              childThreadId === null ||
              providerThreadId === null ||
              startedAt === null ||
              DateTime.isGreaterThan(startedAt, loadedAt)
            )
              return;
            const [child] = (yield* projectionStore.getThreadRecords(
              childThreadId,
              ["providerThreads"],
              { providerThreadIds: [providerThreadId] },
            )).providerThreads;
            const nativeThreadId = child?.nativeThreadRef?.nativeId;
            if (nativeThreadId == null) return;
            const outcome = yield* subagentOutcome({
              providerThread,
              subagentId: subagent.id,
              nativeThreadId,
              startedAt,
            });
            if (outcome === undefined) return;
            yield* writeReleasedSubagentEvents(
              { threadId, providerSessionId, providerThreadId: providerThread.id, driver },
              loadedAt,
              { subagentId: subagent.id, outcome },
            );
          });
          yield* Effect.forEach(
            subagents,
            (subagent) =>
              settle(subagent).pipe(
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.leftover-subagent-settle-failed", {
                    threadId,
                    subagentId: subagent.id,
                    cause,
                  }),
                ),
              ),
            { concurrency: "unbounded", discard: true },
          );
        },
      );

      // Like restart recovery: an unexpected exit records the work it cancelled on the run that
      // started it and wakes that run, so the agent restarts awaited work instead of waiting on it.
      const writeReleasedWorkNote = Effect.fn("ProviderSessionManager.writeReleasedWorkNote")(
        function* (
          released: Pick<
            ReleasedProviderThread,
            "threadId" | "providerSessionId" | "providerThreadId" | "lostTasks" | "lostItems"
          >,
        ) {
          const { threadId, providerSessionId, lostTasks, lostItems } = released;
          if (lostTasks.length === 0 && lostItems.length === 0) return;
          const { runs, turnItems } = yield* projectionStore.getThreadRecords(
            threadId,
            ["runs", "turnItems"],
            { turnItemTypes: lostWorkItemTypes, turnItemStatuses: lostTurnItemStatuses },
          );
          // Either this release or the run's consumer ended it; a late completion means it finished.
          const lostItemIds = new Set(lostItems.map((item) => item.id));
          const lost = [
            ...lostTasks.map((task) => ({
              providerThreadId: released.providerThreadId,
              work: cancelledRosterTaskWork(task),
            })),
            ...turnItems.flatMap((item) => {
              const work = lostItemIds.has(item.id) ? cancelledTurnItemWork(item) : undefined;
              const providerThreadId = awaitingProviderThreadId(item, runs);
              return work === undefined || providerThreadId == null
                ? []
                : [{ providerThreadId, work }];
            }),
          ];
          const workByRun = new Map<RunId, { run: OrchestrationV2Run; work: Array<Work> }>();
          for (const { providerThreadId, work } of lost) {
            const run = latestStartedRun(runs, providerThreadId);
            if (run === undefined) continue;
            const entry = workByRun.get(run.id) ?? { run, work: [] };
            entry.work.push(work);
            workByRun.set(run.id, entry);
          }
          if (workByRun.size === 0) return;
          const now = yield* DateTime.now;
          const events: Array<OrchestrationV2DomainEvent> = [];
          const effects: Array<EffectOutbox.PendingOrchestrationEffectV2> = [];
          for (const { run, work } of workByRun.values()) {
            events.push({
              id: yield* idAllocator.allocate.event({ threadId, providerSessionId }),
              type: "run.background-work-cancelled",
              threadId,
              runId: run.id,
              providerInstanceId: run.providerInstanceId,
              occurredAt: now,
              payload: {
                runId: run.id,
                restartCancelledBackgroundWork: mergeRestartCancelledBackgroundWork(
                  run.restartCancelledBackgroundWork ?? [],
                  work,
                ),
              },
            });
            effects.push({
              id: `effect:restart-continuation:${run.id}`,
              commandId: CommandId.make(`command:provider-exit-continuation:${run.id}`),
              threadId,
              request: {
                type: "provider-runtime.continue",
                sourceRunId: run.id,
                cause: "provider_exit",
              },
            });
          }
          yield* eventSink.writeWithEffects({ events, effects });
        },
      );

      const writeReleasedBackgroundWorkEvents = (
        released: ReadonlyArray<ReleasedProviderThread>,
        releasedAt: DateTime.Utc,
      ) =>
        Effect.forEach(
          released,
          (providerThread) =>
            writeReleasedRosterEvents(providerThread).pipe(
              Effect.andThen(writeReleasedToolCallEvents(providerThread, releasedAt)),
              Effect.andThen(writeReleasedSubagentEvents(providerThread, releasedAt)),
              Effect.andThen(writeReleasedWorkNote(providerThread)),
            ),
          { discard: true },
        );

      const writeReleaseRecords = (input: {
        readonly entry: LiveSessionEntry;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly releasedProviderThreads: ReadonlyArray<ReleasedProviderThread>;
        readonly releasedAt: DateTime.Utc;
        readonly detachedThreadId?: ThreadId;
      }) =>
        Effect.all(
          [
            Effect.exit(writeReleasedSessionEvents(input)),
            Effect.exit(
              writeReleasedRuntimeRequestEvents(input).pipe(
                input.entry.requestEventPermit.withPermits(1),
              ),
            ),
            Effect.exit(
              writeReleasedBackgroundWorkEvents(input.releasedProviderThreads, input.releasedAt),
            ),
          ],
          { concurrency: 1 },
        ).pipe(Effect.flatMap(Exit.asVoidAll));

      // Retry after removal from the live map; later releases cannot clear stale ready sessions and approvals.
      const retryReleaseRecords = (input: Parameters<typeof writeReleaseRecords>[0]) => {
        const providerSessionId = input.entry.runtime.providerSessionId;
        const attempt = Effect.gen(function* () {
          const exit = yield* Effect.exit(
            sessionOpen.withLock(providerSessionId, writeReleaseRecords(input)),
          );
          if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return yield* exit;
          yield* Effect.logWarning("orchestration-v2.provider-session-release-records-failed", {
            providerSessionId,
            cause: exit.cause,
          });
          // SQL commit failures are defects; retry every cause except interruption.
          return yield* Effect.fail(exit.cause);
        });
        return attempt.pipe(
          // oxlint-disable-next-line t3code/no-unbounded-retry -- release records must land or stale sessions and approvals stay; runs in the releaseRecordRetries fiber set until its scope closes
          Effect.retry({
            schedule: Schedule.exponential("1 second").pipe(
              Schedule.modifyDelay(({ duration }) =>
                Effect.succeed(Duration.min(duration, Duration.seconds(30))),
              ),
            ),
          }),
          Effect.delay("1 second"),
          FiberSet.run(releaseRecordRetries),
        );
      };

      const logReleaseFailure =
        (providerSessionId: ProviderSessionId) =>
        <E, R>(release: Effect.Effect<unknown, E, R>) =>
          release.pipe(
            Effect.asVoid,
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.provider-session-release-failed", {
                providerSessionId,
                cause,
              }),
            ),
          );

      // A request the event pump is persisting for this runtime lands before
      // the cutoff, and once the entry is gone the pump persists no more for
      // it.
      const removeLiveEntry = Effect.fn("ProviderSessionManager.removeLiveEntry")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly onlyIfIdleFiber?: Fiber.Fiber<unknown, unknown> | null;
          readonly keepIfBusyOtherThan?: OwnBusyTurns;
          readonly keepIf?: Effect.Effect<boolean>;
        }): Effect.fn.Return<readonly [Option.Option<LiveSessionEntry>, DateTime.Utc]> {
          const key = sessionKey(input.providerSessionId);
          const candidate = (yield* Ref.get(sessions)).get(key);
          if (candidate === undefined) {
            return [Option.none<LiveSessionEntry>(), yield* DateTime.now] as const;
          }
          const remove = (keepRequested: boolean) =>
            Effect.zip(
              Ref.modify(sessions, (current) => {
                const existing = current.get(key);
                if (existing !== candidate) {
                  return [existing === undefined ? "gone" : "changed", current] as const;
                }
                if (
                  input.onlyIfIdleFiber !== undefined &&
                  (existing.busyTurns.size > 0 || existing.idleFiber !== input.onlyIfIdleFiber)
                ) {
                  return ["kept", current] as const;
                }
                const own = input.keepIfBusyOtherThan;
                if (
                  keepRequested ||
                  (own !== undefined &&
                    [...existing.busyTurns.keys()].some((turnKey) => !isOwnBusyTurn(turnKey, own)))
                ) {
                  if (own === undefined) return ["kept", current] as const;
                  // The caller settled its own turns; one whose end never arrives must not keep
                  // the session from going idle once the turn it was kept for ends.
                  const kept = new Map(current);
                  kept.set(key, {
                    ...existing,
                    busyTurns: new Map(
                      [...existing.busyTurns].filter(([turnKey]) => !isOwnBusyTurn(turnKey, own)),
                    ),
                  });
                  return ["kept", kept] as const;
                }
                const updated = new Map(current);
                updated.delete(key);
                return ["removed", updated] as const;
              }),
              DateTime.now,
            );
          const [outcome, releasedAt] = yield* (input.keepIf ?? Effect.succeed(false)).pipe(
            Effect.flatMap(remove),
            candidate.requestEventPermit.withPermits(1),
          );
          if (outcome === "changed") return yield* removeLiveEntry(input);
          return [
            outcome === "removed" ? Option.some(candidate) : Option.none<LiveSessionEntry>(),
            releasedAt,
          ] as const;
        },
      );

      // Scope close can wedge on a misbehaving adapter finalizer (e.g. a
      // provider process that never yields its message stream).
      const closeScopeWithin = Effect.fn("ProviderSessionManager.closeScopeWithin")(function* (
        scope: Scope.Closeable,
        annotations: { readonly providerSessionId?: ProviderSessionId; readonly reason: string },
      ) {
        const closeFiber = yield* Scope.close(scope, Exit.void).pipe(
          Effect.exit,
          Effect.forkDetach({ startImmediately: true }),
        );
        const closeExit = yield* Fiber.join(closeFiber).pipe(
          Effect.timeoutOption(RELEASE_SCOPE_CLOSE_TIMEOUT_MS),
        );
        if (Option.isNone(closeExit)) {
          yield* Effect.logWarning("orchestration-v2.provider-session-scope-close-timeout", {
            ...annotations,
            timeoutMs: RELEASE_SCOPE_CLOSE_TIMEOUT_MS,
          });
          yield* Fiber.join(closeFiber).pipe(
            Effect.flatMap((exit) =>
              Exit.isFailure(exit)
                ? Effect.logWarning("orchestration-v2.provider-session-scope-close-failed", {
                    ...annotations,
                    cause: exit.cause,
                  })
                : Effect.logInfo(
                    "orchestration-v2.provider-session-scope-close-completed-late",
                    annotations,
                  ),
            ),
            Effect.forkDetach,
          );
        }
        return closeExit;
      });

      const releaseEntry = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly reason: ProviderSessionReleaseReason;
        readonly detail?: string;
        readonly detachedThreadId?: ThreadId;
        readonly cancelIdleFiber?: boolean;
        readonly onlyIfIdleFiber?: Fiber.Fiber<unknown, unknown> | null;
        readonly keepIfBusyOtherThan?: OwnBusyTurns;
        readonly keepIf?: Effect.Effect<boolean>;
        readonly retireProcess?: boolean;
        readonly gracefulSubscribers?: boolean;
        readonly eventStreamCause?: Cause.Cause<ProviderAdapter.ProviderAdapterError>;
      }) =>
        Effect.acquireUseRelease(
          removeLiveEntry(input),
          ([entry, releasedAt]) =>
            Option.match(entry, {
              onNone: () => Effect.succeed(false),
              onSome: (entry) =>
                Effect.gen(function* () {
                  // First, so a session opened while this one closes gets a new process.
                  if (input.retireProcess === true) {
                    yield* entry.runtime.retireProcess ?? Effect.void;
                  }
                  const detachedThread =
                    input.detachedThreadId === undefined
                      ? {}
                      : { detachedThreadId: input.detachedThreadId };
                  const releasedProviderThreads = yield* readReleasedProviderThreads({
                    entry,
                    reason: input.reason,
                    ...detachedThread,
                  });
                  if (input.cancelIdleFiber !== false) {
                    yield* cancelIdleFiber(entry.idleFiber);
                  }
                  const afterDrain = Effect.forEach(
                    releasedProviderThreads,
                    (thread) =>
                      writeReleasedToolCallEvents(thread, releasedAt).pipe(
                        Effect.andThen(writeReleasedSubagentEvents(thread, releasedAt)),
                      ),
                    { discard: true },
                  ).pipe(logReleaseFailure(input.providerSessionId));
                  let interrupted: ReadonlyArray<SessionSubscriber> = [];
                  if (input.gracefulSubscribers === true) {
                    yield* endSubscribers(entry, afterDrain);
                  } else if (input.reason === "server_shutdown") {
                    interrupted = yield* interruptSubscribers(entry);
                  } else {
                    yield* failSubscribers(
                      entry,
                      input.detail ?? `Provider session released: ${input.reason}.`,
                      afterDrain,
                      input.eventStreamCause,
                      input.detachedThreadId,
                    );
                  }
                  const [closeExit] = yield* Effect.all(
                    [
                      closeScopeWithin(entry.scope, {
                        providerSessionId: input.providerSessionId,
                        reason: input.reason,
                      }),
                      awaitInterruptedSubscribers(entry, interrupted),
                    ],
                    { concurrency: 2 },
                  );
                  const records = {
                    entry,
                    reason: input.reason,
                    ...(input.detail === undefined ? {} : { detail: input.detail }),
                    releasedProviderThreads,
                    releasedAt,
                    ...detachedThread,
                  };
                  const recorded = yield* Effect.exit(writeReleaseRecords(records));
                  if (Exit.isFailure(recorded)) {
                    yield* retryReleaseRecords(records);
                    return yield* Effect.failCause(recorded.cause);
                  }
                  if (Option.isSome(closeExit) && Exit.isFailure(closeExit.value)) {
                    return yield* Effect.failCause(closeExit.value.cause);
                  }
                  return true;
                }).pipe(
                  withMetrics({
                    counter: providerSessionsTotal,
                    attributes: {
                      provider: entry.runtime.driver,
                      operation: "release",
                      reason: input.reason,
                    },
                  }),
                ),
            }),
          ([entry]) =>
            Option.match(entry, {
              onNone: () => Effect.void,
              onSome: (entry) =>
                // Revoke recorded credentials after process death, except those held by live replacements.
                Ref.get(sessions).pipe(
                  Effect.flatMap((current) =>
                    Effect.forEach(
                      entry.mcpCredentialIdByThread,
                      ([threadId, mcpCredentialId]) => {
                        // Only holders of this credential may prevent its revocation; stale credentials must not leak it.
                        const heldElsewhere =
                          isMcpCredentialReserved(threadId, mcpCredentialId) ||
                          Array.from(current.values()).some(
                            (other) =>
                              other !== entry &&
                              (other.attachedThreadIds.has(threadId) ||
                                other.mcpCredentialIdByThread.get(threadId) === mcpCredentialId),
                          );
                        return heldElsewhere
                          ? Effect.void
                          : clearMcpSession(threadId, mcpCredentialId);
                      },
                      { discard: true },
                    ).pipe(
                      Effect.andThen(
                        Effect.forEach(
                          releasedThreadIds({
                            entry,
                            ...(input.detachedThreadId === undefined
                              ? {}
                              : { detachedThreadId: input.detachedThreadId }),
                          }),
                          (threadId) =>
                            Effect.gen(function* () {
                              if (
                                !hasReservedMcpCredentialForThread(threadId) &&
                                !(yield* hasLiveSessionForThread(threadId))
                              ) {
                                yield* releaseThreadSkillLease(threadId);
                              }
                            }),
                          { discard: true },
                        ),
                      ),
                    ),
                  ),
                ),
            }),
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionReleaseError({
                providerSessionId: input.providerSessionId,
                reason: input.reason,
                cause,
              }),
            ),
          ),
          // The session has left the live map, so nothing else would finish an interrupted release.
          Effect.uninterruptible,
        );

      const releaseIfStillIdle = Effect.fn("ProviderSessionManager.releaseIfStillIdle")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly idleFiber: Fiber.Fiber<unknown, unknown>;
        }): Effect.fn.Return<void | "retry"> {
          const current = yield* Ref.get(sessions);
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.busyTurns.size > 0 ||
            entry.idleFiber !== input.idleFiber
          ) {
            return;
          }
          // Capture runtime identity before yielding; replacements can reuse the session id.
          const probedRuntime = entry.runtime;
          const hasPendingRuntimeWork =
            probedRuntime.hasPendingBackgroundWork === undefined
              ? false
              : yield* probedRuntime.hasPendingBackgroundWork.pipe(
                  Effect.catchCause(() => Effect.succeed(false)),
                );
          const runtimeProcessBound =
            hasPendingRuntimeWork && probedRuntime.backgroundTasksEndWithProcess === true;
          // Closing a session stops its agent scope and descendant tracker, which would kill a
          // dev server the agent started while its thread is still active.
          const hasListeningAgentServer = runtimeProcessBound
            ? false
            : yield* hasListeningAgentServerFor(entry.attachedThreadIds);
          const holdsSkillHooks =
            probedRuntime.holdsSkillHooks !== undefined && (yield* probedRuntime.holdsSkillHooks);
          const hasPendingWork =
            hasPendingRuntimeWork ||
            hasListeningAgentServer ||
            holdsSkillHooks ||
            // Closing now would skip the archive of a child whose parent has not taken its result.
            Option.isSome(
              yield* Effect.findFirst(entry.idleThreadUnloads.values(), ({ threadId }) =>
                delegatedChildArchive(threadId).pipe(
                  Effect.map((child) => child === "awaiting_delivery"),
                ),
              ),
            ) ||
            // agy resumed in a new process tells the agent that a restart stopped its subagents.
            // Runtimes without their own idle time still close, so waiting parents free memory.
            (probedRuntime.idleTimeoutMs !== undefined &&
              Option.isSome(
                yield* Effect.findFirst(entry.attachedThreadIds, (threadId) =>
                  readDelegatedTaskWait(threadId).pipe(
                    Effect.map(({ waiting }) => waiting),
                    Effect.orElseSucceed(() => false),
                  ),
                ),
              ));
          if (hasPendingWork) {
            const now = yield* Clock.currentTimeMillis;
            const pinnedSinceMs = entry.pinnedSinceMs ?? now;
            // Closing the process would kill work that ends with it, so only cap pins it would survive.
            const processBound = runtimeProcessBound || hasListeningAgentServer || holdsSkillHooks;
            if (processBound || now - pinnedSinceMs < maxIdlePinMs) {
              const shouldContinuePin = yield* Ref.modify(sessions, (latest) => {
                const latestEntry = latest.get(key);
                if (
                  latestEntry === undefined ||
                  latestEntry.busyTurns.size > 0 ||
                  latestEntry.idleFiber !== input.idleFiber ||
                  latestEntry.runtime !== probedRuntime
                ) {
                  return [false, latest] as const;
                }
                const updated = new Map(latest);
                updated.set(key, { ...latestEntry, pinnedSinceMs });
                return [true, updated] as const;
              });
              if (!shouldContinuePin) {
                return;
              }
              yield* Effect.logInfo("orchestration-v2.driver-session.idle-release-deferred", {
                providerSessionId: input.providerSessionId,
                pinnedForMs: now - pinnedSinceMs,
                ...(hasListeningAgentServer ? { listeningAgentServer: true } : {}),
                ...(holdsSkillHooks ? { skillHooks: true } : {}),
              });
              return "retry";
            }
            yield* Effect.logWarning("orchestration-v2.driver-session.idle-release-pin-expired", {
              providerSessionId: input.providerSessionId,
              pinnedForMs: now - pinnedSinceMs,
            });
          }
          // Closing skips the threads' own idle unloads, so archive delivered children first.
          yield* Effect.forEach(
            entry.idleThreadUnloads,
            ([providerThreadId, pending]) =>
              unloadIdleThread({
                providerSessionId: input.providerSessionId,
                threadId: pending.threadId,
                providerThreadId,
                generation: pending.generation,
                archiveOnly: true,
              }),
            { discard: true },
          );
          // Adapter probes yield; guard busyTurns and idleFiber atomically when removing the entry.
          yield* releaseEntry({
            providerSessionId: input.providerSessionId,
            reason: "idle_timeout",
            cancelIdleFiber: false,
            onlyIfIdleFiber: input.idleFiber,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.idle-release-failed", {
                providerSessionId: input.providerSessionId,
                cause,
              }),
            ),
          );
        },
      );

      // An open connection dies when its network is gone, or when a tunnel (an interface without a
      // hardware address) takes over or ends. It usually lives on between two network cards.
      // A sandbox can forbid the list, and then no connection counts as dead.
      const areOnNetworkCards = (...addresses: ReadonlyArray<string | undefined>) =>
        Effect.sync(() => {
          const entries = Object.values(networkInterfaces()).flat();
          const cards = entries.filter((entry) => entry?.mac !== "00:00:00:00:00:00");
          return addresses.every((address) => cards.some((card) => card?.address === address));
        }).pipe(Effect.catchCause(() => Effect.succeed(true)));

      // After a network change an agent waits minutes for an answer on its dead connection. This runs
      // the idle release now, with its guards for background work and dev servers. The timer it
      // overtakes may be releasing already, so it is left to find its work done.
      const dropIdleConnection = Effect.fn("ProviderSessionManager.dropIdleConnection")(function* (
        entry: LiveSessionEntry,
        threadId: ThreadId,
      ) {
        const { providerSessionId } = entry.runtime;
        if (!entry.supportsMultipleProviderThreads && entry.idleFiber !== null) {
          yield* releaseIfStillIdle({ providerSessionId, idleFiber: entry.idleFiber });
        }
        for (const [providerThreadId, { threadId: owner, generation }] of entry.idleThreadUnloads) {
          if (owner !== threadId) continue;
          yield* unloadIdleThread({ providerSessionId, threadId, providerThreadId, generation });
        }
      });

      const withActivityError = <A, E, R>(
        providerSessionId: ProviderSessionId,
        effect: Effect.Effect<A, E, R>,
      ): Effect.Effect<A, ProviderSessionActivityError, R> =>
        effect.pipe(
          Effect.catchCause((cause) =>
            Effect.fail(
              new ProviderSessionActivityError({
                providerSessionId,
                cause,
              }),
            ),
          ),
        );

      // Provider activity restarts the pin budget, so background work that keeps
      // reporting progress is never cut off; only work that outlives the process
      // and went silent for maxIdlePinMs is released. Progress events can be
      // frequent, so keep this untraced.
      const scheduleIdleReleaseInternal = Effect.fnUntraced(function* (
        providerSessionId: ProviderSessionId,
        options?: { readonly providerActivity?: boolean },
      ) {
        const key = sessionKey(providerSessionId);
        const current = yield* Ref.get(sessions);
        const entry = current.get(key);
        if (entry === undefined || entry.busyTurns.size > 0) {
          return;
        }

        // A pending update can skip the timer. Register the checking fiber before it can release.
        yield* Effect.gen(function* () {
          const idleFiber = yield* Effect.fiber;
          const previous = yield* Ref.modify(sessions, (latest) => {
            const latestEntry = latest.get(key);
            if (latestEntry?.runtime !== entry.runtime || latestEntry.busyTurns.size > 0) {
              return [undefined, latest] as const;
            }
            const updated = new Map(latest);
            updated.set(key, {
              ...latestEntry,
              idleFiber,
              ...(options?.providerActivity === true ? { pinnedSinceMs: null } : {}),
            });
            return [latestEntry.idleFiber, updated] as const;
          });
          if (previous === undefined) return;
          yield* cancelIdleFiber(previous);
          yield* checkWhenIdle(
            entry.runtime,
            releaseIfStillIdle({ providerSessionId, idleFiber }),
            undefined,
            entry.requestIdleRelease,
          );
        }).pipe(Effect.forkIn(layerScope, { startImmediately: true }));
      });

      const scheduleIdleRelease = (providerSessionId: ProviderSessionId) =>
        withActivityError(providerSessionId, scheduleIdleReleaseInternal(providerSessionId));

      const touchActivity = (
        providerSessionId: ProviderSessionId,
        options?: { readonly providerActivity?: boolean },
      ) =>
        withActivityError(
          providerSessionId,
          scheduleIdleReleaseInternal(providerSessionId, options),
        );

      type AttachThreadOutcome =
        | { readonly _tag: "missing" }
        | {
            readonly _tag: "already_attached";
            readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
            readonly idle: boolean;
          }
        | {
            readonly _tag: "attached";
            readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
          };
      const attachThread = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
      }): Effect.Effect<AttachThreadOutcome, ProviderSessionActivityError> =>
        withActivityError(
          input.providerSessionId,
          Ref.modify(
            sessions,
            (current): readonly [AttachThreadOutcome, Map<string, LiveSessionEntry>] => {
              const entry = current.get(sessionKey(input.providerSessionId));
              if (entry === undefined) {
                return [{ _tag: "missing" as const }, current] as const;
              }
              if (entry.attachedThreadIds.has(input.threadId)) {
                return [
                  {
                    _tag: "already_attached" as const,
                    runtime: entry.runtime,
                    idle: isThreadIdleForMcpRefresh(entry, input.threadId),
                  },
                  current,
                ] as const;
              }
              const updated = new Map(current);
              updated.set(sessionKey(input.providerSessionId), {
                ...entry,
                attachedThreadIds: new Set([...entry.attachedThreadIds, input.threadId]),
              });
              return [{ _tag: "attached" as const, runtime: entry.runtime }, updated] as const;
            },
          ),
        );

      const removeThreadAttachment = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry === undefined ||
            entry.runtime !== input.runtime ||
            !entry.attachedThreadIds.has(input.threadId)
          ) {
            return current;
          }
          const attachedThreadIds = new Set(entry.attachedThreadIds);
          attachedThreadIds.delete(input.threadId);
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.delete(input.threadId);
          const updated = new Map(current);
          updated.set(key, {
            ...entry,
            attachedThreadIds,
            loadedProviderThreadKeyByThread,
          });
          return updated;
        });

      const isProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThreadKey: string;
      }) =>
        Ref.get(sessions).pipe(
          Effect.map(
            (current) =>
              current
                .get(sessionKey(input.providerSessionId))
                ?.loadedProviderThreadKeyByThread.get(input.threadId) === input.providerThreadKey,
          ),
        );

      const forgetProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (
            entry?.runtime !== input.runtime ||
            !entry.loadedProviderThreadKeyByThread.has(input.threadId)
          ) {
            return current;
          }
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.delete(input.threadId);
          return new Map(current).set(key, { ...entry, loadedProviderThreadKeyByThread });
        });

      const markProviderThreadLoaded = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThreadKey: string;
      }) =>
        Ref.update(sessions, (current) => {
          const key = sessionKey(input.providerSessionId);
          const entry = current.get(key);
          if (entry === undefined) {
            return current;
          }
          const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
          loadedProviderThreadKeyByThread.set(input.threadId, input.providerThreadKey);
          const updated = new Map(current);
          updated.set(key, { ...entry, loadedProviderThreadKeyByThread });
          return updated;
        });

      const ensureThreadAttached = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerInstanceId: ProviderInstanceId;
      }) =>
        Effect.suspend(() => {
          let targetRuntime: ProviderAdapter.ProviderAdapterSessionRuntime | undefined;
          let attachedTo: ProviderAdapter.ProviderAdapterSessionRuntime | undefined;
          let preparedForCleanup: PreparedMcpCredential | undefined;
          let recordedCredential = false;
          let reservationDropped = false;
          const dropReservation = () => {
            if (!reservationDropped && preparedForCleanup?.mcpCredentialId !== undefined) {
              reservationDropped = true;
              dropMcpCredentialReservation(input.threadId, preparedForCleanup.mcpCredentialId);
            }
          };
          // Lock attach through rollback so concurrent attaches cannot observe an attachment about to be undone.
          const attach = Effect.gen(function* () {
            const outcome = yield* attachThread(input).pipe(
              // Record without interruption so cleanup undoes only this call's attachment.
              Effect.tap((outcome) =>
                Effect.sync(() => {
                  if (outcome._tag === "attached") attachedTo = outcome.runtime;
                  if (outcome._tag === "attached" || outcome._tag === "already_attached") {
                    targetRuntime = outcome.runtime;
                  }
                }),
              ),
              Effect.uninterruptible,
            );
            // A released session must never touch its replacement's credentials.
            if (outcome._tag === "missing") return;
            // An active turn holds the credential this process is serving; leave it alone.
            if (outcome._tag === "already_attached" && !outcome.idle) return;
            // Re-read tools for an idle attached thread so a settings toggle reaches the next open.
            const prepared = yield* prepareMcpSession(input.threadId, input.providerInstanceId, {
              shouldPrepare: Ref.get(sessions).pipe(
                Effect.map((current) => {
                  const entry = current.get(sessionKey(input.providerSessionId));
                  if (
                    entry === undefined ||
                    entry.runtime !== outcome.runtime ||
                    !entry.attachedThreadIds.has(input.threadId)
                  ) {
                    return false;
                  }
                  if (outcome._tag === "already_attached") {
                    return isThreadIdleForMcpRefresh(entry, input.threadId);
                  }
                  return true;
                }),
              ),
            });
            preparedForCleanup = prepared;
            if (prepared.mcpCredentialId !== undefined) {
              const mcpCredentialId = prepared.mcpCredentialId;
              const recorded = yield* Ref.modify(sessions, (current) => {
                const key = sessionKey(input.providerSessionId);
                const entry = current.get(key);
                if (
                  entry === undefined ||
                  entry.runtime !== outcome.runtime ||
                  !entry.attachedThreadIds.has(input.threadId)
                ) {
                  return [false, current] as const;
                }
                const mcpCredentialIdByThread = new Map(entry.mcpCredentialIdByThread);
                mcpCredentialIdByThread.set(input.threadId, mcpCredentialId);
                const updated = new Map(current);
                updated.set(key, { ...entry, mcpCredentialIdByThread });
                return [true, updated] as const;
              });
              if (recorded) recordedCredential = true;
              // Detached or replaced while preparing: its detach found no credential to end, so
              // release this attempt's credential unless a live session still holds it.
              if (!recorded) {
                yield* Effect.sync(dropReservation);
                const current = yield* Ref.get(sessions);
                const heldElsewhere =
                  isMcpCredentialReserved(input.threadId, mcpCredentialId) ||
                  Array.from(current.values()).some(
                    (other) =>
                      other.runtime !== outcome.runtime &&
                      (other.attachedThreadIds.has(input.threadId) ||
                        other.mcpCredentialIdByThread.get(input.threadId) === mcpCredentialId),
                  );
                if (!heldElsewhere) {
                  yield* clearMcpSession(input.threadId, mcpCredentialId);
                }
              }
            }
            if (outcome._tag === "attached") {
              const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
              if (
                entry !== undefined &&
                entry.runtime === outcome.runtime &&
                entry.attachedThreadIds.has(input.threadId)
              ) {
                yield* withActivityError(
                  input.providerSessionId,
                  writeProviderSessionEvents({
                    runtime: entry.runtime,
                    threadIds: [input.threadId],
                    type: "provider-session.attached",
                    payload: entry.runtime.providerSession,
                  }),
                );
              }
            }
          }).pipe(
            Effect.onError(() =>
              Effect.gen(function* () {
                if (attachedTo !== undefined) {
                  yield* removeThreadAttachment({ ...input, runtime: attachedTo });
                }
                yield* Effect.sync(dropReservation);
                if (
                  preparedForCleanup === undefined ||
                  preparedForCleanup.mcpCredentialId === undefined
                ) {
                  return;
                }
                const { issued, mcpCredentialId } = preparedForCleanup;
                const current = yield* Ref.get(sessions);
                const heldElsewhere =
                  isMcpCredentialReserved(input.threadId, mcpCredentialId) ||
                  Array.from(current.values()).some(
                    (other) =>
                      other.runtime !== targetRuntime &&
                      (other.attachedThreadIds.has(input.threadId) ||
                        other.mcpCredentialIdByThread.get(input.threadId) === mcpCredentialId),
                  );
                if (heldElsewhere) return;
                const entry = current.get(sessionKey(input.providerSessionId));
                const sessionGone = entry === undefined || entry.runtime !== targetRuntime;
                const stillAttached = !sessionGone && entry.attachedThreadIds.has(input.threadId);
                if (
                  attachedTo === undefined &&
                  stillAttached &&
                  (recordedCredential ||
                    entry.mcpCredentialIdByThread.get(input.threadId) === mcpCredentialId)
                ) {
                  return;
                }
                if (issued || sessionGone || (attachedTo === undefined && !stillAttached)) {
                  yield* clearMcpSession(input.threadId, mcpCredentialId);
                  return;
                }
                // A reused credential stays for the processes holding it, but the
                // gateway route this attempt restored ends: the provider kept running
                // could otherwise reach upstream servers for a thread it no longer has.
                if (attachedTo !== undefined && Option.isSome(mcpGateway)) {
                  yield* mcpGateway.value.revokeCredential(mcpCredentialId);
                }
                if (
                  !hasReservedMcpCredentialForThread(input.threadId) &&
                  !(yield* hasLiveSessionForThread(input.threadId))
                ) {
                  yield* releaseThreadSkillLease(input.threadId);
                }
              }),
            ),
          );
          return threadAttachment
            .withLock(threadAttachmentKey(input), attach)
            .pipe(Effect.ensuring(Effect.sync(dropReservation)));
        });

      // Marks only the entry this runtime belongs to: a released or replaced session must not
      // gain a busy turn that never ends. Succeeds with whether the turn was marked.
      const markBusy = (
        providerSessionId: ProviderSessionId,
        turnKey: string,
        runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
        threadId?: ThreadId,
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            const marked = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || entry.runtime !== runtime) {
                return [undefined, current] as const;
              }
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns: new Map(entry.busyTurns).set(turnKey, threadId),
                idleFiber: null,
                pinnedSinceMs: null,
              });
              return [{ idleFiber: entry.idleFiber }, updated] as const;
            });
            if (marked === undefined) return false;
            yield* cancelIdleFiber(marked.idleFiber);
            return true;
          }),
        );

      const markIdle = (
        providerSessionId: ProviderSessionId,
        providerThreadId: ProviderThreadId,
        runOrdinal: number,
      ) =>
        withActivityError(
          providerSessionId,
          Effect.gen(function* () {
            const key = sessionKey(providerSessionId);
            yield* Ref.update(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined) {
                return current;
              }
              const busyTurns = new Map(entry.busyTurns);
              busyTurns.delete(busyTurnKey(providerThreadId, runOrdinal));
              const updated = new Map(current);
              updated.set(key, {
                ...entry,
                busyTurns,
              });
              return updated;
            });
            yield* scheduleIdleReleaseInternal(providerSessionId);
            yield* scheduleThreadUnload(providerSessionId, providerThreadId);
          }),
        );

      const hasBusyTurn = (entry: LiveSessionEntry, providerThreadId: ProviderThreadId) => {
        const prefix = busyTurnPrefix(providerThreadId);
        for (const turnKey of entry.busyTurns.keys()) {
          if (turnKey.startsWith(prefix)) return true;
        }
        return false;
      };

      const updateIdleThreadUnload = (
        providerSessionId: ProviderSessionId,
        providerThreadId: ProviderThreadId,
        update: (current: IdleThreadUnload | undefined) => IdleThreadUnload | undefined,
      ) =>
        Ref.modify(sessions, (current) => {
          const key = sessionKey(providerSessionId);
          const entry = current.get(key);
          if (entry === undefined) return [undefined, current] as const;
          const previous = entry.idleThreadUnloads.get(providerThreadId);
          const next = update(previous);
          const idleThreadUnloads = new Map(entry.idleThreadUnloads);
          if (next === undefined) idleThreadUnloads.delete(providerThreadId);
          else idleThreadUnloads.set(providerThreadId, next);
          const updated = new Map(current);
          updated.set(key, { ...entry, idleThreadUnloads });
          return [previous, updated] as const;
        });

      // Never repeats, so a timer of an earlier load cannot unload a later one.
      let unloadGeneration = 0;

      /**
       * Called before the thread is resumed or given a turn, so an unload
       * cannot land between a resume that found the thread loaded and the turn
       * that relies on it.
       */
      const holdThreadLoaded = Effect.fn("ProviderSessionManager.holdThreadLoaded", {
        attributes: routineSpan,
      })(function* (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly providerThread: OrchestrationV2ProviderThread;
      }) {
        const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
        if (
          entry === undefined ||
          !entry.supportsMultipleProviderThreads ||
          entry.exposedRuntime.unloadThread === undefined ||
          input.providerThread.nativeThreadRef === null
        ) {
          return;
        }
        const previous = yield* updateIdleThreadUnload(
          input.providerSessionId,
          input.providerThread.id,
          () => ({
            threadId: input.threadId,
            providerThread: input.providerThread,
            generation: ++unloadGeneration,
            fiber: null,
          }),
        );
        yield* cancelIdleFiber(previous?.fiber ?? null);
      });

      const scheduleThreadUnload = Effect.fn("ProviderSessionManager.scheduleThreadUnload")(
        function* (providerSessionId: ProviderSessionId, providerThreadId: ProviderThreadId) {
          const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
          if (entry === undefined || hasBusyTurn(entry, providerThreadId)) return;
          const pending = entry.idleThreadUnloads.get(providerThreadId);
          if (pending === undefined) return;
          const generation = ++unloadGeneration;
          const fiber = yield* checkWhenIdle(
            entry.runtime,
            unloadIdleThread({
              providerSessionId,
              threadId: pending.threadId,
              providerThreadId,
              generation,
            }),
            providerThreadId,
          ).pipe(Effect.forkIn(entry.scope));
          const previous = yield* updateIdleThreadUnload(
            providerSessionId,
            providerThreadId,
            (current) =>
              current?.generation === pending.generation
                ? { ...current, generation, fiber }
                : current,
          );
          yield* cancelIdleFiber(
            previous?.generation === pending.generation ? previous.fiber : fiber,
          );
        },
      );

      // Provider clients list a delegated child as an ordinary conversation, so a
      // terminal one is archived once its delivery is settled or disposed.
      const delegatedChildArchive = Effect.fn("ProviderSessionManager.delegatedChildArchive")(
        function* (threadId: ThreadId) {
          const { thread, runs } = yield* projectionStore.getThreadRecords(threadId, ["runs"], {
            runStatuses: [],
            includeLatestRun: true,
          });
          // The task record of a child from a linked environment is there, and its result is read
          // from the projection here, so only its own work decides.
          if (thread.delegatedFrom != null) {
            const status = runs.at(-1)?.status;
            return status === undefined ||
              (status !== "queued" && !WORKING_RUN_STATUSES.includes(status))
              ? "ready"
              : undefined;
          }
          // Follow-up tasks name their run; the initial task is the node the child forked from.
          const taskId =
            runs.at(-1)?.delegatedTaskId ??
            (thread.forkedFrom?.type === "node" ? thread.forkedFrom.nodeId : undefined);
          const parentThreadId = thread.lineage.parentThreadId;
          if (parentThreadId === null || taskId === undefined) return undefined;
          const task = (yield* projectionStore.getThreadRecords(parentThreadId, ["subagents"], {
            subagentIds: [taskId],
          })).subagents[0];
          if (
            task?.origin !== "app_owned" ||
            task.childThreadId !== threadId ||
            (task.status !== "completed" &&
              task.status !== "failed" &&
              task.status !== "cancelled" &&
              task.status !== "interrupted")
          ) {
            return undefined;
          }
          const delivery = task.completionDelivery?.state;
          if (delivery === "pending" || delivery === "claimed") return "awaiting_delivery";
          return delivery === "delivered" || delivery === "acknowledged" || delivery === "disposed"
            ? "ready"
            : undefined;
        },
        (effect) => effect.pipe(Effect.orElseSucceed(() => undefined)),
      );

      // The projection includes native children owned by other app threads;
      // lock each owner so an attached child stays loaded and later attaches wait.
      const unloadUnattachedProviderThreads = Effect.fn(
        "ProviderSessionManager.unloadUnattachedProviderThreads",
      )(function* (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly threadId: ThreadId;
        readonly runtime: ProviderAdapter.ProviderAdapterSessionRuntime;
        readonly unloadThread: ProviderAdapter.ProviderAdapterSessionRuntime["unloadThread"];
        readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
        /** Unloading kills background terminals, so a handoff keeps a busy child loaded. */
        readonly keepWithPendingWork: boolean;
      }) {
        const unloadThread = input.unloadThread;
        if (unloadThread === undefined) return;
        const key = sessionKey(input.providerSessionId);
        for (const providerThread of input.providerThreads) {
          if (providerThread.nativeThreadRef === null) continue;
          const ownerThreadId = providerThread.appThreadId ?? input.threadId;
          yield* threadAttachment.withLock(
            threadAttachmentKey({
              providerSessionId: input.providerSessionId,
              threadId: ownerThreadId,
            }),
            Effect.gen(function* () {
              const entry = (yield* Ref.get(sessions)).get(key);
              if (entry?.runtime !== input.runtime || entry.attachedThreadIds.has(ownerThreadId)) {
                return;
              }
              if (
                input.keepWithPendingWork &&
                (providerThread.ownerNodeId !== null || ownerThreadId !== input.threadId) &&
                entry.runtime.hasPendingBackgroundWorkForThread !== undefined &&
                (yield* entry.runtime
                  .hasPendingBackgroundWorkForThread(providerThread)
                  .pipe(Effect.orElseSucceed(() => true)))
              ) {
                return;
              }
              // An archived native thread is already unloaded; checking its delivery would only
              // repeat projection reads on every parent detach.
              if (entry.runtime.isThreadArchived?.(providerThread) === true) return;
              // An unattached child has no idle unload of its own, so archive a delivered one here.
              const archive = (yield* delegatedChildArchive(ownerThreadId)) === "ready";
              const unload = (archiveThread: boolean) =>
                unloadThread({ providerThread, archive: archiveThread }).pipe(
                  Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
                );
              yield* unload(archive).pipe(
                Effect.catch((cause) =>
                  archive
                    ? Effect.logWarning("orchestration-v2.driver-session.detach-archive-failed", {
                        providerSessionId: input.providerSessionId,
                        threadId: ownerThreadId,
                        providerThreadId: providerThread.id,
                        cause,
                      }).pipe(Effect.andThen(unload(false)))
                    : Effect.fail(cause),
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.driver-session.detach-unload-failed", {
                    providerSessionId: input.providerSessionId,
                    threadId: ownerThreadId,
                    providerThreadId: providerThread.id,
                    cause,
                  }),
                ),
              );
            }),
          );
        }
      });

      const unloadIdleThread = Effect.fn("ProviderSessionManager.unloadIdleThread")(
        function* (input: {
          readonly providerSessionId: ProviderSessionId;
          readonly threadId: ThreadId;
          readonly providerThreadId: ProviderThreadId;
          readonly generation: number;
          /** Session release unloads only the threads it would archive, and never waits. */
          readonly archiveOnly?: boolean;
        }): Effect.fn.Return<void | "retry"> {
          const outcome = yield* threadAttachment.withLock(
            threadAttachmentKey(input),
            Effect.gen(function* () {
              const key = sessionKey(input.providerSessionId);
              const entry = (yield* Ref.get(sessions)).get(key);
              const pending = entry?.idleThreadUnloads.get(input.providerThreadId);
              const unloadThread = entry?.exposedRuntime.unloadThread;
              if (
                entry === undefined ||
                pending === undefined ||
                pending.generation !== input.generation ||
                unloadThread === undefined ||
                !entry.attachedThreadIds.has(input.threadId) ||
                hasBusyTurn(entry, pending.providerThread.id)
              ) {
                return "skipped" as const;
              }
              // Unloading kills background terminals; keep threads with pending work or a dev server loaded.
              const hasPendingWork =
                entry.runtime.hasPendingBackgroundWorkForThread === undefined
                  ? false
                  : yield* entry.runtime
                      .hasPendingBackgroundWorkForThread(pending.providerThread)
                      .pipe(Effect.catchCause(() => Effect.succeed(false)));
              if (
                hasPendingWork ||
                (input.archiveOnly !== true &&
                  (yield* hasListeningAgentServerFor(new Set([input.threadId]))))
              ) {
                return "retry" as const;
              }
              const child = yield* delegatedChildArchive(input.threadId);
              // Unloading now would miss the archive once the parent takes the result.
              if (child === "awaiting_delivery") {
                return "retry" as const;
              }
              const archive = child === "ready";
              if (input.archiveOnly === true && !archive) return "skipped" as const;
              // null when skipped, otherwise whether this native thread is the app thread's loaded one.
              const unloadsLoadedThread = yield* Ref.modify(
                sessions,
                (current): readonly [boolean | null, Map<string, LiveSessionEntry>] => {
                  const latest = current.get(key);
                  if (
                    latest?.runtime !== entry.runtime ||
                    latest.idleThreadUnloads.get(input.providerThreadId)?.generation !==
                      input.generation
                  ) {
                    return [null, current];
                  }
                  const idleThreadUnloads = new Map(latest.idleThreadUnloads);
                  idleThreadUnloads.delete(input.providerThreadId);
                  // A native thread a fresh session replaced is not what the app thread has loaded.
                  const isCurrent = isLoadKeyFor(
                    latest.loadedProviderThreadKeyByThread.get(input.threadId),
                    pending.providerThread,
                  );
                  const loadedProviderThreadKeyByThread = new Map(
                    latest.loadedProviderThreadKeyByThread,
                  );
                  if (isCurrent) loadedProviderThreadKeyByThread.delete(input.threadId);
                  const updated = new Map(current);
                  updated.set(key, {
                    ...latest,
                    loadedProviderThreadKeyByThread,
                    idleThreadUnloads,
                  });
                  return [isCurrent, updated];
                },
              );
              if (unloadsLoadedThread === null) return "skipped" as const;
              const unload = (archiveThread: boolean) =>
                unloadThread({
                  providerThread: pending.providerThread,
                  archive: archiveThread,
                }).pipe(Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS));
              yield* unload(archive).pipe(
                // A failed or timed-out archive may have left the thread loaded.
                Effect.catch((cause) =>
                  archive
                    ? Effect.logWarning("orchestration-v2.driver-session.idle-archive-failed", {
                        providerSessionId: input.providerSessionId,
                        threadId: input.threadId,
                        providerThreadId: pending.providerThread.id,
                        cause,
                      }).pipe(Effect.andThen(unload(false)))
                    : Effect.fail(cause),
                ),
                Effect.andThen(() =>
                  Ref.modify(sessions, (current) => {
                    const latest = current.get(key);
                    if (latest?.runtime !== entry.runtime || !unloadsLoadedThread) {
                      return [false, current] as const;
                    }
                    // Session updates go to every attached thread, so a shared process that kept
                    // its finished threads attached wrote each update once per thread ever run.
                    const detach =
                      latest.supportsMultipleProviderThreads &&
                      !latest.loadedProviderThreadKeyByThread.has(input.threadId) &&
                      ![...latest.idleThreadUnloads.values()].some(
                        (other) => other.threadId === input.threadId,
                      );
                    const attachedThreadIds = new Set(latest.attachedThreadIds);
                    if (detach) attachedThreadIds.delete(input.threadId);
                    if (detach) latest.internetAddressByThread.delete(input.threadId);
                    return [
                      detach,
                      new Map(current).set(key, {
                        ...latest,
                        attachedThreadIds,
                      }),
                    ] as const;
                  }),
                ),
                Effect.flatMap((detached) =>
                  detached
                    ? Effect.gen(function* () {
                        if (
                          !hasReservedMcpCredentialForThread(input.threadId) &&
                          !(yield* hasLiveSessionForThread(input.threadId))
                        ) {
                          yield* releaseThreadSkillLease(input.threadId);
                        }
                        yield* writeIdleDetachEvent({
                          runtime: entry.runtime,
                          threadId: input.threadId,
                        });
                      })
                    : Effect.void,
                ),
                Effect.catchCause((cause) =>
                  Effect.logWarning("orchestration-v2.driver-session.idle-unload-failed", {
                    providerSessionId: input.providerSessionId,
                    threadId: input.threadId,
                    providerThreadId: pending.providerThread.id,
                    cause,
                  }),
                ),
              );
              return "unloaded" as const;
            }),
          );
          // Native subagent threads hold their own MCP servers until unloaded; outside the
          // lock because each child's owner lock is taken in turn.
          if (outcome === "unloaded" && input.archiveOnly !== true) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
            const projection = yield* Effect.option(
              projectionStore.getThreadRecords(input.threadId, ["providerThreads"], {
                providerThreadSessionId: input.providerSessionId,
              }),
            );
            if (entry?.supportsMultipleProviderThreads === true && Option.isSome(projection)) {
              yield* unloadUnattachedProviderThreads({
                providerSessionId: input.providerSessionId,
                threadId: input.threadId,
                runtime: entry.runtime,
                unloadThread: entry.exposedRuntime.unloadThread,
                providerThreads: projection.value.providerThreads.filter(
                  (providerThread) =>
                    (providerThread.appThreadId ?? input.threadId) !== input.threadId,
                ),
                keepWithPendingWork: true,
              });
            }
          }
          if (outcome === "retry") return "retry";
        },
      );

      const observeActivity = (
        providerSessionId: ProviderSessionId,
        activity: Effect.Effect<void, ProviderSessionActivityError>,
      ) =>
        activity.pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
              providerSessionId,
              cause,
            }),
          ),
        );

      const makeEventSubscription = Effect.fn("ProviderSessionManager.makeEventSubscription")(
        function* (
          subscribers: LiveSessionEntry["eventSubscribers"],
          accept?: SessionSubscriber["accept"],
        ): Effect.fn.Return<ProviderAdapter.ProviderAdapterEventSubscription> {
          const queue = yield* Queue.unbounded<ProviderSessionEventSignal, Cause.Done>();
          const subscriberId = yield* Ref.getAndUpdate(nextSubscriberId, (value) => value + 1);
          const subscriber: SessionSubscriber = {
            queue,
            accept,
            closed: yield* Deferred.make<void>(),
            consuming: false,
          };
          yield* Ref.update(subscribers, (current) => {
            const updated = new Map(current);
            updated.set(subscriberId, subscriber);
            return updated;
          });
          const unsubscribe = Ref.modify(subscribers, (current) => {
            if (!current.has(subscriberId)) {
              return [false, current] as const;
            }
            const updated = new Map(current);
            updated.delete(subscriberId);
            return [true, updated] as const;
          }).pipe(
            Effect.flatMap((removed) =>
              removed
                ? Queue.clear(queue).pipe(Effect.andThen(Queue.end(queue)), Effect.asVoid)
                : Effect.void,
            ),
            // Detached so the consumer's run failure is not ordered behind release cleanup.
            Effect.andThen(
              Effect.suspend(() => {
                const cleanup = subscriberReleaseCleanup.get(queue);
                subscriberReleaseCleanup.delete(queue);
                return cleanup === undefined ? Effect.void : FiberSet.run(releaseCleanups, cleanup);
              }),
            ),
          );
          const events = Stream.fromQueue(queue).pipe(
            Stream.onStart(
              Effect.sync(() => {
                subscriber.consuming = true;
              }),
            ),
            Stream.mapEffect((signal) =>
              signal.type === "event"
                ? Effect.succeed(signal.event)
                : Effect.failCause(signal.cause),
            ),
            Stream.ensuring(unsubscribe),
          );
          // The stream ends before its last events are stored, so only the consumer's own close counts.
          const close = unsubscribe.pipe(
            Effect.andThen(Deferred.succeed(subscriber.closed, undefined)),
            Effect.asVoid,
          );
          return { events, close } satisfies ProviderAdapter.ProviderAdapterEventSubscription;
        },
      );

      const decorateRuntime = (
        runtime: ProviderAdapter.ProviderAdapterSessionRuntime,
        eventSubscribers: LiveSessionEntry["eventSubscribers"],
      ): ProviderAdapter.ProviderAdapterSessionRuntime => {
        const providerSessionId = runtime.providerSessionId;
        const subscribeEvents = (accept?: SessionSubscriber["accept"]) =>
          makeEventSubscription(eventSubscribers, accept);
        const turnMetrics = (operation: string, model?: string) =>
          withMetrics({
            counter: providerTurnsTotal,
            ...(operation === "send" ? { timer: providerTurnDuration } : {}),
            attributes: {
              provider: runtime.driver,
              operation,
              modelFamily: normalizeModelMetricLabel(model),
            },
          });
        // A start, continuation or compaction keeps the session busy until its turn.terminal.
        const busyTurn = <E>(
          input: Pick<
            ProviderAdapter.ProviderAdapterTurnInput,
            "threadId" | "providerThread" | "runOrdinal" | "runId"
          >,
          run: () => Effect.Effect<void, E>,
        ) =>
          observeActivity(
            providerSessionId,
            ensureThreadAttached({
              providerSessionId,
              threadId: input.threadId,
              providerInstanceId: runtime.instanceId,
            }),
          ).pipe(
            // Failed or stopped starts may omit turn.terminal; clear their turns so sessions can idle.
            Effect.andThen(
              holdThreadLoaded({
                providerSessionId,
                threadId: input.threadId,
                providerThread: input.providerThread,
              }),
            ),
            Effect.andThen(
              Effect.acquireUseRelease(
                markBusy(
                  providerSessionId,
                  busyTurnKey(input.providerThread.id, input.runOrdinal),
                  runtime,
                  input.threadId,
                ).pipe(
                  Effect.catchCause((cause) =>
                    Effect.logWarning("orchestration-v2.driver-session.activity-failed", {
                      providerSessionId,
                      cause,
                    }).pipe(Effect.as(true)),
                  ),
                  // A release between attach and markBusy leaves nothing to mark: fail the
                  // start instead of running it on a runtime being torn down.
                  Effect.flatMap((marked) =>
                    marked
                      ? Effect.void
                      : Effect.fail(
                          new ProviderAdapter.ProviderAdapterTurnStartError({
                            driver: runtime.driver,
                            threadId: input.threadId,
                            providerThreadId: input.providerThread.id,
                            runId: input.runId,
                            cause: "The provider session was released while the turn started.",
                          }),
                        ),
                  ),
                ),
                run,
                (_, exit) =>
                  Exit.isFailure(exit)
                    ? observeActivity(
                        providerSessionId,
                        markIdle(providerSessionId, input.providerThread.id, input.runOrdinal),
                      ).pipe(
                        // A failed start can leave its native thread gone (Claude rejecting a
                        // resume), so the next start must ask the adapter to resume it again.
                        Effect.andThen(
                          forgetProviderThreadLoaded({
                            providerSessionId,
                            threadId: input.threadId,
                            runtime,
                          }),
                        ),
                      )
                    : Effect.void,
              ),
            ),
          );
        return {
          ...runtime,
          // Pi replaces its session snapshot as metadata changes.
          get providerSession() {
            return runtime.providerSession;
          },
          subscribeEvents,
          events: Stream.unwrap(
            subscribeEvents().pipe(
              Effect.map(({ events, close }) => events.pipe(Stream.ensuring(close))),
            ),
          ),
          ensureThread: (input) =>
            observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId: input.threadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(runtime.ensureThread(input)),
              Effect.tap((providerThread) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId: input.threadId,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    modelSelection: input.modelSelection,
                    runtimePolicy: input.runtimePolicy,
                  }),
                }),
              ),
            ),
          resumeThread: (input) => {
            const threadId = input.threadId ?? input.providerThread.appThreadId;
            if (threadId === null || threadId === undefined) {
              return runtime.resumeThread(input);
            }
            const providerThreadKey = providerThreadLoadKey({
              runtime,
              providerThread: input.providerThread,
              ...(input.modelSelection === undefined
                ? {}
                : { modelSelection: input.modelSelection }),
              ...(input.runtimePolicy === undefined ? {} : { runtimePolicy: input.runtimePolicy }),
            });
            return observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(
                holdThreadLoaded({
                  providerSessionId,
                  threadId,
                  providerThread: input.providerThread,
                }),
              ),
              Effect.andThen(
                isProviderThreadLoaded({ providerSessionId, threadId, providerThreadKey }),
              ),
              Effect.flatMap((loaded) =>
                loaded
                  ? Effect.succeed(input.providerThread)
                  : Effect.gen(function* () {
                      const loadedAt = yield* DateTime.now;
                      const resumed = yield* runtime.resumeThread(input);
                      const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
                      if (entry?.runtime === runtime) {
                        yield* settleLeftoverSubagents(runtime, threadId, resumed, loadedAt).pipe(
                          Effect.ignore({ log: true }),
                          Effect.forkIn(entry.scope),
                        );
                      }
                      return resumed;
                    }),
              ),
              Effect.tap((providerThread) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                }),
              ),
            );
          },
          forkThread: (input) =>
            observeActivity(
              providerSessionId,
              ensureThreadAttached({
                providerSessionId,
                threadId: input.targetThreadId,
                providerInstanceId: runtime.instanceId,
              }),
            ).pipe(
              Effect.andThen(runtime.forkThread(input)),
              Effect.tap((providerThread) =>
                markProviderThreadLoaded({
                  providerSessionId,
                  threadId: input.targetThreadId,
                  providerThreadKey: providerThreadLoadKey({
                    runtime,
                    providerThread,
                    ...(input.modelSelection === undefined
                      ? {}
                      : { modelSelection: input.modelSelection }),
                    ...(input.runtimePolicy === undefined
                      ? {}
                      : { runtimePolicy: input.runtimePolicy }),
                  }),
                }),
              ),
            ),
          startTurn: (input) =>
            busyTurn(input, () =>
              prepareTextCache(input.message.attachments).pipe(
                Effect.andThen(runtime.startTurn(input)),
                turnMetrics("send", input.modelSelection.model),
              ),
            ),
          ...(runtime.resumeTurn === undefined
            ? {}
            : {
                resumeTurn: (input: ProviderAdapter.ProviderAdapterResumeTurnInput) =>
                  busyTurn(input, () =>
                    runtime.resumeTurn!(input).pipe(
                      turnMetrics("resume", input.modelSelection.model),
                    ),
                  ),
              }),
          ...(runtime.compactThread === undefined
            ? {}
            : {
                compactThread: (input: ProviderAdapter.ProviderAdapterTurnInput) =>
                  busyTurn(input, () =>
                    runtime.compactThread!(input).pipe(
                      turnMetrics("compact", input.modelSelection.model),
                    ),
                  ),
              }),
          steerTurn: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(prepareTextCache(input.message.attachments)),
              Effect.andThen(runtime.steerTurn(input).pipe(turnMetrics("steer"))),
            ),
          // A provider starved of memory can stop answering, so no caller may wait on it unbounded.
          interruptTurn: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(
                runtime.interruptTurn(input).pipe(
                  Effect.timeoutOrElse({
                    duration: PROVIDER_INTERRUPT_TIMEOUT_MS,
                    orElse: () =>
                      Effect.fail(
                        new ProviderAdapter.ProviderAdapterInterruptTimeoutError({
                          driver: runtime.driver,
                          providerThreadId: input.providerThread.id,
                          providerTurnId: input.providerTurnId,
                          timeoutMs: PROVIDER_INTERRUPT_TIMEOUT_MS,
                        }),
                      ),
                  }),
                  turnMetrics("interrupt"),
                ),
              ),
            ),
          respondToRuntimeRequest: (input) =>
            observeActivity(providerSessionId, touchActivity(providerSessionId)).pipe(
              Effect.andThen(
                runtime
                  .respondToRuntimeRequest(input)
                  .pipe(turnMetrics("runtime-request-response")),
              ),
            ),
        };
      };

      const persistProviderSessionUpdate = Effect.fn(
        "ProviderSessionManager.persistProviderSessionUpdate",
      )(
        function* (
          entry: LiveSessionEntry,
          event: Extract<
            ProviderAdapter.ProviderAdapterEvent,
            { readonly type: "provider_session.updated" }
          >,
        ) {
          const current = (yield* Ref.get(sessions)).get(
            sessionKey(entry.runtime.providerSessionId),
          );
          if (current?.runtime !== entry.runtime) {
            return;
          }
          yield* writeProviderSessionEvents({
            runtime: entry.runtime,
            threadIds: current.attachedThreadIds,
            type: "provider-session.updated",
            payload: event.providerSession,
          });
        },
        (effect, entry, _event) =>
          effect.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("orchestration-v2.driver-session.status-persist-failed", {
                providerSessionId: entry.runtime.providerSessionId,
                cause,
              }),
            ),
          ),
      );

      const makeRetryStallWatch = (entry: LiveSessionEntry) => {
        const runningRetries = new Map<ProviderTurnId, ProviderRetryItem>();
        const stalledRetries = new Map<ProviderTurnId, ProviderRetryItem>();
        const stallTimers = new Map<ProviderTurnId, Fiber.Fiber<void>>();
        // Claude and Pi keep the retry row running while a recovered reply streams, so any
        // event on the retry's thread counts as the provider being alive.
        const activeSinceCheck = new Set<ProviderTurnId>();
        const noteThreadActivity = (event: ProviderAdapter.ProviderAdapterEvent) => {
          if (runningRetries.size === 0) return;
          const threadId =
            event.type === "turn_item.updated"
              ? event.turnItem.threadId
              : event.type === "message.updated"
                ? event.message.threadId
                : event.type === "node.updated"
                  ? event.node.threadId
                  : event.type === "plan.updated"
                    ? event.plan.threadId
                    : undefined;
          if (threadId === undefined) return;
          for (const item of runningRetries.values()) {
            if (item.threadId === threadId) activeSinceCheck.add(item.providerTurnId);
          }
        };
        // Stops the stalled turn; its interrupted terminal is then reported as the retry's failure.
        const stopStalledRetry = Effect.fn("ProviderSessionManager.stopStalledRetry")(
          function* (item: ProviderRetryItem) {
            if (runningRetries.get(item.providerTurnId) !== item) return;
            // The terminal this stop causes must not interrupt the stop itself.
            stallTimers.delete(item.providerTurnId);
            const current = (yield* Ref.get(sessions)).get(
              sessionKey(entry.runtime.providerSessionId),
            );
            if (current?.runtime !== entry.runtime) return;
            const { providerThread } = yield* projectionStore.getProviderControlContext(
              item.threadId,
              { providerThreadId: item.providerThreadId, providerTurnId: item.providerTurnId },
            );
            if (providerThread === undefined || runningRetries.get(item.providerTurnId) !== item)
              return;
            stalledRetries.set(item.providerTurnId, item);
            yield* entry.exposedRuntime
              .interruptTurn({ providerThread, providerTurnId: item.providerTurnId })
              .pipe(
                // A slow stop can still end the turn later, so that terminal keeps the retry failure.
                Effect.catchTags({
                  ProviderAdapterInterruptTimeoutError: (cause) =>
                    Effect.logWarning("orchestration-v2.provider-retry-stall-stop-timed-out", {
                      providerSessionId: entry.runtime.providerSessionId,
                      cause,
                    }),
                }),
              );
          },
          (effect, item) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.sync(() => stalledRetries.delete(item.providerTurnId)).pipe(
                  Effect.andThen(
                    Effect.logWarning("orchestration-v2.provider-retry-stall-stop-failed", {
                      providerSessionId: entry.runtime.providerSessionId,
                      cause,
                    }),
                  ),
                ),
              ),
            ),
        );
        const stopStallTimer = (providerTurnId: ProviderTurnId) => {
          const fiber = stallTimers.get(providerTurnId);
          stallTimers.delete(providerTurnId);
          activeSinceCheck.delete(providerTurnId);
          return fiber === undefined ? Effect.void : Fiber.interrupt(fiber);
        };
        const trackProviderRetry = (
          event: ProviderAdapter.ProviderAdapterEvent,
        ): {
          readonly event: ProviderAdapter.ProviderAdapterEvent;
          readonly armed?: ProviderRetryItem;
          readonly settled?: ProviderTurnId;
        } => {
          noteThreadActivity(event);
          if (event.type === "turn_item.updated") {
            const item = event.turnItem;
            if (
              item.type !== "error" ||
              item.retry === undefined ||
              item.providerTurnId === null ||
              item.providerThreadId === null
            )
              return { event };
            const retryItem = {
              ...item,
              providerTurnId: item.providerTurnId,
              providerThreadId: item.providerThreadId,
              retry: item.retry,
            };
            if (item.status === "running") {
              runningRetries.set(retryItem.providerTurnId, retryItem);
              return { event, armed: retryItem };
            }
            // A stall marker is set only once the stop is sent, so only the terminal clears it.
            runningRetries.delete(retryItem.providerTurnId);
            return { event, settled: retryItem.providerTurnId };
          }
          if (event.type === "provider_turn.updated") {
            if (event.providerTurn.status === "running") return { event };
            runningRetries.delete(event.providerTurn.id);
            const settled = event.providerTurn.id;
            return stalledRetries.has(settled) &&
              (event.providerTurn.status === "interrupted" ||
                event.providerTurn.status === "cancelled")
              ? {
                  event: { ...event, providerTurn: { ...event.providerTurn, status: "failed" } },
                  settled,
                }
              : { event, settled };
          }
          if (event.type !== "turn.terminal") return { event };
          runningRetries.delete(event.providerTurnId);
          const stalled = stalledRetries.get(event.providerTurnId);
          stalledRetries.delete(event.providerTurnId);
          const settled = event.providerTurnId;
          if (
            stalled === undefined ||
            (event.status !== "interrupted" && event.status !== "cancelled")
          )
            return { event, settled };
          return {
            settled,
            event: {
              type: "turn.terminal",
              driver: event.driver,
              providerThreadId: event.providerThreadId,
              providerTurnId: event.providerTurnId,
              runOrdinal: event.runOrdinal,
              failureItemOrdinal: stalled.ordinal,
              failureItemId: stalled.id,
              status: "failed",
              failure: { ...stalled.failure, retryable: false },
              retry: stalled.retry,
              ...(stalled.startedAt === null ? {} : { retryStartedAt: stalled.startedAt }),
              threadDisposition: event.threadDisposition,
              ...(event.retainedRuntimeRequestIds === undefined
                ? {}
                : { retainedRuntimeRequestIds: event.retainedRuntimeRequestIds }),
            },
          };
        };
        return {
          track: trackProviderRetry,
          // Runs for every provider event; spans would be per-event noise. Timers are children
          // of the pump fiber, so a released session takes them down.
          update: Effect.fnUntraced(function* (tracked: ReturnType<typeof trackProviderRetry>) {
            const item = tracked.armed;
            if (item === undefined) {
              if (tracked.settled !== undefined) yield* stopStallTimer(tracked.settled);
              return;
            }
            yield* stopStallTimer(item.providerTurnId);
            const window = Duration.sum(
              PROVIDER_RETRY_STALL_TIMEOUT,
              Duration.millis(item.retry.retryDelayMs ?? 0),
            );
            const timer = yield* Effect.gen(function* () {
              // Only a thread that stayed silent for a whole window has stalled.
              do {
                activeSinceCheck.delete(item.providerTurnId);
                yield* Effect.sleep(window);
              } while (activeSinceCheck.has(item.providerTurnId));
              yield* stopStalledRetry(item);
            }).pipe(Effect.forkChild({ startImmediately: true }));
            stallTimers.set(item.providerTurnId, timer);
          }),
        };
      };

      // Reuse idle rescheduling only once pinned so high-rate foreground deltas never churn timers.
      const refreshPinnedIdle = (entry: LiveSessionEntry) =>
        Ref.get(sessions).pipe(
          Effect.flatMap((current) => {
            const currentEntry = current.get(sessionKey(entry.runtime.providerSessionId));
            if (currentEntry?.runtime !== entry.runtime || currentEntry.pinnedSinceMs === null) {
              return Effect.void;
            }
            return observeActivity(
              entry.runtime.providerSessionId,
              touchActivity(entry.runtime.providerSessionId, { providerActivity: true }),
            );
          }),
        );

      const startEventPump = (entry: LiveSessionEntry, sessionClosed: Deferred.Deferred<void>) => {
        let stoppedByProvider = false;
        let lastSessionStatus = entry.runtime.providerSession.status;
        const retryStalls = makeRetryStallWatch(entry);
        return entry.runtime.events.pipe(
          // Several adapters never end their event stream, and a parked pump retains the whole session.
          Stream.interruptWhen(Deferred.await(sessionClosed)),
          Stream.runForEach((nativeEvent) => {
            if (shutdownSignal.received) return Effect.void;
            // Live output bypasses persistence and subscribers so floods cannot delay domain events.
            if (nativeEvent.type === "command_output.delta") {
              return refreshPinnedIdle(entry).pipe(
                Effect.andThen(commandOutput.append(nativeEvent)),
              );
            }
            // A query process can exit under a live session, after the run's last event.
            if (nativeEvent.type === "background_work.lost") {
              return writeReleasedWorkNote({
                threadId: nativeEvent.threadId,
                providerSessionId: entry.runtime.providerSessionId,
                providerThreadId: nativeEvent.providerThreadId,
                lostTasks: nativeEvent.tasks,
                lostItems: [],
              }).pipe(
                Effect.mapError(
                  (cause) =>
                    new ProviderAdapter.ProviderAdapterEventStreamError({
                      driver: entry.runtime.driver,
                      providerSessionId: entry.runtime.providerSessionId,
                      raisedByT3: true,
                      cause,
                    }),
                ),
              );
            }
            if (nativeEvent.type === "prompt_suggestion.updated") {
              return SubscriptionRef.update(promptSuggestionStore, (current) => {
                const next = new Map(current);
                next.delete(nativeEvent.threadId);
                if (nativeEvent.text === "") return next;
                next.set(nativeEvent.threadId, {
                  runId: nativeEvent.runId,
                  text: nativeEvent.text,
                });
                for (const threadId of next.keys()) {
                  if (next.size <= MAX_PROMPT_SUGGESTIONS) break;
                  next.delete(threadId);
                }
                return next;
              });
            }
            const tracked = retryStalls.track(nativeEvent);
            const event = tracked.event;
            const armRetryStall = retryStalls.update(tracked);
            const releaseLiveOutput =
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              !isOrchestrationV2WorkActive(event.turnItem.status)
                ? commandOutput.finish({
                    threadId: event.turnItem.threadId,
                    itemId: event.turnItem.id,
                  })
                : Effect.void;
            // Metadata can change while idle without extending the runtime's lifetime.
            const metadataOnly =
              event.type === "provider_session.updated" &&
              event.providerSession.status === lastSessionStatus;
            if (event.type === "provider_session.updated") {
              lastSessionStatus = event.providerSession.status;
              if (lastSessionStatus === "stopped") stoppedByProvider = true;
            }
            return armRetryStall.pipe(
              Effect.andThen(
                event.type === "provider_session.updated"
                  ? persistProviderSessionUpdate(entry, event)
                  : Effect.void,
              ),
              Effect.andThen(
                Effect.gen(function* () {
                  if (
                    event.type === "provider_thread.updated" &&
                    event.providerThread.status === "error"
                  ) {
                    const threadId = event.providerThread.appThreadId;
                    yield* Ref.update(sessions, (sessions) => {
                      const key = sessionKey(entry.runtime.providerSessionId);
                      const latest = sessions.get(key);
                      if (latest?.runtime !== entry.runtime || threadId === null) return sessions;
                      const loadedProviderThreadKeyByThread = new Map(
                        latest.loadedProviderThreadKeyByThread,
                      );
                      loadedProviderThreadKeyByThread.delete(threadId);
                      return new Map(sessions).set(key, {
                        ...latest,
                        loadedProviderThreadKeyByThread,
                      });
                    });
                  }
                  // Requests and recovered background commands can arrive before a run subscribes.
                  const threadId = sessionScopedArtifactThreadId(event);
                  if (threadId !== undefined) {
                    yield* Effect.gen(function* () {
                      const current = (yield* Ref.get(sessions)).get(
                        sessionKey(entry.runtime.providerSessionId),
                      );
                      if (
                        current?.runtime !== entry.runtime ||
                        ((event.type === "provider_thread.updated" ||
                          event.type === "subagent.updated" ||
                          (event.type === "turn_item.updated" && event.sessionScoped === true)) &&
                          !current.attachedThreadIds.has(threadId))
                      )
                        return;
                      yield* providerEventIngestor
                        .ingestNormalized({
                          providerSessionId: entry.runtime.providerSessionId,
                          providerInstanceId: entry.runtime.instanceId,
                          threadId,
                          event,
                        })
                        .pipe(
                          Effect.mapError(
                            (cause) =>
                              new ProviderAdapter.ProviderAdapterEventStreamError({
                                driver: entry.runtime.driver,
                                providerSessionId: entry.runtime.providerSessionId,
                                raisedByT3: true,
                                cause,
                              }),
                          ),
                        );
                    }).pipe(entry.requestEventPermit.withPermits(1));
                  } else {
                    yield* publishToSubscribers(entry.eventSubscribers, event);
                  }
                  yield* releaseLiveOutput;
                  if (nativeEvent.type === "turn_item.updated") {
                    entry.runtime.onTurnItemDelivered?.(nativeEvent.turnItem);
                  }
                }),
              ),
              // A waiting update can release the session immediately when activity reschedules it.
              Effect.andThen(
                observeActivity(
                  entry.runtime.providerSessionId,
                  event.type === "turn.terminal"
                    ? markIdle(
                        entry.runtime.providerSessionId,
                        event.providerThreadId,
                        event.runOrdinal,
                      )
                    : metadataOnly
                      ? Effect.void
                      : touchActivity(entry.runtime.providerSessionId, { providerActivity: true }),
                ),
              ),
            );
          }),
          Effect.exit,
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              if (shutdownSignal.received) return;
              const current = (yield* Ref.get(sessions)).get(
                sessionKey(entry.runtime.providerSessionId),
              );
              if (current?.runtime !== entry.runtime) {
                return;
              }
              if (stoppedByProvider && Exit.isSuccess(exit)) {
                yield* releaseEntry({
                  providerSessionId: entry.runtime.providerSessionId,
                  reason: "manual_shutdown",
                  gracefulSubscribers: true,
                }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
                return;
              }
              // Subscribers read an interrupt as server shutdown, so keep it for that.
              const cause =
                Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause)
                  ? exit.cause
                  : Cause.fail(
                      new ProviderAdapter.ProviderAdapterEventStreamError({
                        driver: entry.runtime.driver,
                        providerSessionId: entry.runtime.providerSessionId,
                        raisedByT3: true,
                        cause: "Provider event stream ended unexpectedly.",
                      }),
                    );
              // lastError is the thread banner, so it gets the same bounded
              // message as a failed turn; the raw cause survives only in the log.
              yield* Effect.logWarning("orchestration-v2.provider-session-runtime-failed", {
                providerSessionId: entry.runtime.providerSessionId,
                cause,
              });
              yield* releaseEntry({
                providerSessionId: entry.runtime.providerSessionId,
                reason: "runtime_error",
                detail: makeProviderFailure({ cause }).message,
                eventStreamCause: cause,
              }).pipe(logReleaseFailure(entry.runtime.providerSessionId));
            }),
          ),
          Effect.forkIn(layerScope),
        );
      };

      // A reconfigured instance stops its processes; a cached session on it would fail every turn.
      const releaseWhenRetired = Effect.fn("ProviderSessionManager.releaseWhenRetired")(function* (
        entry: LiveSessionEntry,
        retired: Effect.Effect<void>,
        sessionClosed: Deferred.Deferred<void>,
        retiredSignal?: Deferred.Deferred<void>,
      ) {
        const providerSessionId = entry.runtime.providerSessionId;
        const key = sessionKey(providerSessionId);
        yield* Effect.raceFirst(
          retired.pipe(Effect.as(true)),
          Deferred.await(sessionClosed).pipe(Effect.as(false)),
        ).pipe(
          Effect.flatMap((isRetired) =>
            !isRetired || shutdownSignal.received
              ? Effect.void
              : (retiredSignal ? Deferred.succeed(retiredSignal, undefined) : Effect.void).pipe(
                  Effect.andThen(
                    releaseEntry({
                      providerSessionId,
                      reason: "manual_shutdown",
                      detail: `Provider instance ${entry.runtime.instanceId} was reconfigured.`,
                      // A replacement opened under the same id belongs to the new instance.
                      keepIf: Ref.get(sessions).pipe(
                        Effect.map((current) => current.get(key)?.runtime !== entry.runtime),
                      ),
                    }),
                  ),
                  logReleaseFailure(providerSessionId),
                ),
          ),
          Effect.forkIn(layerScope),
        );
      });

      // Shutdown must fit the launcher's 5 s deadline with up to 15 sessions.
      const sessionScopes = yield* Scope.make("parallel");
      const shutdown = Effect.gen(function* () {
        const activeSessions = [...(yield* Ref.get(sessions)).values()];
        yield* Effect.forEach(
          activeSessions,
          (entry) =>
            releaseEntry({
              providerSessionId: entry.runtime.providerSessionId,
              reason: "server_shutdown",
            }).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("orchestration-v2.driver-session.shutdown-release-failed", {
                  providerSessionId: entry.runtime.providerSessionId,
                  cause,
                }),
              ),
            ),
          { concurrency: "unbounded", discard: true },
        );
      }).pipe(Effect.withSpan("ProviderSessionManager.shutdown"));
      yield* Effect.addFinalizer(() =>
        shutdown.pipe(
          Effect.ensuring(releaseAllThreadSkillLeases),
          Effect.ensuring(closeScopeWithin(sessionScopes, { reason: "server_shutdown" })),
        ),
      );

      const closeInstance = Effect.fn("ProviderSessionManager.closeInstance")(
        function* (instanceId: ProviderInstanceId) {
          const active = [...(yield* Ref.get(sessions)).values()].filter(
            (entry) => entry.runtime.instanceId === instanceId,
          );
          const outcomes = yield* Effect.forEach(
            active,
            (entry) =>
              releaseEntry({
                providerSessionId: entry.runtime.providerSessionId,
                reason: "manual_shutdown",
                detail: `Provider instance ${instanceId} logged out.`,
              }).pipe(Effect.exit),
            { concurrency: "unbounded" },
          );
          const failure = outcomes.find(Exit.isFailure);
          if (failure !== undefined && Exit.isFailure(failure)) {
            return yield* Effect.failCause(failure.cause);
          }
        },
        (effect, instanceId) =>
          effect.pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSessionCloseError({
                  providerSessionId: ProviderSessionId.make(
                    `provider-session:provider-instance:${instanceId}`,
                  ),
                  cause,
                }),
            ),
          ),
      );

      const checkDriver = (
        input: {
          readonly providerSessionId: ProviderSessionId;
          readonly instanceId: ProviderInstanceId;
          readonly expectedDriver?: ProviderDriverKind | undefined;
        },
        driver: ProviderDriverKind,
      ) =>
        input.expectedDriver !== undefined && input.expectedDriver !== driver
          ? new ProviderSessionOpenError({
              instanceId: input.instanceId,
              providerSessionId: input.providerSessionId,
              cause:
                "This thread belongs to a different provider integration. Choose another provider to continue.",
            })
          : Effect.void;
      const lookupAdapter = (input: {
        readonly providerSessionId: ProviderSessionId;
        readonly instanceId: ProviderInstanceId;
      }) =>
        registry.get(input.instanceId).pipe(
          Effect.mapError(
            (cause) =>
              new ProviderSessionOpenError({
                instanceId: input.instanceId,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        );

      const manager: ProviderSessionManagerV2Shape = {
        shutdown,
        checkCompatible: Effect.fn("ProviderSessionManagerV2.checkCompatible")(function* (input) {
          const live = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
          yield* checkDriver(input, live?.runtime.driver ?? (yield* lookupAdapter(input)).driver);
        }),
        open: (input) =>
          Effect.flatMap(Effect.scope, (openScope) =>
            sessionOpen.withLock(
              input.providerSessionId,
              Effect.gen(function* () {
                const holdOpen = ({ openScopes }: LiveSessionEntry) =>
                  Effect.sync(() => {
                    openScopes.add(openScope);
                  }).pipe(
                    Effect.andThen(
                      Scope.addFinalizer(
                        openScope,
                        Effect.sync(() => {
                          openScopes.delete(openScope);
                        }),
                      ),
                    ),
                  );
                const cwd = input.runtimePolicy.cwd;
                if (cwd !== null) {
                  const workspaceIsDirectory = yield* fileSystem.stat(cwd).pipe(
                    Effect.map((stat) => stat.type === "Directory"),
                    // Recovery re-checks skip network paths, so an outage there must not pause sending.
                    Effect.catch((error) =>
                      Effect.succeed(
                        isNetworkPath(cwd)
                          ? error.reason._tag !== "NotFound"
                          : !isUnreachableFolder(error),
                      ),
                    ),
                  );
                  if (!workspaceIsDirectory) {
                    return yield* new ProviderWorkspaceMissingError({
                      threadId: input.threadId,
                      cwd,
                    });
                  }
                }
                const key = sessionKey(input.providerSessionId);
                let existing = (yield* Ref.get(sessions)).get(key);
                if (existing?.runtime.releaseOnNetworkChange) {
                  const now = yield* internetAddress;
                  const last = existing.internetAddressByThread.get(input.threadId) ?? now;
                  const dead = now && last !== now && !(yield* areOnNetworkCards(last, now));
                  if (dead && (yield* existing.runtime.releaseOnNetworkChange)) {
                    yield* dropIdleConnection(existing, input.threadId);
                    existing = (yield* Ref.get(sessions)).get(key);
                  }
                  // A session that is kept waits this once, then has a new connection.
                  existing?.internetAddressByThread.set(input.threadId, dead ? now : last);
                }
                if (
                  existing?.runtime.programReplaced &&
                  (yield* existing.runtime.programReplaced)
                ) {
                  // Read again: a turn or activity can have changed the entry during the file check.
                  const latest = (yield* Ref.get(sessions)).get(key);
                  const openedElsewhere = [...(latest?.openScopes ?? [])].some(
                    (scope) => scope !== openScope,
                  );
                  if (latest && latest.idleFiber !== null && !openedElsewhere) {
                    yield* releaseIfStillIdle({
                      providerSessionId: input.providerSessionId,
                      idleFiber: latest.idleFiber,
                    });
                  }
                  existing = (yield* Ref.get(sessions)).get(key);
                }
                if (existing !== undefined) {
                  // Read in monotonic order (current -> superseded -> retired) so a concurrent swap cannot misfire.
                  const current = yield* existing.isCurrent;
                  const superseded = yield* existing.isSuperseded;
                  const retired = yield* existing.isRetired;
                  if (retired || (!superseded && !current)) {
                    yield* releaseEntry({
                      providerSessionId: input.providerSessionId,
                      reason: "manual_shutdown",
                      detail: "The provider configuration changed.",
                    });
                    existing = (yield* Ref.get(sessions)).get(key);
                  } else if (superseded) {
                    // Pins such as a listening dev server must not keep a new turn on a stale catalog.
                    yield* releaseEntry({
                      providerSessionId: input.providerSessionId,
                      reason: "manual_shutdown",
                      detail: `Provider instance ${existing.runtime.instanceId} was reconfigured.`,
                      keepIfBusyOtherThan: { providerThreadIds: [], throughRunOrdinal: 0 },
                    });
                    existing = (yield* Ref.get(sessions)).get(key);
                  }
                }
                const target = {
                  providerSessionId: input.providerSessionId,
                  instanceId: input.modelSelection.instanceId,
                  expectedDriver: input.expectedDriver,
                };
                if (existing !== undefined) {
                  yield* checkDriver(target, existing.runtime.driver);
                  const attached = existing.attachedThreadIds.has(input.threadId);
                  if (!attached && !existing.supportsMultipleProviderThreads) {
                    return yield* new ProviderSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      providerSessionId: input.providerSessionId,
                      cause: `Provider ${existing.runtime.driver} does not support attaching multiple app threads to one session.`,
                    });
                  }
                  if (!attached) yield* agentScope.clear(input.threadId);
                  const refreshOnReuse =
                    attached &&
                    !existing.supportsMultipleProviderThreads &&
                    existing.busyTurns.size === 0;
                  yield* ensureThreadAttached({
                    providerSessionId: input.providerSessionId,
                    threadId: input.threadId,
                    providerInstanceId: existing.runtime.instanceId,
                  });
                  yield* touchActivity(input.providerSessionId);
                  if (refreshOnReuse) {
                    const afterReuse = yield* mcpSessions.read(input.threadId);
                    if (existing.openedToolsKey !== sessionToolsKey(afterReuse)) {
                      const currentEntry = (yield* Ref.get(sessions)).get(
                        sessionKey(input.providerSessionId),
                      );
                      const released =
                        currentEntry === undefined
                          ? false
                          : yield* releaseEntry({
                              providerSessionId: input.providerSessionId,
                              reason: "manual_shutdown",
                              detail: "The agent tools changed.",
                              onlyIfIdleFiber: currentEntry.idleFiber,
                            });
                      // A turn started while tools were re-read; keep its session alive. The next
                      // idle open compares against openedToolsKey again and retries the reopen.
                      if (!released) {
                        yield* holdOpen(currentEntry ?? existing);
                        return existing.exposedRuntime;
                      }
                    } else {
                      const live = (yield* Ref.get(sessions)).get(key);
                      if (live?.runtime === existing.runtime) {
                        yield* holdOpen(live);
                        return existing.exposedRuntime;
                      }
                    }
                  } else {
                    const live = (yield* Ref.get(sessions)).get(key);
                    if (live?.runtime === existing.runtime) {
                      yield* holdOpen(live);
                    }
                    return existing.exposedRuntime;
                  }
                }

                for (let attempt = 0; ; attempt++) {
                  const adapter = yield* lookupAdapter(target);
                  yield* checkDriver(target, adapter.driver);
                  const prepared = yield* prepareMcpSession(
                    input.threadId,
                    input.modelSelection.instanceId,
                  );
                  const mcpCredentialId = prepared.mcpCredentialId;
                  let reservationDropped = mcpCredentialId === undefined;
                  const dropReservation = Effect.sync(() => {
                    if (!reservationDropped && mcpCredentialId !== undefined) {
                      reservationDropped = true;
                      dropMcpCredentialReservation(input.threadId, mcpCredentialId);
                    }
                  });
                  const sessionScope = yield* Scope.fork(sessionScopes);
                  const cleanupUnpublishedOpen = dropReservation.pipe(
                    Effect.andThen(
                      prepared.issued
                        ? clearMcpSession(input.threadId, mcpCredentialId)
                        : Effect.gen(function* () {
                            if (
                              !hasReservedMcpCredentialForThread(input.threadId) &&
                              !(yield* hasLiveSessionForThread(input.threadId))
                            ) {
                              yield* releaseThreadSkillLease(input.threadId);
                            }
                          }),
                    ),
                    Effect.ensuring(
                      closeScopeWithin(sessionScope, {
                        providerSessionId: input.providerSessionId,
                        reason: "open_failed",
                      }),
                    ),
                  );
                  // Keep port discovery scanning while any provider session is open, including ACP/Muse.
                  if (Option.isSome(portDiscovery)) {
                    const releaseAgent = portDiscovery.value.trackAgent();
                    yield* Scope.addFinalizer(sessionScope, Effect.sync(releaseAgent));
                  }
                  if (
                    Option.isSome(providerHost) &&
                    providerHost.value.trackProviderSession !== undefined
                  ) {
                    yield* Effect.uninterruptible(
                      providerHost.value
                        .trackProviderSession(input.modelSelection.instanceId)
                        .pipe(
                          Effect.flatMap((release) => Scope.addFinalizer(sessionScope, release)),
                        ),
                    );
                  }
                  // Added before the adapter's finalizers so it runs after them: the pump drains shutdown events first.
                  const sessionClosed = yield* Deferred.make<void>();
                  yield* Scope.addFinalizer(sessionScope, Deferred.done(sessionClosed, Exit.void));
                  yield* agentScope.clear(input.threadId);
                  const viewedIdlePolicy = adapter.viewedIdlePolicy?.();
                  const requestIdleRelease =
                    adapter.requiresInstallationWhileRunning || adapter.superseded !== undefined
                      ? yield* Deferred.make<void>()
                      : undefined;
                  const supersededSignal =
                    adapter.superseded === undefined || adapter.isSuperseded !== undefined
                      ? undefined
                      : yield* Deferred.make<void>();
                  const retiredSignal =
                    adapter.retired === undefined || adapter.isRetired !== undefined
                      ? undefined
                      : yield* Deferred.make<void>();
                  if (requestIdleRelease && adapter.superseded) {
                    // A model-list edit lets the running turn finish, then reopens on the new catalog.
                    yield* adapter.superseded.pipe(
                      Effect.andThen(
                        supersededSignal
                          ? Deferred.succeed(supersededSignal, undefined)
                          : Effect.void,
                      ),
                      Effect.andThen(Deferred.succeed(requestIdleRelease, undefined)),
                      Effect.forkIn(sessionScope),
                    );
                  }
                  const isCurrent = adapter.isCurrent ?? Effect.succeed(true);
                  const isRetired =
                    adapter.isRetired ??
                    (retiredSignal === undefined
                      ? Effect.succeed(false)
                      : Deferred.isDone(retiredSignal));
                  const isSuperseded =
                    adapter.isSuperseded ??
                    (supersededSignal === undefined
                      ? Effect.succeed(false)
                      : Deferred.isDone(supersededSignal));
                  const isAdapterStale = Effect.gen(function* () {
                    const current = yield* isCurrent;
                    const retired = yield* isRetired;
                    return retired || !current;
                  });
                  const runtimeResult = yield* installationGate
                    .execute(
                      input.modelSelection.instanceId,
                      adapter.openSession({
                        threadId: input.threadId,
                        providerSessionId: input.providerSessionId,
                        modelSelection: input.modelSelection,
                        runtimePolicy: input.runtimePolicy,
                        promptSuggestions: promptSuggestionsEnabled,
                        backgroundCompaction: backgroundCompactionEnabled,
                        ...(input.resumeFromSession === undefined
                          ? {}
                          : { resumeFromSession: input.resumeFromSession }),
                        ...(input.initialNativeThreadId === undefined
                          ? {}
                          : { initialNativeThreadId: input.initialNativeThreadId }),
                        ...(input.requireExistingSession === true
                          ? { requireExistingSession: true }
                          : {}),
                        ...(input.initialProviderItemIdentityVersion === undefined
                          ? {}
                          : {
                              initialProviderItemIdentityVersion:
                                input.initialProviderItemIdentityVersion,
                            }),
                      }),
                      requestIdleRelease && adapter.requiresInstallationWhileRunning
                        ? { scope: sessionScope, requestIdleRelease, closed: sessionClosed }
                        : undefined,
                    )
                    .pipe(
                      Effect.provideService(Scope.Scope, sessionScope),
                      // Bound scope close after cleanup; a wedged finalizer must not hold the open lock or interrupter.
                      Effect.onError(() => cleanupUnpublishedOpen),
                      Effect.mapError(
                        (cause) =>
                          new ProviderSessionOpenError({
                            instanceId: input.modelSelection.instanceId,
                            providerSessionId: input.providerSessionId,
                            cause,
                          }),
                      ),
                      withMetrics({
                        counter: providerSessionsTotal,
                        attributes: { provider: adapter.driver, operation: "open" },
                      }),
                      Effect.result,
                    );
                  if (runtimeResult._tag === "Failure") {
                    if (attempt === 0 && (yield* isAdapterStale)) continue;
                    return yield* runtimeResult.failure;
                  }
                  const runtime = runtimeResult.success;
                  // A config edit during cold start would make scheduleIdleRelease immediately drop
                  // this session before returning; reopen once on the replacement adapter instead.
                  if (yield* isAdapterStale) {
                    yield* Effect.uninterruptible(cleanupUnpublishedOpen);
                    if (attempt === 0) continue;
                    return yield* new ProviderSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      providerSessionId: input.providerSessionId,
                      cause: "Provider configuration changed during session start.",
                    });
                  }
                  const eventSubscribers = yield* Ref.make<ReadonlyMap<number, SessionSubscriber>>(
                    new Map(),
                  );
                  const exposedRuntime = decorateRuntime(runtime, eventSubscribers);
                  const openedMcpSession = yield* mcpSessions.read(input.threadId);
                  const shared =
                    runtime.providerSession.capabilities.sessions
                      .supportsMultipleProviderThreadsPerSession;
                  const entry: LiveSessionEntry = {
                    attachedThreadIds: new Set([input.threadId]),
                    loadedProviderThreadKeyByThread: new Map(),
                    mcpCredentialIdByThread:
                      mcpCredentialId === undefined
                        ? new Map()
                        : new Map([[input.threadId, mcpCredentialId]]),
                    supportsMultipleProviderThreads: shared,
                    isCurrent,
                    isRetired,
                    isSuperseded,
                    viewedIdlePolicy,
                    runtime,
                    exposedRuntime,
                    eventSubscribers,
                    requestEventPermit: yield* Semaphore.make(1),
                    scope: sessionScope,
                    openGeneration: yield* Ref.updateAndGet(openGenerations, (last) => last + 1),
                    requestIdleRelease,
                    openedToolsKey: sessionToolsKey(openedMcpSession),
                    busyTurns: new Map(),
                    idleFiber: null,
                    pinnedSinceMs: null,
                    idleThreadUnloads: new Map(),
                    internetAddressByThread: new Map(),
                    openScopes: new Set(),
                  };
                  // Publish the entry and its generation in one step, so an interruption cannot leave a
                  // live replacement whose release still looks stale.
                  yield* Ref.update(sessions, (current) => {
                    const updated = new Map(current);
                    updated.set(key, entry);
                    latestOpenGeneration.set(key, entry.openGeneration);
                    return updated;
                  });
                  yield* dropReservation;
                  // Deletion plans and commits under this lock: it either sees this attachment and
                  // detaches it, or committed first and this open must not outlive the thread.
                  yield* withActivityError(
                    input.providerSessionId,
                    threadCommands.withLock(
                      input.threadId,
                      Effect.gen(function* () {
                        const thread = yield* projectionStore.findThread(input.threadId);
                        if (thread !== null && thread.deletedAt !== null) {
                          return yield* new ProviderSessionOpenError({
                            instanceId: runtime.instanceId,
                            providerSessionId: input.providerSessionId,
                            cause: `Thread ${input.threadId} was deleted while its session opened.`,
                          });
                        }
                        yield* writeProviderSessionEvents({
                          runtime,
                          threadIds: [input.threadId],
                          type: "provider-session.attached",
                          payload: runtime.providerSession,
                        });
                      }),
                    ),
                  ).pipe(
                    // Release on interruption too; no event pump or idle timer exists to clean up yet.
                    Effect.onError((cause) =>
                      releaseEntry(
                        Cause.hasInterruptsOnly(cause)
                          ? {
                              providerSessionId: input.providerSessionId,
                              reason: "manual_shutdown",
                              detail: "The provider session start was interrupted.",
                            }
                          : {
                              providerSessionId: input.providerSessionId,
                              reason: "runtime_error",
                              detail: "Failed to persist the provider-session attachment.",
                            },
                      ).pipe(logReleaseFailure(input.providerSessionId)),
                    ),
                  );
                  if (yield* isAdapterStale) {
                    yield* Effect.uninterruptible(
                      releaseEntry({
                        providerSessionId: input.providerSessionId,
                        reason: "manual_shutdown",
                        detail: "The provider configuration changed.",
                      }),
                    );
                    if (attempt === 0) continue;
                    return yield* new ProviderSessionOpenError({
                      instanceId: input.modelSelection.instanceId,
                      providerSessionId: input.providerSessionId,
                      cause: "Provider configuration changed during session start.",
                    });
                  }
                  yield* startEventPump(entry, sessionClosed);
                  if (adapter.retired !== undefined) {
                    yield* releaseWhenRetired(entry, adapter.retired, sessionClosed, retiredSignal);
                  }
                  yield* scheduleIdleRelease(input.providerSessionId);
                  if (runtime.releaseOnNetworkChange)
                    entry.internetAddressByThread.set(input.threadId, yield* internetAddress);
                  yield* holdOpen(entry);
                  return exposedRuntime;
                }
              }).pipe((effect) =>
                withInstanceLock(input.modelSelection.instanceId, "read", effect),
              ),
            ),
          ),
        releaseIfIdle: Effect.fn("ProviderSessionManager.releaseIfIdle")(
          function* (providerSessionId) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
            if (!entry) return true;
            if (entry.busyTurns.size > 0) return false;
            const idleFiber = entry.idleFiber;
            const keepIf = Effect.gen(function* () {
              if (
                entry.runtime.hasPendingBackgroundWork &&
                (yield* entry.runtime.hasPendingBackgroundWork)
              )
                return true;
              for (const threadId of entry.attachedThreadIds) {
                const records = yield* projectionStore.getThreadRecords(threadId, [
                  "runs",
                  "runtimeRequests",
                  "providerThreads",
                ]);
                if (
                  records.runs.some((run) =>
                    ["queued", "preparing", "starting", "running", "waiting"].includes(run.status),
                  ) ||
                  records.runtimeRequests.some((request) => request.status === "pending") ||
                  records.providerThreads.some(
                    (thread) => (thread.pendingBackgroundTasks?.length ?? 0) > 0,
                  )
                )
                  return true;
              }
              return false;
            }).pipe(Effect.catchCause(() => Effect.succeed(true)));
            yield* releaseEntry({
              providerSessionId,
              reason: "idle_timeout",
              onlyIfIdleFiber: idleFiber,
              keepIf,
            });
            return !(yield* Ref.get(sessions)).has(sessionKey(providerSessionId));
          },
        ),
        getOrReopen: Effect.fn("ProviderSessionManager.getOrReopen")(function* (input) {
          const { threadId, providerSessionId } = input;
          const live = yield* manager.get(providerSessionId);
          const runtime = Option.isSome(live)
            ? live.value
            : yield* manager.open({ ...input, runtimePolicy: yield* input.runtimePolicy });
          // Deletion commits under this lock. A shared process outlives it, so open can still succeed.
          const thread = yield* withActivityError(
            providerSessionId,
            threadCommands.withLock(threadId, projectionStore.findThread(threadId)),
          );
          if (thread === null || thread.deletedAt !== null) {
            yield* manager.detach({ providerSessionId, threadId, revokeMcpCredential: true });
            return yield* new ProviderSessionOpenError({
              instanceId: input.modelSelection.instanceId,
              providerSessionId,
              cause: `Thread ${threadId} was deleted.`,
            });
          }
          return runtime;
        }),
        isLive: (providerSessionId) =>
          Ref.get(sessions).pipe(
            Effect.map((current) => current.has(sessionKey(providerSessionId))),
          ),
        get: Effect.fn("ProviderSessionManager.get")(
          function* (providerSessionId) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(providerSessionId));
            if (entry === undefined) {
              return Option.none<ProviderAdapter.ProviderAdapterSessionRuntime>();
            }
            yield* touchActivity(providerSessionId);
            return Option.some(entry.exposedRuntime);
          },
          (effect, providerSessionId) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderSessionLookupError({
                    providerSessionId,
                    cause,
                  }),
              ),
            ),
        ),
        close: (providerSessionId) =>
          releaseEntry({ providerSessionId, reason: "manual_shutdown" }).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderSessionCloseError({
                  providerSessionId,
                  cause,
                }),
            ),
            Effect.asVoid,
          ),
        closeInstance: (instanceId) =>
          withInstanceLock(instanceId, "write", closeInstance(instanceId)),
        withInstanceClosed: (instanceId, effect, requireIdle) =>
          withInstanceLock(
            instanceId,
            "write",
            Effect.gen(function* () {
              if (
                requireIdle &&
                [...(yield* Ref.get(sessions)).values()].some(
                  (entry) => entry.runtime.instanceId === instanceId && entry.busyTurns.size > 0,
                )
              )
                return yield* new ProviderSessionCloseError({
                  providerSessionId: ProviderSessionId.make(`provider-instance:${instanceId}`),
                  cause: new Error(
                    "Finish or stop active turns before changing the provider connection.",
                  ),
                });
              yield* closeInstance(instanceId);
              return yield* effect;
            }),
          ),
        release: (input) => releaseEntry(input).pipe(Effect.asVoid),
        holdForTurnStart: Effect.fn("ProviderSessionManager.holdForTurnStart")(function* <A, E, R>(
          input: {
            readonly providerSessionId: ProviderSessionId;
            readonly providerThreadId: ProviderThreadId;
            readonly runOrdinal: number;
          },
          effect: Effect.Effect<A, E, R>,
        ): Effect.fn.Return<A, E, R> {
          return yield* Effect.acquireUseRelease(
            Effect.gen(function* () {
              const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
              if (entry === undefined) return false;
              return yield* markBusy(
                input.providerSessionId,
                busyTurnKey(input.providerThreadId, input.runOrdinal),
                entry.runtime,
              );
            }).pipe(Effect.orElseSucceed(() => false)),
            () => effect,
            (marked) =>
              marked
                ? markIdle(input.providerSessionId, input.providerThreadId, input.runOrdinal).pipe(
                    Effect.ignore,
                  )
                : Effect.void,
          );
        }),
        releaseUnlessBusy: Effect.fn("ProviderSessionManager.releaseUnlessBusy")(function* (input) {
          const key = sessionKey(input.providerSessionId);
          const before = (yield* Ref.get(sessions)).get(key);
          yield* releaseEntry({
            providerSessionId: input.providerSessionId,
            reason: input.reason,
            ...(input.detail === undefined ? {} : { detail: input.detail }),
            keepIfBusyOtherThan: {
              providerThreadIds: input.ownProviderThreadIds,
              throughRunOrdinal: input.throughRunOrdinal,
            },
            ...(input.keepIf === undefined ? {} : { keepIf: input.keepIf }),
            ...(input.retireProcess === undefined ? {} : { retireProcess: input.retireProcess }),
          });
          // Scope, not presence: open can install a replacement under the same id meanwhile, and
          // a kept entry is rewritten with the same scope.
          const released =
            before !== undefined && (yield* Ref.get(sessions)).get(key)?.scope !== before.scope;
          // The stopped turn's markBusy cancelled the idle timer and its markIdle may never come.
          if (!released) yield* scheduleIdleReleaseInternal(input.providerSessionId);
          return released;
        }),
        otherWorkingThreads: Effect.fn("ProviderSessionManager.otherWorkingThreads")(
          function* (input) {
            const entry = (yield* Ref.get(sessions)).get(sessionKey(input.providerSessionId));
            if (entry === undefined || !entry.supportsMultipleProviderThreads) return [];
            return yield* Effect.filter(
              [...entry.attachedThreadIds].filter((threadId) => threadId !== input.threadId),
              (threadId) =>
                // Runs, not the shell's activeRunId: the shell omits silent runs such as idle
                // compaction. Background work outlives its run and still needs the process.
                Effect.zipWith(
                  projectionStore.getThreadRecords(threadId, ["runs"], {
                    runStatuses: WORKING_RUN_STATUSES,
                  }),
                  projectionStore.getThreadShell(threadId),
                  ({ runs }, shell) =>
                    runs.length > 0 || (shell?.pendingBackgroundTasks?.length ?? 0) > 0,
                ).pipe(
                  // An unreadable thread may still be working; never kill it unseen.
                  Effect.orElseSucceed(() => true),
                ),
            );
          },
        ),
        detach: Effect.fn("ProviderSessionManager.detach")(
          function* (input) {
            const key = sessionKey(input.providerSessionId);
            const currentEntry = (yield* Ref.get(sessions)).get(key);
            let detachedProviderThreads: ReadonlyArray<OrchestrationV2ProviderThread> = [];
            if (currentEntry?.supportsMultipleProviderThreads === true) {
              const projection = yield* Effect.option(
                projectionStore.getThreadRecords(
                  input.threadId,
                  ["providerThreads", "providerTurns"],
                  {
                    runningProviderTurnsOnly: true,
                    providerThreadSessionId: input.providerSessionId,
                  },
                ),
              );
              if (Option.isSome(projection)) {
                const providerThreads = new Map(
                  projection.value.providerThreads.map((thread) => [thread.id, thread] as const),
                );
                detachedProviderThreads = [...providerThreads.values()];
                const activeTurns = projection.value.providerTurns.filter(
                  (turn) => turn.status === "running" && providerThreads.has(turn.providerThreadId),
                );
                yield* Effect.forEach(
                  activeTurns,
                  (turn) =>
                    currentEntry.exposedRuntime
                      .interruptTurn({
                        providerThread: providerThreads.get(turn.providerThreadId)!,
                        providerTurnId: turn.id,
                      })
                      .pipe(
                        Effect.catchCause((cause) =>
                          Effect.logWarning(
                            "orchestration-v2.driver-session.detach-interrupt-failed",
                            {
                              providerSessionId: input.providerSessionId,
                              threadId: input.threadId,
                              providerTurnId: turn.id,
                              cause,
                            },
                          ),
                        ),
                      ),
                  { concurrency: 1, discard: true },
                );
              }
            }
            const handoff = input.handoffProviderThread;
            // Keep the source attached until it confirms release so a retry can still find it.
            if (handoff?.nativeThreadRef != null) {
              yield* threadAttachment.withLock(
                threadAttachmentKey(input),
                Effect.gen(function* () {
                  const entry = (yield* Ref.get(sessions)).get(key);
                  if (!entry?.supportsMultipleProviderThreads) return;
                  const unloadThread = entry.exposedRuntime.unloadThread;
                  if (unloadThread !== undefined) {
                    yield* unloadThread({ providerThread: handoff, awaitClosed: true }).pipe(
                      Effect.timeout(UNLOAD_THREAD_TIMEOUT_MS),
                    );
                  }
                }),
              );
            }
            // Detaching ends the gateway routes this attachment's credential holds, even when a
            // shared provider keeps it. A detach of an attachment already gone touches nothing, so
            // a replacement keeps its route. It runs with the removal, uninterruptibly, because a
            // retry finds no attachment left to revoke.
            const revokeDetached = (
              result: Option.Option<{ readonly mcpCredentialId: string | undefined }>,
            ) => {
              const credential = Option.getOrUndefined(result)?.mcpCredentialId;
              return Option.isSome(mcpGateway) && credential !== undefined
                ? mcpGateway.value.revokeCredential(credential)
                : Effect.void;
            };
            const detachResult = yield* Ref.modify(sessions, (current) => {
              const entry = current.get(key);
              if (entry === undefined || !entry.attachedThreadIds.has(input.threadId)) {
                return [
                  Option.none<{
                    readonly entry: LiveSessionEntry;
                    readonly idleUnloadFibers: ReadonlyArray<Fiber.Fiber<void, never>>;
                    readonly mcpCredentialId: string | undefined;
                  }>(),
                  current,
                ] as const;
              }
              const attachedThreadIds = new Set(entry.attachedThreadIds);
              attachedThreadIds.delete(input.threadId);
              entry.internetAddressByThread.delete(input.threadId);
              const loadedProviderThreadKeyByThread = new Map(
                entry.loadedProviderThreadKeyByThread,
              );
              loadedProviderThreadKeyByThread.delete(input.threadId);
              const mcpCredentialIdByThread =
                input.revokeMcpCredential === true
                  ? (() => {
                      const pruned = new Map(entry.mcpCredentialIdByThread);
                      pruned.delete(input.threadId);
                      return pruned;
                    })()
                  : entry.mcpCredentialIdByThread;
              const idleThreadUnloads = new Map(entry.idleThreadUnloads);
              const idleUnloadFibers: Array<Fiber.Fiber<void, never>> = [];
              for (const [providerThreadId, pending] of entry.idleThreadUnloads) {
                if (pending.threadId !== input.threadId) continue;
                idleThreadUnloads.delete(providerThreadId);
                if (pending.fiber !== null) idleUnloadFibers.push(pending.fiber);
              }
              const updatedEntry = {
                ...entry,
                attachedThreadIds,
                loadedProviderThreadKeyByThread,
                mcpCredentialIdByThread,
                idleThreadUnloads,
              };
              const updated = new Map(current);
              updated.set(key, updatedEntry);
              const detachedCredential = entry.mcpCredentialIdByThread.get(input.threadId);
              // A replacement sharing the credential keeps its routes, as in releaseEntry.
              const heldElsewhere =
                detachedCredential !== undefined &&
                (isMcpCredentialReserved(input.threadId, detachedCredential) ||
                  Array.from(updated.entries()).some(
                    ([otherKey, other]) =>
                      otherKey !== key &&
                      (other.attachedThreadIds.has(input.threadId) ||
                        other.mcpCredentialIdByThread.get(input.threadId) === detachedCredential),
                  ));
              return [
                Option.some({
                  entry: updatedEntry,
                  idleUnloadFibers,
                  mcpCredentialId: heldElsewhere ? undefined : detachedCredential,
                }),
                updated,
              ] as const;
            }).pipe(Effect.tap(revokeDetached), Effect.uninterruptible);
            if (Option.isSome(detachResult)) {
              yield* Effect.forEach(detachResult.value.idleUnloadFibers, cancelIdleFiber, {
                discard: true,
              });
            }
            // Plain detaches preserve credentials held by live shared providers across workspace handoffs.
            if (input.revokeMcpCredential === true) {
              yield* clearMcpSession(input.threadId);
            } else if (
              Option.isSome(detachResult) &&
              detachResult.value.mcpCredentialId !== undefined
            ) {
              yield* releaseThreadSkillLease(input.threadId);
            }
            if (Option.isNone(detachResult)) {
              return;
            }
            const detached = detachResult.value.entry;
            if (
              detached.attachedThreadIds.size === 0 &&
              !detached.supportsMultipleProviderThreads
            ) {
              yield* releaseEntry({
                providerSessionId: input.providerSessionId,
                reason: "manual_shutdown",
                ...(input.detail === undefined ? {} : { detail: input.detail }),
                detachedThreadId: input.threadId,
              });
              return;
            }
            if (detached.supportsMultipleProviderThreads) {
              yield* unloadUnattachedProviderThreads({
                providerSessionId: input.providerSessionId,
                threadId: input.threadId,
                runtime: detached.runtime,
                unloadThread: detached.exposedRuntime.unloadThread,
                providerThreads: detachedProviderThreads.filter(
                  (providerThread) => providerThread.id !== handoff?.id,
                ),
                keepWithPendingWork: handoff !== undefined,
              });
            }
            yield* scheduleIdleRelease(input.providerSessionId);
          },
          (effect, input) =>
            effect.pipe(
              Effect.catchCause((cause) =>
                Effect.fail(
                  new ProviderSessionReleaseError({
                    providerSessionId: input.providerSessionId,
                    reason: "manual_shutdown",
                    cause,
                  }),
                ),
              ),
            ),
        ),
        forgetLoadedProviderThread: (input) =>
          Ref.update(sessions, (current) => {
            const key = sessionKey(input.providerSessionId);
            const entry = current.get(key);
            // Only the matching load: a different key belongs to a later load of this thread.
            if (
              entry === undefined ||
              entry.loadedProviderThreadKeyByThread.get(input.threadId) !==
                providerThreadLoadKey({ ...input, runtime: entry.runtime })
            ) {
              return current;
            }
            const loadedProviderThreadKeyByThread = new Map(entry.loadedProviderThreadKeyByThread);
            loadedProviderThreadKeyByThread.delete(input.threadId);
            return new Map(current).set(key, { ...entry, loadedProviderThreadKeyByThread });
          }),
        // Stored suggestions can outlive a deleted thread, so check the thread before serving one.
        subscribePromptSuggestion: (threadId) =>
          SubscriptionRef.changes(promptSuggestionStore).pipe(
            Stream.map((suggestions) => suggestions.get(threadId) ?? null),
            Stream.changes,
            Stream.mapEffect((suggestion) =>
              suggestion === null
                ? Effect.succeed(null)
                : projectionStore.getThread(threadId).pipe(
                    Effect.map((thread) => (thread.deletedAt === null ? suggestion : null)),
                    Effect.orElseSucceed(() => null),
                  ),
            ),
            Stream.changes,
          ),
      };
      return ProviderSessionManagerV2.of(manager);
    }),
  );

export const layer = layerWithOptions();
