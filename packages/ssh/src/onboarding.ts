import type {
  DesktopSshConfigWarningCode,
  DesktopSshConfigWarningDetails,
  DesktopSshHostKeyFingerprint,
  DesktopSshInstallPublicKeyInput,
  DesktopSshInstallPublicKeyResult,
  DesktopSshLocalIdentity,
  DesktopSshManagedConfigHost,
  DesktopSshProbeInput,
  DesktopSshProbeResult,
  DesktopSshTrustHostKeyInput,
  DesktopSshUpsertConfigInput,
  DesktopSshUpsertConfigResult,
} from "@t3tools/contracts";
import { SshOnboardingErrorCode } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { inspectSshConfigAlias, parseSshResolveOutput, runSshCommand } from "./command.ts";
import { SshCommandError, SshInvalidTargetError } from "./errors.ts";

const CLOUD_IDE_DEFAULT_PORT = 8089;

const HOSTNAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,251}[A-Za-z0-9])?$/u;
const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const USERNAME_RE = /^[A-Za-z_][A-Za-z0-9._-]{0,63}$/u;
const PUBKEY_RE =
  /^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp(?:256|384|521)|sk-ssh-ed25519@openssh\.com|sk-ecdsa-sha2-nistp256@openssh\.com)\s+([A-Za-z0-9+/=]+)(?:\s+([^\r\n]*))?$/u;
const FINGERPRINT_LINE_RE = /^(\d+)\s+((?:SHA256|MD5):\S+)\s+.*?\(([^)]+)\)\s*$/u;
const CONTROL_CHARACTER_RE = /[\u0000-\u001f\u007f]/u;
const UNSAFE_IDENTITY_PATH_RE = /["'\\]/u;

const MANAGED_START_RE = /^# >>> (t3-ssh-host|cloudide-ssh-setup): (.+?) >>>$/u;
const MANAGED_END_RE = /^# <<< (t3-ssh-host|cloudide-ssh-setup): (.+?) <<<$/u;

const encoder = new TextEncoder();
const withErrorCode = (code: SshOnboardingErrorCode, message: string): string =>
  `[${code}] ${message}`;

export interface SshOnboardingOptions {
  readonly homeDir?: string;
}

export interface ParsedSshHostInput {
  readonly host: string;
  readonly port: number | null;
  readonly username: string | null;
  readonly isIp: boolean;
}

const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/u;

export function isIpAddress(value: string): boolean {
  if (IPV4_RE.test(value)) return true;
  if (!value.includes(":")) return false;
  try {
    return (
      new URL(`http://[${value}]`).hostname === `[${value.toLowerCase()}]` ||
      /^[0-9a-f:.]+$/iu.test(value)
    );
  } catch {
    return false;
  }
}

export function knownHostsPattern(host: string, port: number): string {
  return port !== 22 ? `[${host}]:${port}` : host;
}

/** Decodes one OpenSSH config value: strips surrounding double quotes and restores backslash escapes. */
export function parseSshConfigValue(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    const inner = trimmed.slice(1, -1);
    let out = "";
    for (let index = 0; index < inner.length; index += 1) {
      const char = inner[index]!;
      if (char === "\\" && index + 1 < inner.length) {
        out += inner[index + 1]!;
        index += 1;
      } else {
        out += char;
      }
    }
    return out;
  }
  return trimmed;
}

/**
 * Encodes one OpenSSH config value. Only values with whitespace, quotes or backslashes are
 * quoted, so repeated parse/format cycles never produce double quoting.
 */
