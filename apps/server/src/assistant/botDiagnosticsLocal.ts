import {
  BOT_ROUTER_INBOX_KIND_PRIORITY,
  type BotDiagnosticsInboxItem,
  type BotDiagnosticsLaneItem,
  type BotDiagnosticsSummary,
  type BotDiagnosticsWatchdogTarget,
  BotWatchdogCircuitState,
  type BotWatchdogFaultKind,
  BotWatchdogHealthStatus,
  BotWatchdogTargetKind,
  DEFAULT_SERVER_SETTINGS,
  IsoDateTime,
  OrchestrationV2ShellThreadStatus,
  isSafeBotDiagnosticsIdentifier,
  sanitizeIsoDateTime,
  sanitizeServerVersion,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { decodePersistedServerSettingsForDiagnostics } from "../serverSettings.ts";
import {
  decodeInboxState,
  decodeWatchdogState,
  isValidPersistedMillis,
} from "./botPersistedSchemas.ts";

const MAX_INBOX_ITEMS = 20;
const MAX_UNHEALTHY_TARGETS = 20;
const MAX_LANE_ITEMS = 20;

const decodeShellThreadStatus = Schema.decodeUnknownOption(OrchestrationV2ShellThreadStatus);

interface LocalBotSettings {
  readonly botEnabled: boolean;
  readonly botThreadId: string | null;
  readonly botGlobalSupervision: boolean;
  readonly botAutoRemediate: boolean;
  readonly botWatchedThreadIds: ReadonlyArray<string>;
  readonly botExcludedThreadIds: ReadonlyArray<string>;
}

const defaultBotSettings: LocalBotSettings = {
  botEnabled: DEFAULT_SERVER_SETTINGS.botEnabled,
  botThreadId: null,
  botGlobalSupervision: DEFAULT_SERVER_SETTINGS.botGlobalSupervision,
  botAutoRemediate: DEFAULT_SERVER_SETTINGS.botAutoRemediate,
  botWatchedThreadIds: DEFAULT_SERVER_SETTINGS.botWatchedThreadIds,
  botExcludedThreadIds: DEFAULT_SERVER_SETTINGS.botExcludedThreadIds,
};

/** A rejected or unreadable settings file keeps opt-in behaviour off. */
const failClosedBotSettings: LocalBotSettings = {
  botEnabled: false,
  botThreadId: null,
  botGlobalSupervision: false,
  botAutoRemediate: true,
  botWatchedThreadIds: [],
  botExcludedThreadIds: [],
};

function isoFromMillis(ms: number | null | undefined): IsoDateTime | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  return Option.match(DateTime.make(ms), {
    onNone: () => null,
    onSome: (date) => sanitizeIsoDateTime(DateTime.formatIso(date)),
  });
}

function safeIdentifierOrNull(value: string | null | undefined): string | null {
  return isSafeBotDiagnosticsIdentifier(value) ? value : null;
}

function safeStatusOrNull(value: unknown): OrchestrationV2ShellThreadStatus | null {
  return typeof value === "string" ? Option.getOrNull(decodeShellThreadStatus(value)) : null;
}

interface EffectivePersistedWatchdogTarget {
  readonly row: {
    readonly threadId: string;
    readonly targetKind: BotWatchdogTargetKind;
    readonly healthStatus: BotWatchdogHealthStatus;
    readonly circuitState: BotWatchdogCircuitState;
    readonly faultKind: BotWatchdogFaultKind | null;
    readonly recoveryCount: number;
    readonly nextRetryAtMs: number | null;
    readonly mutedUntilMs: number | null;
    readonly confirmationReason: string | null;
    readonly lastRecoveredAtMs: number | null;
  };
  readonly healthStatus: BotWatchdogHealthStatus;
  readonly muted: boolean;
  readonly mutedUntil: IsoDateTime | null;
}

/** Mirrors `BotWatchdogService.targetStateFromPersisted` so expired mutes never read as muted. */
function resolvePersistedWatchdogTarget(
  row: EffectivePersistedWatchdogTarget["row"],
  nowMs: number,
): EffectivePersistedWatchdogTarget {
  const mutedUntilIso = isoFromMillis(row.mutedUntilMs);
  const mutedUntil =
    mutedUntilIso !== null && row.mutedUntilMs !== null && row.mutedUntilMs > nowMs
      ? mutedUntilIso
      : null;
  const healthStatus: BotWatchdogHealthStatus =
    mutedUntil !== null
      ? "muted"
      : row.healthStatus === "muted"
        ? row.circuitState === "open"
          ? "circuit_open"
          : "healthy"
        : row.healthStatus;
  return { row, healthStatus, muted: mutedUntil !== null, mutedUntil };
}

