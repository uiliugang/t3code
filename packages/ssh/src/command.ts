import type { DesktopSshEnvironmentTarget } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { buildSshChildEnvironment, type SshAuthOptions } from "./auth.ts";
import { SshCommandError, SshInvalidTargetError } from "./errors.ts";

const DEFAULT_SSH_COMMAND_TIMEOUT_MS = 60_000;
const MAX_SSH_ERROR_OUTPUT_LENGTH = 4_000;
const MAX_SSH_COMMAND_OUTPUT_LENGTH = 4 * 1024 * 1024;

export const resolveSshCommand = Effect.succeed("ssh");

const encoder = new TextEncoder();

export interface SshCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

export interface RunSshCommandOptions extends SshAuthOptions {
  readonly preHostArgs?: ReadonlyArray<string>;
  readonly remoteCommandArgs?: ReadonlyArray<string>;
  readonly stdin?: string | Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly timeoutMs?: number;
  readonly onStderrLine?: (line: string) => void;
  /** Keep the end of long failed-command stdout, where the final cause usually is. */
  readonly keepErrorOutputTail?: boolean;
}

function parseSshConfigOutput(stdout: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const [key, ...rest] = trimmed.split(/\s+/u);
    if (!key || rest.length === 0 || values.has(key)) {
      continue;
    }
    values.set(key, rest.join(" ").trim());
  }
  return values;
}

export function parseSshResolveOutput(alias: string, stdout: string): DesktopSshEnvironmentTarget {
  const values = parseSshConfigOutput(stdout);

  const hostname = values.get("hostname")?.trim() || alias;
  const username = values.get("user")?.trim() || null;
  const rawPort = values.get("port")?.trim() ?? "";
  const parsedPort = Number.parseInt(rawPort, 10);

  return {
    alias,
    hostname,
    username,
    port: Number.isInteger(parsedPort) ? parsedPort : null,
  };
}

export function targetConnectionKey(target: DesktopSshEnvironmentTarget): string {
  return `${target.alias}\u0000${target.hostname}\u0000${target.username ?? ""}\u0000${target.port ?? ""}`;
}

function sshConfigUsesProxy(values: ReadonlyMap<string, string>): boolean {
  const proxyJump = values.get("proxyjump")?.trim().toLowerCase();
  const proxyCommand = values.get("proxycommand")?.trim().toLowerCase();
  return (
    (proxyJump !== undefined && proxyJump !== "" && proxyJump !== "none") ||
    (proxyCommand !== undefined && proxyCommand !== "" && proxyCommand !== "none")
  );
}

export const remoteStateKey = Effect.fn("ssh/command.remoteStateKey")(function* (
  target: DesktopSshEnvironmentTarget,
): Effect.fn.Return<string, never, Digest.Digest> {
  const digestService = yield* Digest.Digest;
  const digest = yield* digestService.digest(
    Digest.sha256,
    encoder.encode(targetConnectionKey(target)),
  );
  return Hex.encode(digest).slice(0, 16);
});

function buildSshHostSpec(target: DesktopSshEnvironmentTarget): string {
  const destination = target.alias.trim() || target.hostname.trim();
  if (destination.length === 0) {
    throw new Error("SSH target is missing its alias/hostname.");
  }
  return target.username ? `${target.username}@${destination}` : destination;
}

export const buildSshHostSpecEffect = (
  target: DesktopSshEnvironmentTarget,
): Effect.Effect<string, SshInvalidTargetError> =>
  Effect.try({
    try: () => buildSshHostSpec(target),
    catch: (cause) =>
      new SshInvalidTargetError({
        message: cause instanceof Error ? cause.message : "SSH target is invalid.",
      }),
  });