export function formatSshConfigValue(value: string): string {
  if (value.length === 0) return '""';
  if (!/[\s"\\]/u.test(value)) return value;
  return `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
}

export function validateIdentityPath(raw: string): Effect.Effect<string, SshInvalidTargetError> {
  return Effect.suspend(() => {
    const value = raw.trim();
    if (value.length === 0) {
      return Effect.fail(new SshInvalidTargetError({ message: "SSH identity path is required." }));
    }
    if (CONTROL_CHARACTER_RE.test(raw)) {
      return Effect.fail(
        new SshInvalidTargetError({
          message: "SSH identity path cannot contain control characters.",
        }),
      );
    }
    if (UNSAFE_IDENTITY_PATH_RE.test(value)) {
      return Effect.fail(
        new SshInvalidTargetError({
          message: "SSH identity path cannot contain quotes or backslashes.",
        }),
      );
    }
    return Effect.succeed(value);
  });
}

export function parseSshHostInput(
  raw: string,
  explicitPort?: number | null,
  explicitUsername?: string | null,
): Effect.Effect<ParsedSshHostInput, SshInvalidTargetError> {
  return Effect.suspend(() => {
    let text = raw.trim();
    if (text.length === 0) {
      return Effect.fail(new SshInvalidTargetError({ message: "SSH host or IP is required." }));
    }
    if (/\s/u.test(text)) {
      return Effect.fail(
        new SshInvalidTargetError({ message: "SSH host cannot contain whitespace." }),
      );
    }

    let parsedUsername: string | null = null;
    const atIndex = text.lastIndexOf("@");
    if (atIndex !== -1) {
      const userPart = text.slice(0, atIndex);
      const hostPart = text.slice(atIndex + 1);
      if (userPart.length === 0 || hostPart.length === 0) {
        return Effect.fail(new SshInvalidTargetError({ message: "Invalid SSH target format." }));
      }
      parsedUsername = userPart;
      text = hostPart;
    }

    let parsedPort: number | null = null;
    let host = text;
    if (text.startsWith("[")) {
      const match = /^\[([^\]]+)\](?::(\d+))?$/u.exec(text);
      if (!match?.[1]) {
        return Effect.fail(
          new SshInvalidTargetError({ message: "Invalid bracketed SSH host or port." }),
        );
      }
      host = match[1];
      if (match[2] !== undefined) {
        parsedPort = Number.parseInt(match[2], 10);
      }
    } else if (text.includes(":") && !isIpAddress(text)) {
      const colonParts = text.split(":");
      if (colonParts.length !== 2 || !/^\d+$/u.test(colonParts[1] ?? "")) {
        return Effect.fail(new SshInvalidTargetError({ message: "Invalid SSH port." }));
      }
      host = colonParts[0]!;
      parsedPort = Number.parseInt(colonParts[1]!, 10);
    }

    if (host.startsWith("-")) {
      return Effect.fail(new SshInvalidTargetError({ message: "SSH host cannot start with '-'." }));
    }

    const isIp = isIpAddress(host);
    if (!isIp && !HOSTNAME_RE.test(host)) {
      return Effect.fail(new SshInvalidTargetError({ message: `Invalid SSH host: ${host}` }));
    }

    const port = explicitPort ?? parsedPort;
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535)) {
      return Effect.fail(
        new SshInvalidTargetError({ message: "SSH port must be between 1 and 65535." }),
      );
    }

    const username = explicitUsername?.trim() || parsedUsername || null;
    if (username !== null && !USERNAME_RE.test(username)) {
      return Effect.fail(
        new SshInvalidTargetError({ message: `Invalid SSH username: ${username}` }),
      );
    }

    return Effect.succeed({ host, port, username, isIp });
  });
}

function validateAlias(alias: string): Effect.Effect<string, SshInvalidTargetError> {
  const trimmed = alias.trim();
  if (trimmed.length === 0 || trimmed.startsWith("-") || !ALIAS_RE.test(trimmed)) {
    return Effect.fail(new SshInvalidTargetError({ message: `Invalid SSH alias: ${alias}` }));
  }
  return Effect.succeed(trimmed);
}

interface LocalToolResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

const runLocalTool = Effect.fn("ssh/onboarding.runLocalTool")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly stdin?: string;
  readonly timeoutMs?: number;
}): Effect.fn.Return<LocalToolResult, SshCommandError, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const timeoutMs = input.timeoutMs ?? 5_000;

  const run = Effect.scopedWith((scope) =>
    Effect.gen(function* () {
      const child = yield* spawner
        .spawn(
          ChildProcess.make(input.command, [...input.args], {
            extendEnv: true,
            forceKillAfter: "1 second",
            stdin: {
              stream:
                input.stdin === undefined ? Stream.empty : Stream.make(encoder.encode(input.stdin)),
              endOnDone: true,
            },
          }),
        )
        .pipe(
          Effect.provideService(Scope.Scope, scope),
          Effect.mapError(
            (cause) =>
              new SshCommandError({
                command: [input.command, ...input.args],
                exitCode: null,
                stderr: "",
                message: cause instanceof Error ? cause.message : `Failed to run ${input.command}.`,
                cause,
              }),
          ),
        );

      const [stdoutChunks, stderrChunks, exitCode] = yield* Effect.all(
        [
          child.stdout.pipe(Stream.decodeText(), Stream.runCollect),
          child.stderr.pipe(Stream.decodeText(), Stream.runCollect),
          child.exitCode.pipe(Effect.map(Number)),
        ],
        { concurrency: "unbounded" },
      ).pipe(
        Effect.mapError(
          (cause) =>
            new SshCommandError({
              command: [input.command, ...input.args],
              exitCode: null,
              stderr: "",
              message:
                cause instanceof Error ? cause.message : `Failed to read ${input.command} output.`,
              cause,
            }),
        ),
      );

      return {
        exitCode,
        stdout: [...stdoutChunks].join(""),
        stderr: [...stderrChunks].join(""),
        timedOut: false,
      };
    }),
  );

  return yield* run.pipe(
    Effect.timeoutOption(Duration.millis(timeoutMs)),
    Effect.map(
      Option.getOrElse((): LocalToolResult => ({
        exitCode: null,
        stdout: "",
        stderr: "",
        timedOut: true,
      })),
    ),
  );
});

export interface KeyScanEntry {
  readonly hostField: string;
  readonly keyType: string;
  readonly keyBlob: string;
  readonly marker?: string;
}

export function parseKeyLines(lines: ReadonlyArray<string>): ReadonlyArray<KeyScanEntry> {
  const entries: KeyScanEntry[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/u);
    if (parts.length < 3) continue;
    let marker: string | undefined;
    let hostField = parts[0]!;
    let keyType = parts[1]!;
    let keyBlob = parts[2]!;
    if (hostField.startsWith("@")) {
      if (parts.length < 4) continue;
      marker = hostField;
      hostField = parts[1]!;
      keyType = parts[2]!;
      keyBlob = parts[3]!;
    }
    const pairKey = `${marker ?? ""}\u0000${keyType}\u0000${keyBlob}`;
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);
    entries.push(
      marker === undefined
        ? { hostField, keyType, keyBlob }
        : { hostField, keyType, keyBlob, marker },
    );
  }
  return entries;
}

export function parseFingerprintLines(stdout: string): ReadonlyArray<DesktopSshHostKeyFingerprint> {
  const result: DesktopSshHostKeyFingerprint[] = [];
  const seen = new Set<string>();
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const match = FINGERPRINT_LINE_RE.exec(line);
    if (!match) continue;
    const bits = Number.parseInt(match[1]!, 10);
    const fingerprint = match[2]!;
    const keyType = match[3]!.toUpperCase();
    const dedupe = `${keyType}:${fingerprint}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    result.push({
      keyType,
      fingerprint,
      bits: Number.isInteger(bits) ? bits : null,
    });
  }
  return result;
}

function parseFingerprintLinesRaw(stdout: string): ReadonlyArray<DesktopSshHostKeyFingerprint> {
  const result: DesktopSshHostKeyFingerprint[] = [];
  for (const rawLine of stdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const match = FINGERPRINT_LINE_RE.exec(line);
    if (!match) continue;
    const bits = Number.parseInt(match[1]!, 10);
    result.push({
      keyType: match[3]!.toUpperCase(),
      fingerprint: match[2]!,
      bits: Number.isInteger(bits) ? bits : null,
    });
  }
  return result;
}

const computeFingerprintsStrict = Effect.fn("ssh/onboarding.computeFingerprintsStrict")(function* (
  lines: ReadonlyArray<string>,
) {
  const clean = lines
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"))
    .map((line) => {
      const parts = line.split(/\s+/u);
      if (parts[0] === "@revoked" || parts[0] === "@cert-authority") {
        return parts.slice(1).join(" ");
      }
      return line;
    });
  if (clean.length === 0) return [] as ReadonlyArray<DesktopSshHostKeyFingerprint>;
  const result = yield* runLocalTool({
    command: "ssh-keygen",
    args: ["-lf", "-"],
    stdin: `${clean.join("\n")}\n`,
    timeoutMs: 4_000,
  });
  if (result.timedOut) {
    return yield* new SshCommandError({
      command: ["ssh-keygen", "-lf", "-"],
      exitCode: null,
      stderr: result.stderr,
      message: "Timed out while computing SSH key fingerprints.",
    });
  }
  if (result.exitCode !== 0 || result.stderr.trim().length > 0) {
    return yield* new SshCommandError({
      command: ["ssh-keygen", "-lf", "-"],
      exitCode: result.exitCode,
      stderr: result.stderr,
      message:
        result.stderr.trim() ||
        `Could not compute fingerprints for every SSH key (ssh-keygen exited with ${result.exitCode ?? "no status"}).`,
    });
  }
  const raw = parseFingerprintLinesRaw(result.stdout);
  if (raw.length !== clean.length) {
    return yield* new SshCommandError({
      command: ["ssh-keygen", "-lf", "-"],
      exitCode: 1,
      stderr: result.stderr,
      message: `Could not compute a fingerprint for every SSH key (${raw.length} of ${clean.length} parsed).`,
    });
  }
  const seen = new Set<string>();
  const unique: DesktopSshHostKeyFingerprint[] = [];
  for (const entry of raw) {
    const key = `${entry.keyType}:${entry.fingerprint}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(entry);
  }
  return unique;
});

interface PortProbeResult {
  readonly port: number;
  readonly reachable: boolean;
  readonly banner: string | null;
  readonly closedByRemote: boolean;
  readonly entries: ReadonlyArray<KeyScanEntry>;
  readonly keyLines: ReadonlyArray<string>;
}

const scanSshPort = Effect.fn("ssh/onboarding.scanSshPort")(function* (
  host: string,
  port: number,
  timeoutSec = 3,
): Effect.fn.Return<PortProbeResult, SshCommandError, ChildProcessSpawner.ChildProcessSpawner> {
  const result = yield* runLocalTool({
    command: "ssh-keyscan",
    args: ["-T", String(timeoutSec), "-p", String(port), "--", host],
    timeoutMs: (timeoutSec + 2) * 1_000,
  });
  const entries = parseKeyLines(result.stdout.split(/\r?\n/u));
  const pattern = knownHostsPattern(host, port);
  const keyLines = entries
    .filter((entry) => entry.marker === undefined)
    .map((entry) => `${pattern} ${entry.keyType} ${entry.keyBlob}`);
  const combinedLines = [...result.stdout.split(/\r?\n/u), ...result.stderr.split(/\r?\n/u)];
  let banner: string | null = null;
  for (const line of combinedLines) {
    const idx = line.indexOf("SSH-");
    if (idx !== -1) {
      banner = line.slice(idx).trim();
      break;
    }
  }
  const closedByRemote = `${result.stdout}\n${result.stderr}`
    .toLowerCase()
    .includes("connection closed by remote host");
  return {
    port,
    reachable: entries.length > 0,
    banner,
    closedByRemote,
    entries,
    keyLines,
  };
});

const resolveHomeDir = (options?: SshOnboardingOptions) =>
  options?.homeDir !== undefined ? Effect.succeed(options.homeDir) : HostProcess.HomeDirectory;

const resolveSshDir = (path: Path.Path, options?: SshOnboardingOptions) =>
  Effect.map(resolveHomeDir(options), (home) => path.join(home, ".ssh"));

const getSystemUsername = Effect.map(HostProcess.Username, (name) => {
  const trimmed = name?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
});

// One in-process mutex per normalized file path serializes complete read-modify-write cycles.
const fileLocks = new Map<string, Semaphore.Semaphore>();

function lockForPath(filePath: string): Semaphore.Semaphore {
  let lock = fileLocks.get(filePath);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    fileLocks.set(filePath, lock);
  }
  return lock;
}

const readTextFileIfExists = Effect.fn("ssh/onboarding.readTextFileIfExists")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(filePath).pipe(
    Effect.asSome,
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(Option.none<string>()),
    ),
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["read", filePath],
          exitCode: null,
          stderr: "",
          message: `Could not read ${filePath}.`,
          cause,
        }),
    ),
  );
});

const pathExists = Effect.fn("ssh/onboarding.pathExists")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.exists(filePath).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["stat", filePath],
          exitCode: null,
          stderr: "",
          message: `Could not inspect ${filePath}.`,
          cause,
        }),
    ),
  );
});

const ensureSshDir = Effect.fn("ssh/onboarding.ensureSshDir")(function* (sshDir: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.makeDirectory(sshDir, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["mkdir", sshDir],
          exitCode: null,
          stderr: "",
          message: `Failed to create ${sshDir}.`,
          cause,
        }),
    ),
  );
  yield* fs.chmod(sshDir, 0o700).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["chmod", "700", sshDir],
          exitCode: null,
          stderr: "",
          message: `Failed to secure permissions on ${sshDir}.`,
          cause,
        }),
    ),
  );
});

// Follow an existing file symlink, or a symlinked parent directory, so atomic rename updates the
// real dotfile target instead of replacing the user's symlink with a plain file.
const resolveWriteTarget = Effect.fn("ssh/onboarding.resolveWriteTarget")(function* (
  filePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const statInfo = yield* fs.lstat(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["lstat", filePath],
          exitCode: null,
          stderr: "",
          message: `Could not inspect ${filePath}.`,
          cause,
        }),
    ),
  );
  if (statInfo !== null) {
    const existing = yield* fs.realPath(filePath).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(Option.none<string>()),
      ),
      Effect.mapError(
        (cause) =>
          new SshCommandError({
            command: ["realpath", filePath],
            exitCode: null,
            stderr: "",
            message: `Could not resolve ${filePath}.`,
            cause,
          }),
      ),
    );
    if (Option.isSome(existing)) return existing.value;
    if (statInfo.type === "SymbolicLink") {
      return yield* new SshCommandError({
        command: ["realpath", filePath],
        exitCode: null,
        stderr: "",
        message: withErrorCode(
          SshOnboardingErrorCode.fileChanged,
          `Refusing to modify ${filePath} because it is a dangling symbolic link. Fix or remove the symlink first.`,
        ),
      });
    }
  }
  const directory = path.dirname(filePath);
  let current = directory;
  const missingSegments: string[] = [];
  while (true) {
    const resolved = yield* fs.realPath(current).pipe(
      Effect.asSome,
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed(Option.none<string>()),
      ),
      Effect.mapError(
        (cause) =>
          new SshCommandError({
            command: ["realpath", current],
            exitCode: null,
            stderr: "",
            message: `Could not resolve ${current}.`,
            cause,
          }),
      ),
    );
    if (Option.isSome(resolved)) {
      return path.join(resolved.value, ...missingSegments.reverse(), path.basename(filePath));
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return path.join(current, ...missingSegments.reverse(), path.basename(filePath));
    }
    missingSegments.push(path.basename(current));
    current = parent;
  }
});

const fsFailure =
  (command: ReadonlyArray<string>, message: string) =>
  (cause: unknown): SshCommandError =>
    new SshCommandError({
      command,
      exitCode: null,
      stderr: "",
      message,
      cause,
    });

export interface AtomicWriteSnapshot {
  readonly existed: boolean;
  readonly raw: string;
}

export interface WriteFileAtomicOptions {
  /** Normalized real path resolved when the caller acquired the file lock. */
  readonly expectedResolvedPath: string;
  readonly initialSnapshot: AtomicWriteSnapshot;
  readonly backupPath?: string;
  /** @internal Deterministic test hook invoked after the backup and before final re-verification. */
  readonly afterBackup?: () => void;
}

const fileChangedError = (filePath: string): SshCommandError =>
  new SshCommandError({
    command: ["write", filePath],
    exitCode: null,
    stderr: "",
    message: withErrorCode(
      SshOnboardingErrorCode.fileChanged,
      `${filePath} changed on disk while it was being updated. Try again.`,
    ),
  });

/**
 * Writes `content` to the exact resolved path bound by the caller's lock and snapshot. The target
 * is re-resolved and its snapshot re-read immediately before the atomic rename, after any backup
 * file has been written, so external edits or a symlink repoint never get overwritten silently.
 */
export const writeFileAtomic = Effect.fn("ssh/onboarding.writeFileAtomic")(function* (
  filePath: string,
  content: string,
  mode = 0o600,
  options: WriteFileAtomicOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const target = options.expectedResolvedPath;
  const resolvedExpected = path.resolve(target);
  const directory = path.dirname(target);
  yield* fs.makeDirectory(directory, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["mkdir", directory],
          exitCode: null,
          stderr: "",
          message: `Failed to create ${directory}.`,
          cause,
        }),
    ),
  );
  const tempPath = yield* fs
    .makeTempFileScoped({
      directory,
      prefix: `.${path.basename(target)}.`,
    })
    .pipe(
      Effect.mapError(
        fsFailure(["tempfile", directory], `Failed to create a temporary file in ${directory}.`),
      ),
    );
  yield* fs.writeFileString(tempPath, content).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["write", tempPath],
          exitCode: null,
          stderr: "",
          message: `Failed to write ${filePath}.`,
          cause,
        }),
    ),
  );
  yield* fs.chmod(tempPath, mode).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["chmod", filePath],
          exitCode: null,
          stderr: "",
          message: `Failed to set permissions on ${filePath}.`,
          cause,
        }),
    ),
  );

  const canonicalizeTarget = Effect.fn("ssh/onboarding.writeFileAtomic.canonicalize")(function* (
    candidate: string,
  ) {
    const directory = path.dirname(candidate);
    const canonicalDirectory = yield* fs
      .realPath(directory)
      .pipe(Effect.orElseSucceed(() => directory));
    return path.join(canonicalDirectory, path.basename(candidate));
  });
  const verifyTargetSnapshot = Effect.gen(function* () {
    const currentTarget = yield* resolveWriteTarget(filePath);
    const [normalizedCurrent, normalizedExpected] = yield* Effect.all([
      canonicalizeTarget(currentTarget),
      canonicalizeTarget(resolvedExpected),
    ]);
    if (normalizedCurrent !== normalizedExpected) {
      return yield* fileChangedError(filePath);
    }
    const current = yield* readTextFileIfExists(target);
    const existed = Option.isSome(current);
    const raw = Option.getOrElse(current, () => "");
    if (existed !== options.initialSnapshot.existed || raw !== options.initialSnapshot.raw) {
      return yield* fileChangedError(filePath);
    }
  }).pipe(Effect.onError(() => fs.remove(tempPath, { force: true }).pipe(Effect.ignore)));

  yield* verifyTargetSnapshot;
  if (options.initialSnapshot.existed && options.backupPath !== undefined) {
    yield* writeBackupStrict(options.backupPath, options.initialSnapshot.raw);
  }
  if (options.afterBackup !== undefined) {
    yield* Effect.sync(options.afterBackup);
  }
  // Re-check the lock-bound target and snapshot immediately before the atomic rename.
  yield* verifyTargetSnapshot;
  yield* fs.rename(tempPath, target).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["rename", filePath],
          exitCode: null,
          stderr: "",
          message: `Failed to replace ${filePath}.`,
          cause,
        }),
    ),
  );
}, Effect.scoped);

const writeBackupStrict = Effect.fn("ssh/onboarding.writeBackupStrict")(function* (
  backupPath: string,
  content: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const backupStat = yield* fs.lstat(backupPath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(null),
    ),
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["lstat", backupPath],
          exitCode: null,
          stderr: "",
          message: `Could not inspect backup path ${backupPath}.`,
          cause,
        }),
    ),
  );
  if (backupStat?.type === "SymbolicLink") {
    return yield* new SshCommandError({
      command: ["lstat", backupPath],
      exitCode: null,
      stderr: "",
      message: withErrorCode(
        SshOnboardingErrorCode.fileChanged,
        `Refusing to write backup ${backupPath} because it is a symbolic link. Remove the symlink first.`,
      ),
    });
  }
  const target = backupPath;
  const directory = path.dirname(target);
  yield* fs.makeDirectory(directory, { recursive: true }).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["mkdir", directory],
          exitCode: null,
          stderr: "",
          message: `Failed to back up existing SSH configuration to ${backupPath}.`,
          cause,
        }),
    ),
  );
  yield* Effect.scoped(
    Effect.gen(function* () {
      const tempPath = yield* fs
        .makeTempFileScoped({
          directory,
          prefix: `.${path.basename(target)}.`,
        })
        .pipe(
          Effect.mapError(
            fsFailure(
              ["backup", backupPath],
              `Failed to back up existing SSH configuration to ${backupPath}.`,
            ),
          ),
        );
      yield* fs.writeFileString(tempPath, content).pipe(
        Effect.mapError(
          (cause) =>
            new SshCommandError({
              command: ["backup", backupPath],
              exitCode: null,
              stderr: "",
              message: `Failed to back up existing SSH configuration to ${backupPath}.`,
              cause,
            }),
        ),
      );
      yield* fs.chmod(tempPath, 0o600).pipe(
        Effect.mapError(
          (cause) =>
            new SshCommandError({
              command: ["backup", backupPath],
              exitCode: null,
              stderr: "",
              message: `Failed to back up existing SSH configuration to ${backupPath}.`,
              cause,
            }),
        ),
      );
      yield* fs.rename(tempPath, target).pipe(
        Effect.mapError(
          (cause) =>
            new SshCommandError({
              command: ["backup", backupPath],
              exitCode: null,
              stderr: "",
              message: `Failed to back up existing SSH configuration to ${backupPath}.`,
              cause,
            }),
        ),
      );
    }),
  );
});

export interface KnownHostsInspection {
  readonly pattern: string;
  readonly status: "matched" | "missing" | "mismatch" | "revoked" | "ca-trusted";
  readonly existingFingerprints: ReadonlyArray<DesktopSshHostKeyFingerprint>;
  readonly scannedFingerprints: ReadonlyArray<DesktopSshHostKeyFingerprint>;
  readonly revoked: boolean;
}

export interface KnownHostsSnapshot {
  readonly existed: boolean;
  readonly raw: string;
}

function wildcardHostMatches(pattern: string, candidate: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  const regex = new RegExp(`^${escaped.replaceAll("*", ".*").replaceAll("?", ".")}$`, "iu");
  return regex.test(candidate);
}

function knownHostsHostFieldMatches(hostField: string, pattern: string): boolean {
  let matched = false;
  for (const rawToken of hostField.split(",")) {
    const token = rawToken.trim();
    if (token.length === 0) continue;
    const negated = token.startsWith("!");
    const value = negated ? token.slice(1) : token;
    if (wildcardHostMatches(value, pattern)) {
      if (negated) return false;
      matched = true;
    }
  }
  return matched;
}

const KNOWN_HOSTS_KEY_TYPE_RE =
  /^(?:ssh-[A-Za-z0-9@._-]+|ecdsa-sha2-[A-Za-z0-9@._-]+|sk-[A-Za-z0-9@._-]+|[A-Za-z0-9@._-]+-cert-v01@openssh\.com)$/u;

function isValidKnownHostsKeyLineFields(keyType: string, keyBlob: string): boolean {
  if (!KNOWN_HOSTS_KEY_TYPE_RE.test(keyType)) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(keyBlob)) return false;
  const decoded = Buffer.from(keyBlob, "base64");
  if (decoded.length === 0) return false;
  return decoded.toString("base64").replace(/=+$/u, "") === keyBlob.replace(/=+$/u, "");
}

function collectWildcardKnownHostsPatterns(raw: string, pattern: string): ReadonlyArray<string> {
  const patterns = new Set<string>();
  for (const rawLine of raw.split(/\r?\n/u)) {
    const parsed = parseKnownHostsLineForRewrite(rawLine);
    if (parsed === null || parsed.marker !== null || parsed.hostField.startsWith("|")) continue;
    for (const rawToken of parsed.hostField.split(",")) {
      const token = rawToken.trim();
      if (token.length === 0 || token.startsWith("!")) continue;
      if (!/[*?]/u.test(token)) continue;
      if (wildcardHostMatches(token, pattern)) patterns.add(token);
    }
  }
  return [...patterns];
}

const readKnownHostsSnapshot = Effect.fn("ssh/onboarding.readKnownHostsSnapshot")(function* (
  knownHostsPath: string,
) {
  const existing = yield* readTextFileIfExists(knownHostsPath);
  return {
    existed: Option.isSome(existing),
    raw: Option.getOrElse(existing, () => ""),
  } satisfies KnownHostsSnapshot;
});

const lookupHashedKnownHostsLines = Effect.fn("ssh/onboarding.lookupHashedKnownHostsLines")(
  function* (input: {
    readonly pattern: string;
    readonly hashedLines: ReadonlyArray<string>;
    readonly sshDir: string;
  }) {
    if (input.hashedLines.length === 0) return [] as string[];
    const fs = yield* FileSystem.FileSystem;
    const result = yield* Effect.scoped(
      Effect.gen(function* () {
        const tempPath = yield* fs
          .makeTempFileScoped({
            directory: input.sshDir,
            prefix: ".known_hosts.lookup.",
          })
          .pipe(
            Effect.mapError(
              fsFailure(
                ["tempfile", input.sshDir],
                "Failed to create a temporary known_hosts file for lookup.",
              ),
            ),
          );
        yield* fs
          .writeFileString(tempPath, `${input.hashedLines.join("\n")}\n`)
          .pipe(
            Effect.mapError(
              fsFailure(["write", tempPath], "Failed to write the temporary known_hosts file."),
            ),
          );
        return yield* runLocalTool({
          command: "ssh-keygen",
          args: ["-F", input.pattern, "-f", tempPath],
          timeoutMs: 4_000,
        });
      }),
    );
    const stderrTrim = result.stderr.trim();
    const stdoutTrim = result.stdout.trim();
    if (result.timedOut || result.exitCode === null) {
      return yield* new SshCommandError({
        command: ["ssh-keygen", "-F", input.pattern, "-f", "known_hosts"],
        exitCode: result.exitCode,
        stderr: result.stderr,
        message: `Timed out while searching ~/.ssh/known_hosts for ${input.pattern}.`,
      });
    }
    if (stderrTrim.length > 0) {
      return yield* new SshCommandError({
        command: ["ssh-keygen", "-F", input.pattern, "-f", "known_hosts"],
        exitCode: result.exitCode,
        stderr: result.stderr,
        message:
          stderrTrim ||
          `Could not search ~/.ssh/known_hosts for ${input.pattern} (ssh-keygen exited with ${result.exitCode}).`,
      });
    }
    if (result.exitCode === 0) {
      return stdoutTrim.length === 0
        ? []
        : stdoutTrim
            .split(/\r?\n/u)
            .map((line) => line.trim())
            .filter((line) => line.length > 0 && !line.startsWith("#"));
    }
    // ssh-keygen -F exits with 1 and no output when no hashed record matches.
    if (result.exitCode === 1 && stdoutTrim.length === 0) return [];
    return yield* new SshCommandError({
      command: ["ssh-keygen", "-F", input.pattern, "-f", "known_hosts"],
      exitCode: result.exitCode,
      stderr: result.stderr,
      message: `Could not search ~/.ssh/known_hosts for ${input.pattern} (ssh-keygen exited with ${result.exitCode}).`,
    });
  },
);

const matchKnownHostsLinesFromSnapshot = Effect.fn(
  "ssh/onboarding.matchKnownHostsLinesFromSnapshot",
)(function* (input: {
  readonly pattern: string;
  readonly snapshot: KnownHostsSnapshot;
  readonly sshDir: string;
}) {
  if (!input.snapshot.existed || input.snapshot.raw.length === 0) return [] as string[];
  const plainMatches: string[] = [];
  const hashedLines: string[] = [];
  for (const rawLine of input.snapshot.raw.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const parts = trimmed.split(/\s+/u);
    const hasMarker = parts[0]!.startsWith("@");
    const hostField = hasMarker ? parts[1] : parts[0];
    if (hostField === undefined) continue;
    if (hostField.startsWith("|")) {
      hashedLines.push(rawLine);
      continue;
    }
    if (!knownHostsHostFieldMatches(hostField, input.pattern)) continue;
    const requiredFields = hasMarker ? 4 : 3;
    const keyType = parts[hasMarker ? 2 : 1];
    const keyBlob = parts[hasMarker ? 3 : 2];
    if (
      parts.length < requiredFields ||
      keyType === undefined ||
      keyBlob === undefined ||
      !isValidKnownHostsKeyLineFields(keyType, keyBlob)
    ) {
      return yield* new SshCommandError({
        command: ["ssh-keygen", "-F", input.pattern, "-f", "known_hosts"],
        exitCode: 1,
        stderr: "",
        message: `~/.ssh/known_hosts contains a malformed record for ${input.pattern} that cannot be verified: ${trimmed}`,
      });
    }
    plainMatches.push(trimmed);
  }
  const hashedMatches = yield* lookupHashedKnownHostsLines({
    pattern: input.pattern,
    hashedLines,
    sshDir: input.sshDir,
  });
  const seen = new Set<string>();
  const matched: string[] = [];
  for (const line of [...plainMatches, ...hashedMatches]) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    matched.push(trimmed);
  }
  return matched;
});

const inspectKnownHostsSnapshot = Effect.fn("ssh/onboarding.inspectKnownHostsSnapshot")(
  function* (input: {
    readonly pattern: string;
    readonly snapshot: KnownHostsSnapshot;
    readonly scannedEntries: ReadonlyArray<KeyScanEntry>;
    readonly sshDir: string;
  }) {
    const existingLines = yield* matchKnownHostsLinesFromSnapshot({
      pattern: input.pattern,
      snapshot: input.snapshot,
      sshDir: input.sshDir,
    });
    const existingEntries = parseKeyLines(existingLines);
    const revokedEntries = existingEntries.filter((entry) => entry.marker === "@revoked");
    const certAuthorityEntries = existingEntries.filter(
      (entry) => entry.marker === "@cert-authority",
    );
    const activeEntries = existingEntries.filter((entry) => entry.marker === undefined);
    const activeLines = existingLines.filter((line) => {
      const parsedEntries = parseKeyLines([line]);
      return parsedEntries.length > 0 && parsedEntries[0]?.marker === undefined;
    });
    const markerLines = existingLines.filter((line) => {
      const parsedEntries = parseKeyLines([line]);
      return parsedEntries.length > 0 && parsedEntries[0]?.marker !== undefined;
    });
    if (markerLines.length > 0) {
      // Non-active records still must contain fingerprintable keys; never skip a broken record.
      yield* computeFingerprintsStrict(markerLines);
    }
    const existingPairs = new Set(
      activeEntries.map((entry) => `${entry.keyType}\u0000${entry.keyBlob}`),
    );
    const scannedActive = input.scannedEntries.filter((entry) => entry.marker === undefined);
    const scannedPairs = new Set(
      scannedActive.map((entry) => `${entry.keyType}\u0000${entry.keyBlob}`),
    );

    const revoked =
      revokedEntries.length > 0 &&
      scannedActive.some((scanned) =>
        revokedEntries.some(
          (entry) => entry.keyType === scanned.keyType && entry.keyBlob === scanned.keyBlob,
        ),
      );
    let status: KnownHostsInspection["status"];
    if (revoked) {
      status = "revoked";
    } else if (existingPairs.size === 0) {
      status = certAuthorityEntries.length > 0 ? "ca-trusted" : "missing";
    } else if ([...existingPairs].every((pair) => scannedPairs.has(pair))) {
      status = "matched";
    } else {
      status = "mismatch";
    }

    const scannedNormalized = scannedActive.map(
      (entry) => `${input.pattern} ${entry.keyType} ${entry.keyBlob}`,
    );
    const existingFingerprints =
      activeLines.length === 0 ? [] : yield* computeFingerprintsStrict(activeLines);
    const scannedFingerprints = yield* computeFingerprintsStrict(scannedNormalized);

    return {
      pattern: input.pattern,
      status,
      existingFingerprints,
      scannedFingerprints,
      revoked,
    } satisfies KnownHostsInspection;
  },
);

const inspectKnownHosts = Effect.fn("ssh/onboarding.inspectKnownHosts")(function* (
  host: string,
  port: number,
  scannedEntries: ReadonlyArray<KeyScanEntry>,
  options?: SshOnboardingOptions,
) {
  const path = yield* Path.Path;
  const sshDir = yield* resolveSshDir(path, options);
  const knownHostsPath = path.join(sshDir, "known_hosts");
  const pattern = knownHostsPattern(host, port);
  // Strict read: only a missing file is an empty known_hosts. Any other failure aborts.
  const snapshot = yield* readKnownHostsSnapshot(knownHostsPath);
  return yield* inspectKnownHostsSnapshot({
    pattern,
    snapshot,
    scannedEntries,
    sshDir,
  });
});

export const probeSshHostKey = Effect.fn("ssh/onboarding.probeSshHostKey")(function* (
  host: string,
  port: number,
  options?: SshOnboardingOptions,
) {
  const parsed = yield* parseSshHostInput(host, port);
  const scan = yield* scanSshPort(parsed.host, parsed.port ?? 22);
  if (!scan.reachable) {
    return yield* new SshCommandError({
      command: ["ssh-keyscan", "-p", String(parsed.port ?? 22), parsed.host],
      exitCode: 1,
      stderr: "",
      message: `Could not read SSH host key from ${parsed.host}:${parsed.port ?? 22}.`,
    });
  }
  const inspection = yield* inspectKnownHosts(
    parsed.host,
    parsed.port ?? 22,
    scan.entries,
    options,
  );
  return {
    host: parsed.host,
    port: parsed.port ?? 22,
    ...inspection,
  };
});

interface LocalPublicKeyValidation {
  readonly ok: boolean;
  readonly reason?: string;
  readonly keyType: string;
  readonly bits: number | null;
}

const validateLocalPublicKey = Effect.fn("ssh/onboarding.validateLocalPublicKey")(function* (
  publicKeyLine: string,
) {
  const trimmed = publicKeyLine.trim();
  const match = PUBKEY_RE.exec(trimmed);
  if (!match?.[1] || !match[2]) {
    return {
      ok: false,
      reason: "Unsupported SSH public key format.",
      keyType: "KEY",
      bits: null,
    } satisfies LocalPublicKeyValidation;
  }
  const computed = yield* computeFingerprintsStrict([trimmed]).pipe(
    Effect.map((entries) => entries[0] ?? null),
    Effect.orElseSucceed(() => null),
  );
  const fp = computed;
  if (!fp) {
    return {
      ok: false,
      reason: "Could not compute a fingerprint for this SSH public key.",
      keyType: "KEY",
      bits: null,
    } satisfies LocalPublicKeyValidation;
  }
  if (fp.keyType === "RSA" && (fp.bits === null || fp.bits < 2048)) {
    return {
      ok: false,
      reason: withErrorCode(
        SshOnboardingErrorCode.weakKeyRejected,
        "SSH RSA keys must be at least 2048 bits.",
      ),
      keyType: fp.keyType,
      bits: fp.bits,
    } satisfies LocalPublicKeyValidation;
  }
  return {
    ok: true,
    keyType: fp.keyType,
    bits: fp.bits,
  } satisfies LocalPublicKeyValidation;
});

const derivePublicKeyLine = Effect.fn("ssh/onboarding.derivePublicKeyLine")(function* (
  privateKeyPath: string,
) {
  const derived = yield* runLocalTool({
    command: "ssh-keygen",
    args: ["-y", "-P", "", "-f", privateKeyPath],
    timeoutMs: 4_000,
  });
  const line = derived.stdout.trim();
  if (derived.exitCode !== 0 || !PUBKEY_RE.test(line)) return null;
  return line;
});

const readFirstPublicKeyLine = Effect.fn("ssh/onboarding.readFirstPublicKeyLine")(function* (
  pubPath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const text = yield* fs.readFileString(pubPath).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["read", pubPath],
          exitCode: null,
          stderr: "",
          message: `Could not read public key ${pubPath}.`,
          cause,
        }),
    ),
  );
  return (
    text
      .split(/\r?\n/u)
      .map((entry) => entry.trim())
      .find((entry) => entry.length > 0 && !entry.startsWith("#")) ?? null
  );
});

export interface LocalIdentityCandidate {
  readonly identity: DesktopSshLocalIdentity;
  readonly publicKeyLine: string;
}

const findBestLocalIdentity = Effect.fn("ssh/onboarding.findBestLocalIdentity")(function* (
  options?: SshOnboardingOptions,
): Effect.fn.Return<
  LocalIdentityCandidate | null,
  SshCommandError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const path = yield* Path.Path;
  const sshDir = yield* resolveSshDir(path, options);

  for (const name of ["id_ed25519", "id_ecdsa", "id_rsa"] as const) {
    const keyPath = path.join(sshDir, name);
    const pubPath = `${keyPath}.pub`;
    if (!(yield* pathExists(keyPath))) continue;

    let publicKeyLine: string | null = null;
    if (yield* pathExists(pubPath)) {
      publicKeyLine = yield* readFirstPublicKeyLine(pubPath);
    } else {
      publicKeyLine = yield* derivePublicKeyLine(keyPath);
    }
    if (publicKeyLine === null || !PUBKEY_RE.test(publicKeyLine)) continue;
    const validation = yield* validateLocalPublicKey(publicKeyLine);
    if (!validation.ok) continue;
    return {
      identity: {
        path: keyPath,
        displayPath: `~/.ssh/${name}`,
        keyType: validation.keyType,
        bits: validation.bits,
      },
      publicKeyLine,
    };
  }
  return null;
});

const readPublicKeyLine = Effect.fn("ssh/onboarding.readPublicKeyLine")(function* (
  identityPath: string,
) {
  const pubPath = `${identityPath}.pub`;
  if (yield* pathExists(pubPath)) {
    const text = yield* (yield* FileSystem.FileSystem).readFileString(pubPath).pipe(
      Effect.mapError(
        (cause) =>
          new SshCommandError({
            command: ["read", pubPath],
            exitCode: null,
            stderr: "",
            message: `Could not read public key ${pubPath}.`,
            cause,
          }),
      ),
    );
    const line = text
      .split(/\r?\n/u)
      .map((entry) => entry.trim())
      .find((entry) => entry.length > 0 && !entry.startsWith("#"));
    if (line && PUBKEY_RE.test(line)) {
      return line;
    }
    return yield* new SshInvalidTargetError({
      message: `Public key file ${pubPath} has an unsupported format.`,
    });
  }

  const derivedLine = yield* derivePublicKeyLine(identityPath);
  if (derivedLine !== null) return derivedLine;
  return yield* new SshInvalidTargetError({
    message: `Public key ${pubPath} was not found and could not be derived without a passphrase.`,
  });
});

const resolveOrCreateIdentity = Effect.fn("ssh/onboarding.resolveOrCreateIdentity")(function* (
  explicitPath: string | undefined,
  options?: SshOnboardingOptions,
): Effect.fn.Return<
  { readonly identity: DesktopSshLocalIdentity; readonly publicKeyLine: string },
  SshCommandError | SshInvalidTargetError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const path = yield* Path.Path;
  const sshDir = yield* resolveSshDir(path, options);

  if (explicitPath !== undefined) {
    const validatedPath = yield* validateIdentityPath(explicitPath);
    const homeDir = yield* resolveHomeDir(options);
    const resolved = validatedPath.startsWith("~/")
      ? path.join(homeDir, validatedPath.slice(2))
      : validatedPath;
    if (!(yield* pathExists(resolved))) {
      return yield* new SshInvalidTargetError({
        message: `SSH private key not found: ${resolved}`,
      });
    }
    const publicKeyLine = yield* readPublicKeyLine(resolved);
    const validation = yield* validateLocalPublicKey(publicKeyLine);
    if (!validation.ok) {
      return yield* new SshInvalidTargetError({
        message: validation.reason ?? "Unsupported SSH public key.",
      });
    }
    return {
      identity: {
        path: resolved,
        displayPath: resolved.startsWith(sshDir)
          ? `~/.ssh/${path.relative(sshDir, resolved)}`
          : resolved,
        keyType: validation.keyType,
        bits: validation.bits,
      },
      publicKeyLine,
    };
  }

  const existing = yield* findBestLocalIdentity(options);
  if (existing !== null) {
    return { identity: existing.identity, publicKeyLine: existing.publicKeyLine };
  }

  const newKeyPath = path.join(sshDir, "id_ed25519");
  if (yield* pathExists(newKeyPath)) {
    return yield* new SshInvalidTargetError({
      message: `Existing SSH private key ${newKeyPath} could not be used. Fix or remove it before generating a new key.`,
    });
  }
  yield* ensureSshDir(sshDir);
  const generated = yield* runLocalTool({
    command: "ssh-keygen",
    args: ["-t", "ed25519", "-N", "", "-f", newKeyPath],
    timeoutMs: 10_000,
  });
  if (generated.exitCode !== 0) {
    return yield* new SshCommandError({
      command: ["ssh-keygen", "-t", "ed25519", "-f", newKeyPath],
      exitCode: generated.exitCode,
      stderr: generated.stderr,
      message: generated.stderr.trim() || "Failed to generate ~/.ssh/id_ed25519.",
    });
  }
  const publicKeyLine = yield* readPublicKeyLine(newKeyPath);
  const validation = yield* validateLocalPublicKey(publicKeyLine);
  if (!validation.ok) {
    return yield* new SshInvalidTargetError({
      message:
        validation.reason ?? "The generated SSH public key failed validation. Remove it and retry.",
    });
  }
  return {
    identity: {
      path: newKeyPath,
      displayPath: "~/.ssh/id_ed25519",
      keyType: validation.keyType,
      bits: validation.bits ?? 256,
    },
    publicKeyLine,
  };
});

const testPubkeyAuth = Effect.fn("ssh/onboarding.testPubkeyAuth")(function* (
  input: {
    readonly host: string;
    readonly port: number;
    readonly username: string;
    readonly identityPath?: string | null;
  },
  options?: SshOnboardingOptions,
): Effect.fn.Return<
  boolean,
  never,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const path = yield* Path.Path;
  const sshDir = yield* resolveSshDir(path, options);
  const knownHostsPath = path.join(sshDir, "known_hosts");
  const args = [
    "-T",
    "-F",
    "/dev/null",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=4",
    "-o",
    "ControlPath=none",
    "-o",
    `UserKnownHostsFile=${knownHostsPath}`,
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "UpdateHostKeys=no",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ClearAllForwardings=yes",
    ...(input.identityPath ? ["-o", "IdentitiesOnly=yes", "-i", input.identityPath] : []),
    "-p",
    String(input.port),
    "--",
    `${input.username}@${input.host}`,
    "true",
  ];
  return yield* runLocalTool({
    command: "ssh",
    args,
    timeoutMs: 6_000,
  }).pipe(
    Effect.map((result) => result.exitCode === 0),
    Effect.orElseSucceed(() => false),
  );
});

export function buildRemotePublicKeyInstallCommand(publicKeyLine: string): string {
  const trimmed = publicKeyLine.trim();
  const match = PUBKEY_RE.exec(trimmed);
  if (!match?.[1] || !match[2]) {
    throw new Error("Unsupported SSH public key format.");
  }
  const keyB64 = Buffer.from(trimmed, "utf8").toString("base64");
  const typeB64 = Buffer.from(match[1], "utf8").toString("base64");
  const blobB64 = Buffer.from(match[2], "utf8").toString("base64");
  const awkProgram = String.raw`function tokenize(line, arr,   n, i, c, cur, inq, esc, len) {
  n = 0; cur = ""; inq = 0; esc = 0; len = length(line);
  for (i = 1; i <= len; i++) {
    c = substr(line, i, 1);
    if (esc) { cur = cur c; esc = 0; continue }
    if (c == "\\") { esc = 1; cur = cur c; continue }
    if (c == "\"") { inq = !inq; cur = cur c; continue }
    if (!inq && (c == " " || c == "\t" || c == "\r")) {
      if (length(cur) > 0) { n++; arr[n] = cur; cur = "" }
      continue;
    }
    cur = cur c;
  }
  if (length(cur) > 0) { n++; arr[n] = cur }
  return n;
}
function isKeyType(s) {
  return s ~ /^(ssh-[A-Za-z0-9@._-]+|ecdsa-sha2-[A-Za-z0-9@._-]+|sk-[A-Za-z0-9@._-]+|[A-Za-z0-9@._-]+-cert-v01@openssh\.com)$/;
}
BEGIN { f = 0 }
/^[[:space:]]*#/ { next }
/^[[:space:]]*$/ { next }
{
  n = tokenize($0, flds);
  for (i = 1; i <= n; i++) {
    if (isKeyType(flds[i])) {
      if (i < n && flds[i] == t && flds[i + 1] == b) f = 1;
      break;
    }
  }
}
END {
  if (f) printf "T3_AWK_FOUND\n"; else printf "T3_AWK_MISSING\n";
  exit 0;
}`;
  const quotedAwk = `'${awkProgram.replaceAll("'", "'\\''")}'`;
  return (
    'umask 077 && mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh" ' +
    '&& AK="$HOME/.ssh/authorized_keys" ' +
    '&& if [ ! -e "$AK" ]; then (umask 077; : > "$AK") && chmod 600 "$AK"; fi ' +
    `&& KEY=$(printf '%s' '${keyB64}' | base64 -d) ` +
    `&& TYPE=$(printf '%s' '${typeB64}' | base64 -d) ` +
    `&& BLOB=$(printf '%s' '${blobB64}' | base64 -d) ` +
    `&& if RESULT=$(awk -v t="$TYPE" -v b="$BLOB" ${quotedAwk} "$AK"); then :; else rc=$?; printf "T3_KEY_ERROR:read\\n"; exit "$rc"; fi ` +
    '&& case "$RESULT" in ' +
    'T3_AWK_FOUND) printf "T3_KEY_EXISTS:" ;; ' +
    'T3_AWK_MISSING) ([ ! -s "$AK" ] || [ -z "$(tail -c 1 "$AK")" ] || printf "\\n" >> "$AK") ' +
    '&& printf "%s\\n" "$KEY" >> "$AK" && printf "T3_KEY_ADDED:" ;; ' +
    '*) printf "T3_KEY_ERROR:unexpected\\n"; exit 1 ;; esac ' +
    "&& hostname"
  );
}

function managedMarkers(alias: string): readonly [string, string] {
  return [`# >>> t3-ssh-host: ${alias} >>>`, `# <<< t3-ssh-host: ${alias} <<<`];
}

function renderManagedSshConfigBlock(input: {
  readonly alias: string;
  readonly host: string;
  readonly port: number;
  readonly username: string;
  readonly identityPath?: string | null;
}): string {
  const [startMarker, endMarker] = managedMarkers(input.alias);
  const lines = [
    startMarker,
    `Host ${input.alias}`,
    `  HostName ${formatSshConfigValue(input.host)}`,
    `  Port ${input.port}`,
    `  User ${formatSshConfigValue(input.username)}`,
  ];
  if (input.identityPath) {
    lines.push(`  IdentityFile ${formatSshConfigValue(input.identityPath)}`);
    lines.push("  IdentitiesOnly yes");
  }
  lines.push("  ServerAliveInterval 30");
  lines.push("  ServerAliveCountMax 3");
  lines.push(endMarker);
  return `${lines.join("\n")}\n`;
}

export interface ManagedSshConfigBlock extends DesktopSshManagedConfigHost {
  readonly startLine: number;
  readonly endLine: number;
}

export interface ManagedSshConfigParseResult {
  readonly lines: ReadonlyArray<string>;
  readonly blocks: ReadonlyArray<ManagedSshConfigBlock>;
  readonly issues: ReadonlyArray<string>;
  readonly unmanagedHostTokens: ReadonlyArray<string>;
}

interface ActiveManagedBlock {
  readonly markerAlias: string;
  readonly markerKind: string;
  readonly startLine: number;
  readonly hostDirectives: string[][];
  hostname: string | null;
  port: number;
  username: string | null;
  identityFile: string | null;
  hostnameDirectives: number;
  portDirectives: number;
  userDirectives: number;
  identityFileDirectives: number;
  invalidPortValues: string[];
}

function finalizeManagedBlock(
  block: ActiveManagedBlock,
  endLine: number,
  issues: string[],
  blocks: ManagedSshConfigBlock[],
  seenAliases: Set<string>,
): void {
  const alias = block.markerAlias;
  if (block.hostDirectives.length === 0) {
    issues.push(`Managed block "${alias}" is missing its Host line.`);
  } else if (block.hostDirectives.length > 1) {
    issues.push(`Managed block "${alias}" contains multiple Host lines.`);
  }
  for (const aliases of block.hostDirectives) {
    if (aliases.length !== 1) {
      issues.push(`Managed block "${alias}" must declare exactly one Host alias.`);
    } else if (aliases[0] !== alias) {
      issues.push(`Managed block marker "${alias}" does not match its Host line "${aliases[0]}".`);
    }
  }
  if (block.hostname === null || block.hostname.length === 0) {
    issues.push(`Managed block "${alias}" is missing HostName.`);
  }
  if (block.hostnameDirectives > 1) {
    issues.push(`Managed block "${alias}" contains multiple HostName directives.`);
  }
  if (block.portDirectives > 1) {
    issues.push(`Managed block "${alias}" contains multiple Port directives.`);
  }
  if (block.userDirectives > 1) {
    issues.push(`Managed block "${alias}" contains multiple User directives.`);
  }
  if (block.identityFileDirectives > 1) {
    issues.push(`Managed block "${alias}" contains multiple IdentityFile directives.`);
  }
  if (block.invalidPortValues.length > 0) {
    issues.push(
      `Managed block "${alias}" has an invalid Port value "${block.invalidPortValues[0]}".`,
    );
  }
  const lower = alias.toLowerCase();
  if (seenAliases.has(lower)) {
    issues.push(`Duplicate managed block for "${alias}".`);
  }
  seenAliases.add(lower);
  if (block.hostname !== null && block.hostname.length > 0) {
    blocks.push({
      alias,
      hostname: block.hostname,
      port: block.port,
      username: block.username,
      identityFile: block.identityFile,
      managed: true,
      startLine: block.startLine,
      endLine,
    });
  }
}

function parseManagedConfigFile(rawConfig: string): ManagedSshConfigParseResult {
  const lines = rawConfig.split("\n");
  const blocks: ManagedSshConfigBlock[] = [];
  const issues: string[] = [];
  const managedLines = new Set<number>();
  const seenAliases = new Set<string>();
  let active: ActiveManagedBlock | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const trimmed = lines[index]!.trim();
    const startMatch = MANAGED_START_RE.exec(trimmed);
    const endMatch = MANAGED_END_RE.exec(trimmed);
    if (active === null) {
      if (startMatch?.[1] && startMatch[2]) {
        active = {
          markerKind: startMatch[1],
          markerAlias: startMatch[2].trim(),
          startLine: index,
          hostDirectives: [],
          hostname: null,
          port: 22,
          username: null,
          identityFile: null,
          hostnameDirectives: 0,
          portDirectives: 0,
          userDirectives: 0,
          identityFileDirectives: 0,
          invalidPortValues: [],
        };
        managedLines.add(index);
        continue;
      }
      if (endMatch?.[1] && endMatch[2]) {
        managedLines.add(index);
        issues.push(`Orphan managed block end marker for "${endMatch[2].trim()}".`);
      }
      continue;
    }

    managedLines.add(index);
    if (startMatch?.[1] && startMatch[2]) {
      issues.push(
        `Nested managed block start marker for "${startMatch[2].trim()}" inside block "${active.markerAlias}".`,
      );
      continue;
    }
    if (endMatch?.[1] && endMatch[2]) {
      const endAlias = endMatch[2].trim();
      if (endMatch[1] !== active.markerKind || endAlias !== active.markerAlias) {
        issues.push(
          `Managed block start marker "${active.markerAlias}" does not match end marker "${endAlias}".`,
        );
      }
      finalizeManagedBlock(active, index, issues, blocks, seenAliases);
      active = null;
      continue;
    }

    const directiveMatch = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/u.exec(trimmed);
    if (!directiveMatch?.[1]) continue;
    const key = directiveMatch[1].toLowerCase();
    const value = parseSshConfigValue(directiveMatch[2]!);
    if (key === "host") {
      active.hostDirectives.push(tokenizeHostDirective(directiveMatch[2]!));
    } else if (key === "hostname") {
      active.hostnameDirectives += 1;
      active.hostname = value;
    } else if (key === "port") {
      active.portDirectives += 1;
      const trimmedPort = value.trim();
      const parsed = /^\d+$/u.test(trimmedPort) ? Number.parseInt(trimmedPort, 10) : Number.NaN;
      if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) active.port = parsed;
      else active.invalidPortValues.push(value);
    } else if (key === "user") {
      active.userDirectives += 1;
      active.username = value || null;
    } else if (key === "identityfile") {
      active.identityFileDirectives += 1;
      active.identityFile = value || null;
    }
  }

  if (active !== null) {
    issues.push(`Unclosed managed block start marker for "${active.markerAlias}".`);
    finalizeManagedBlock(active, lines.length - 1, issues, blocks, seenAliases);
  }

  const unmanagedHostTokens: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (managedLines.has(index)) continue;
    const trimmed = lines[index]!.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const aliases = parseHostDirectiveAliases(trimmed);
    if (aliases !== null) unmanagedHostTokens.push(...aliases);
  }

  return { lines, blocks, issues, unmanagedHostTokens };
}

