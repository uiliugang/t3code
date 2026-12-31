import {
  AuthOrchestrationReadScope,
  BotDiagnosticsSummary,
  sanitizeServerVersion,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { fromJsonStringPretty } from "@t3tools/shared/schemaJson";

import { readLocalBotDiagnostics } from "../assistant/botDiagnosticsLocal.ts";
import * as ServerConfig from "../config.ts";
import { isServerOwnershipHeld } from "../serverOwnership.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { baseDirFlag, resolveCliAuthConfig, resolveCliStatePaths } from "./config.ts";

const LIVE_DIAGNOSTICS_TIMEOUT = Duration.seconds(10);
const encodePrettySummary = Schema.encodeEffect(fromJsonStringPretty(BotDiagnosticsSummary));

const formatCounts = (counts: Readonly<Record<string, number>>): string => {
  const entries = Object.entries(counts).toSorted(([left], [right]) => left.localeCompare(right));
  return entries.length === 0
    ? "(none)"
    : entries.map(([key, value]) => `${key}=${value}`).join(", ");
};

const formatNullable = (value: string | number | boolean | null): string =>
  value === null ? "-" : String(value);

const formatCountsOrUnavailable = (counts: Readonly<Record<string, number>> | null): string =>
  counts === null ? "unavailable" : formatCounts(counts);

/** Pure text renderer for `t3 bot status`, showing only the already-redacted summary. */
export function formatBotDiagnosticsText(summary: BotDiagnosticsSummary): string {
  const lines: Array<string> = [];
  lines.push(`Bot diagnostics`);
  lines.push(`  source: ${summary.source}`);
  lines.push(`  generated at: ${summary.generatedAt}`);
  lines.push(
    `  server: ${summary.server.running ? "running" : "stopped"}` +
      (summary.server.pid === null ? "" : ` pid=${summary.server.pid}`) +
      (summary.server.version === null ? "" : ` version=${summary.server.version}`),
  );

  const { bot } = summary;
  lines.push(`Bot`);
  lines.push(
    `  enabled=${bot.enabled} configured=${bot.configured} botThread=${formatNullable(bot.botThreadId)}`,
  );
  lines.push(`  globalSupervision=${bot.globalSupervision} autoRemediate=${bot.autoRemediate}`);
  lines.push(
    `  watchedThreads=${bot.watchedThreadCount} excludedThreads=${bot.excludedThreadCount} supervisedThreads=${formatNullable(bot.supervisedThreadCount)}`,
  );
  lines.push(`  supervisedStatuses: ${formatCountsOrUnavailable(bot.supervisedStatusCounts)}`);
  lines.push(
    `  pendingApprovals=${formatNullable(bot.pendingApprovalCount)} pendingUserInput=${formatNullable(bot.pendingUserInputCount)} watchedPullRequests=${formatNullable(bot.watchedPullRequestCount)}`,
  );
  lines.push(
    `  deliveryBlockers=${formatNullable(bot.openDeliveryBlockerCount)} (${formatCountsOrUnavailable(bot.deliveryBlockerReasonCounts)}) openTodos=${formatNullable(bot.openTodoCount)}`,
  );
  lines.push(
    `  memory: exists=${bot.memory.exists} active=${formatNullable(bot.memory.totalActive)} pinned=${formatNullable(bot.memory.pinnedCount)}`,
  );

  if (summary.watchdog === null) {
    lines.push(`Watchdog: unavailable`);
  } else {
    const watchdog = summary.watchdog;
    lines.push(`Watchdog`);
    lines.push(
      `  enabled=${watchdog.enabled} tier1IntervalSeconds=${formatNullable(watchdog.tier1IntervalSeconds)} tier2Enabled=${formatNullable(watchdog.tier2Enabled)} updatedAt=${formatNullable(watchdog.updatedAt)}`,
    );
    if (watchdog.botTarget !== null) {
      lines.push(
        `  botTarget: ${watchdog.botTarget.threadId} kind=${watchdog.botTarget.targetKind} health=${watchdog.botTarget.healthStatus} circuit=${watchdog.botTarget.circuitState} fault=${formatNullable(watchdog.botTarget.faultKind)} muted=${watchdog.botTarget.muted}`,
      );
    }
    lines.push(
      `  targets=${watchdog.targetCount} health: ${formatCounts(watchdog.healthCounts)} openCircuits=${watchdog.openCircuitCount} muted=${watchdog.mutedCount}`,
    );
    lines.push(
      `  recentLogs=${formatNullable(watchdog.recentLogCount)} (${formatCountsOrUnavailable(watchdog.recentLogActionCounts)})`,
    );
    lines.push(`  unhealthyTargets=${watchdog.unhealthyTargets.length}`);
    for (const target of watchdog.unhealthyTargets) {
      lines.push(
        `    - ${target.threadId} kind=${target.targetKind} health=${target.healthStatus} circuit=${target.circuitState} fault=${formatNullable(target.faultKind)} recovery=${target.recoveryCount}/${formatNullable(target.maxRecoveryAttempts)} tier2=${formatNullable(target.tier2Status)} muted=${target.muted} confirmation=${target.hasConfirmationReason} nextRetryAt=${formatNullable(target.nextRetryAt)} mutedUntil=${formatNullable(target.mutedUntil)}`,
      );
    }
  }

  if (summary.inbox === null) {
    lines.push(`Inbox: unavailable`);
  } else {
    const inbox = summary.inbox;
    lines.push(`Inbox`);
    lines.push(
      `  unresolved=${inbox.unresolvedCount} resolved=${formatNullable(inbox.resolvedCount)} byKind: ${formatCounts(inbox.byKind)}`,
    );
    for (const item of inbox.items) {
      lines.push(
        `    - ${item.id} kind=${item.kind} target=${formatNullable(item.targetThreadId)} lane=${formatNullable(item.laneThreadId)} createdAt=${formatNullable(item.createdAt)} fault=${formatNullable(item.watchdogFaultKind)} laneAttention=${formatNullable(item.laneAttentionReason)}`,
      );
    }
  }

  if (summary.lanes === null) {
    lines.push(`Lanes: unavailable`);
  } else {
    const lanes = summary.lanes;
    lines.push(`Lanes`);
    lines.push(
      `  routerContext=${formatNullable(lanes.routerContextTokens)}/${formatNullable(lanes.routerContextWindowTokens)} bypassed=${formatNullable(lanes.totalBypassedEventCount)} escalated=${formatNullable(lanes.totalEscalatedEventCount)}`,
    );
    lines.push(
      `  total=${lanes.totalLaneCount} active=${formatNullable(lanes.activeLaneCount)} failed=${formatNullable(lanes.failedLaneCount)} failedTargets=${formatNullable(lanes.failedTargetCount)} byStatus: ${formatCountsOrUnavailable(lanes.byLaneStatus)}`,
    );
    for (const lane of lanes.items) {
      lines.push(
        `    - target=${lane.targetThreadId} lane=${formatNullable(lane.laneThreadId)} exists=${formatNullable(lane.laneExists)} status=${formatNullable(lane.laneStatus)} targetStatus=${formatNullable(lane.targetStatus)} bypassed=${formatNullable(lane.bypassedEventCount)} escalated=${formatNullable(lane.escalatedEventCount)} lastEventAt=${formatNullable(lane.lastEventAt)} fileUpdatedAt=${formatNullable(lane.fileUpdatedAt)}`,
      );
    }
  }

  return lines.join("\n");
}

// Only a reachable server on the current schema gets a short-lived CLI session, revoked on exit. Offline and preflight fallbacks write nothing.
const readLiveBotDiagnostics = Effect.fn("cli.bot.readLiveDiagnostics")(function* (
  origin: string,
  config: ServerConfig.ServerConfig["Service"],
  quietLogs: boolean,
  noiseOnly: boolean,
) {
  const minimumLogLevel = quietLogs ? "Error" : config.logLevel;
  const EnvironmentAuth = yield* Effect.promise(() => import("../auth/EnvironmentAuth.ts"));
  const { readNoiseBotDiagnostics, serverClient } = yield* Effect.promise(
    () => import("./runningServer.ts"),
  );
  return yield* Effect.gen(function* () {
    if (noiseOnly) return yield* readNoiseBotDiagnostics(origin);
    const client = yield* serverClient(origin, [AuthOrchestrationReadScope]);
    return yield* client.bot.diagnostics({ headers: {} });
  }).pipe(
    Effect.timeout(LIVE_DIAGNOSTICS_TIMEOUT),
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, minimumLogLevel),
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

export const botStatusCommand = Command.make("status", {
  baseDir: baseDirFlag,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print JSON instead of text."),
    Flag.withDefault(false),
  ),
  offline: Flag.Boolean("offline").pipe(
    Flag.withDescription("Read local Bot files only, without contacting a running server."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Show read-only, redacted Bot status and diagnostics."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      // Resolve locations without resolving full server config, so neither --offline nor a
      // stopped server ever probes or reserves a network port.
      const { baseDir, derivedPaths } = yield* resolveCliStatePaths(flags);
      // Always quiet at Error: a corrupt runtime-state file must not echo local paths or decode
      // errors to stderr in text mode.
      const runtimeState = yield* readLiveServerRuntimeState(
        derivedPaths.serverRuntimeStatePath,
      ).pipe(Effect.provideService(References.MinimumLogLevel, "Error"));
      // A lock-aware record whose owner does not hold the lock is a stale PID, not a server.
      // Checked only online: --offline stays strictly file-only and never opens the lock.
      const staleRuntimeState =
        !flags.offline &&
        Option.isSome(runtimeState) &&
        runtimeState.value.ownerId !== undefined &&
        !isServerOwnershipHeld(derivedPaths.serverRuntimeStatePath);
      const liveRuntimeState = staleRuntimeState ? Option.none() : runtimeState;
      const running = Option.isSome(liveRuntimeState);
      const server: BotDiagnosticsSummary["server"] = {
        running,
        pid: running ? liveRuntimeState.value.pid : null,
        version: running ? sanitizeServerVersion(liveRuntimeState.value.serverVersion) : null,
      };

      let summary: BotDiagnosticsSummary | undefined;
      if (running && !flags.offline) {
        summary = yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { dbPath, secretsDir, environmentIdPath } = derivedPaths;
          if (!(yield* fs.exists(dbPath)) || !(yield* fs.exists(secretsDir))) return;

          // The auth layer initializes missing identity files and replaces empty secrets.
          if ((yield* fs.stat(environmentIdPath)).type !== "File") return;
          if ((yield* fs.readFileString(environmentIdPath)).trim().length === 0) return;
          const requiredFiles = [path.join(secretsDir, "server-signing-key.bin")];
          const { origin, noiseOnly } = liveRuntimeState.value;
          if (noiseOnly) {
            const { noiseHostKeyName } = yield* Effect.promise(
              () => import("../auth/noiseHostIdentity.ts"),
            );
            requiredFiles.push(path.join(secretsDir, `${noiseHostKeyName}.bin`));
          }
          for (const file of requiredFiles) {
            const stat = yield* fs.stat(file);
            if (stat.type !== "File" || stat.size === 0n) return;
          }

          const client = HttpClient.withScope(yield* HttpClient.HttpClient);
          const probe = yield* client
            .execute(HttpClientRequest.get(`${origin}/api/bot/diagnostics`))
            .pipe(
              Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
              Effect.timeout(Duration.seconds(2)),
              Effect.scoped,
            );
          if (probe.status !== (noiseOnly ? 403 : 401)) return;

          // Even a read-only SQLite connection creates missing WAL sidecars in a writable directory.
          const resolvedDbPath = yield* fs.realPath(dbPath);
          if (
            !(yield* fs.exists(`${resolvedDbPath}-wal`)) ||
            !(yield* fs.exists(`${resolvedDbPath}-shm`))
          )
            return;
          const [NodeSqliteClient, SqlClient, { checkMigrations, BUILD_MIGRATION_HEAD }] =
            yield* Effect.promise(() =>
              Promise.all([
                import("@t3tools/shared/nodeSqliteClient"),
                import("effect/sql/SqlClient"),
                import("../persistence/Migrations.ts"),
              ]),
            );
          const ready = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const [mode] = yield* sql<{ journal_mode: string }>`PRAGMA journal_mode`;
            if (mode?.journal_mode !== "wal") return false;
            const { latest, preview, outboxConflict } = yield* checkMigrations();
            if (latest !== BUILD_MIGRATION_HEAD || preview || outboxConflict) return false;
            const tables = yield* sql`
              SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'auth_sessions'
            `;
            return tables.length > 0;
          }).pipe(
            Effect.provide(NodeSqliteClient.layer({ filename: resolvedDbPath, readonly: true })),
            Effect.provideService(References.MinimumLogLevel, "Error"),
          );
          if (!ready) return;

          const config = yield* resolveCliAuthConfig(flags, logLevel, {
            quietLogs: flags.json,
            prepareDirectories: false,
            selectAutomaticPort: (preferred) => Effect.succeed(preferred),
          });
          // SessionStore registers a persistent admin session for a configured dev token.
          const { devAuthToken: _ignoredDevAuthToken, ...diagnosticsConfig } = config;
          return yield* readLiveBotDiagnostics(
            origin,
            diagnosticsConfig,
            flags.json,
            noiseOnly === true,
          );
        }).pipe(
          Effect.catchCauseIf(
            (cause) => !Cause.hasInterruptsOnly(cause),
            () => Effect.undefined,
          ),
        );
      }
      if (summary === undefined) {
        summary = yield* readLocalBotDiagnostics({
          baseDir,
          settingsPath: derivedPaths.settingsPath,
          server,
        });
      }

      if (flags.json) {
        yield* Console.log(yield* encodePrettySummary(summary));
        return;
      }
      yield* Console.log(formatBotDiagnosticsText(summary));
    }),
  ),
);

export const botCommand = Command.make("bot").pipe(
  Command.withDescription("Inspect Bot status and diagnostics."),
  Command.withSubcommands([botStatusCommand]),
);
