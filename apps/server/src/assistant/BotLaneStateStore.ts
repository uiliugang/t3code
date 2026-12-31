import {
  type BotLaneReadResult,
  IsoDateTime,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { threadPullRequestsOf } from "../sourceControl/threadPullRequests.ts";
import { BOT_FOLDER } from "./botCharter.ts";

const LANE_FOLDER = "lanes";
const LANE_ANCHOR_MAX_CHARS = 2_400;
const GOAL_MAX_CHARS = 240;
const SUMMARY_MAX_CHARS = 240;
/** How many of the thread's latest messages a lane read keeps for its Goal fallback. */
const RECENT_MESSAGE_LIMIT = 20;

/** Per-section budgets for a recovery anchor, so the closing tag and watchdog state always fit. */
const ANCHOR_SECTION_BUDGETS = {
  goal: 520,
  constraints: 420,
  pullRequests: 320,
  progress: 520,
  watchdog: 640,
} as const;

type AnchorSectionBudgets = { -readonly [K in keyof typeof ANCHOR_SECTION_BUDGETS]: number };

/** The subset of watchdog state a lane mirrors, so a recovery anchor can carry it. */
export interface BotLaneWatchdogState {
  readonly healthStatus: string;
  readonly circuitState: string;
  readonly recoveryCount: number;
  readonly maxRecoveryAttempts: number;
  readonly faultKind: string | null;
  readonly lastErrorFingerprint: string | null;
  readonly lastErrorSummary: string | null;
  readonly nextRetryAt: string | null;
  readonly mutedUntil: string | null;
}

export interface SyncBotLaneInput {
  readonly threadId: ThreadId;
  readonly shell?: OrchestrationV2ThreadShell | undefined;
  readonly watchdog?: BotLaneWatchdogState | undefined;
  /** The supervision lane thread bound to this target; preserved when a later sync omits it. */
  readonly laneThreadId?: ThreadId | undefined;
  readonly flushReason?: string | undefined;
}

export type BotCompactionFlushReason =
  | "idle_compaction"
  | "manual_compaction"
  | "provider_compaction";

interface ParsedLane {
  readonly header: Readonly<Record<string, string>>;
  readonly sections: ReadonlyMap<string, string>;
}

interface LaneRunProgress {
  readonly latestRun: OrchestrationV2Run | undefined;
  readonly latestCheckpointId: string | null;
  readonly latestAssistantSummary: string | null;
  readonly firstUserSummary: string | null;
  /** The read hit its message limit, so the first user message may be older than the window. */
  readonly messageWindowFull: boolean;
}

/** Replaces characters Windows and POSIX resolve differently, then strips traversal segments. */
export function safeLaneFileName(threadId: string): string {
  const sanitized = threadId
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, "_")
    .replace(/\.\./g, "_")
    .replace(/^[./\\]+/, "");
  return `${sanitized.length === 0 ? "unknown" : sanitized}.md`;
}

function truncate(value: string, max: number): string {
  const normalized = value.trim().replace(/\r\n/g, "\n").replace(/\s+/g, " ");
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, max)}…`;
}

/** Keeps line breaks, unlike `truncate`, so a multi-line anchor section stays readable. */
function truncateBlock(value: string, max: number): string {
  const normalized = value.trim().replace(/\r\n/g, "\n");
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, Math.max(0, max - 1))}…`;
}

/** Rewrites only the flush metadata of a mirrored watchdog section. */
function withFlushMetadata(
  existing: string,
  updatedAt: string,
  flushReason: string,
): Array<string> {
  const kept = existing
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .filter((line) => !/^-\s*Last flush (?:at|reason):/u.test(line));
  kept.push(`- Last flush at: ${updatedAt}`);
  kept.push(`- Last flush reason: ${formatOrNone(flushReason)}`);
  return kept;
}

function parseLane(content: string): ParsedLane {
  const header: Record<string, string> = {};
  const sections = new Map<string, string>();
  let currentSection: string | null = null;
  let currentLines: Array<string> = [];
  const flushSection = () => {
    if (currentSection !== null) {
      sections.set(currentSection, currentLines.join("\n").trim());
    }
    currentLines = [];
  };
  for (const rawLine of content.replace(/\r\n/g, "\n").split("\n")) {
    const heading = /^##\s+(.+?)\s*$/.exec(rawLine);
    if (heading !== null) {
      flushSection();
      currentSection = heading[1]!;
      continue;
    }
    if (currentSection === null) {
      const bullet = /^-\s*([^:]+):\s*(.*)$/.exec(rawLine);
      if (bullet !== null) {
        header[bullet[1]!.trim()] = bullet[2]!.trim();
      }
      continue;
    }
    currentLines.push(rawLine);
  }
  flushSection();
  return { header, sections };
}