export function parseManagedSshConfigBlocks(
  rawConfig: string,
): ReadonlyArray<DesktopSshManagedConfigHost> {
  return parseManagedConfigFile(rawConfig).blocks.map((block) => ({
    alias: block.alias,
    hostname: block.hostname,
    port: block.port,
    username: block.username,
    identityFile: block.identityFile,
    managed: block.managed,
  }));
}

function tokenizeHostDirective(value: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (quote !== null) {
      if (char === quote) quote = null;
      else current += char;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (/\s/u.test(char)) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function parseHostDirectiveAliases(trimmedLine: string): string[] | null {
  const match = /^host(?:\s*=\s*|\s+)(.+)$/iu.exec(trimmedLine);
  if (!match?.[1]) return null;
  return tokenizeHostDirective(match[1]);
}

function findManagedBlock(
  blocks: ReadonlyArray<ManagedSshConfigBlock>,
  alias: string,
): ManagedSshConfigBlock | null {
  const lower = alias.toLowerCase();
  return blocks.find((block) => block.alias.toLowerCase() === lower) ?? null;
}

const appendManagedBlock = (raw: string, block: string): string => {
  if (raw.trim().length === 0) return block;
  if (raw.endsWith("\n\n")) return `${raw}${block}`;
  if (raw.endsWith("\n")) return `${raw}\n${block}`;
  return `${raw}\n\n${block}`;
};

const applyLineEdits = (
  lines: ReadonlyArray<string>,
  edits: ReadonlyArray<{
    readonly start: number;
    readonly end: number;
    readonly replacement: ReadonlyArray<string> | null;
  }>,
): string => {
  let result = [...lines];
  const sorted = [...edits].sort((left, right) => right.start - left.start);
  for (const edit of sorted) {
    const replacement = edit.replacement === null ? [] : [...edit.replacement];
    result.splice(edit.start, edit.end - edit.start + 1, ...replacement);
  }
  const joined = result.join("\n");
  if (joined.trim().length === 0) return "";
  return joined.endsWith("\n") ? joined : `${joined}\n`;
};

const parseManagedConfigOrFail = Effect.fn("ssh/onboarding.parseManagedConfigOrFail")(function* (
  raw: string,
  fileLabel: string,
) {
  const parsed = parseManagedConfigFile(raw);
  if (parsed.issues.length > 0) {
    return yield* new SshCommandError({
      command: ["parse", fileLabel],
      exitCode: null,
      stderr: "",
      message: withErrorCode(
        SshOnboardingErrorCode.configParseFailed,
        `Could not safely update ${fileLabel} because it contains malformed managed blocks: ${parsed.issues.join(" ")}`,
      ),
    });
  }
  return parsed;
});

export const listManagedSshConfigHosts = Effect.fn("ssh/onboarding.listManagedSshConfigHosts")(
  function* (
    options?: SshOnboardingOptions,
  ): Effect.fn.Return<
    readonly DesktopSshManagedConfigHost[],
    SshCommandError,
    FileSystem.FileSystem | Path.Path
  > {
    const path = yield* Path.Path;
    const sshDir = yield* resolveSshDir(path, options);
    const configPath = path.join(sshDir, "config");
    const raw = Option.getOrElse(yield* readTextFileIfExists(configPath), () => "");
    if (raw.length === 0) return [];
    const parsed = yield* parseManagedConfigOrFail(raw, "~/.ssh/config");
    return parsed.blocks.map((block) => ({
      alias: block.alias,
      hostname: block.hostname,
      port: block.port,
      username: block.username,
      identityFile: block.identityFile,
      managed: block.managed,
    }));
  },
);

const verifyCandidateSshConfig = Effect.fn("ssh/onboarding.verifyCandidateSshConfig")(function* (
  sshDir: string,
  candidate: string,
  alias: string,
) {
  const fs = yield* FileSystem.FileSystem;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const tempPath = yield* fs
        .makeTempFileScoped({
          directory: sshDir,
          prefix: ".t3-ssh-config.",
        })
        .pipe(
          Effect.mapError(
            fsFailure(
              ["tempfile", sshDir],
              "Failed to create a temporary SSH config for validation.",
            ),
          ),
        );
      yield* fs.writeFileString(tempPath, candidate).pipe(
        Effect.mapError(
          (cause) =>
            new SshCommandError({
              command: ["write", tempPath],
              exitCode: null,
              stderr: "",
              message: "Failed to write the temporary SSH config for validation.",
              cause,
            }),
        ),
      );
      const verify = yield* runLocalTool({
        command: "ssh",
        args: ["-F", tempPath, "-G", "--", alias],
        timeoutMs: 4_000,
      });
      if (verify.exitCode !== 0) {
        return yield* new SshCommandError({
          command: ["ssh", "-F", tempPath, "-G", "--", alias],
          exitCode: verify.exitCode,
          stderr: verify.stderr,
          message:
            verify.stderr.trim() ||
            `The generated ~/.ssh/config entry for ${alias} is invalid (ssh -G exited with ${verify.exitCode ?? "timeout"}).`,
        });
      }
      return parseSshResolveOutput(alias, verify.stdout);
    }),
  );
});