export function baseSshArgs(
  target: DesktopSshEnvironmentTarget,
  input?: Pick<SshAuthOptions, "batchMode" | "passwordDestination" | "pinnedHostname">,
): string[] {
  const passwordOnly = input?.passwordDestination !== undefined;
  const pinnedHostname = input?.passwordDestination ?? input?.pinnedHostname;
  const carriesPassword =
    input?.passwordDestination !== undefined || input?.pinnedHostname !== undefined;
  return [
    "-o",
    `BatchMode=${input?.batchMode ?? "no"}`,
    "-o",
    "StrictHostKeyChecking=yes",
    ...(pinnedHostname === undefined
      ? []
      : [
          "-o",
          `HostName=${pinnedHostname}`,
          "-o",
          "CanonicalizeHostname=no",
          // Pinning HostName can activate `Match host <ip>` blocks that route through a proxy;
          // a command carrying a password must never hand it to a ProxyJump/ProxyCommand child.
          ...(carriesPassword ? ["-o", "ProxyJump=none", "-o", "ProxyCommand=none"] : []),
          ...(passwordOnly
            ? ["-o", "PreferredAuthentications=password", "-o", "NumberOfPasswordPrompts=1"]
            : []),
          "-o",
          "ControlPath=none",
        ]),
    "-o",
    "ConnectTimeout=10",
    // T3 always supplies its own remote command or only forwards ports, so a host
    // alias's RemoteCommand or RequestTTY must not hijack the session.
    "-o",
    "RemoteCommand=none",
    "-o",
    "RequestTTY=no",
    ...(target.port !== null || pinnedHostname !== undefined
      ? ["-p", String(target.port ?? 22)]
      : []),
  ];
}

// `-F none` keeps the user's configured forwards out of T3's requests, and ProxyCommand=false
// fails closed instead of dialing the host directly once the master is gone.
export function controlMasterArgs(controlPath: string): string[] {
  return ["-F", "none", "-o", `ControlPath=${controlPath}`, "-o", "ProxyCommand=false"];
}

export function getLastNonEmptyOutputLine(stdout: string): string | null {
  return (
    stdout
      .trim()
      .split(/\r?\n/u)
      .map((entry) => entry.trim())
      .findLast((entry) => entry.length > 0) ?? null
  );
}

interface SshCommandOutput {
  stdout: { text: string; truncated: boolean };
  stderr: { text: string; truncated: boolean };
}

const collectProcessOutput = <E>(
  stream: Stream.Stream<Uint8Array, E>,
  output: SshCommandOutput,
  key: keyof SshCommandOutput,
  keepTail: boolean,
  onLine?: (line: string) => void,
): Effect.Effect<void, E> => {
  const append = (text: string) => {
    const combined = output[key].text + text;
    output[key] = {
      text: keepTail
        ? combined.slice(-MAX_SSH_COMMAND_OUTPUT_LENGTH)
        : combined.slice(0, MAX_SSH_COMMAND_OUTPUT_LENGTH),
      truncated: output[key].truncated || combined.length > MAX_SSH_COMMAND_OUTPUT_LENGTH,
    };
  };
  let pending = "";
  return stream.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) =>
      Effect.sync(() => {
        if (onLine === undefined) return append(chunk);
        const lines = (pending + chunk).split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          if (line.startsWith("T3_INSTALL_PROGRESS:")) onLine(line.trimEnd());
          else append(`${line}\n`);
        }
        if (pending.length > 256) {
          append(pending);
          pending = "";
        }
      }),
    ),
    Effect.andThen(Effect.sync(() => append(pending))),
  );
};