function readSection(lane: ParsedLane | null, name: string): string {
  if (lane === null) return "";
  return lane.sections.get(name)?.trim() ?? "";
}

function formatOrNone(value: string | null | undefined): string {
  const trimmed = value?.trim() ?? "";
  return trimmed.length === 0 ? "-" : trimmed;
}

function formatPullRequests(shell: OrchestrationV2ThreadShell | null): Array<string> {
  if (shell === null) return ["- (none)"];
  const links = threadPullRequestsOf(shell);
  if (links.length === 0) return ["- (none)"];
  return links.map((link) => {
    const state = link.snapshot?.state ?? "unknown";
    return `- ${link.repository}#${link.number} (${state}) ${link.url}`;
  });
}

export class BotLaneStateStore extends Context.Service<
  BotLaneStateStore,
  {
    readonly lanePathFor: (threadId: ThreadId) => Effect.Effect<string>;
    readonly readLane: (threadId: ThreadId) => Effect.Effect<BotLaneReadResult>;
    readonly syncLane: (input: SyncBotLaneInput) => Effect.Effect<BotLaneReadResult>;
    readonly flushBeforeCompaction: (
      threadId: ThreadId,
      reason: BotCompactionFlushReason,
    ) => Effect.Effect<BotLaneReadResult | null>;
    readonly buildRecoveryAnchor: (threadId: ThreadId) => Effect.Effect<string | null>;
    readonly setWatchdogStateReader: (
      reader: ((threadId: ThreadId) => Effect.Effect<BotLaneWatchdogState | null>) | null,
    ) => Effect.Effect<void>;
  }