interface UpsertSshConfigHostInternalOptions {
  /** Allow in-place update when the managed block already targets this exact endpoint. */
  readonly allowUpdateIfSameEndpoint?: { readonly host: string; readonly port: number };
  /** Return an alias-conflict warning result instead of failing (used after key install). */
  readonly conflictAsWarning?: boolean;
}

interface UpsertSshConfigHostOutcome {
  readonly applied: boolean;
  readonly result: DesktopSshUpsertConfigResult;
}

const upsertSshConfigHostInternal = Effect.fn("ssh/onboarding.upsertSshConfigHostInternal")(
  function* (
    input: DesktopSshUpsertConfigInput,
    options?: SshOnboardingOptions,
    internalOptions?: UpsertSshConfigHostInternalOptions,
  ): Effect.fn.Return<
    UpsertSshConfigHostOutcome,
    SshCommandError | SshInvalidTargetError,
    FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
  > {
    const path = yield* Path.Path;
    const alias = yield* validateAlias(input.alias);
    const previousAliasRaw = input.previousAlias?.trim() || null;
    const previousAlias =
      previousAliasRaw !== null && previousAliasRaw.length > 0
        ? yield* validateAlias(previousAliasRaw)
        : null;
    const validatedIdentityPath =
      input.identityPath !== undefined && input.identityPath !== null
        ? yield* validateIdentityPath(input.identityPath)
        : input.identityPath;
    const parsed = yield* parseSshHostInput(input.host, input.port, input.username);
    const parsedPort = parsed.port;
    const parsedUsername = parsed.username;
    if (!parsedUsername || parsedPort === null) {
      return yield* new SshInvalidTargetError({
        message: "SSH host, port, and username are required.",
      });
    }

    const sshDir = yield* resolveSshDir(path, options);
    const configPath = path.join(sshDir, "config");
    const resolvedConfigTarget = yield* resolveWriteTarget(configPath);
    const resolvedConfigPath = path.resolve(resolvedConfigTarget);
    const lock = lockForPath(resolvedConfigPath);

    return yield* lock.withPermit(
      Effect.gen(function* () {
        const existingFile = yield* readTextFileIfExists(configPath);
        const existed = Option.isSome(existingFile);
        const raw = Option.getOrElse(existingFile, () => "");
        const parsedConfig = yield* parseManagedConfigOrFail(raw, "~/.ssh/config");
        const lowerAlias = alias.toLowerCase();
        const unmanagedConflict = parsedConfig.unmanagedHostTokens.some(
          (token) => token.toLowerCase() === lowerAlias,
        );
        if (unmanagedConflict) {
          if (internalOptions?.conflictAsWarning === true) {
            return {
              applied: false,
              result: {
                alias,
                warning: `An unmanaged Host "${alias}" entry already exists in ~/.ssh/config; the public key was installed but the alias was not overwritten.`,
                configWarningCode: "alias-conflict",
                configWarningDetails: {
                  hostname: parsed.host,
                  port: parsedPort,
                  user: parsedUsername,
                },
              },
            } satisfies UpsertSshConfigHostOutcome;
          }
          return yield* new SshInvalidTargetError({
            message: withErrorCode(
              SshOnboardingErrorCode.managedAliasConflict,
              `An unmanaged Host "${alias}" entry already exists in ~/.ssh/config. Pick another alias.`,
            ),
          });
        }

        const targetBlock = findManagedBlock(parsedConfig.blocks, alias);
        let blockRange: readonly [number, number] | null = null;
        if (previousAlias === null && targetBlock !== null) {
          const sameEndpoint =
            internalOptions?.allowUpdateIfSameEndpoint !== undefined &&
            targetBlock.hostname.toLowerCase() ===
              internalOptions.allowUpdateIfSameEndpoint.host.toLowerCase() &&
            targetBlock.port === internalOptions.allowUpdateIfSameEndpoint.port;
          if (!sameEndpoint) {
            if (internalOptions?.conflictAsWarning === true) {
              return {
                applied: false,
                result: {
                  alias,
                  warning: `A managed Host "${alias}" entry already exists in ~/.ssh/config and points to ${targetBlock.hostname}:${targetBlock.port}; it was not overwritten.`,
                  configWarningCode: "alias-conflict",
                  configWarningDetails: {
                    hostname: targetBlock.hostname,
                    port: targetBlock.port,
                    user: targetBlock.username ?? "",
                  },
                },
              } satisfies UpsertSshConfigHostOutcome;
            }
            return yield* new SshInvalidTargetError({
              message: withErrorCode(
                SshOnboardingErrorCode.managedAliasConflict,
                `A managed Host "${alias}" entry already exists in ~/.ssh/config. Pick another alias.`,
              ),
            });
          }
          blockRange = [targetBlock.startLine, targetBlock.endLine];
        }
        if (previousAlias !== null) {
          const previousBlock = findManagedBlock(parsedConfig.blocks, previousAlias);
          if (previousBlock === null) {
            return yield* new SshInvalidTargetError({
              message: `Managed Host "${previousAlias}" was not found in ~/.ssh/config.`,
            });
          }
          const sameAlias = previousAlias.toLowerCase() === lowerAlias;
          if (!sameAlias && targetBlock !== null) {
            return yield* new SshInvalidTargetError({
              message: withErrorCode(
                SshOnboardingErrorCode.managedAliasConflict,
                `A managed Host "${alias}" entry already exists in ~/.ssh/config. Pick another alias.`,
              ),
            });
          }
          blockRange = [previousBlock.startLine, previousBlock.endLine];
        }

        const block = renderManagedSshConfigBlock({
          alias,
          host: parsed.host,
          port: parsedPort,
          username: parsedUsername,
          ...(validatedIdentityPath !== undefined ? { identityPath: validatedIdentityPath } : {}),
        });
        const blockLines = block.replace(/\n$/u, "").split("\n");

        let nextText: string;
        if (blockRange !== null) {
          nextText = applyLineEdits(parsedConfig.lines, [
            { start: blockRange[0], end: blockRange[1], replacement: blockLines },
          ]);
        } else {
          nextText = appendManagedBlock(raw, block);
        }

        yield* ensureSshDir(sshDir);
        const resolved = yield* verifyCandidateSshConfig(sshDir, nextText, alias);

        let configWarningCode: DesktopSshConfigWarningCode | undefined;
        let configWarningDetails: DesktopSshConfigWarningDetails | undefined;
        const mismatched =
          resolved.hostname.toLowerCase() !== parsed.host.toLowerCase() ||
          (resolved.port ?? 22) !== parsedPort ||
          (resolved.username ?? "") !== parsedUsername;
        if (mismatched) {
          configWarningCode = "config-shadowed";
          configWarningDetails = {
            hostname: resolved.hostname,
            port: resolved.port ?? 22,
            user: resolved.username ?? "",
          };
        }

        const backupPath = path.join(sshDir, "config.t3.bak");
        yield* writeFileAtomic(configPath, nextText, 0o600, {
          expectedResolvedPath: resolvedConfigPath,
          initialSnapshot: { existed, raw },
          backupPath,
        });

        const result: DesktopSshUpsertConfigResult = {
          alias,
          warning: null,
          ...(configWarningCode !== undefined ? { configWarningCode } : {}),
          ...(configWarningDetails !== undefined ? { configWarningDetails } : {}),
        };
        return { applied: true, result } satisfies UpsertSshConfigHostOutcome;
      }),
    );
  },
);