function redactSshErrorOutput(
  output: { text: string; truncated: boolean },
  keepTail = false,
): string {
  // A clipped first line can start inside a credential value, without its redaction key.
  const text =
    output.truncated && keepTail
      ? output.text.slice(output.text.indexOf("\n") + 1 || output.text.length)
      : output.text;
  const redacted = text.replace(
    /("(?:access_token|bearerToken|credential|pairingToken|token)"\s*:\s*")[^"]*("|$)/giu,
    "$1[redacted]$2",
  );
  if (redacted.length <= MAX_SSH_ERROR_OUTPUT_LENGTH && !output.truncated) return redacted;
  return keepTail
    ? `[truncated]\n${redacted.slice(-MAX_SSH_ERROR_OUTPUT_LENGTH)}`
    : `${redacted.slice(0, MAX_SSH_ERROR_OUTPUT_LENGTH)}\n[truncated]`;
}

export function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

const SAFE_SHELL_ARG = /^[\w@%+=:,./-]+$/u;

function terminalArg(value: string): string {
  if (SAFE_SHELL_ARG.test(value)) return value;
  return shellSingleQuote(value);
}

// ssh prints this for unknown and changed host keys when it cannot ask. The app
// never answers host key prompts, so the user checks the fingerprint in a terminal.
function hostKeyVerificationMessage(input: {
  readonly target: DesktopSshEnvironmentTarget;
  readonly hostSpec: string;
  readonly stderr: string;
}): string | null {
  const { target, hostSpec, stderr } = input;
  if (!stderr.includes("Host key verification failed")) return null;
  const command = [
    "ssh",
    ...(target.port !== null ? ["-p", String(target.port)] : []),
    ...(hostSpec.startsWith("-") ? ["--"] : []),
    hostSpec,
  ]
    .map(terminalArg)
    .join(" ");
  const guidance = stderr.includes("REMOTE HOST IDENTIFICATION HAS CHANGED")
    ? `The host key for ${hostSpec} has changed since it was trusted. Only if you expect this change, remove the old key with the \`ssh-keygen -R\` command in the output below, run \`${command}\` in a terminal, check that the new host key fingerprint is the one you expect, then try again.`
    : `SSH could not verify the host key for ${hostSpec}. Run \`${command}\` in a terminal, check that the host key fingerprint is the one you expect, then try again.`;
  return `${guidance}\n\n${stderr.trim()}`;
}

// OpenSSH 10 prepends this advisory banner to stderr; keep real failure details on line 1.
const OPENSSH_POST_QUANTUM_ADVISORY_PREFIXES = [
  "** WARNING: connection is not using a post-quantum key exchange algorithm.",
  '** This session may be vulnerable to "store now, decrypt later" attacks.',
  "** The server may need to be upgraded. See https://openssh.com/pq.html",
] as const;

export function stripOpenSshAdvisories(stderr: string): string {
  return stderr
    .split(/\r?\n/u)
    .filter(
      (line) =>
        !OPENSSH_POST_QUANTUM_ADVISORY_PREFIXES.some((prefix) =>
          line.trimStart().startsWith(prefix),
        ),
    )
    .join("\n")
    .trim();
}

function normalizeSshErrorMessage(input: {
  readonly stdout?: string;
  readonly stderr: string;
  readonly fallbackMessage: string;
}): string {
  const cleanedStderr = stripOpenSshAdvisories(input.stderr);
  if (cleanedStderr.length > 0) {
    return cleanedStderr;
  }

  const cleanedStdout = input.stdout?.trim() ?? "";
  if (cleanedStdout.length > 0) {
    return cleanedStdout;
  }

  const rawStderr = input.stderr.trim();
  return rawStderr.length > 0 ? rawStderr : input.fallbackMessage;
}

export function sshTargetLogFields(target: DesktopSshEnvironmentTarget) {
  return {
    alias: target.alias,
    hostname: target.hostname,
    username: target.username,
    port: target.port,
  };
}

function stdinStream(input: RunSshCommandOptions["stdin"]) {
  return input === undefined
    ? Stream.empty
    : typeof input === "string"
      ? Stream.make(encoder.encode(input))
      : input;
}

const runSshCommandInScope = Effect.fn("ssh/command.runSshCommand.inScope")(function* (
  target: DesktopSshEnvironmentTarget,
  input: RunSshCommandOptions,
  commandScope: Scope.Scope,
  output: SshCommandOutput,
): Effect.fn.Return<
  SshCommandResult,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const hostSpec = yield* buildSshHostSpecEffect(target);
  const environment = yield* buildSshChildEnvironment({
    ...(input.interactiveAuth === undefined ? {} : { interactiveAuth: input.interactiveAuth }),
    ...(input.authSecret === undefined ? {} : { authSecret: input.authSecret }),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["ssh"],
          exitCode: null,
          stderr: "",
          message: "Failed to prepare SSH authentication helpers.",
          cause,
        }),
    ),
  );
  const args = [
    ...baseSshArgs(target, {
      batchMode: input.batchMode ?? (input.interactiveAuth ? "no" : "yes"),
      ...(input.passwordDestination === undefined
        ? {}
        : { passwordDestination: input.passwordDestination }),
      ...(input.pinnedHostname === undefined ? {} : { pinnedHostname: input.pinnedHostname }),
    }),
    // Cold installs need a long command budget; a lost connection must fail sooner (~20s).
    "-o",
    "ServerAliveInterval=10",
    "-o",
    "ServerAliveCountMax=2",
    ...(input.preHostArgs ?? []),
    "--",
    hostSpec,
    ...(input.remoteCommandArgs ?? []),
  ];
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const sshCommand = yield* resolveSshCommand;
  yield* Effect.logDebug("ssh.command.start", {
    ...sshTargetLogFields(target),
    command: [sshCommand, ...args],
    hasStdin: input.stdin !== undefined,
    timeoutMs: input.timeoutMs ?? DEFAULT_SSH_COMMAND_TIMEOUT_MS,
  });
  const child = yield* spawner
    .spawn(
      ChildProcess.make(sshCommand, args, {
        env: environment,
        extendEnv: true,
        forceKillAfter: "1 second",
        stdin: {
          stream: stdinStream(input.stdin),
          endOnDone: true,
        },
      }),
    )
    .pipe(
      Effect.provideService(Scope.Scope, commandScope),
      Effect.mapError(
        (cause) =>
          new SshCommandError({
            command: [sshCommand, ...args],
            exitCode: null,
            stderr: "",
            message:
              cause instanceof Error
                ? cause.message
                : `Failed to spawn SSH command for ${hostSpec}.`,
            cause,
          }),
      ),
    );

  const [, , exitCode] = yield* Effect.all(
    [
      collectProcessOutput(child.stdout, output, "stdout", input.keepErrorOutputTail ?? false),
      collectProcessOutput(
        child.stderr,
        output,
        "stderr",
        input.keepErrorOutputTail ?? false,
        input.onStderrLine,
      ),
      child.exitCode.pipe(Effect.map(Number)),
    ],
    { concurrency: "unbounded" },
  ).pipe(
    Effect.mapError(
      (cause) =>
        new SshCommandError({
          command: ["ssh", ...args],
          exitCode: null,
          stderr: "",
          message:
            cause instanceof Error ? cause.message : `Failed to run SSH command for ${hostSpec}.`,
          cause,
        }),
    ),
  );

  const { stdout, stderr } = output;
  if (exitCode !== 0) {
    const diagnosticStdout = redactSshErrorOutput(stdout, input.keepErrorOutputTail);
    const diagnosticStderr = redactSshErrorOutput(stderr, input.keepErrorOutputTail);
    yield* Effect.logWarning("ssh.command.failed", {
      ...sshTargetLogFields(target),
      command: ["ssh", ...args],
      exitCode,
      stdout: diagnosticStdout,
      stderr: diagnosticStderr,
    });
    return yield* new SshCommandError({
      command: ["ssh", ...args],
      exitCode,
      stdout: diagnosticStdout,
      stderr: diagnosticStderr,
      message:
        hostKeyVerificationMessage({
          target,
          hostSpec,
          stderr: diagnosticStderr,
        }) ??
        normalizeSshErrorMessage({
          stdout: diagnosticStdout,
          stderr: diagnosticStderr,
          fallbackMessage: `SSH command failed for ${hostSpec} (exit ${exitCode}).`,
        }),
    });
  }

  if (stdout.truncated || stderr.truncated) {
    return yield* new SshCommandError({
      command: ["ssh", ...args],
      exitCode,
      stderr: "",
      message: "SSH command exceeded the output limit.",
    });
  }

  yield* Effect.logDebug("ssh.command.succeeded", {
    ...sshTargetLogFields(target),
    command: ["ssh", ...args],
  });
  return { stdout: stdout.text, stderr: stderr.text };
});