function sanitizeLocalWatchdogTarget(
  effective: EffectivePersistedWatchdogTarget,
): BotDiagnosticsWatchdogTarget {
  const { row } = effective;
  return {
    threadId: row.threadId,
    targetKind: row.targetKind,
    healthStatus: effective.healthStatus,
    circuitState: row.circuitState,
    faultKind: row.faultKind ?? null,
    recoveryCount: row.recoveryCount ?? 0,
    maxRecoveryAttempts: null,
    tier2Status: null,
    muted: effective.muted,
    hasConfirmationReason:
      row.confirmationReason !== undefined &&
      row.confirmationReason !== null &&
      row.confirmationReason.trim().length > 0,
    nextRetryAt: isoFromMillis(row.nextRetryAtMs),
    mutedUntil: effective.mutedUntil,
    lastCheckedAt: null,
    lastRecoveredAt: isoFromMillis(row.lastRecoveredAtMs),
  };
}

function incrementCount(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

interface ParsedLaneHeader {
  readonly targetThreadId: string | null;
  readonly laneThreadId: string | null;
  readonly targetStatus: OrchestrationV2ShellThreadStatus | null;
  readonly updatedAt: string | null;
}

/** Reads only the header bullets; Goal, Constraints, Progress and Watchdog sections are ignored. */
function parseLaneHeader(content: string): ParsedLaneHeader | null {
  const header: Record<string, string> = {};
  for (const rawLine of content.replace(/\r\n/g, "\n").split("\n")) {
    if (/^##\s/.test(rawLine)) break;
    const bullet = /^-\s*([^:]+):\s*(.*)$/.exec(rawLine);
    if (bullet !== null) {
      header[bullet[1]!.trim()] = bullet[2]!.trim();
    }
  }
  const rawTargetThreadId = header["Thread ID"]?.trim() ?? "";
  if (rawTargetThreadId.length === 0) return null;
  // A tampered lane file must not inject paths, URLs or free text into diagnostics.
  const targetThreadId = safeIdentifierOrNull(rawTargetThreadId);
  const rawLaneThreadId = header["Lane Thread ID"]?.trim() ?? "";
  const laneThreadId =
    rawLaneThreadId.length > 0 && rawLaneThreadId !== "-"
      ? safeIdentifierOrNull(rawLaneThreadId)
      : null;
  // `- Status:` is the target thread status; the lane itself has no persisted status here.
  const rawStatus = header["Status"]?.trim() ?? "";
  const targetStatus =
    rawStatus.length > 0 && rawStatus !== "-" ? safeStatusOrNull(rawStatus) : null;
  return {
    targetThreadId,
    laneThreadId,
    targetStatus,
    updatedAt: header["Updated At"] ?? "",
  };
}

const readTextOrNull = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(filePath).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return null;
  const contents = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => null));
  return contents;
});

const readMtimeIso = Effect.fnUntraced(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const stat = yield* fs.stat(filePath).pipe(Effect.orElseSucceed(() => null));
  if (stat === null) return null;
  const mtime = Option.getOrNull(stat.mtime);
  return mtime === null ? null : sanitizeIsoDateTime(mtime.toISOString());
});

/**
 * Read-only local diagnostics: parses persisted Bot files without opening SQLite,
 * writing anything, or taking any lock.
 */