export const upsertSshConfigHost = Effect.fn("ssh/onboarding.upsertSshConfigHost")(function* (
  input: DesktopSshUpsertConfigInput,
  options?: SshOnboardingOptions,
): Effect.fn.Return<
  DesktopSshUpsertConfigResult,
  SshCommandError | SshInvalidTargetError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const outcome = yield* upsertSshConfigHostInternal(input, options);
  return outcome.result;
});

export const removeSshConfigHost = Effect.fn("ssh/onboarding.removeSshConfigHost")(function* (
  rawAlias: string,
  options?: SshOnboardingOptions,
): Effect.fn.Return<
  void,
  SshCommandError | SshInvalidTargetError,
  FileSystem.FileSystem | Path.Path
> {
  const path = yield* Path.Path;
  const alias = yield* validateAlias(rawAlias);
  const sshDir = yield* resolveSshDir(path, options);
  const configPath = path.join(sshDir, "config");
  const resolvedConfigTarget = yield* resolveWriteTarget(configPath);
  const resolvedConfigPath = path.resolve(resolvedConfigTarget);
  const lock = lockForPath(resolvedConfigPath);
  return yield* lock.withPermit(
    Effect.gen(function* () {
      const existingFile = yield* readTextFileIfExists(configPath);
      if (Option.isNone(existingFile)) return;
      const raw = existingFile.value;
      if (raw.length === 0) return;
      const parsedConfig = yield* parseManagedConfigOrFail(raw, "~/.ssh/config");
      const block = findManagedBlock(parsedConfig.blocks, alias);
      if (block === null) return;

      const nextText = applyLineEdits(parsedConfig.lines, [
        { start: block.startLine, end: block.endLine, replacement: null },
      ]);
      const backupPath = path.join(sshDir, "config.t3.bak");
      yield* writeFileAtomic(configPath, nextText, 0o600, {
        expectedResolvedPath: resolvedConfigPath,
        initialSnapshot: { existed: true, raw },
        backupPath,
      });
    }),
  );
});