>()("t3/assistant/BotLaneStateStore") {}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const random = yield* SecureRandom.SecureRandom;
  const mutex = yield* Semaphore.make(1);
  let watchdogStateReader:
    | ((threadId: ThreadId) => Effect.Effect<BotLaneWatchdogState | null>)
    | null = null;

  const setWatchdogStateReader: BotLaneStateStore["Service"]["setWatchdogStateReader"] = (reader) =>
    Effect.sync(() => {
      watchdogStateReader = reader;
    });

  const resolveLanesDir = Effect.fnUntraced(function* () {
    const scratchRoot = yield* managedFolders.scratchRoot;
    return Option.isSome(scratchRoot)
      ? path.join(scratchRoot.value, BOT_FOLDER, LANE_FOLDER)
      : path.resolve(config.baseDir, BOT_FOLDER, LANE_FOLDER);
  });

  // Pure path resolution helper called on every watchdog probe and covered by outer lane operations.
  const lanePathFor: BotLaneStateStore["Service"]["lanePathFor"] = Effect.fnUntraced(
    function* (threadId) {
      const lanesDir = path.resolve(yield* resolveLanesDir());
      const target = path.resolve(lanesDir, safeLaneFileName(String(threadId)));
      const prefix = lanesDir.endsWith(path.sep) ? lanesDir : `${lanesDir}${path.sep}`;
      if (!target.startsWith(prefix)) {
        return yield* Effect.die(new Error(`Bot lane path escapes lanes directory: ${target}`));
      }
      return target;
    },
  );

  const readLaneContent = Effect.fnUntraced(function* (targetPath: string) {
    const exists = yield* fileSystem.exists(targetPath).pipe(Effect.orElseSucceed(() => false));
    if (!exists) return null;
    const content = yield* fileSystem
      .readFileString(targetPath)
      .pipe(Effect.orElseSucceed(() => null));
    return content;
  });

  const readLane: BotLaneStateStore["Service"]["readLane"] = Effect.fn(
    "BotLaneStateStore.readLane",
  )(function* (threadId) {
    const targetPath = yield* lanePathFor(threadId);
    const content = yield* readLaneContent(targetPath);
    const stat =
      content === null
        ? null
        : yield* fileSystem.stat(targetPath).pipe(Effect.orElseSucceed(() => null));
    const mtime = stat === null ? null : Option.getOrNull(stat.mtime);
    return {
      threadId,
      path: targetPath,
      exists: content !== null,
      content,
      updatedAt: mtime === null ? null : IsoDateTime.make(mtime.toISOString()),
    };
  });

  const collectProgress = Effect.fnUntraced(function* (threadId: ThreadId) {
    const records = yield* projections
      .getThreadRecords(threadId, ["runs", "messages", "turnItems"], {
        latestRunLimit: 5,
        recentMessageLimit: RECENT_MESSAGE_LIMIT,
        turnItemTypes: ["compaction", "assistant_message"],
        turnItemStatuses: ["completed"],
      })
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) {
      return {
        latestRun: undefined,
        latestCheckpointId: null,
        latestAssistantSummary: null,
        firstUserSummary: null,
        messageWindowFull: false,
      } satisfies LaneRunProgress;
    }
    const latestRun = records.runs.reduce<OrchestrationV2Run | undefined>(
      (latest, run) => (latest === undefined || run.ordinal > latest.ordinal ? run : latest),
      undefined,
    );
    const users = records.messages
      .filter((message: OrchestrationV2ConversationMessage) => message.role === "user")
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
      );
    const assistants = records.messages
      .filter((message: OrchestrationV2ConversationMessage) => message.role === "assistant")
      .toSorted(
        (left, right) =>
          DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
      );
    return {
      latestRun,
      latestCheckpointId: latestRun?.checkpointId ?? null,
      latestAssistantSummary:
        assistants[0] === undefined ? null : truncate(assistants[0].text, SUMMARY_MAX_CHARS),
      firstUserSummary: users[0] === undefined ? null : truncate(users[0].text, GOAL_MAX_CHARS),
      messageWindowFull: records.messages.length >= RECENT_MESSAGE_LIMIT,
    } satisfies LaneRunProgress;
  });

  const renderLane = (input: {
    readonly threadId: ThreadId;
    readonly shell: OrchestrationV2ThreadShell | null;
    readonly existing: ParsedLane | null;
    readonly progress: LaneRunProgress;
    readonly watchdog: BotLaneWatchdogState | undefined;
    readonly laneThreadId: ThreadId | undefined;
    readonly flushReason: string | undefined;
    readonly updatedAt: string;
  }) => {
    const { threadId, shell, existing, progress, watchdog, flushReason, updatedAt } = input;
    // A watchdog-driven sync has no lane thread id of its own: keep the one already on disk.
    const laneThreadId = input.laneThreadId ?? existing?.header["Lane Thread ID"] ?? null;
    const existingGoal = readSection(existing, "Goal");
    const goal =
      existingGoal.length > 0
        ? existingGoal
        : [
            shell?.title ?? String(threadId),
            progress.firstUserSummary === null
              ? ""
              : `${
                  progress.messageWindowFull ? "Recent prompt" : "Initial prompt"
                }: ${progress.firstUserSummary}`,
          ]
            .filter((part) => part.trim().length > 0)
            .join("\n\n");
    const userConstraints = readSection(existing, "User Constraints");
    const runStatus = progress.latestRun?.status ?? "none";
    const progressLines = [
      `- Latest run: ${formatOrNone(progress.latestRun?.id ?? null)} (${runStatus})`,
      `- Latest checkpoint: ${formatOrNone(progress.latestCheckpointId)}`,
      `- Progress: ${formatOrNone(progress.latestAssistantSummary)}`,
    ];
    const existingWatchdog = readSection(existing, "Watchdog State");
    const watchdogLines =
      watchdog === undefined
        ? existingWatchdog.length > 0
          ? // A sync without watchdog details (compaction flush) must not erase health history.
            withFlushMetadata(existingWatchdog, updatedAt, formatOrNone(flushReason))
          : [
              "- Health: unknown",
              "- Circuit: unknown",
              "- Recovery: 0/0",
              "- Last fault: -",
              "- Last error fingerprint: -",
              "- Last error summary: -",
              "- Next retry at: -",
              "- Muted until: -",
              `- Last flush at: ${updatedAt}`,
              `- Last flush reason: ${formatOrNone(flushReason)}`,
            ]
        : [
            `- Health: ${watchdog.healthStatus}`,
            `- Circuit: ${watchdog.circuitState}`,
            `- Recovery: ${watchdog.recoveryCount}/${watchdog.maxRecoveryAttempts}`,
            `- Last fault: ${formatOrNone(watchdog.faultKind)}`,
            `- Last error fingerprint: ${formatOrNone(watchdog.lastErrorFingerprint)}`,
            `- Last error summary: ${formatOrNone(watchdog.lastErrorSummary)}`,
            `- Next retry at: ${formatOrNone(watchdog.nextRetryAt)}`,
            `- Muted until: ${formatOrNone(watchdog.mutedUntil)}`,
            `- Last flush at: ${updatedAt}`,
            `- Last flush reason: ${formatOrNone(flushReason)}`,
          ];
    return [
      `# Bot Lane: ${shell?.title ?? String(threadId)}`,
      "",
      `- Thread ID: ${String(threadId)}`,
      `- Lane Thread ID: ${formatOrNone(laneThreadId)}`,
      `- Project ID: ${shell === null ? "unknown" : String(shell.projectId)}`,
      `- Branch: ${formatOrNone(shell?.branch ?? null)}`,
      `- Status: ${shell?.status ?? "unknown"}`,
      `- Updated At: ${updatedAt}`,
      "",
      "## Goal",
      "",
      goal.trim().length === 0 ? "(none)" : goal.trim(),
      "",
      "## User Constraints",
      "",
      userConstraints.length === 0 ? "- (none)" : userConstraints,
      "",
      "## Linked Pull Requests",
      "",
      ...formatPullRequests(shell),
      "",
      "## Checkpoints & Progress",
      "",
      ...progressLines,
      "",
      "## Watchdog State",
      "",
      ...watchdogLines,
      "",
    ].join("\n");
  };

  const writeAtomically = Effect.fnUntraced(function* (targetPath: string, content: string) {
    const lanesDir = path.dirname(targetPath);
    yield* fileSystem.makeDirectory(lanesDir, { recursive: true });
    const suffix = yield* random.uuidV4().pipe(Effect.orElseSucceed(() => "fallback"));
    const tempPath = path.join(lanesDir, `.${path.basename(targetPath)}.${suffix}.tmp`);
    yield* fileSystem
      .writeFileString(tempPath, content)
      .pipe(
        Effect.tapError(() =>
          fileSystem.remove(tempPath, { force: true }).pipe(Effect.orElseSucceed(() => undefined)),
        ),
      );
    yield* fileSystem
      .rename(tempPath, targetPath)
      .pipe(
        Effect.tapError(() =>
          fileSystem.remove(tempPath, { force: true }).pipe(Effect.orElseSucceed(() => undefined)),
        ),
      );
  });

  const syncLane: BotLaneStateStore["Service"]["syncLane"] = Effect.fn(
    "BotLaneStateStore.syncLane",
  )(function* (input) {
    return yield* (
      mutex
        .withPermit(
          Effect.gen(function* () {
            const targetPath = yield* lanePathFor(input.threadId);
            const existingContent = yield* readLaneContent(targetPath);
            const existing = existingContent === null ? null : parseLane(existingContent);
            const shell =
              input.shell ??
              (yield* projections
                .getThreadShell(input.threadId)
                .pipe(Effect.orElseSucceed(() => null)));
            if (shell === null) {
              return {
                threadId: input.threadId,
                path: targetPath,
                exists: false,
                content: null,
                updatedAt: null,
              } satisfies BotLaneReadResult;
            }
            const progress = yield* collectProgress(input.threadId);
            const now = yield* DateTime.now;
            const updatedAt = DateTime.formatIso(now);
            const watchdog =
              input.watchdog !== undefined
                ? input.watchdog
                : watchdogStateReader !== null
                  ? ((yield* watchdogStateReader(input.threadId).pipe(
                      Effect.orElseSucceed(() => null),
                    )) ?? undefined)
                  : undefined;
            const content = renderLane({
              threadId: input.threadId,
              shell,
              existing,
              progress,
              watchdog,
              laneThreadId: input.laneThreadId,
              flushReason: input.flushReason,
              updatedAt,
            });
            yield* writeAtomically(targetPath, content);
            return {
              threadId: input.threadId,
              path: targetPath,
              exists: true,
              content,
              updatedAt: IsoDateTime.make(updatedAt),
            } satisfies BotLaneReadResult;
          }),
        )
        // A lane write failure must stay local: callers log and degrade instead of killing a fiber.
        .pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("Bot lane sync failed", {
                  threadId: input.threadId,
                  cause,
                }).pipe(
                  Effect.as({
                    threadId: input.threadId,
                    path: "",
                    exists: false,
                    content: null,
                    updatedAt: null,
                  } satisfies BotLaneReadResult),
                ),
          ),
        )
    );
  });

  const flushBeforeCompaction: BotLaneStateStore["Service"]["flushBeforeCompaction"] = Effect.fn(
    "BotLaneStateStore.flushBeforeCompaction",
  )(function* (threadId, reason) {
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null) return null;
    return yield* syncLane({ threadId, shell, flushReason: reason });
  });

  const buildRecoveryAnchorUnsafe = Effect.fnUntraced(function* (threadId: ThreadId) {
    let lane = yield* readLane(threadId);
    if (!lane.exists || lane.content === null) {
      const synced = yield* syncLane({ threadId, flushReason: "recovery_anchor" });
      lane = synced;
    }
    if (lane.content === null) return null;
    const parsed = parseLane(lane.content);
    const header = parsed.header;
    const goal = readSection(parsed, "Goal");
    const constraints = readSection(parsed, "User Constraints");
    const pullRequests = readSection(parsed, "Linked Pull Requests");
    const progress = readSection(parsed, "Checkpoints & Progress");
    const watchdog = readSection(parsed, "Watchdog State");

    const render = (budgets: AnchorSectionBudgets) =>
      [
        "<lane_state_anchor>",
        `Thread: ${header["Thread ID"] ?? String(threadId)} (${lane.path})`,
        `Branch: ${header["Branch"] ?? "-"}`,
        `Status: ${header["Status"] ?? "unknown"}`,
        "",
        "Goal:",
        goal.length === 0 ? "(none)" : truncateBlock(goal, budgets.goal),
        "",
        "User constraints:",
        constraints.length === 0 ? "(none)" : truncateBlock(constraints, budgets.constraints),
        "",
        "Linked pull requests:",
        pullRequests.length === 0 ? "(none)" : truncateBlock(pullRequests, budgets.pullRequests),
        "",
        "Progress:",
        progress.length === 0 ? "(none)" : truncateBlock(progress, budgets.progress),
        "",
        "Watchdog:",
        watchdog.length === 0 ? "(none)" : truncateBlock(watchdog, budgets.watchdog),
        "</lane_state_anchor>",
      ].join("\n");

    // Shrink section budgets until the whole anchor fits; the watchdog summary and the closing tag
    // are part of every rendering, so they can never be cut off by truncation.
    let budgets: AnchorSectionBudgets = { ...ANCHOR_SECTION_BUDGETS };
    let anchor = render(budgets);
    for (let guard = 0; anchor.length > LANE_ANCHOR_MAX_CHARS && guard < 16; guard += 1) {
      budgets = {
        goal: Math.floor(budgets.goal * 0.7),
        constraints: Math.floor(budgets.constraints * 0.7),
        pullRequests: Math.floor(budgets.pullRequests * 0.7),
        progress: Math.floor(budgets.progress * 0.7),
        watchdog: Math.floor(budgets.watchdog * 0.7),
      };
      anchor = render(budgets);
    }
    if (anchor.length <= LANE_ANCHOR_MAX_CHARS) return anchor;
    // Only a pathological header can get here; keep the closing tag even then.
    const tail = "\n</lane_state_anchor>";
    const head = anchor.slice(0, Math.max(0, LANE_ANCHOR_MAX_CHARS - tail.length - 1));
    return `${head}…${tail}`;
  });

  const buildRecoveryAnchor: BotLaneStateStore["Service"]["buildRecoveryAnchor"] = Effect.fn(
    "BotLaneStateStore.buildRecoveryAnchor",
  )(function* (threadId) {
    return yield* buildRecoveryAnchorUnsafe(threadId).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("Building a recovery anchor failed", { threadId, cause }).pipe(
              Effect.as(null),
            ),
      ),
    );
  });

  return BotLaneStateStore.of({
    lanePathFor,
    readLane,
    syncLane,
    flushBeforeCompaction,
    buildRecoveryAnchor,
    setWatchdogStateReader,
  });
});

export const layer = Layer.effect(BotLaneStateStore, make);