export const runSshCommand = Effect.fn("ssh/command.runSshCommand")(function* (
  target: DesktopSshEnvironmentTarget,
  input: RunSshCommandOptions = {},
): Effect.fn.Return<
  SshCommandResult,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const output: SshCommandOutput = {
    stdout: { text: "", truncated: false },
    stderr: { text: "", truncated: false },
  };
  return yield* Effect.scopedWith((commandScope) =>
    runSshCommandInScope(target, input, commandScope, output),
  ).pipe(
    Effect.timeoutOption(Duration.millis(input.timeoutMs ?? DEFAULT_SSH_COMMAND_TIMEOUT_MS)),
    Effect.flatMap((result) =>
      Option.match(result, {
        onSome: Effect.succeed,
        // The enclosing operation owns the span for this inline handler.
        onNone: Effect.fnUntraced(function* () {
          const diagnosticStdout = redactSshErrorOutput(output.stdout, input.keepErrorOutputTail);
          const stderr = redactSshErrorOutput(output.stderr, input.keepErrorOutputTail);
          yield* Effect.logWarning("ssh.command.timedOut", {
            ...sshTargetLogFields(target),
            timeoutMs: input.timeoutMs ?? DEFAULT_SSH_COMMAND_TIMEOUT_MS,
            remoteCommandArgs: input.remoteCommandArgs ?? [],
            preHostArgs: input.preHostArgs ?? [],
            hasStdin: input.stdin !== undefined,
            stdout: diagnosticStdout,
            stderr,
          });
          return yield* new SshCommandError({
            command: ["ssh"],
            exitCode: null,
            stdout: diagnosticStdout,
            stderr,
            message: `SSH command timed out after ${input.timeoutMs ?? DEFAULT_SSH_COMMAND_TIMEOUT_MS}ms.`,
          });
        }),
      }),
    ),
  );
});