export const probeSshTarget = Effect.fn("ssh/onboarding.probeSshTarget")(function* (
  input: DesktopSshProbeInput,
  options?: SshOnboardingOptions,
): Effect.fn.Return<
  DesktopSshProbeResult,
  SshCommandError | SshInvalidTargetError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const path = yield* Path.Path;
  const parsed = yield* parseSshHostInput(input.host, input.port, input.username);
  const systemUsername = yield* getSystemUsername;
  const managedHosts = yield* listManagedSshConfigHosts(options);
  const sshDir = yield* resolveSshDir(path, options);
  const configRaw = Option.getOrElse(
    yield* readTextFileIfExists(path.join(sshDir, "config")),
    () => "",
  );

  const inspection = yield* inspectSshConfigAlias(parsed.host, {
    configRaw,
    username: parsed.username,
    ...(parsed.port === null ? {} : { port: parsed.port }),
    ...(options?.homeDir === undefined ? {} : { homeDir: options.homeDir }),
  });
  if (!inspection.ok) {
    return yield* new SshCommandError({
      command: ["ssh", "-G", parsed.host],
      exitCode: null,
      stderr: "",
      message: withErrorCode(
        SshOnboardingErrorCode.sshConfigResolveFailed,
        `Could not resolve SSH config for "${parsed.host}": ${inspection.error ?? "ssh -G failed"}`,
      ),
    });
  }
  const resolved = inspection.target;
  const effectiveHost = resolved.hostname.trim() || parsed.host;
  let explicitPort = parsed.port;
  if (parsed.port === null) {
    if (inspection.portExplicit) {
      explicitPort = resolved.port ?? 22;
    } else if (resolved.port !== null && resolved.port !== 22) {
      explicitPort = resolved.port;
    }
  }
  const configUsername =
    parsed.username ?? (inspection.userExplicit ? resolved.username : null) ?? null;
  const usesSshConfigProxy = inspection.usesSshConfigProxy;
  const resolvedHostDiffers = effectiveHost.toLowerCase() !== parsed.host.toLowerCase();
  const resolvedPortDiffers = resolved.port !== null && resolved.port !== 22;
  const resolvedUserDiffers = resolved.username !== null && resolved.username !== systemUsername;
  const isAliasFromConfig =
    inspection.hasConfiguredEntry ||
    resolvedHostDiffers ||
    resolvedPortDiffers ||
    resolvedUserDiffers ||
    usesSshConfigProxy;
  const sshConfigAlias = isAliasFromConfig ? parsed.host : null;
  const localIdentity = (yield* findBestLocalIdentity(options))?.identity ?? null;

  if (usesSshConfigProxy) {
    const proxyPort = explicitPort ?? resolved.port ?? 22;
    const matchedManaged = managedHosts.find(
      (entry) =>
        entry.hostname.toLowerCase() === effectiveHost.toLowerCase() && entry.port === proxyPort,
    );
    return {
      host: effectiveHost,
      port: proxyPort,
      kind: "standard",
      banner: null,
      closedOnPort22: false,
      suggestedUsername: configUsername ?? matchedManaged?.username ?? systemUsername,
      systemUsername,
      hostKeyStatus: "unknown",
      knownHostsPattern: null,
      existingFingerprints: [],
      scannedFingerprints: [],
      localIdentity,
      pubkeyAuthReady: false,
      sshConfigAlias,
      usesSshConfigProxy: true,
    };
  }

  let selectedScan: PortProbeResult | null = null;
  let closedOnPort22 = false;

  if (explicitPort !== null) {
    const scan = yield* scanSshPort(effectiveHost, explicitPort);
    closedOnPort22 = explicitPort === 22 && scan.closedByRemote;
    if (scan.reachable) selectedScan = scan;
  } else {
    // Probe Cloud IDE 8089 and standard 22 in parallel; prefer 8089 when it speaks SSH.
    const [scan8089, scan22] = yield* Effect.all(
      [scanSshPort(effectiveHost, CLOUD_IDE_DEFAULT_PORT), scanSshPort(effectiveHost, 22)],
      { concurrency: 2 },
    );
    closedOnPort22 = scan22.closedByRemote;
    if (scan8089.reachable) selectedScan = scan8089;
    else if (scan22.reachable) selectedScan = scan22;
  }

  if (selectedScan === null) {
    return {
      host: effectiveHost,
      port: null,
      kind: "unreachable",
      banner: null,
      closedOnPort22,
      suggestedUsername: configUsername ?? (closedOnPort22 ? "root" : systemUsername),
      systemUsername,
      hostKeyStatus: "unknown",
      knownHostsPattern: null,
      existingFingerprints: [],
      scannedFingerprints: [],
      localIdentity,
      pubkeyAuthReady: false,
      sshConfigAlias,
      usesSshConfigProxy: false,
    };
  }

  const detectedPort = selectedScan.port;
  const kind = detectedPort === CLOUD_IDE_DEFAULT_PORT ? "cloud-ide" : "standard";
  const matchedManaged = managedHosts.find(
    (entry) =>
      entry.hostname.toLowerCase() === effectiveHost.toLowerCase() && entry.port === detectedPort,
  );
  const resolvedConfigAlias = sshConfigAlias ?? matchedManaged?.alias ?? null;
  const suggestedUsername =
    configUsername ?? matchedManaged?.username ?? (kind === "cloud-ide" ? "root" : systemUsername);

  let finalHost = effectiveHost;
  let finalPort = detectedPort;
  let finalKind: DesktopSshProbeResult["kind"] = kind;
  let finalScan = selectedScan;
  let finalSuggestedUsername = suggestedUsername;
  let finalClosedOnPort22 = closedOnPort22;
  let finalSshConfigAlias: string | null = resolvedConfigAlias;
  if (
    parsed.username === null &&
    !inspection.userExplicit &&
    kind === "cloud-ide" &&
    suggestedUsername === "root"
  ) {
    const rootedInspection = yield* inspectSshConfigAlias(parsed.host, {
      configRaw,
      username: "root",
      // Re-evaluate Match user root with only the caller's explicit port so config-applied
      // ports (for example `Match user root` / `Port 2222`) are not overridden by detection.
      port: parsed.port,
      ...(options?.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    });
    if (!rootedInspection.ok) {
      return yield* new SshCommandError({
        command: ["ssh", "-G", `root@${parsed.host}`],
        exitCode: null,
        stderr: "",
        message: withErrorCode(
          SshOnboardingErrorCode.sshConfigResolveFailed,
          `Could not resolve SSH config for "root@${parsed.host}": ${rootedInspection.error ?? "ssh -G failed"}`,
        ),
      });
    }
    const rootedHost = rootedInspection.target.hostname.trim() || effectiveHost;
    const rootedConfigAlias =
      rootedInspection.hasConfiguredEntry ||
      rootedHost.toLowerCase() !== parsed.host.toLowerCase() ||
      (rootedInspection.target.port !== null && rootedInspection.target.port !== 22) ||
      (rootedInspection.target.username !== null &&
        rootedInspection.target.username !== systemUsername) ||
      rootedInspection.usesSshConfigProxy
        ? parsed.host
        : sshConfigAlias;
    const rootedPort = rootedInspection.portExplicit
      ? (rootedInspection.target.port ?? detectedPort)
      : null;
    if (rootedInspection.usesSshConfigProxy) {
      const proxyPort =
        rootedPort ?? explicitPort ?? rootedInspection.target.port ?? resolved.port ?? 22;
      const rootedMatchedManaged = managedHosts.find(
        (entry) =>
          entry.hostname.toLowerCase() === rootedHost.toLowerCase() && entry.port === proxyPort,
      );
      return {
        host: rootedHost,
        port: proxyPort,
        kind: "standard",
        banner: null,
        closedOnPort22: false,
        suggestedUsername: rootedMatchedManaged?.username ?? "root",
        systemUsername,
        hostKeyStatus: "unknown",
        knownHostsPattern: null,
        existingFingerprints: [],
        scannedFingerprints: [],
        localIdentity,
        pubkeyAuthReady: false,
        sshConfigAlias: rootedConfigAlias,
        usesSshConfigProxy: true,
      };
    }
    finalSshConfigAlias = rootedConfigAlias;
    const rootedHostChanged = rootedHost.toLowerCase() !== effectiveHost.toLowerCase();
    const rootedPortChanged = rootedPort !== null && rootedPort !== detectedPort;
    if (rootedHostChanged || rootedPortChanged) {
      finalHost = rootedHost;
      let rescanned: PortProbeResult | null = null;
      const scanPort = rootedPort ?? explicitPort;
      if (scanPort !== null) {
        const scan = yield* scanSshPort(rootedHost, scanPort);
        finalClosedOnPort22 = scanPort === 22 && scan.closedByRemote;
        if (scan.reachable) rescanned = scan;
      } else {
        const [scan8089, scan22] = yield* Effect.all(
          [scanSshPort(rootedHost, CLOUD_IDE_DEFAULT_PORT), scanSshPort(rootedHost, 22)],
          { concurrency: 2 },
        );
        finalClosedOnPort22 = scan22.closedByRemote;
        if (scan8089.reachable) rescanned = scan8089;
        else if (scan22.reachable) rescanned = scan22;
      }
      if (rescanned === null) {
        return {
          host: finalHost,
          port: null,
          kind: "unreachable",
          banner: null,
          closedOnPort22: finalClosedOnPort22,
          suggestedUsername: "root",
          systemUsername,
          hostKeyStatus: "unknown",
          knownHostsPattern: null,
          existingFingerprints: [],
          scannedFingerprints: [],
          localIdentity,
          pubkeyAuthReady: false,
          sshConfigAlias: finalSshConfigAlias,
          usesSshConfigProxy: false,
        };
      }
      finalScan = rescanned;
      finalPort = rescanned.port;
      finalKind = finalPort === CLOUD_IDE_DEFAULT_PORT ? "cloud-ide" : "standard";
      const rescannedManaged = managedHosts.find(
        (entry) =>
          entry.hostname.toLowerCase() === finalHost.toLowerCase() && entry.port === finalPort,
      );
      finalSshConfigAlias = finalSshConfigAlias ?? rescannedManaged?.alias ?? null;
      finalSuggestedUsername = "root";
    }
  }

  const kh = yield* inspectKnownHosts(finalHost, finalPort, finalScan.entries, options);
  const { revoked: _revoked, ...inspectionResult } = kh;

  const pubkeyAuthReady =
    (kh.status === "matched" || kh.status === "ca-trusted") && finalSuggestedUsername !== null
      ? yield* testPubkeyAuth(
          {
            host: finalHost,
            port: finalPort,
            username: finalSuggestedUsername,
            identityPath: localIdentity?.path ?? null,
          },
          options,
        )
      : false;

  return {
    host: finalHost,
    port: finalPort,
    kind: finalKind,
    banner: finalScan.banner,
    closedOnPort22: finalClosedOnPort22,
    suggestedUsername: finalSuggestedUsername,
    systemUsername,
    hostKeyStatus: inspectionResult.status,
    knownHostsPattern: inspectionResult.pattern,
    existingFingerprints: [...inspectionResult.existingFingerprints],
    scannedFingerprints: [...inspectionResult.scannedFingerprints],
    localIdentity,
    pubkeyAuthReady,
    sshConfigAlias: finalSshConfigAlias,
    usesSshConfigProxy: false,
  };
});

