// oxlint-disable effecttsgo/node-builtin-import -- Control token temp files outside $HOME require node:os and node:crypto for secure token/id generation.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import {
  APKSIM_DEVICE_HOST_ID,
  APKSIM_DEVICE_HOST_LABEL,
  type ApksimDeviceHostSummary,
  type DeviceActionInput,
  DeviceActionUnavailableError,
  type DeviceAppearance,
  DeviceBootError,
  type DeviceForegroundApp,
  type DeviceHostSummary,
  DeviceHostUnavailableError,
  type DeviceId,
  DeviceOperationError,
  type DevicePlatform,
  type DevicePlatformAvailability,
  type DeviceSettings,
  type DeviceTextSize,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  resolveNodeExecutable,
  type NodeRuntimeUnavailableError,
} from "@t3tools/shared/nodeRuntime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { bindApksimAgentLauncher } from "./ApksimAgentLauncher.ts";
import {
  discoverWorkspaceApks,
  isMacOsSandboxBlockedApkPath,
  resolveApksimBinary,
  runApksimCompat,
} from "./ApksimBinary.ts";
import {
  type ApksimBridgeDeviceHandle,
  type ApksimBridgeServer,
  startApksimBridgeServer,
} from "./ApksimBridgeServer.ts";
import {
  type ApksimControlSession,
  type ApksimInfo,
  connectApksimControl,
} from "./ApksimControlClient.ts";
import { ensureDeviceDirectory } from "./DeviceDirectory.ts";
import * as DeviceHost from "./DeviceHost.ts";

export interface ApksimDeviceHostConfig {
  readonly binaryPath: string;
  readonly forceKillAfter?: Duration.Input | undefined;
}

type ApksimPresetKey = "phone" | "foldable" | "tablet";

interface ApksimPreset {
  readonly id: DeviceId;
  readonly preset: ApksimPresetKey;
  readonly name: string;
  readonly width: number;
  readonly height: number;
}

const APKSIM_ANDROID_VERSION = "Android 17";
const MAX_APKSIM_INSTANCES = 8;
const MAX_RECENT_LOG_LINES = 200;
const MAX_LAUNCH_STDERR_LINES = 40;
const MAX_BOOT_DIAGNOSTICS_CHARS = 2_000;
const APKSIM_START_TIMEOUT = Duration.seconds(30);
const DEFAULT_FORCE_KILL_AFTER = Duration.seconds(5);
const TOKEN_FILE_PREFIX = "t3-apksim-token-";
const QEMU_FALLBACK_HINT =
  "If this APK cannot run in apksim, fall back to a local QEMU Android emulator.";

const CONTROL_PORT_RE = /\[apksim\]\s+control\s+port\s+(\d+)\b/;
// Match both `[apksim] adb port <M>` and apksim 0.102.0's `[apksim] adb device on localhost:<M>`.
const ADB_PORT_RE = /\[apksim\]\s+(?:adb\s+port\s+(\d+)|adb\s+device\s+on\s+localhost:(\d+))\b/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
const LAT_LNG_RE = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\b/;

const APKSIM_PRESETS: ReadonlyArray<ApksimPreset> = [
  {
    id: "apksim:phone" as DeviceId,
    preset: "phone",
    name: "apksim Phone",
    width: 822,
    height: 1782,
  },
  {
    id: "apksim:foldable" as DeviceId,
    preset: "foldable",
    name: "apksim Foldable",
    width: 1682,
    height: 1402,
  },
  {
    id: "apksim:tablet" as DeviceId,
    preset: "tablet",
    name: "apksim Tablet",
    width: 2560,
    height: 1600,
  },
];

const CATALOG_DEVICES: ReadonlyArray<DeviceHost.HostDevice> = APKSIM_PRESETS.map((preset) => ({
  id: preset.id,
  platform: "android",
  name: preset.name,
  version: APKSIM_ANDROID_VERSION,
  booted: false,
  physical: false,
}));

const TEXT_SIZE_SCALE: Readonly<Record<DeviceTextSize, string>> = {
  small: "0.85",
  default: "1.0",
  large: "1.15",
  "extra-large": "1.3",
};

const ANDROID_PERMISSIONS: Readonly<Record<string, ReadonlyArray<string>>> = {
  camera: ["android.permission.CAMERA"],
  microphone: ["android.permission.RECORD_AUDIO"],
  photos: ["android.permission.READ_MEDIA_IMAGES", "android.permission.READ_EXTERNAL_STORAGE"],
  contacts: ["android.permission.READ_CONTACTS", "android.permission.WRITE_CONTACTS"],
  calendar: ["android.permission.READ_CALENDAR", "android.permission.WRITE_CALENDAR"],
  location: [
    "android.permission.ACCESS_FINE_LOCATION",
    "android.permission.ACCESS_COARSE_LOCATION",
  ],
  notifications: ["android.permission.POST_NOTIFICATIONS"],
  motion: ["android.permission.ACTIVITY_RECOGNITION"],
};

const InstanceLedgerEntry = Schema.Struct({
  instanceId: Schema.String,
  pid: Schema.Int,
  commandMarker: Schema.String,
  tokenFile: Schema.String,
});

const InstanceLedgerFile = Schema.Struct({
  instances: Schema.Array(InstanceLedgerEntry),
});

const decodeInstanceLedger = Schema.decodeUnknownEffect(Schema.fromJsonString(InstanceLedgerFile));
const encodeInstanceLedger = Schema.encodeUnknownEffect(Schema.fromJsonString(InstanceLedgerFile));

interface RunningBridge {
  readonly bridge: ApksimBridgeServer;
  readonly scope: Scope.Closeable;
  readonly nodePath: string;
}

interface SpawnedApksimProcess {
  readonly pid: number;
  readonly child: ChildProcessSpawner.ChildProcessHandle;
  readonly scope: Scope.Closeable;
  readonly control: ApksimControlSession;
  readonly controlPort: number;
  readonly getAdbPort: () => number | null;
  readonly tokenFile: string;
  readonly commandMarker: string;
}

interface TrackedApksimSettings {
  appearance?: DeviceAppearance;
  textSize?: DeviceTextSize;
  reduceMotion?: boolean;
  networkEnabled?: boolean;
  location?: { readonly latitude: number; readonly longitude: number } | null;
}

interface ApksimInstance {
  readonly id: DeviceId;
  readonly preset: ApksimPreset;
  readonly loadLock: Semaphore.Semaphore;
  workspaceRoot: string | undefined;
  loadedApk: string | null;
  process: SpawnedApksimProcess | null;
  width: number;
  height: number;
  readonly recentLogs: Array<string>;
  settings: TrackedApksimSettings;
  removed: boolean;
}