export const readLocalBotDiagnostics = Effect.fn("Bot.readLocalDiagnostics")(function* (input: {
  readonly baseDir: string;
  readonly settingsPath: string;
  readonly server: BotDiagnosticsSummary["server"];
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* DateTime.now;
  const nowMs = DateTime.toEpochMillis(now);

  const server = {
    ...input.server,
    version: sanitizeServerVersion(input.server.version),
  };
  const settingsRead = yield* Effect.result(fs.readFileString(input.settingsPath));
  let botSettings: LocalBotSettings;
  if (Result.isFailure(settingsRead)) {
    const failure = settingsRead.failure as {
      readonly reason?: { readonly _tag?: unknown } | undefined;
    };
    const reasonTag =
      typeof failure === "object" && failure !== null ? failure.reason?._tag : undefined;
    // A missing settings file uses defaults; permission or IO errors fail closed.
    botSettings = reasonTag === "NotFound" ? defaultBotSettings : failClosedBotSettings;
  } else {
    const decoded = decodePersistedServerSettingsForDiagnostics(settingsRead.success);
    botSettings =
      decoded === null
        ? failClosedBotSettings
        : {
            botEnabled: decoded.botEnabled,
            botThreadId: decoded.botThreadId,
            botGlobalSupervision: decoded.botGlobalSupervision,
            botAutoRemediate: decoded.botAutoRemediate,
            botWatchedThreadIds: decoded.botWatchedThreadIds,
            botExcludedThreadIds: decoded.botExcludedThreadIds,
          };
  }
  const safeBotThreadId = safeIdentifierOrNull(botSettings.botThreadId);

  const scratchBotDir = path.join(input.baseDir, "scratch", "bot");
  const fallbackBotDir = path.join(input.baseDir, "bot");
  const workspaceDir = (yield* fs.exists(scratchBotDir).pipe(Effect.orElseSucceed(() => false)))
    ? scratchBotDir
    : fallbackBotDir;

  const memoryExists = yield* fs
    .exists(path.join(workspaceDir, "MEMORY.md"))
    .pipe(Effect.orElseSucceed(() => false));

  let watchdog: BotDiagnosticsSummary["watchdog"] = null;
  const watchdogPath = path.join(workspaceDir, "watchdog-state.json");
  const watchdogRaw = yield* readTextOrNull(watchdogPath);
  if (watchdogRaw !== null) {
    const decoded = Option.getOrNull(decodeWatchdogState(watchdogRaw));
    // A corrupt or unsupported-version state file is unavailable diagnostics, never healthy zeroes.
    if (decoded !== null) {
      const rows = decoded.targets;
      const botTargetRow = rows.find(
        (row) => row.targetKind === "bot_router" && isSafeBotDiagnosticsIdentifier(row.threadId),
      );
      const targetRows = rows
        .filter((row) => row.targetKind !== "bot_router")
        .map((row) => resolvePersistedWatchdogTarget(row, nowMs));
      const healthCounts: Record<string, number> = {};
      for (const target of targetRows) incrementCount(healthCounts, target.healthStatus);
      const unhealthyTargets = targetRows
        .filter(
          (target) =>
            isSafeBotDiagnosticsIdentifier(target.row.threadId) &&
            (target.healthStatus !== "healthy" ||
              target.row.circuitState === "open" ||
              target.muted),
        )
        .slice(0, MAX_UNHEALTHY_TARGETS)
        .map(sanitizeLocalWatchdogTarget);
      watchdog = {
        enabled: botSettings.botEnabled,
        tier1IntervalSeconds: null,
        tier2Enabled: null,
        updatedAt: yield* readMtimeIso(watchdogPath),
        botTarget:
          botTargetRow === undefined
            ? null
            : sanitizeLocalWatchdogTarget(resolvePersistedWatchdogTarget(botTargetRow, nowMs)),
        targetCount: targetRows.length,
        healthCounts,
        openCircuitCount: targetRows.filter((target) => target.row.circuitState === "open").length,
        mutedCount: targetRows.filter((target) => target.muted).length,
        unhealthyTargets,
        recentLogCount: null,
        recentLogActionCounts: null,
      };
    }
  }

  let inbox: BotDiagnosticsSummary["inbox"] = null;
  const inboxPath = path.join(workspaceDir, "router-inbox-state.json");
  const inboxRaw = yield* readTextOrNull(inboxPath);
  if (inboxRaw !== null) {
    const decoded = Option.getOrNull(decodeInboxState(inboxRaw));
    if (decoded !== null) {
      const entries = decoded.entries;
      const byKind: Record<string, number> = {};
      const unresolved: Array<{
        readonly item: BotDiagnosticsInboxItem;
        readonly createdAtMs: number;
      }> = [];
      let resolvedCount = 0;
      let unresolvedCount = 0;
      for (const entry of entries) {
        if (!isValidPersistedMillis(entry.createdAtMs)) continue;
        if (entry.resolvedAtMs !== null) {
          resolvedCount += 1;
          continue;
        }
        unresolvedCount += 1;
        incrementCount(byKind, entry.kind);
        if (!isSafeBotDiagnosticsIdentifier(entry.id)) continue;
        unresolved.push({
          createdAtMs: entry.createdAtMs,
          item: {
            id: entry.id,
            kind: entry.kind,
            targetThreadId: safeIdentifierOrNull(entry.targetThreadId),
            laneThreadId: safeIdentifierOrNull(entry.laneThreadId),
            createdAt: isoFromMillis(entry.createdAtMs),
            watchdogFaultKind: entry.watchdog?.faultKind ?? null,
            laneAttentionReason: entry.laneAttention?.reason ?? null,
          },
        });
      }
      // Match the live overview ordering: priority ascending, newest first within a priority.
      unresolved.sort(
        (left, right) =>
          BOT_ROUTER_INBOX_KIND_PRIORITY[left.item.kind] -
            BOT_ROUTER_INBOX_KIND_PRIORITY[right.item.kind] || right.createdAtMs - left.createdAtMs,
      );
      inbox = {
        unresolvedCount,
        resolvedCount,
        byKind,
        items: unresolved.slice(0, MAX_INBOX_ITEMS).map((entry) => entry.item),
      };
    }
  }

  let lanes: BotDiagnosticsSummary["lanes"] = null;
  const lanesDir = path.join(workspaceDir, "lanes");
  const lanesDirExists = yield* fs.exists(lanesDir).pipe(Effect.orElseSucceed(() => false));
  if (lanesDirExists) {
    const fileNames = (yield* fs.readDirectory(lanesDir).pipe(Effect.orElseSucceed(() => [])))
      .filter((name) => name.endsWith(".md") && !name.startsWith("."))
      .toSorted();
    const items: Array<BotDiagnosticsLaneItem> = [];
    let failedTargetCount = 0;
    let parsedLaneCount = 0;
    for (const fileName of fileNames) {
      const contents = yield* fs
        .readFileString(path.join(lanesDir, fileName))
        .pipe(Effect.orElseSucceed(() => null));
      if (contents === null) continue;
      const header = parseLaneHeader(contents);
      if (header === null) continue;
      parsedLaneCount += 1;
      // A lane file only records the target thread and its status; live lane state is unavailable.
      if (header.targetStatus === "failed") failedTargetCount += 1;
      if (header.targetThreadId === null || items.length >= MAX_LANE_ITEMS) continue;
      items.push({
        targetThreadId: header.targetThreadId,
        laneThreadId: header.laneThreadId,
        laneExists: null,
        laneStatus: null,
        targetStatus: header.targetStatus,
        bypassedEventCount: null,
        escalatedEventCount: null,
        lastEventAt: null,
        fileUpdatedAt: sanitizeIsoDateTime(header.updatedAt),
      });
    }
    lanes = {
      routerContextTokens: null,
      routerContextWindowTokens: null,
      totalBypassedEventCount: null,
      totalEscalatedEventCount: null,
      totalLaneCount: parsedLaneCount,
      activeLaneCount: null,
      failedLaneCount: null,
      failedTargetCount,
      byLaneStatus: null,
      items,
    };
  }

  const generatedAt = IsoDateTime.make(DateTime.formatIso(now));

  return {
    source: "local-files" as const,
    generatedAt,
    server,
    bot: {
      enabled: botSettings.botEnabled,
      configured: safeBotThreadId !== null,
      botThreadId: safeBotThreadId,
      globalSupervision: botSettings.botGlobalSupervision,
      autoRemediate: botSettings.botAutoRemediate,
      watchedThreadCount: botSettings.botWatchedThreadIds.length,
      excludedThreadCount: botSettings.botExcludedThreadIds.length,
      supervisedThreadCount: null,
      supervisedStatusCounts: null,
      pendingApprovalCount: null,
      pendingUserInputCount: null,
      watchedPullRequestCount: null,
      openDeliveryBlockerCount: null,
      deliveryBlockerReasonCounts: null,
      openTodoCount: null,
      memory: {
        exists: memoryExists,
        totalActive: null,
        pinnedCount: null,
      },
    },
    watchdog,
    inbox,
    lanes,
  };
});