function parseKnownHostsLineForRewrite(
  line: string,
): { readonly marker: string | null; readonly hostField: string; readonly rest: string } | null {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.startsWith("#")) return null;
  const parts = trimmed.split(/\s+/u);
  if (parts.length < 3) return null;
  if (parts[0]!.startsWith("@")) {
    if (parts.length < 4) return null;
    return { marker: parts[0]!, hostField: parts[1]!, rest: parts.slice(2).join(" ") };
  }
  return { marker: null, hostField: parts[0]!, rest: parts.slice(1).join(" ") };
}

const removeKnownHostsEntries = Effect.fn("ssh/onboarding.removeKnownHostsEntries")(function* (
  raw: string,
  pattern: string,
  sshDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const lines = raw.split(/\r?\n/u);
  const hashedLines = new Set<string>();
  for (const line of lines) {
    const parsed = parseKnownHostsLineForRewrite(line);
    if (parsed !== null && parsed.marker === null && parsed.hostField.startsWith("|")) {
      hashedLines.add(line.trim());
    }
  }

  let remainingHashed: Map<string, number> | null = null;
  if (hashedLines.size > 0) {
    remainingHashed = yield* Effect.scoped(
      Effect.gen(function* () {
        const tempPath = yield* fs
          .makeTempFileScoped({
            directory: sshDir,
            prefix: ".known_hosts.",
          })
          .pipe(
            Effect.mapError(
              fsFailure(["tempfile", sshDir], "Failed to create a temporary known_hosts file."),
            ),
          );
        yield* fs
          .writeFileString(tempPath, `${[...hashedLines].join("\n")}\n`)
          .pipe(
            Effect.mapError(
              fsFailure(["write", tempPath], "Failed to write the temporary known_hosts file."),
            ),
          );
        const removed = yield* runLocalTool({
          command: "ssh-keygen",
          args: ["-R", pattern, "-f", tempPath],
          timeoutMs: 4_000,
        });
        if (removed.timedOut || removed.exitCode !== 0 || removed.stderr.trim().length > 0) {
          return yield* new SshCommandError({
            command: ["ssh-keygen", "-R", pattern, "-f", tempPath],
            exitCode: removed.exitCode,
            stderr: removed.stderr,
            message:
              removed.stderr.trim() ||
              `Failed to remove the existing ${pattern} host key from known_hosts.`,
          });
        }
        const remainingText = yield* fs
          .readFileString(tempPath)
          .pipe(
            Effect.mapError(
              fsFailure(["read", tempPath], "Failed to read the temporary known_hosts file."),
            ),
          );
        const counts = new Map<string, number>();
        for (const rawLine of remainingText.split(/\r?\n/u)) {
          const trimmed = rawLine.trim();
          if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
          if (!trimmed.includes("|")) continue;
          counts.set(trimmed, (counts.get(trimmed) ?? 0) + 1);
        }
        return counts;
      }),
    );
  }

  const patternLower = pattern.toLowerCase();
  const output: string[] = [];
  for (const line of lines) {
    const parsed = parseKnownHostsLineForRewrite(line);
    if (parsed === null) {
      output.push(line);
      continue;
    }
    if (parsed.marker !== null) {
      // Preserve @revoked and @cert-authority records untouched.
      output.push(line);
      continue;
    }
    if (parsed.hostField.startsWith("|")) {
      const trimmed = line.trim();
      const remaining = remainingHashed?.get(trimmed) ?? 0;
      if (remaining > 0) {
        remainingHashed!.set(trimmed, remaining - 1);
        output.push(line);
      }
      continue;
    }
    const tokens = parsed.hostField.split(",");
    const kept = tokens.filter((token) => token.toLowerCase() !== patternLower);
    if (kept.length === tokens.length) {
      output.push(line);
    } else if (kept.length > 0) {
      output.push(`${kept.join(",")} ${parsed.rest}`);
    }
  }
  return output.join("\n");
});