const isInsideDirectory = (
  path: Path.Path,
  candidate: string,
  parent: string,
  platform: NodeJS.Platform,
): boolean => {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedParent = path.resolve(parent);
  if (platform === "darwin") {
    const lowerCandidate = resolvedCandidate.toLowerCase();
    const lowerParent = resolvedParent.toLowerCase();
    return lowerCandidate === lowerParent || lowerCandidate.startsWith(`${lowerParent}${path.sep}`);
  }
  return (
    resolvedCandidate === resolvedParent ||
    resolvedCandidate.startsWith(`${resolvedParent}${path.sep}`)
  );
};

const resolveTokenTempDir = (
  path: Path.Path,
  platform: NodeJS.Platform,
  effectiveHome: string,
): string | null => {
  const isUsable = (dir: string): boolean => {
    const resolved = path.resolve(dir);
    return (
      resolved.length > 0 &&
      !/\s/.test(resolved) &&
      (effectiveHome.length === 0 || !isInsideDirectory(path, resolved, effectiveHome, platform))
    );
  };
  const osTmp = NodeOS.tmpdir();
  if (isUsable(osTmp)) return path.resolve(osTmp);
  if (platform !== "win32" && isUsable("/tmp")) return "/tmp";
  return null;
};

const expandTildePath = (filePath: string, homeDir: string): string => {
  if (homeDir.length === 0) return filePath;
  if (filePath === "~") return homeDir;
  if (filePath.startsWith("~/")) return `${homeDir}/${filePath.slice(2)}`;
  return filePath;
};

const parsePortNumber = (raw: string | undefined): number | null => {
  if (raw === undefined) return null;
  const port = Number(raw);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
};