export interface SshConfigAliasInspection {
  readonly target: DesktopSshEnvironmentTarget;
  /** False when `ssh -G` could not resolve the alias, so routing cannot be confirmed. */
  readonly ok: boolean;
  readonly error?: string;
  /** True only when `ssh -G` resolves an active ProxyJump or ProxyCommand. */
  readonly usesSshConfigProxy: boolean;
  /** True when `~/.ssh/config` contains a Host block matching this alias. */
  readonly hasConfiguredEntry: boolean;
  /** True when applicable Host/Match config (including Include) explicitly sets Port (including Port 22). */
  readonly portExplicit: boolean;
  /** True only when config explicitly sets User or the resolved user differs from the local default. */
  readonly userExplicit: boolean;
  readonly values: ReadonlyMap<string, string>;
}

function tokenizeSshConfigPatterns(value: string): string[] {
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

function sshHostPatternMatches(pattern: string, candidate: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  const regex = new RegExp(`^${escaped.replaceAll("*", ".*").replaceAll("?", ".")}$`, "iu");
  return regex.test(candidate);
}

function parseSshHostPatternList(value: string): {
  readonly positives: readonly string[];
  readonly negatives: readonly string[];
} {
  const patterns = tokenizeSshConfigPatterns(value).flatMap((token) => token.split(","));
  const positives: string[] = [];
  const negatives: string[] = [];
  for (const raw of patterns) {
    const token = raw.trim();
    if (token.length === 0) continue;
    if (token.startsWith("!")) negatives.push(token.slice(1));
    else positives.push(token);
  }
  return { positives, negatives };
}

function sshHostPatternsMatch(value: string, candidate: string): boolean {
  const { positives, negatives } = parseSshHostPatternList(value);
  if (positives.length === 0) return false;
  return (
    positives.some((pattern) => sshHostPatternMatches(pattern, candidate)) &&
    !negatives.some((pattern) => sshHostPatternMatches(pattern, candidate))
  );
}

const SSH_MATCH_KEYWORDS = new Set([
  "all",
  "canonical",
  "final",
  "exec",
  "host",
  "localaddress",
  "localport",
  "localuser",
  "originalhost",
  "tagged",
  "user",
]);

function sshMatchBlockApplies(
  value: string,
  context: {
    readonly alias: string;
    readonly resolvedHostname: string;
    readonly username: string | null;
    readonly systemUsername: string | null;
  },
): boolean {
  const tokens = tokenizeSshConfigPatterns(value);
  if (tokens.length === 0) return false;
  let applies = true;
  let index = 0;
  while (index < tokens.length) {
    const keyword = tokens[index]!.toLowerCase();
    index += 1;
    const values: string[] = [];
    while (index < tokens.length && !SSH_MATCH_KEYWORDS.has(tokens[index]!.toLowerCase())) {
      values.push(tokens[index]!);
      index += 1;
    }
    const joined = values.join(" ");
    switch (keyword) {
      case "all":
        continue;
      case "host":
        if (!sshHostPatternsMatch(joined, context.resolvedHostname)) applies = false;
        break;
      case "originalhost":
        if (!sshHostPatternsMatch(joined, context.alias)) applies = false;
        break;
      case "user":
        if (context.username === null || !sshHostPatternsMatch(joined, context.username)) {
          applies = false;
        }
        break;
      case "localuser":
        if (
          context.systemUsername === null ||
          !sshHostPatternsMatch(joined, context.systemUsername)
        ) {
          applies = false;
        }
        break;
      case "canonical":
        if ((values[0] ?? "").toLowerCase() !== "all") applies = false;
        break;
      default:
        // exec/address/tagged/final criteria cannot be evaluated statically; treat as inactive.
        applies = false;
        break;
    }
  }
  return applies;
}

interface SshConfigAnalysisState {
  hasConfiguredEntry: boolean;
  portExplicit: boolean;
  userExplicit: boolean;
  inBlock: boolean;
  currentApplies: boolean;
}

function wildcardSegmentMatches(pattern: string, candidate: string): boolean {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/gu, "\\$&");
  const regex = new RegExp(`^${escaped.replaceAll("*", ".*").replaceAll("?", ".")}$`, "u");
  return regex.test(candidate);
}