const appendKnownHostsLines = (base: string, newLines: ReadonlyArray<string>): string => {
  if (newLines.length === 0) return base;
  const existing = new Set(base.split(/\r?\n/u).map((line) => line.trim()));
  const additions = newLines.filter((line) => !existing.has(line.trim()));
  if (additions.length === 0) return base;
  const prefix = base.length === 0 ? "" : base.endsWith("\n") ? base : `${base}\n`;
  return `${prefix}${additions.join("\n")}\n`;
};

const sameFingerprintSet = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean => {
  const leftSet = new Set(left);
  const rightSet = new Set(right);
  if (leftSet.size !== rightSet.size) return false;
  for (const value of leftSet) {
    if (!rightSet.has(value)) return false;
  }
  return true;
};

export const trustSshHostKey = Effect.fn("ssh/onboarding.trustSshHostKey")(function* (
  input: DesktopSshTrustHostKeyInput,
  options?: SshOnboardingOptions,
): Effect.fn.Return<
  void,
  SshCommandError | SshInvalidTargetError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const path = yield* Path.Path;
  const parsed = yield* parseSshHostInput(input.host, input.port);
  const port = parsed.port ?? 22;

  if (input.expectedFingerprints.length === 0) {
    return yield* new SshCommandError({
      command: ["ssh-keyscan", "-p", String(port), parsed.host],
      exitCode: 1,
      stderr: "",
      message: "Expected host key fingerprints are required before trusting a host key.",
    });
  }

  const scan = yield* scanSshPort(parsed.host, port);
  if (!scan.reachable || scan.keyLines.length === 0) {
    return yield* new SshCommandError({
      command: ["ssh-keyscan", "-p", String(port), parsed.host],
      exitCode: 1,
      stderr: "",
      message: `Could not fetch SSH host key from ${parsed.host}:${port}.`,
    });
  }

  const freshFingerprints = yield* computeFingerprintsStrict(scan.keyLines);
  if (freshFingerprints.length !== scan.keyLines.length) {
    return yield* new SshCommandError({
      command: ["ssh-keygen", "-lf", "-"],
      exitCode: 1,
      stderr: "",
      message:
        "Could not compute fingerprints for every scanned host key. Re-probe and verify again.",
    });
  }
  const freshFingerprintValues = freshFingerprints.map((entry) => entry.fingerprint);
  if (!sameFingerprintSet(freshFingerprintValues, input.expectedFingerprints)) {
    return yield* new SshCommandError({
      command: ["ssh-keyscan", "-p", String(port), parsed.host],
      exitCode: 1,
      stderr: "",
      message: withErrorCode(
        SshOnboardingErrorCode.hostKeyChanged,
        "Remote SSH host key changed while waiting for confirmation. Re-probe and verify again.",
      ),
    });
  }

  const sshDir = yield* resolveSshDir(path, options);
  const knownHostsPath = path.join(sshDir, "known_hosts");
  const pattern = knownHostsPattern(parsed.host, port);
  const resolvedKnownHostsTarget = yield* resolveWriteTarget(knownHostsPath);
  const resolvedKnownHostsPath = path.resolve(resolvedKnownHostsTarget);
  const lock = lockForPath(resolvedKnownHostsPath);

  return yield* lock.withPermit(
    Effect.gen(function* () {
      // Read the file exactly once inside the lock; every decision and the eventual write use
      // this same snapshot, and writeFileAtomic re-validates it immediately before rename.
      const snapshot = yield* readKnownHostsSnapshot(knownHostsPath);
      const existing = yield* inspectKnownHostsSnapshot({
        pattern,
        snapshot,
        scannedEntries: scan.entries,
        sshDir,
      });

      if (existing.status === "revoked") {
        return yield* new SshCommandError({
          command: ["ssh-keygen", "-F", pattern, "-f", knownHostsPath],
          exitCode: 1,
          stderr: "",
          message: withErrorCode(
            SshOnboardingErrorCode.hostKeyRevoked,
            `The SSH host key for ${parsed.host}:${port} is marked revoked in ~/.ssh/known_hosts and cannot be trusted.`,
          ),
        });
      }
      if (existing.status === "ca-trusted") {
        return yield* new SshCommandError({
          command: ["ssh-keygen", "-F", pattern, "-f", knownHostsPath],
          exitCode: 1,
          stderr: "",
          message: withErrorCode(
            SshOnboardingErrorCode.caTrustedHostKey,
            `The SSH host for ${parsed.host}:${port} is trusted through a @cert-authority record in ~/.ssh/known_hosts; OpenSSH strict verification must validate its certificate.`,
          ),
        });
      }
      if (!input.replace && existing.status === "mismatch") {
        return yield* new SshCommandError({
          command: ["ssh-keygen", "-F", pattern, "-f", knownHostsPath],
          exitCode: 1,
          stderr: "",
          message: withErrorCode(
            SshOnboardingErrorCode.hostKeyChanged,
            "Remote SSH host key differs from ~/.ssh/known_hosts. Confirm replacement before trusting it.",
          ),
        });
      }
      if (input.replace) {
        const existingValues = existing.existingFingerprints.map((entry) => entry.fingerprint);
        if (
          existingValues.length === 0 ||
          !sameFingerprintSet(existingValues, input.expectedExistingFingerprints)
        ) {
          return yield* new SshCommandError({
            command: ["ssh-keygen", "-F", pattern, "-f", knownHostsPath],
            exitCode: 1,
            stderr: "",
            message: withErrorCode(
              SshOnboardingErrorCode.hostKeyChanged,
              "Existing ~/.ssh/known_hosts entries changed while waiting for confirmation. Re-probe and verify again.",
            ),
          });
        }
        const wildcardPatterns = collectWildcardKnownHostsPatterns(snapshot.raw, pattern);
        if (wildcardPatterns.length > 0) {
          return yield* new SshCommandError({
            command: ["ssh-keygen", "-F", pattern, "-f", knownHostsPath],
            exitCode: 1,
            stderr: "",
            message: withErrorCode(
              SshOnboardingErrorCode.wildcardHostKey,
              `~/.ssh/known_hosts matches ${pattern} through wildcard record(s) (${wildcardPatterns.join(", ")}) that cannot be replaced automatically. Remove the wildcard entry manually and try again.`,
            ),
          });
        }
      }
      if (existing.status === "matched") return;

      const baseRaw = input.replace
        ? yield* removeKnownHostsEntries(snapshot.raw, pattern, sshDir)
        : snapshot.raw;
      const nextRaw = appendKnownHostsLines(baseRaw, scan.keyLines);
      if (nextRaw === snapshot.raw) return;

      yield* ensureSshDir(sshDir);
      const backupPath = path.join(sshDir, "known_hosts.t3.bak");
      yield* writeFileAtomic(knownHostsPath, nextRaw, 0o600, {
        expectedResolvedPath: resolvedKnownHostsPath,
        initialSnapshot: snapshot,
        backupPath,
      });
    }),
  );
});

export const installSshPublicKey = Effect.fn("ssh/onboarding.installSshPublicKey")(function* (
  input: DesktopSshInstallPublicKeyInput,
  options?: SshOnboardingOptions,
): Effect.fn.Return<
  DesktopSshInstallPublicKeyResult,
  SshCommandError | SshInvalidTargetError,
  FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner
> {
  const path = yield* Path.Path;
  if (input.identityPath !== undefined) {
    yield* validateIdentityPath(input.identityPath);
  }
  const parsed = yield* parseSshHostInput(input.host, input.port, input.username);
  if (!parsed.username || parsed.port === null) {
    return yield* new SshInvalidTargetError({
      message: "SSH host, port, and username are required.",
    });
  }

  const sshDir = yield* resolveSshDir(path, options);
  const configRaw = Option.getOrElse(
    yield* readTextFileIfExists(path.join(sshDir, "config")),
    () => "",
  );
  const connectionAlias = input.connectionAlias?.trim() || input.host.trim();
  for (const alias of new Set([
    connectionAlias,
    ...(input.alias?.trim() ? [input.alias.trim()] : []),
  ])) {
    if (alias.length === 0) continue;
    const inspection = yield* inspectSshConfigAlias(alias, {
      configRaw,
      username: parsed.username,
      port: parsed.port,
      ...(options?.homeDir === undefined ? {} : { homeDir: options.homeDir }),
    });
    if (!inspection.ok) {
      return yield* new SshInvalidTargetError({
        message: withErrorCode(
          SshOnboardingErrorCode.sshConfigResolveFailed,
          `Could not resolve SSH config for "${alias}". Fix your SSH configuration and try again.`,
        ),
      });
    }
    if (inspection.usesSshConfigProxy) {
      return yield* new SshInvalidTargetError({
        message: `Public key installation is not supported for SSH config proxy host "${alias}". Connect through your SSH config alias instead.`,
      });
    }
  }

  const { identity, publicKeyLine } = yield* resolveOrCreateIdentity(input.identityPath, options);
  const remoteCmd = buildRemotePublicKeyInstallCommand(publicKeyLine);
  const knownHostsPath = path.join(sshDir, "known_hosts");

  const runResult = yield* runSshCommand(
    {
      alias: parsed.host,
      hostname: parsed.host,
      username: parsed.username,
      port: parsed.port,
    },
    {
      interactiveAuth: true,
      batchMode: "no",
      authSecret: Redacted.value(input.password),
      passwordDestination: parsed.host,
      timeoutMs: 25_000,
      preHostArgs: [
        "-T",
        "-F",
        "/dev/null",
        "-o",
        `UserKnownHostsFile=${knownHostsPath}`,
        "-o",
        "PubkeyAuthentication=no",
        "-o",
        "UpdateHostKeys=no",
        "-o",
        "ForwardAgent=no",
        "-o",
        "ClearAllForwardings=yes",
      ],
      remoteCommandArgs: [remoteCmd],
    },
  );

  let status: "added" | "exists";
  let remoteHostname: string | null = null;
  if (runResult.stdout.includes("T3_KEY_ADDED:")) {
    status = "added";
    remoteHostname =
      runResult.stdout.split("T3_KEY_ADDED:", 2)[1]?.split(/\r?\n/u)[0]?.trim() || null;
  } else if (runResult.stdout.includes("T3_KEY_EXISTS:")) {
    status = "exists";
    remoteHostname =
      runResult.stdout.split("T3_KEY_EXISTS:", 2)[1]?.split(/\r?\n/u)[0]?.trim() || null;
  } else {
    return yield* new SshCommandError({
      command: ["ssh", `${parsed.username}@${parsed.host}`],
      exitCode: 1,
      stderr: runResult.stderr,
      stdout: runResult.stdout,
      message: "Remote host did not confirm public key installation.",
    });
  }

  const verifiedBatchMode = yield* testPubkeyAuth(
    {
      host: parsed.host,
      port: parsed.port,
      username: parsed.username,
      identityPath: identity.path,
    },
    options,
  );

  let configAlias: string | null = null;
  let configWarningCode: DesktopSshConfigWarningCode | undefined;
  let configWarningDetails: DesktopSshConfigWarningDetails | undefined;
  let legacyWarning: string | null = null;
  if (input.writeSshConfig) {
    const desiredAlias = input.alias?.trim() || parsed.host;
    const upsert = yield* upsertSshConfigHostInternal(
      {
        alias: desiredAlias,
        host: parsed.host,
        port: parsed.port,
        username: parsed.username,
        identityPath: identity.displayPath,
      },
      options,
      {
        allowUpdateIfSameEndpoint: { host: parsed.host, port: parsed.port },
        conflictAsWarning: true,
      },
    );
    configAlias = upsert.applied ? upsert.result.alias : null;
    configWarningCode = upsert.result.configWarningCode;
    configWarningDetails = upsert.result.configWarningDetails;
    legacyWarning = upsert.result.warning;
  }

  return {
    status,
    identity,
    remoteHostname,
    verifiedBatchMode,
    configAlias,
    configWarning: legacyWarning,
    ...(configWarningCode !== undefined ? { configWarningCode } : {}),
    ...(configWarningDetails !== undefined ? { configWarningDetails } : {}),
  };
});