const clampChars = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text
    .slice(0, maxChars - 1)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd()}…`;
};

const buildBootDiagnostics = (input: {
  readonly detail?: string | undefined;
  readonly compatReport?: string | null | undefined;
  readonly recentStderr?: ReadonlyArray<string> | undefined;
}): string => {
  const sections: Array<string> = [];
  if (input.detail && input.detail.trim().length > 0) {
    sections.push(clampChars(input.detail.trim(), 300));
  }
  if (input.compatReport && input.compatReport.trim().length > 0) {
    sections.push(`Compatibility check:\n${clampChars(input.compatReport.trim(), 900)}`);
  }
  if (input.recentStderr && input.recentStderr.length > 0) {
    const stderrText = input.recentStderr.slice(-20).join("\n").trim();
    if (stderrText.length > 0) {
      sections.push(`Recent apksim stderr:\n${clampChars(stderrText, 600)}`);
    }
  }
  sections.push(QEMU_FALLBACK_HINT);
  return clampChars(sections.join("\n\n"), MAX_BOOT_DIAGNOSTICS_CHARS);
};

const textSizeFromScale = (scale: number): DeviceTextSize => {
  if (scale <= 0.9) return "small";
  if (scale >= 1.25) return "extra-large";
  if (scale >= 1.1) return "large";
  return "default";
};

const parseAppearanceFromConfig = (raw: string): DeviceAppearance | undefined => {
  const blockMatch = /\{([^}]*)\}/.exec(raw);
  const target = blockMatch ? blockMatch[1]! : raw;
  // Android's Configuration.toString() emits ` night` for dark, ` ?night` for undefined, and omits light.
  if (/(?:^|\s)night(?:\s|$)/.test(target)) return "dark";
  if (
    /\bnotnight\b/i.test(target) ||
    /(?:^|\s)\?night(?:\s|$)/.test(target) ||
    blockMatch !== null
  ) {
    return "light";
  }
  return undefined;
};

const parseNetworkEnabled = (raw: string): boolean | undefined => {
  const stripped = raw
    .replace(/network:\s*off\s*\(no\s+--network\s+option\)\s*;?/i, "")
    .replace(/network\s+[^;]*\bturns\s+it\s+on\s*;?/i, "")
    .trim();
  if (stripped.length === 0) return undefined;
  if (
    /\bnot\s+connected\s*\(offline\)/i.test(stripped) ||
    /^network:[^;]*,\s*offline\b/i.test(stripped) ||
    /^offline\b/i.test(stripped) ||
    (/\bwifi\s+off\b/i.test(stripped) && /\bmobile\s+data\s+off\b/i.test(stripped))
  ) {
    return false;
  }
  if (
    /(?<!\bnot\s)\bconnected\b/i.test(stripped) ||
    /^network:[^;]*,\s*(?:online|3g|lossy)\b/i.test(stripped) ||
    /^online\b/i.test(stripped)
  ) {
    return true;
  }
  return undefined;
};

const parseLocationReply = (
  raw: string,
): { readonly latitude: number; readonly longitude: number } | null | undefined => {
  const trimmed = raw.trim();
  if (trimmed === "none") return null;
  const match = LAT_LNG_RE.exec(trimmed);
  if (!match) return undefined;
  const latitude = Number(match[1]);
  const longitude = Number(match[2]);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return undefined;
  return { latitude, longitude };
};

const encodePushPayloadForApksim = (
  payload: string | Readonly<Record<string, unknown>>,
):
  | { readonly ok: true; readonly encoded: string }
  | { readonly ok: false; readonly cause: Error } => {
  if (typeof payload === "string") {
    const trimmed = payload.trim();
    if (trimmed.length === 0) {
      return { ok: false, cause: new Error("Push payload cannot be empty.") };
    }
    if (trimmed.startsWith("{")) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return { ok: false, cause: new Error("Push JSON payload must be an object.") };
        }
        return { ok: true, encoded: JSON.stringify(parsed) };
      } catch (error) {
        return {
          ok: false,
          cause: error instanceof Error ? error : new Error("Invalid push JSON payload."),
        };
      }
    }
    return { ok: true, encoded: JSON.stringify({ notification: { body: payload } }) };
  }
  try {
    return { ok: true, encoded: JSON.stringify(payload) };
  } catch (error) {
    return {
      ok: false,
      cause: error instanceof Error ? error : new Error("Push payload could not be serialized."),
    };
  }
};

const isVerifiedApksimCommand = (
  commandLine: string,
  entry: typeof InstanceLedgerEntry.Type,
): boolean => {
  const trimmed = commandLine.trim();
  if (trimmed.length === 0 || entry.tokenFile.length === 0) return false;
  if (!trimmed.includes(entry.tokenFile)) return false;
  return (
    trimmed.includes("--control-token-file") ||
    trimmed.includes("apksim.controlTokenFile") ||
    (entry.commandMarker.length > 0 && trimmed.includes(entry.commandMarker))
  );
};

const isProcessAlive = (pid: number): Effect.Effect<boolean> =>
  Effect.sync(() => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });

const pushLogLine = (instance: ApksimInstance, rawLine: string): string => {
  const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
  instance.recentLogs.push(line);
  while (instance.recentLogs.length > MAX_RECENT_LOG_LINES) {
    instance.recentLogs.shift();
  }
  return line;
};

export const make = Effect.fn("ApksimDeviceHost.make")(function* (
  config: ApksimDeviceHostConfig,
  onDevicesChanged?: Effect.Effect<void>,
) {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runner = yield* ProcessRunner.ProcessRunner;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostPlatform = yield* HostProcess.Platform;
  const hostArch = yield* HostProcess.Architecture;
  const environment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const workingDirectory = yield* HostProcess.WorkingDirectory;
  const isExecutable = yield* HostProcess.IsExecutable;
  const executablePath = yield* HostProcess.ExecutablePath;

  const hostId = APKSIM_DEVICE_HOST_ID;
  const hostLabel = APKSIM_DEVICE_HOST_LABEL;
  const effectiveHome = environment.HOME?.trim() || homeDirectory.trim();
  const ledgerPath = path.join(serverConfig.stateDir, "device", "apksim", "instances.json");

  const readyLock = yield* Semaphore.make(1);
  const instancesLock = yield* Semaphore.make(1);
  const ledgerLock = yield* Semaphore.make(1);
  const runningBridgeRef = yield* Ref.make<RunningBridge | null>(null);
  const reapedLedgerRef = yield* Ref.make(false);
  const instances = new Map<string, ApksimInstance>();

  const provideCaptured = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | ServerConfig.ServerConfig
      | FileSystem.FileSystem
      | Path.Path
      | ProcessRunner.ProcessRunner
      | ChildProcessSpawner.ChildProcessSpawner
    >,
  ): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.provideService(ServerConfig.ServerConfig, serverConfig),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      Effect.provideService(HostProcess.Platform, hostPlatform),
      Effect.provideService(HostProcess.Architecture, hostArch),
      Effect.provideService(HostProcess.Environment, environment),
      Effect.provideService(HostProcess.HomeDirectory, homeDirectory),
      Effect.provideService(HostProcess.WorkingDirectory, workingDirectory),
      Effect.provideService(HostProcess.IsExecutable, isExecutable),
      Effect.provideService(HostProcess.ExecutablePath, executablePath),
    );

  const notifyDevicesChanged: Effect.Effect<void> = onDevicesChanged
    ? onDevicesChanged.pipe(Effect.ignoreCause)
    : Effect.void;

  const persistLedger: Effect.Effect<void> = ledgerLock.withPermits(1)(
    Effect.gen(function* () {
      const entries: Array<typeof InstanceLedgerEntry.Type> = [];
      for (const instance of instances.values()) {
        if (instance.process === null || instance.removed) continue;
        entries.push({
          instanceId: instance.id,
          pid: instance.process.pid,
          commandMarker: instance.process.commandMarker,
          tokenFile: instance.process.tokenFile,
        });
      }
      if (entries.length === 0) {
        yield* fs.remove(ledgerPath, { force: true }).pipe(Effect.ignore);
        return;
      }
      yield* ensureDeviceDirectory(serverConfig.stateDir, path.dirname(ledgerPath)).pipe(
        provideCaptured,
      );
      const contents = yield* encodeInstanceLedger({ instances: entries });
      yield* writeFileStringAtomically({ filePath: ledgerPath, contents }).pipe(provideCaptured);
    }).pipe(Effect.ignoreCause),
  );

  // Reap verified orphaned apksim PIDs once on startup; never signal an unrelated or recycled PID.
  const reapOrphanedInstances: Effect.Effect<void> = Effect.gen(function* () {
    const alreadyReaped = yield* Ref.getAndSet(reapedLedgerRef, true);
    if (alreadyReaped) return;
    const ledger = yield* fs
      .readFileString(ledgerPath)
      .pipe(Effect.flatMap(decodeInstanceLedger), Effect.option);
    if (Option.isNone(ledger)) {
      return;
    }
    for (const entry of ledger.value.instances) {
      if (entry.pid <= 1 || entry.pid === process.pid) continue;
      const alive = yield* isProcessAlive(entry.pid);
      if (alive) {
        const psResult = yield* runner
          .run({
            command: "ps",
            args: ["-ww", "-o", "command=", "-p", String(entry.pid)],
            timeout: Duration.seconds(5),
            timeoutBehavior: "timedOutResult",
          })
          .pipe(Effect.orElseSucceed(() => null));
        const commandLine =
          psResult !== null && !psResult.timedOut && psResult.code === 0 ? psResult.stdout : "";
        if (isVerifiedApksimCommand(commandLine, entry)) {
          yield* Effect.logWarning("Stopping an orphaned apksim process from a previous server", {
            instanceId: entry.instanceId,
            pid: entry.pid,
          });
          yield* Effect.sync(() => {
            try {
              process.kill(entry.pid, "SIGTERM");
            } catch {}
          });
          if (path.basename(entry.tokenFile).startsWith(TOKEN_FILE_PREFIX)) {
            yield* fs.remove(entry.tokenFile, { force: true }).pipe(Effect.ignore);
          }
        }
      } else if (path.basename(entry.tokenFile).startsWith(TOKEN_FILE_PREFIX)) {
        yield* fs.remove(entry.tokenFile, { force: true }).pipe(Effect.ignore);
      }
    }
    yield* fs.remove(ledgerPath, { force: true }).pipe(Effect.ignore);
  }).pipe(Effect.ignoreCause);

  const stopSpawnedProcess = Effect.fn("ApksimDeviceHost.stopSpawnedProcess")(function* (
    proc: SpawnedApksimProcess,
  ) {
    yield* proc.control.close.pipe(Effect.ignore);
    yield* Scope.close(proc.scope, Exit.void).pipe(Effect.ignore);
    yield* fs.remove(proc.tokenFile, { force: true }).pipe(Effect.ignore);
  });

  const resolveApkPath = (rawPath: string, workspaceRoot: string | undefined): string => {
    const expanded = expandTildePath(rawPath.trim(), effectiveHome);
    if (path.isAbsolute(expanded)) return path.resolve(expanded);
    return path.resolve(workspaceRoot ?? workingDirectory, expanded);
  };

  const resolveSpawnCwd = (workspaceRoot: string | undefined): Effect.Effect<string> =>
    workspaceRoot === undefined
      ? Effect.succeed(workingDirectory)
      : fs.stat(workspaceRoot).pipe(
          Effect.map((info) => (info.type === "Directory" ? workspaceRoot : workingDirectory)),
          Effect.orElseSucceed(() => workingDirectory),
        );

  const spawnApksimProcess = Effect.fn("ApksimDeviceHost.spawnProcess")(function* (
    instance: ApksimInstance,
    executable: string,
    resolvedApkPath: string,
  ): Effect.fn.Return<
    { readonly spawned: SpawnedApksimProcess; readonly info: ApksimInfo },
    DeviceBootError
  > {
    const tempDir = resolveTokenTempDir(path, hostPlatform, effectiveHome);
    if (tempDir === null) {
      return yield* new DeviceBootError({
        hostId,
        deviceId: instance.id,
        reason: "launch_failed",
        diagnostics: buildBootDiagnostics({
          detail: "No whitespace-free temporary directory outside $HOME is available for apksim.",
        }),
        cause: new Error("No usable temporary directory for apksim control token."),
      });
    }

    const token = NodeCrypto.randomBytes(24).toString("hex");
    const tokenFile = path.join(
      tempDir,
      `${TOKEN_FILE_PREFIX}${NodeCrypto.randomBytes(16).toString("hex")}.txt`,
    );
    const procScope = yield* Scope.make("sequential");
    yield* Scope.addFinalizer(procScope, fs.remove(tokenFile, { force: true }).pipe(Effect.ignore));

    const cleanupOnFailure = Scope.close(procScope, Exit.void).pipe(Effect.ignore);
    const launchStderr: Array<string> = [];
    const controlPortDeferred = yield* Deferred.make<number>();
    let adbPort: number | null = null;

    const buildLaunchFailure = (
      reason: "timeout" | "launch_failed",
      detail: string,
      cause: unknown,
    ) =>
      runApksimCompat(executable, resolvedApkPath).pipe(
        provideCaptured,
        Effect.flatMap((compatReport) =>
          Effect.fail(
            new DeviceBootError({
              hostId,
              deviceId: instance.id,
              reason,
              diagnostics: buildBootDiagnostics({
                detail,
                compatReport,
                recentStderr: launchStderr,
              }),
              cause,
            }),
          ),
        ),
      );

    return yield* Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fs.open(tokenFile, { flag: "wx", mode: 0o600 });
          yield* fs.chmod(tokenFile, 0o600);
          yield* file.writeAll(new TextEncoder().encode(token));
        }),
      ).pipe(
        Effect.mapError(
          (cause) =>
            new DeviceBootError({
              hostId,
              deviceId: instance.id,
              reason: "launch_failed",
              diagnostics: buildBootDiagnostics({
                detail: "Failed to write apksim control token file.",
              }),
              cause,
            }),
        ),
      );

      const cwd = yield* resolveSpawnCwd(instance.workspaceRoot);
      const child = yield* spawner
        .spawn(
          ChildProcess.make(
            executable,
            [
              "--headless",
              "--device",
              instance.preset.preset,
              "--control",
              "auto",
              "--control-token-file",
              tokenFile,
              "--adb",
              "auto",
              resolvedApkPath,
            ],
            {
              cwd,
              detached: false,
              shell: false,
              stdout: "pipe",
              stderr: "pipe",
              env: environment,
              forceKillAfter: config.forceKillAfter ?? DEFAULT_FORCE_KILL_AFTER,
            },
          ),
        )
        .pipe(
          Effect.provideService(Scope.Scope, procScope),
          Effect.catch((cause) =>
            buildLaunchFailure("launch_failed", "Failed to spawn apksim.", cause),
          ),
        );

      const observeStream = (
        stream: Stream.Stream<Uint8Array, unknown>,
        isStderr: boolean,
      ): Effect.Effect<void> =>
        stream.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach((rawLine) => {
            const line = pushLogLine(instance, rawLine);
            if (isStderr && line.trim().length > 0) {
              launchStderr.push(line);
              while (launchStderr.length > MAX_LAUNCH_STDERR_LINES) {
                launchStderr.shift();
              }
            }
            const adbMatch = ADB_PORT_RE.exec(line);
            const parsedAdb = parsePortNumber(adbMatch?.[1] ?? adbMatch?.[2]);
            if (parsedAdb !== null) {
              adbPort = parsedAdb;
            }
            const controlMatch = CONTROL_PORT_RE.exec(line);
            const parsedControl = parsePortNumber(controlMatch?.[1]);
            return parsedControl === null
              ? Effect.void
              : Deferred.succeed(controlPortDeferred, parsedControl).pipe(Effect.asVoid);
          }),
          Effect.ignoreCause,
        );

      const stdoutFiber = yield* Effect.forkIn(observeStream(child.stdout, false), procScope);
      const stderrFiber = yield* Effect.forkIn(observeStream(child.stderr, true), procScope);

      const drainOutput = Effect.all([Fiber.await(stderrFiber), Fiber.await(stdoutFiber)], {
        concurrency: "unbounded",
      }).pipe(Effect.timeout(Duration.seconds(1)), Effect.ignore);

      const startupResult = yield* Effect.raceFirst(
        Deferred.await(controlPortDeferred).pipe(
          Effect.map((port) => ({ _tag: "port" as const, port })),
        ),
        Effect.result(child.exitCode).pipe(
          Effect.flatMap((exitResult) =>
            drainOutput.pipe(
              Effect.as({
                _tag: "exited" as const,
                code: exitResult._tag === "Success" ? Number(exitResult.success) : null,
              }),
            ),
          ),
        ),
      ).pipe(
        Effect.timeoutOrElse({
          duration: APKSIM_START_TIMEOUT,
          orElse: () => Effect.succeed({ _tag: "timed_out" as const }),
        }),
      );

      if (startupResult._tag === "timed_out") {
        return yield* buildLaunchFailure(
          "timeout",
          "apksim did not announce a control port before timing out.",
          new Error("apksim control port timeout"),
        );
      }
      if (startupResult._tag === "exited") {
        const codeLabel =
          startupResult.code === null ? "unexpectedly" : `with exit code ${startupResult.code}`;
        return yield* buildLaunchFailure(
          "launch_failed",
          `apksim exited ${codeLabel} before becoming ready.`,
          new Error(`apksim exited ${codeLabel}`),
        );
      }

      const control = yield* connectApksimControl({
        port: startupResult.port,
        token,
      }).pipe(
        provideCaptured,
        Effect.catch((cause) =>
          Effect.gen(function* () {
            yield* Effect.result(child.exitCode).pipe(
              Effect.timeout(Duration.seconds(1)),
              Effect.ignore,
            );
            yield* drainOutput;
            return yield* buildLaunchFailure(
              cause.reason === "timeout" ? "timeout" : "launch_failed",
              "Failed to connect to apksim control channel.",
              cause,
            );
          }),
        ),
      );

      // apksim announces its control port and accepts auth before finishing APK load;
      // verify `size` + `activity` respond so early APK parse/launch crashes fail boot cleanly.
      const info = yield* control.info().pipe(
        Effect.catch((cause) =>
          Effect.gen(function* () {
            yield* control.close.pipe(Effect.ignore);
            const exited = yield* Effect.result(child.exitCode).pipe(
              Effect.timeout(Duration.seconds(1)),
              Effect.orElseSucceed(() => null),
            );
            yield* drainOutput;
            const detail =
              exited !== null && exited._tag === "Success"
                ? `apksim exited with exit code ${Number(exited.success)} while loading the APK.`
                : "apksim failed to finish loading the APK.";
            return yield* buildLaunchFailure(
              cause.reason === "timeout" ? "timeout" : "launch_failed",
              detail,
              cause,
            );
          }),
        ),
      );

      const spawned: SpawnedApksimProcess = {
        pid: Number(child.pid),
        child,
        scope: procScope,
        control,
        controlPort: startupResult.port,
        getAdbPort: () => adbPort,
        tokenFile,
        commandMarker: executable,
      };

      // Watch for unexpected child exits and clear stale process handles without racing restarts.
      yield* Effect.forkIn(
        Effect.gen(function* () {
          yield* Effect.result(child.exitCode);
          if (instance.process !== spawned || instance.removed) return;
          instance.process = null;
          instance.loadedApk = null;
          instance.settings = {};
          yield* spawned.control.close.pipe(Effect.ignore);
          yield* fs.remove(spawned.tokenFile, { force: true }).pipe(Effect.ignore);
          yield* persistLedger;
          const running = yield* Ref.get(runningBridgeRef);
          running?.bridge.notifyVideoSessionReset(instance.id);
          yield* notifyDevicesChanged;
        }).pipe(Effect.ignoreCause),
        procScope,
      );

      return { spawned, info };
    }).pipe(
      Effect.onError(() => cleanupOnFailure),
      Effect.onInterrupt(() => cleanupOnFailure),
    );
  });

  const loadApk = Effect.fn("ApksimDeviceHost.loadApk")(function* (
    instance: ApksimInstance,
    rawApkPath: string,
  ): Effect.fn.Return<
    {
      readonly packageName: string | null;
      readonly activity: string | null;
      readonly apkPath: string;
    },
    DeviceOperationError | DeviceBootError | DeviceHostUnavailableError
  > {
    const trimmed = rawApkPath.trim();
    if (trimmed.length === 0 || CONTROL_CHARS_RE.test(rawApkPath)) {
      return yield* new DeviceOperationError({
        operation: "loadApk",
        reason: "invalid_payload",
        cause: new Error("APK path is empty or contains invalid control characters."),
      });
    }

    return yield* instance.loadLock.withPermits(1)(
      Effect.gen(function* () {
        if (instance.removed) {
          return yield* new DeviceOperationError({
            operation: "loadApk",
            reason: "command_failed",
            cause: new Error(`apksim device ${instance.id} has been shut down.`),
          });
        }

        const resolvedApkPath = resolveApkPath(trimmed, instance.workspaceRoot);
        if (isMacOsSandboxBlockedApkPath(resolvedApkPath, effectiveHome, hostPlatform)) {
          return yield* new DeviceBootError({
            hostId,
            deviceId: instance.id,
            reason: "launch_failed",
            diagnostics: buildBootDiagnostics({
              detail: `APK path "${resolvedApkPath}" is inside a macOS sandbox-blocked folder that apksim cannot read. Move or copy the APK into your workspace or /tmp and retry.`,
            }),
            cause: new Error("APK path blocked by macOS sandbox"),
          });
        }

        const stat = yield* fs.stat(resolvedApkPath).pipe(Effect.option);
        if (
          Option.isNone(stat) ||
          (stat.value.type !== "File" && stat.value.type !== "Directory")
        ) {
          return yield* new DeviceBootError({
            hostId,
            deviceId: instance.id,
            reason: "launch_failed",
            diagnostics: buildBootDiagnostics({
              detail: `APK path does not exist: ${resolvedApkPath}`,
            }),
            cause: new Error(`APK not found: ${resolvedApkPath}`),
          });
        }

        const canonicalApkPath = yield* fs
          .realPath(resolvedApkPath)
          .pipe(Effect.orElseSucceed(() => resolvedApkPath));
        if (isMacOsSandboxBlockedApkPath(canonicalApkPath, effectiveHome, hostPlatform)) {
          return yield* new DeviceBootError({
            hostId,
            deviceId: instance.id,
            reason: "launch_failed",
            diagnostics: buildBootDiagnostics({
              detail: `APK target "${canonicalApkPath}" resolves inside a macOS sandbox-blocked folder that apksim cannot read. Copy the APK into your workspace or /tmp and retry.`,
            }),
            cause: new Error("Resolved APK path blocked by macOS sandbox"),
          });
        }

        const resolvedBinary = yield* resolveApksimBinary(config.binaryPath).pipe(provideCaptured);
        if (resolvedBinary.binary === null) {
          return yield* new DeviceHostUnavailableError({
            hostId,
            hostLabel,
            reason: resolvedBinary.reason ?? "apksim binary is unavailable.",
          });
        }

        // Clean restart: stop any existing process and reset state before spawning the replacement.
        if (instance.process !== null) {
          const previous = instance.process;
          instance.process = null;
          instance.loadedApk = null;
          instance.settings = {};
          yield* stopSpawnedProcess(previous);
          yield* persistLedger;
          const runningBridge = yield* Ref.get(runningBridgeRef);
          runningBridge?.bridge.notifyVideoSessionReset(instance.id);
          yield* notifyDevicesChanged;
        }

        const { spawned, info } = yield* spawnApksimProcess(
          instance,
          resolvedBinary.binary.executablePath,
          resolvedApkPath,
        );

        if (instance.removed) {
          yield* stopSpawnedProcess(spawned);
          return yield* new DeviceOperationError({
            operation: "loadApk",
            reason: "command_failed",
            cause: new Error(`apksim device ${instance.id} was shut down while loading APK.`),
          });
        }
        instance.process = spawned;
        instance.loadedApk = resolvedApkPath;
        instance.settings = {};
        if (info.width > 0 && info.height > 0) {
          instance.width = info.width;
          instance.height = info.height;
        }

        yield* persistLedger;
        const runningBridge = yield* Ref.get(runningBridgeRef);
        runningBridge?.bridge.notifyVideoSessionReset(instance.id);
        yield* notifyDevicesChanged;

        return {
          packageName: info.packageName,
          activity: info.activity,
          apkPath: resolvedApkPath,
        };
      }),
    );
  });

  const makeBridgeHandle = (instance: ApksimInstance): ApksimBridgeDeviceHandle => ({
    id: instance.id,
    getControl: () => instance.process?.control ?? null,
    getDimensions: () => ({ width: instance.width, height: instance.height }),
    getWorkspaceRoot: () => instance.workspaceRoot,
    getLoadedApk: () => instance.loadedApk,
    loadApk: (apkPath) => loadApk(instance, apkPath),
    getRecentLogs: (limit) =>
      limit === undefined
        ? [...instance.recentLogs]
        : limit <= 0
          ? []
          : instance.recentLogs.slice(-limit),
    runCompat: (apkPath) =>
      resolveApksimBinary(config.binaryPath).pipe(
        provideCaptured,
        Effect.flatMap(({ binary }) =>
          binary === null
            ? Effect.succeed(null)
            : runApksimCompat(binary.executablePath, apkPath).pipe(provideCaptured),
        ),
      ),
  });

  const detachAndRemoveInstance = Effect.fn("ApksimDeviceHost.detachAndRemove")(function* (
    instance: ApksimInstance,
  ) {
    instance.removed = true;
    instances.delete(instance.id);
    const runningBridge = yield* Ref.get(runningBridgeRef);
    runningBridge?.bridge.detachDevice(instance.id);
    if (instance.process !== null) {
      const proc = instance.process;
      instance.process = null;
      yield* stopSpawnedProcess(proc);
    }
    yield* persistLedger;
  });

  const runControlAction = Effect.fn("ApksimDeviceHost.action")(function* (
    instance: ApksimInstance,
    input: DeviceActionInput,
  ): Effect.fn.Return<
    void,
    | DeviceOperationError
    | DeviceActionUnavailableError
    | DeviceBootError
    | DeviceHostUnavailableError
  > {
    if (input.type === "loadApk") {
      yield* loadApk(instance, input.apkPath);
      return;
    }

    // Reject actions apksim never supports even before an APK is loaded.
    switch (input.type) {
      case "setLiquidGlass":
      case "setColorFilter":
      case "shake":
        return yield* new DeviceActionUnavailableError({
          operation: input.type,
          platform: "android",
          reason: "unsupported",
        });
      case "setToggle":
        if (input.setting !== "networkEnabled" && input.setting !== "reduceMotion") {
          return yield* new DeviceActionUnavailableError({
            operation: input.type,
            platform: "android",
            reason: "unsupported",
          });
        }
        break;
      case "setPermission":
        if (!ANDROID_PERMISSIONS[input.permission]) {
          return yield* new DeviceActionUnavailableError({
            operation: "permission",
            platform: "android",
            reason: "unsupported",
          });
        }
        break;
      default:
        break;
    }

    const control = instance.process?.control ?? null;
    if (control === null) {
      return yield* new DeviceOperationError({
        operation: input.type,
        reason: "command_failed",
        cause: new Error("No APK is loaded in this apksim device yet."),
      });
    }

    const sendCommandReply = (line: string, operation: string) =>
      control.command(line).pipe(
        Effect.mapError(
          (cause) =>
            new DeviceOperationError({
              operation,
              reason: "command_failed",
              cause,
            }),
        ),
      );

    const sendCommand = (line: string, operation: string) =>
      sendCommandReply(line, operation).pipe(Effect.asVoid);

    switch (input.type) {
      case "setAppearance":
        yield* sendCommand(`appearance ${input.value}`, "appearance");
        instance.settings.appearance = input.value;
        return;
      case "setTextSize":
        yield* sendCommand(`fontscale ${TEXT_SIZE_SCALE[input.value]}`, "text size");
        instance.settings.textSize = input.value;
        return;
      case "setToggle":
        if (input.setting === "networkEnabled") {
          yield* sendCommand(`network ${input.value ? "online" : "offline"}`, "network");
          instance.settings.networkEnabled = input.value;
          return;
        }
        yield* sendCommand(`animscale ${input.value ? "0" : "1"}`, "reduce motion");
        instance.settings.reduceMotion = input.value;
        return;
      case "setOrientation": {
        const direction =
          input.value === "landscape_left" || input.value === "landscape_right"
            ? "landscape"
            : "portrait";
        yield* sendCommand(`rotate ${direction}`, "orientation");
        return;
      }
      case "setLocation":
        yield* sendCommand(`location ${input.latitude} ${input.longitude}`, "location");
        instance.settings.location = { latitude: input.latitude, longitude: input.longitude };
        return;
      case "clearLocation":
        yield* sendCommand("location none", "location");
        instance.settings.location = null;
        return;
      case "setPermission": {
        const permissions = ANDROID_PERMISSIONS[input.permission]!;
        const verb = input.decision === "grant" ? "grant" : "revoke";
        yield* sendCommand(`permission ${verb} ${permissions.join(" ")}`, "permission");
        return;
      }
      case "openUrl": {
        const trimmedUrl = input.url.trim();
        if (trimmedUrl.length === 0 || CONTROL_CHARS_RE.test(input.url) || /\s/.test(trimmedUrl)) {
          return yield* new DeviceOperationError({
            operation: "openUrl",
            reason: "invalid_payload",
            cause: new Error("URL cannot be empty or contain whitespace/control characters."),
          });
        }
        const reply = yield* sendCommandReply(`open ${trimmedUrl}`, "open url");
        if (!reply.trim().startsWith("opening in ")) {
          return yield* new DeviceOperationError({
            operation: "open url",
            reason: "command_failed",
            cause: new Error(reply.trim() || `Failed to open ${trimmedUrl}`),
          });
        }
        return;
      }
      case "launchApp":
        yield* sendCommand("restart", "launch");
        return;
      case "terminateApp":
        yield* sendCommand("home", "terminate");
        return;
      case "sendPush": {
        const encoded = encodePushPayloadForApksim(input.payload);
        if (!encoded.ok) {
          return yield* new DeviceOperationError({
            operation: "sendPush",
            reason: "invalid_payload",
            cause: encoded.cause,
          });
        }
        const reply = yield* sendCommandReply(`push ${encoded.encoded}`, "push");
        if (!reply.trim().startsWith("pushed through ")) {
          return yield* new DeviceOperationError({
            operation: "push",
            reason: "command_failed",
            cause: new Error(reply.trim() || "Failed to deliver push notification."),
          });
        }
        return;
      }
    }
  });

  const readInstanceDetail = Effect.fn("ApksimDeviceHost.detail")(function* (
    instance: ApksimInstance,
  ) {
    const workspaceApks = instance.workspaceRoot
      ? yield* discoverWorkspaceApks(instance.workspaceRoot).pipe(provideCaptured)
      : [];
    const control = instance.process?.control ?? null;
    if (control === null) {
      return {
        settings: {} satisfies DeviceSettings,
        foregroundApp: null,
        loadedApk: instance.loadedApk,
        workspaceApks,
      };
    }

    const info = yield* control.info().pipe(Effect.orElseSucceed(() => null));
    const configReply = yield* control.command("config").pipe(Effect.orElseSucceed(() => null));
    const fontScaleReply = yield* control
      .command("fontscale")
      .pipe(Effect.orElseSucceed(() => null));
    const networkReply = yield* control.command("network").pipe(Effect.orElseSucceed(() => null));
    const locationReply = yield* control.command("location").pipe(Effect.orElseSucceed(() => null));

    const appearance =
      (configReply !== null ? parseAppearanceFromConfig(configReply) : undefined) ??
      instance.settings.appearance;
    const parsedFontScale = fontScaleReply !== null ? Number(fontScaleReply.trim()) : Number.NaN;
    const textSize = Number.isFinite(parsedFontScale)
      ? textSizeFromScale(parsedFontScale)
      : instance.settings.textSize;
    const networkEnabled =
      (networkReply !== null ? parseNetworkEnabled(networkReply) : undefined) ??
      instance.settings.networkEnabled;
    const parsedLocation = locationReply !== null ? parseLocationReply(locationReply) : undefined;
    const location = parsedLocation !== undefined ? parsedLocation : instance.settings.location;

    const settings: DeviceSettings = {
      ...(appearance === undefined ? {} : { appearance }),
      ...(textSize === undefined ? {} : { textSize }),
      reduceMotion: instance.settings.reduceMotion ?? false,
      ...(networkEnabled === undefined ? {} : { networkEnabled }),
      ...(location === undefined ? {} : { location }),
    };

    const foregroundAppId = info?.packageName ?? info?.activity ?? null;
    const foregroundApp: DeviceForegroundApp | null =
      foregroundAppId !== null ? { id: foregroundAppId } : null;

    return {
      settings,
      foregroundApp,
      loadedApk: instance.loadedApk,
      workspaceApks,
    };
  });

  const mintInstanceId = (preset: ApksimPresetKey): DeviceId => {
    for (;;) {
      const candidate =
        `apksim:run:${preset}-${NodeCrypto.randomBytes(4).toString("hex")}` as DeviceId;
      if (!instances.has(candidate)) return candidate;
    }
  };

  const runHostCommand: DeviceHost.DeviceHostReady["run"] = (command, args, options) =>
    runner
      .run({
        command,
        args,
        cwd: workingDirectory,
        env: environment,
        timeout: Duration.millis(options?.timeoutMs ?? 20_000),
        timeoutBehavior: "timedOutResult",
        ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
        ...(options?.maxOutputBytes === undefined
          ? {}
          : { maxOutputBytes: options.maxOutputBytes }),
      })
      .pipe(
        Effect.map((result) => ({
          stdout: result.stdout,
          stderr: result.stderr,
          code: result.timedOut ? 124 : Number(result.code ?? 127),
        })),
        Effect.catch((cause) => Effect.succeed({ stdout: "", stderr: String(cause), code: 127 })),
      );

  // Cold-safe: releasing an agent session never starts the bridge or boots/resets an APK.
  const releaseAgentSession = Effect.fn("ApksimDeviceHost.releaseAgentSession")(
    (_session: string, _deviceId: string): Effect.Effect<void, DeviceOperationError> => Effect.void,
  );

  const toReady = (running: RunningBridge): DeviceHost.DeviceHostReady => {
    const devices: DeviceHost.DeviceOperations = {
      list: Effect.sync(() => ({
        devices: [
          ...[...instances.values()].map((instance): DeviceHost.HostDevice => ({
            id: instance.id,
            platform: "android",
            name: instance.preset.name,
            version: APKSIM_ANDROID_VERSION,
            booted: true,
            physical: false,
          })),
          ...CATALOG_DEVICES,
        ],
        detail: undefined,
      })),
      boot: Effect.fn("ApksimDeviceHost.boot")(function* (device, context) {
        const existing = instances.get(device.id);
        if (existing) {
          if (context?.workspaceRoot !== undefined) {
            existing.workspaceRoot = context.workspaceRoot;
          }
          if (context?.apkPath !== undefined) {
            const candidate = resolveApkPath(context.apkPath, existing.workspaceRoot);
            if (existing.process === null || candidate !== existing.loadedApk) {
              yield* loadApk(existing, context.apkPath);
            }
          }
          return existing.id;
        }

        const preset = APKSIM_PRESETS.find((entry) => entry.id === device.id);
        if (!preset) {
          return yield* new DeviceOperationError({
            operation: "boot",
            reason: "command_failed",
            cause: new Error(`Unknown apksim device: ${device.id}`),
          });
        }

        const instance = yield* instancesLock.withPermits(1)(
          Effect.gen(function* () {
            if (instances.size >= MAX_APKSIM_INSTANCES) {
              return yield* new DeviceHostUnavailableError({
                hostId,
                hostLabel,
                reason: `Maximum concurrent apksim instances (${MAX_APKSIM_INSTANCES}) reached. Shut down an apksim device before starting another.`,
              });
            }
            const next: ApksimInstance = {
              id: mintInstanceId(preset.preset),
              preset,
              loadLock: yield* Semaphore.make(1),
              workspaceRoot: context?.workspaceRoot,
              loadedApk: null,
              process: null,
              width: preset.width,
              height: preset.height,
              recentLogs: [],
              settings: {},
              removed: false,
            };
            instances.set(next.id, next);
            running.bridge.attachDevice(makeBridgeHandle(next));
            return next;
          }),
        );

        if (context?.apkPath === undefined) {
          yield* notifyDevicesChanged;
          return instance.id;
        }

        return yield* loadApk(instance, context.apkPath).pipe(
          Effect.as(instance.id),
          Effect.onError(() => detachAndRemoveInstance(instance)),
          Effect.onInterrupt(() => detachAndRemoveInstance(instance)),
        );
      }),
      attach: Effect.fn("ApksimDeviceHost.attach")(function* (device, context) {
        const instance = instances.get(device.id);
        if (!instance) {
          return yield* new DeviceOperationError({
            operation: "attach",
            reason: "command_failed",
            cause: new Error(`apksim device ${device.id} is not running.`),
          });
        }
        if (context?.workspaceRoot !== undefined) {
          instance.workspaceRoot = context.workspaceRoot;
        }
        running.bridge.attachDevice(makeBridgeHandle(instance));
        if (context?.apkPath !== undefined) {
          const trimmed = context.apkPath.trim();
          const differs =
            CONTROL_CHARS_RE.test(context.apkPath) ||
            trimmed.length === 0 ||
            resolveApkPath(trimmed, instance.workspaceRoot) !== instance.loadedApk;
          if (instance.process === null || differs) {
            yield* loadApk(instance, context.apkPath);
          }
        }
      }),
      shutdown: Effect.fn("ApksimDeviceHost.shutdown")(function* (device) {
        const instance = instances.get(device.id);
        if (!instance) return;
        yield* detachAndRemoveInstance(instance);
        yield* notifyDevicesChanged;
      }),
      screenshot: Effect.fn("ApksimDeviceHost.screenshot")(function* (device) {
        const instance = instances.get(device.id);
        const control = instance?.process?.control ?? null;
        if (control === null) {
          return yield* new DeviceOperationError({
            operation: "screenshot",
            reason: "command_failed",
            cause: new Error(
              instance
                ? "No APK is loaded in this apksim device yet."
                : `apksim device ${device.id} is not running.`,
            ),
          });
        }
        return yield* control.screenshot().pipe(
          Effect.mapError(
            (cause) =>
              new DeviceOperationError({
                operation: "screenshot",
                reason: "command_failed",
                cause,
              }),
          ),
        );
      }),
      detail: Effect.fn("ApksimDeviceHost.detailOperation")(function* (device) {
        const instance = instances.get(device.id);
        if (!instance) {
          return yield* new DeviceOperationError({
            operation: "detail",
            reason: "command_failed",
            cause: new Error(`apksim device ${device.id} is not running.`),
          });
        }
        return yield* readInstanceDetail(instance);
      }),
      action: Effect.fn("ApksimDeviceHost.actionOperation")(function* (device, input) {
        const instance = instances.get(device.id);
        if (!instance) {
          return yield* new DeviceOperationError({
            operation: input.type,
            reason: "command_failed",
            cause: new Error(`apksim device ${device.id} is not running.`),
          });
        }
        yield* runControlAction(instance, input);
      }),
      bindAgentLauncher: Effect.fn("ApksimDeviceHost.bindAgentLauncher")(function* (input) {
        return yield* bindApksimAgentLauncher({
          stateDir: input.stateDir,
          session: input.session,
          bridgeOrigin: running.bridge.origin,
          bridgeToken: running.bridge.token,
          deviceId: input.deviceId,
        }).pipe(
          provideCaptured,
          Effect.mapError(
            (cause) =>
              new DeviceHostUnavailableError({
                hostId,
                hostLabel,
                reason: "Could not bind apksim agent-device launcher.",
                cause,
              }),
          ),
        );
      }),
      endsDevices: true,
    };

    const upstream: NonNullable<DeviceHost.DeviceHostReady["upstream"]> = (hubPath, search) =>
      Effect.sync(() => {
        if (hubPath !== "/vendor/serve-emu" && !hubPath.startsWith("/vendor/serve-emu/")) {
          return null;
        }
        const qs = search.size > 0 ? `?${search.toString()}` : "";
        return {
          url: `${running.bridge.origin}${hubPath}${qs}`,
          headers: { authorization: `Bearer ${running.bridge.token}` },
          protocols: [],
        };
      });

    return {
      nodePath: running.nodePath,
      releaseAgentSession,
      hub: {
        origin: running.bridge.origin,
        token: running.bridge.token,
      },
      devices,
      run: runHostCommand,
      helpers: {
        serveSimAxSettings: null,
        serveSimCli: null,
      },
      upstream,
    };
  };

  const ensureReady: DeviceHost.DeviceHost["Service"]["ensureReady"] = (onPhase) =>
    readyLock.withPermits(1)(
      Effect.gen(function* (): Generator<
        Effect.Effect<unknown, DeviceHost.DeviceHostError | NodeRuntimeUnavailableError>,
        DeviceHost.DeviceHostReady
      > {
        const existing = yield* Ref.get(runningBridgeRef);
        if (existing !== null) {
          return toReady(existing);
        }

        yield* onPhase("starting");
        const nodePath = yield* resolveNodeExecutable("Local device support", environment).pipe(
          provideCaptured,
        );
        yield* reapOrphanedInstances;

        const bridgeScope = yield* Scope.make("sequential");
        const bridge = yield* startApksimBridgeServer.pipe(
          Effect.provideService(Scope.Scope, bridgeScope),
          provideCaptured,
          Effect.mapError(
            (cause) =>
              new DeviceHost.DeviceHostError({
                hostId,
                step: "starting the apksim bridge server",
                cause,
              }),
          ),
          Effect.onError(() => Scope.close(bridgeScope, Exit.void).pipe(Effect.ignore)),
          Effect.onInterrupt(() => Scope.close(bridgeScope, Exit.void).pipe(Effect.ignore)),
        );

        const running: RunningBridge = { bridge, scope: bridgeScope, nodePath };
        yield* Ref.set(runningBridgeRef, running);
        for (const instance of instances.values()) {
          bridge.attachDevice(makeBridgeHandle(instance));
        }
        return toReady(running);
      }),
    );

  const ensureAgentReady: DeviceHost.DeviceHost["Service"]["ensureAgentReady"] = Effect.fn(
    "ApksimDeviceHost.ensureAgentReady",
  )(function* (onPhase) {
    const ready = yield* ensureReady(onPhase);
    return { ...ready, agentDevice: null };
  });

  const current: DeviceHost.DeviceHost["Service"]["current"] = Ref.get(runningBridgeRef).pipe(
    Effect.map((running) => (running === null ? null : toReady(running))),
  );

  const platformAvailability = Effect.fn("ApksimDeviceHost.platformAvailability")(function* (
    platform: DevicePlatform,
  ): Effect.fn.Return<DevicePlatformAvailability> {
    if (platform === "ios") {
      return {
        platform: "ios",
        available: false,
        reason: "apksim only supports Android APKs.",
      };
    }
    const resolved = yield* resolveApksimBinary(config.binaryPath).pipe(provideCaptured);
    return resolved.binary !== null
      ? { platform: "android", available: true }
      : {
          platform: "android",
          available: false,
          reason: resolved.reason ?? "apksim is unavailable.",
        };
  });

  const summary: Effect.Effect<DeviceHostSummary> = Effect.gen(function* () {
    const resolved = yield* resolveApksimBinary(config.binaryPath).pipe(provideCaptured);
    const androidAvailability: DevicePlatformAvailability =
      resolved.binary !== null
        ? { platform: "android", available: true }
        : {
            platform: "android",
            available: false,
            reason: resolved.reason ?? "apksim is unavailable.",
          };
    const iosAvailability: DevicePlatformAvailability = {
      platform: "ios",
      available: false,
      reason: "apksim only supports Android APKs.",
    };
    const result: ApksimDeviceHostSummary = {
      id: hostId,
      kind: "apksim",
      label: hostLabel,
      platforms: [iosAvailability, androidAvailability],
      hubInstalled: true,
      agentDeviceInstalled: true,
      ...(resolved.binary?.version ? { apksimVersion: resolved.binary.version } : {}),
    };
    return result;
  });

  const stop: DeviceHost.DeviceHost["Service"]["stop"] = readyLock.withPermits(1)(
    Effect.gen(function* () {
      const runningBridge = yield* Ref.getAndSet(runningBridgeRef, null);
      const activeInstances = [...instances.values()];
      instances.clear();
      for (const instance of activeInstances) {
        instance.removed = true;
        runningBridge?.bridge.detachDevice(instance.id);
      }
      yield* Effect.forEach(
        activeInstances,
        (instance) => {
          const proc = instance.process;
          instance.process = null;
          return proc === null ? Effect.void : stopSpawnedProcess(proc);
        },
        { concurrency: "unbounded", discard: true },
      );
      yield* fs.remove(ledgerPath, { force: true }).pipe(Effect.ignore);
      if (runningBridge !== null) {
        yield* Scope.close(runningBridge.scope, Exit.void).pipe(Effect.ignore);
      }
    }),
  );

  yield* Effect.addFinalizer(() => stop);

  return DeviceHost.DeviceHost.of({
    id: hostId,
    label: hostLabel,
    summary,
    platformAvailability,
    ensureReady,
    ensureAgentReady,
    current,
    releaseAgentSession,
    stopAgent: Effect.void,
    stop,
  });
});