function expandGlobSegments(
  fs: FileSystem.FileSystem,
  path: Path.Path,
  pattern: string,
): Effect.Effect<ReadonlyArray<string>, never, never> {
  const hasWildcard = (segment: string) => /[*?]/u.test(segment);
  if (!/[*?]/u.test(pattern)) return Effect.succeed([pattern]);
  const normalized = pattern.replace(/\\/gu, "/");
  const absolute = normalized.startsWith("/");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  const rootPrefix = absolute ? "/" : "";
  const walk = (
    prefix: string,
    index: number,
  ): Effect.Effect<ReadonlyArray<string>, never, never> => {
    const segment = segments[index];
    if (segment === undefined) return Effect.succeed([prefix]);
    if (!hasWildcard(segment)) {
      const next = prefix.length === 0 ? segment : path.join(prefix, segment);
      return walk(next, index + 1);
    }
    const directory = prefix.length === 0 ? "." : prefix;
    return fs.readDirectory(directory).pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<string>),
      Effect.flatMap((entries) =>
        Effect.gen(function* () {
          const results: string[] = [];
          for (const entry of entries) {
            if (!wildcardSegmentMatches(segment, entry)) continue;
            const next = prefix.length === 0 ? entry : path.join(prefix, entry);
            results.push(...(yield* walk(next, index + 1)));
          }
          return results;
        }),
      ),
    );
  };
  return walk(rootPrefix, 0);
}

const analyzeSshConfigContent = Effect.fn("ssh/command.analyzeSshConfigContent")(function* (input: {
  readonly content: string;
  readonly state: SshConfigAnalysisState;
  readonly alias: string;
  readonly resolvedHostname: string;
  readonly username: string | null;
  readonly systemUsername: string | null;
  readonly homeDir: string;
  readonly sshDir: string;
  readonly visited: Set<string>;
  readonly depth: number;
  readonly fs: FileSystem.FileSystem;
  readonly path: Path.Path;
}): Effect.fn.Return<void, never, never> {
  for (const rawLine of input.content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const directive = /^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.*)$/u.exec(trimmed);
    if (!directive?.[1]) continue;
    const key = directive[1].toLowerCase();
    const value = directive[2]!.trim();
    if (key === "host") {
      input.state.inBlock = true;
      input.state.currentApplies = sshHostPatternsMatch(value, input.alias);
      if (input.state.currentApplies) input.state.hasConfiguredEntry = true;
      continue;
    }
    if (key === "match") {
      input.state.inBlock = true;
      input.state.currentApplies = sshMatchBlockApplies(value, {
        alias: input.alias,
        resolvedHostname: input.resolvedHostname,
        username: input.username,
        systemUsername: input.systemUsername,
      });
      if (input.state.currentApplies) input.state.hasConfiguredEntry = true;
      continue;
    }
    if (key === "include") {
      if (input.depth >= 8) continue;
      if (input.state.inBlock && !input.state.currentApplies) continue;
      const includeTokens = tokenizeSshConfigPatterns(value);
      for (const rawToken of includeTokens) {
        let expanded = rawToken;
        if (expanded === "~") expanded = input.homeDir;
        else if (expanded.startsWith("~/")) {
          expanded = input.path.join(input.homeDir, expanded.slice(2));
        } else if (!input.path.isAbsolute(expanded) && !expanded.startsWith("/")) {
          expanded = input.path.join(input.sshDir, expanded);
        }
        const matches = yield* expandGlobSegments(input.fs, input.path, expanded);
        for (const match of matches) {
          if (input.visited.has(match)) continue;
          input.visited.add(match);
          const fileContent = yield* input.fs
            .readFileString(match)
            .pipe(Effect.orElseSucceed(() => ""));
          if (fileContent.length === 0) continue;
          yield* analyzeSshConfigContent({
            ...input,
            content: fileContent,
            depth: input.depth + 1,
          });
        }
      }
      continue;
    }
    const applies = input.state.inBlock ? input.state.currentApplies : true;
    if (!applies) continue;
    if (key === "port") input.state.portExplicit = true;
    else if (key === "user") input.state.userExplicit = true;
  }
});

export const inspectSshConfigAlias = Effect.fn("ssh/command.inspectSshConfigAlias")(function* (
  alias: string,
  options?: {
    readonly configRaw?: string;
    readonly username?: string | null;
    readonly port?: number | null;
    readonly homeDir?: string;
    /** Resolve routing with the same `-o HostName=...` pin the real connection will send. */
    readonly pinnedHostname?: string;
  },
): Effect.fn.Return<
  SshConfigAliasInspection,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const trimmedAlias = alias.trim();
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const systemUsernameRaw = yield* HostProcess.Username;
  const systemUsername = systemUsernameRaw?.trim() || null;
  const homeDir = options?.homeDir ?? (yield* HostProcess.HomeDirectory);
  const sshDir = path.join(homeDir, ".ssh");
  const readConfigAnalysis = Effect.fn("ssh/command.inspectSshConfigAlias.readConfigAnalysis")(
    function* (resolvedHostname: string, resolvedUsername: string | null) {
      if (trimmedAlias.length === 0) {
        return { hasConfiguredEntry: false, portExplicit: false, userExplicit: false };
      }
      const rootContent =
        options?.configRaw !== undefined
          ? options.configRaw
          : yield* fs
              .readFileString(path.join(sshDir, "config"))
              .pipe(Effect.orElseSucceed(() => ""));
      const state: SshConfigAnalysisState = {
        hasConfiguredEntry: false,
        portExplicit: false,
        userExplicit: false,
        inBlock: false,
        currentApplies: false,
      };
      yield* analyzeSshConfigContent({
        content: rootContent,
        state,
        alias: trimmedAlias,
        resolvedHostname,
        username: resolvedUsername,
        systemUsername,
        homeDir,
        sshDir,
        visited: new Set(),
        depth: 0,
        fs,
        path,
      });
      return {
        hasConfiguredEntry: state.hasConfiguredEntry,
        portExplicit: state.portExplicit,
        userExplicit: state.userExplicit,
      };
    },
  );

  if (trimmedAlias.length === 0) {
    const analysis = yield* readConfigAnalysis(trimmedAlias, options?.username ?? null);
    return {
      target: { alias: trimmedAlias, hostname: trimmedAlias, username: null, port: null },
      ok: false,
      error: "SSH host alias is required.",
      usesSshConfigProxy: false,
      hasConfiguredEntry: analysis.hasConfiguredEntry,
      portExplicit: analysis.portExplicit,
      userExplicit: analysis.userExplicit,
      values: new Map(),
    };
  }
  const commandResult = yield* runSshCommand(
    {
      alias: trimmedAlias,
      hostname: trimmedAlias,
      username: options?.username ?? null,
      port: options?.port ?? null,
    },
    {
      // Pin HostName as a plain -o option so `ssh -G` still evaluates Match host routing
      // instead of getting ProxyJump=none/ProxyCommand=none from the password-carrying auth path.
      preHostArgs: [
        "-G",
        ...(options?.pinnedHostname === undefined
          ? []
          : ["-o", `HostName=${options.pinnedHostname}`, "-o", "CanonicalizeHostname=no"]),
      ],
    },
  ).pipe(
    Effect.map((result) => ({ ok: true as const, result })),
    Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
  );
  if (!commandResult.ok) {
    const analysis = yield* readConfigAnalysis(trimmedAlias, options?.username ?? null);
    return {
      target: { alias: trimmedAlias, hostname: trimmedAlias, username: null, port: null },
      ok: false,
      error: commandResult.error.message,
      usesSshConfigProxy: false,
      hasConfiguredEntry: analysis.hasConfiguredEntry,
      portExplicit: analysis.portExplicit,
      userExplicit: analysis.userExplicit,
      values: new Map(),
    };
  }
  const result = commandResult.result;
  const values = parseSshConfigOutput(result.stdout);
  const target = parseSshResolveOutput(trimmedAlias, result.stdout);
  const usesSshConfigProxy = sshConfigUsesProxy(values);
  const analysis = yield* readConfigAnalysis(
    target.hostname.trim() || trimmedAlias,
    target.username ?? options?.username ?? null,
  );
  const portExplicit = analysis.portExplicit || (target.port !== null && target.port !== 22);
  const userExplicit =
    analysis.userExplicit || (target.username !== null && target.username !== systemUsername);
  return {
    target,
    ok: true,
    usesSshConfigProxy,
    hasConfiguredEntry: analysis.hasConfiguredEntry,
    portExplicit,
    userExplicit,
    values,
  };
});

export interface ResolveSshTargetOptions {
  readonly username?: string | null;
  readonly port?: number | null;
}

export const resolveSshTargetWithRouting = Effect.fn("ssh/command.resolveSshTargetWithRouting")(
  function* (
    alias: string,
    options?: ResolveSshTargetOptions,
  ): Effect.fn.Return<
    {
      readonly target: DesktopSshEnvironmentTarget;
      readonly usesSshConfigProxy: boolean;
    },
    SshCommandError | SshInvalidTargetError,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  > {
    const trimmedAlias = alias.trim();
    if (trimmedAlias.length === 0) {
      return yield* new SshInvalidTargetError({ message: "SSH host alias is required." });
    }

    yield* Effect.logDebug("ssh.target.resolve.start", {
      alias: trimmedAlias,
      username: options?.username ?? null,
      port: options?.port ?? null,
    });
    return yield* runSshCommand(
      {
        alias: trimmedAlias,
        hostname: trimmedAlias,
        username: options?.username ?? null,
        port: options?.port ?? null,
      },
      { preHostArgs: ["-G"] },
    ).pipe(
      Effect.map((result) => ({
        target: parseSshResolveOutput(trimmedAlias, result.stdout),
        usesSshConfigProxy: sshConfigUsesProxy(parseSshConfigOutput(result.stdout)),
      })),
      Effect.tap(({ target }) =>
        Effect.logDebug("ssh.target.resolve.succeeded", sshTargetLogFields(target)),
      ),
      Effect.catch((cause) =>
        Effect.logDebug("ssh.target.resolve.fallback", { alias: trimmedAlias, cause }).pipe(
          Effect.as({
            target: {
              alias: trimmedAlias,
              hostname: trimmedAlias,
              username: options?.username ?? null,
              port: options?.port ?? null,
            },
            usesSshConfigProxy: false,
          }),
        ),
      ),
    );
  },
);

export const resolveSshTarget = Effect.fn("ssh/command.resolveSshTarget")(function* (
  alias: string,
  options?: ResolveSshTargetOptions,
): Effect.fn.Return<
  DesktopSshEnvironmentTarget,
  SshCommandError | SshInvalidTargetError,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const resolved = yield* resolveSshTargetWithRouting(alias, options);
  return resolved.target;
});

/** The control path of the user's signed-in ControlMaster for `target`, or null when none is live. */
export const findLiveControlPath = Effect.fn("ssh/command.findLiveControlPath")(function* (
  target: DesktopSshEnvironmentTarget,
): Effect.fn.Return<
  string | null,
  never,
  ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
> {
  const resolved = yield* runSshCommand(target, { preHostArgs: ["-G"] }).pipe(Effect.option);
  const controlPath = Option.isSome(resolved)
    ? parseSshConfigOutput(resolved.value.stdout).get("controlpath")
    : undefined;
  if (controlPath === undefined || controlPath === "none") {
    return null;
  }
  return yield* runSshCommand(target, {
    preHostArgs: [...controlMasterArgs(controlPath), "-O", "check"],
  }).pipe(
    Effect.as(controlPath),
    Effect.orElseSucceed(() => null),
  );
});
