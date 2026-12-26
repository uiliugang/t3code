import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";

export interface ResolvedApksimBinary {
  readonly executablePath: string;
  readonly version: string | null;
}

const VERSION_PROBE_TIMEOUT = Duration.seconds(5);
const COMPAT_TIMEOUT = Duration.seconds(10);
const MAX_COMPAT_SUMMARY_CHARS = 1_000;
const MAX_DISCOVERED_APKS = 20;
const MAX_VISITED_DIRS = 256;
const BUILD_OUTPUT_MAX_DEPTH = 4;

const MACOS_SANDBOX_BLOCKED_SUBPATHS = [
  ".ssh",
  ".aws",
  ".gnupg",
  ".config",
  "Library/Keychains",
  "Library/Cookies",
  "Documents",
  "Desktop",
  "Library/Application Support/Google",
  "Library/Application Support/Firefox",
] as const;

const APKSIM_VERSION_PATTERN = /\bapksim\s+([0-9]+\.[0-9]+\.[0-9]+[^\s]*)/;
const APK_EXTENSION_PATTERN = /\.(?:apk|apks|xapk|apkm)$/i;

const STANDARD_APKSIM_PATHS = ["/opt/homebrew/bin/apksim", "/usr/local/bin/apksim"] as const;

const WORKSPACE_APK_CANDIDATE_DIRS = [
  "app/build/outputs/apk",
  "android/app/build/outputs/apk",
  "build/app/outputs/flutter-apk",
  "apps/mobile/android/app/build/outputs/apk",
] as const;

const SKIPPED_DIRECTORY_NAMES = new Set(["node_modules", ".git"]);

const BENIGN_COMPAT_STATUSES = new Set(["supported", "ok", "pass", "passed", "compatible", "info"]);
const BLOCKER_COMPAT_STATUSES = new Set([
  "likely blocker",
  "blocker",
  "error",
  "incompatible",
  "unsupported",
  "fail",
  "failed",
]);

const APKSIM_NOT_FOUND_REASON =
  "apksim was not found. Install it with `brew install aglose/apksim/apksim` or set a custom binary path in Settings.";

const decodeJsonObject = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

function expandTildePosix(filePath: string, homeDir: string): string {
  if (homeDir.length === 0) return filePath;
  if (filePath === "~") return homeDir;
  if (filePath.startsWith("~/")) return `${homeDir}/${filePath.slice(2)}`;
  return filePath;
}

function normalizePosixPath(input: string): string {
  const isAbsolute = input.startsWith("/");
  const segments: Array<string> = [];
  for (const segment of input.split("/")) {
    if (segment.length === 0 || segment === ".") continue;
    if (segment === "..") {
      if (segments.length > 0 && segments[segments.length - 1] !== "..") {
        segments.pop();
      } else if (!isAbsolute) {
        segments.push("..");
      }
    } else {
      segments.push(segment);
    }
  }
  const joined = segments.join("/");
  if (isAbsolute) return `/${joined}`;
  return joined.length > 0 ? joined : ".";
}

function parseApksimVersion(output: string): string | null {
  const match = APKSIM_VERSION_PATTERN.exec(output);
  return match?.[1] ?? null;
}

function boundCompatSummary(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_COMPAT_SUMMARY_CHARS) return trimmed;
  return `${trimmed
    .slice(0, MAX_COMPAT_SUMMARY_CHARS - 1)
    .replace(/[\uD800-\uDBFF]$/u, "")
    .trimEnd()}…`;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function readStringArray(value: unknown): ReadonlyArray<string> {
  if (!Array.isArray(value)) return [];
  const items: Array<string> = [];
  for (const entry of value) {
    const text = readNonEmptyString(entry);
    if (text !== null) items.push(text);
  }
  return items;
}

function extractCompatJsonObject(stdout: string): Readonly<Record<string, unknown>> | null {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) return null;
  const direct = decodeJsonObject(trimmed);
  if (Option.isSome(direct)) return direct.value;

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const sliced = decodeJsonObject(trimmed.slice(firstBrace, lastBrace + 1));
    if (Option.isSome(sliced)) return sliced.value;
  }

  for (const rawLine of trimmed.split(/\r?\n/).reverse()) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    const decoded = decodeJsonObject(line);
    if (Option.isSome(decoded)) return decoded.value;
  }
  return null;
}

function formatCompatIssueEntry(entry: unknown): string | null {
  const direct = readNonEmptyString(entry);
  if (direct !== null) return direct;
  if (!isRecord(entry)) return null;
  const message = readNonEmptyString(entry.message) ?? readNonEmptyString(entry.reason);
  if (message === null) return null;
  const check = readNonEmptyString(entry.check);
  const status = readNonEmptyString(entry.status);
  if (status !== null && check !== null) return `[${status}] ${check}: ${message}`;
  if (status !== null) return `[${status}] ${message}`;
  if (check !== null) return `${check}: ${message}`;
  return message;
}

function summarizeCompatRecord(record: Readonly<Record<string, unknown>>): string | null {
  const blockers: Array<string> = [];
  const warnings: Array<string> = [];
  const seen = new Set<string>();
  const addLine = (target: Array<string>, line: string | null) => {
    if (line === null || seen.has(line)) return;
    seen.add(line);
    target.push(line);
  };

  let hasAbiFinding = false;
  let hasFindingsArray = false;
  if (Array.isArray(record.findings)) {
    hasFindingsArray = true;
    for (const item of record.findings) {
      if (!isRecord(item)) continue;
      const status = readNonEmptyString(item.status);
      const normalizedStatus = status?.toLowerCase() ?? "";
      if (BENIGN_COMPAT_STATUSES.has(normalizedStatus)) continue;
      const check = readNonEmptyString(item.check);
      if (check?.toLowerCase() === "abi") hasAbiFinding = true;
      const formatted = formatCompatIssueEntry(item);
      if (BLOCKER_COMPAT_STATUSES.has(normalizedStatus)) {
        addLine(blockers, formatted);
      } else {
        addLine(warnings, formatted);
      }
    }
  }

  const abiMismatchRaw = record.abiMismatch ?? record.abi_mismatch;
  const hostAbi = readNonEmptyString(record.hostAbi ?? record.host_abi);
  const abis = readStringArray(record.abis);
  if (!hasAbiFinding) {
    const abiMismatchMessage = readNonEmptyString(abiMismatchRaw);
    if (abiMismatchMessage !== null) {
      addLine(blockers, `ABI mismatch: ${abiMismatchMessage}`);
    } else if (
      abiMismatchRaw === true ||
      (hostAbi !== null && abis.length > 0 && !abis.includes(hostAbi))
    ) {
      addLine(
        blockers,
        hostAbi !== null && abis.length > 0
          ? `ABI mismatch: host requires ${hostAbi}, APK provides ${abis.join(", ")}.`
          : "ABI mismatch between APK and host.",
      );
    }
  }

  const missingLibraries = [
    ...readStringArray(record.missingLibraries),
    ...readStringArray(record.missing_libraries),
    ...readStringArray(record.missingDependencies),
    ...readStringArray(record.missing_dependencies),
  ];
  if (missingLibraries.length > 0) {
    addLine(blockers, `Missing libraries: ${[...new Set(missingLibraries)].join(", ")}.`);
  }

  if (!hasFindingsArray && Array.isArray(record.libraries)) {
    for (const item of record.libraries) {
      if (!isRecord(item)) continue;
      const name = readNonEmptyString(item.name) ?? "native library";
      const libError = readNonEmptyString(item.error);
      if (libError !== null) addLine(blockers, `${name}: ${libError}`);
      const missingDeps = readStringArray(item.missingDependencies);
      if (missingDeps.length > 0) {
        addLine(blockers, `${name}: missing libraries ${missingDeps.join(", ")}.`);
      }
      if (item.sharedCodeData16k === true) {
        addLine(blockers, `${name}: code and writable data share a 16 KB page.`);
      }
      const missingImports = readStringArray(item.missingImports);
      if (missingImports.length > 0) {
        addLine(
          warnings,
          `${name}: ${missingImports.length} unresolved imports (${missingImports.slice(0, 4).join(", ")}).`,
        );
      }
    }
  }

  for (const key of ["blockers", "errors"] as const) {
    const entries = record[key];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) addLine(blockers, formatCompatIssueEntry(entry));
  }
  for (const key of ["issues", "warnings"] as const) {
    const entries = record[key];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) addLine(warnings, formatCompatIssueEntry(entry));
  }

  const explicitError = readNonEmptyString(record.error);
  if (explicitError !== null) {
    addLine(blockers, explicitError);
  }

  const markedIncompatible = record.compatible === false || record.ok === false;
  const markedCompatible = record.compatible === true || record.ok === true;
  if (markedIncompatible || (!hasFindingsArray && !markedCompatible)) {
    for (const key of ["reason", "summary", "message"] as const) {
      const value = readNonEmptyString(record[key]);
      if (value !== null) {
        addLine(markedIncompatible ? blockers : warnings, value);
      }
    }
  }

  const lines = [...blockers, ...warnings];
  if (lines.length === 0) {
    return markedIncompatible ? "APK is incompatible with this host." : null;
  }
  return boundCompatSummary(lines.join("\n"));
}

function summarizeApksimCompatOutput(stdout: string, stderr: string): string | null {
  const jsonRecord = extractCompatJsonObject(stdout);
  if (jsonRecord !== null) {
    return summarizeCompatRecord(jsonRecord);
  }

  const seen = new Set<string>();
  const lines: Array<string> = [];
  for (const raw of [stderr, stdout]) {
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.length === 0 || seen.has(line)) continue;
      seen.add(line);
      lines.push(line);
    }
  }
  return lines.length === 0 ? null : boundCompatSummary(lines.join("\n"));
}

const isExecutableFile = (fs: FileSystem.FileSystem, candidate: string) =>
  fs.stat(candidate).pipe(
    Effect.map((info) => info.type === "File" && (info.mode & 0o111) !== 0),
    Effect.orElseSucceed(() => false),
  );

export const isApksimHostSupported = (
  platform: NodeJS.Platform,
  arch: string,
): { readonly supported: true } | { readonly supported: false; readonly reason: string } => {
  if (platform === "darwin" && arch === "arm64") {
    return { supported: true };
  }
  if (platform === "linux" && (arch === "arm64" || arch === "x64")) {
    return { supported: true };
  }
  return {
    supported: false,
    reason: `apksim requires Apple Silicon macOS (arm64) or Linux (arm64/x86_64); ${platform}/${arch} is not supported.`,
  };
};

export const resolveApksimBinary = Effect.fn("ApksimBinary.resolveApksimBinary")(function* (
  configuredPath: string,
): Effect.fn.Return<
  { readonly binary: ResolvedApksimBinary | null; readonly reason: string | null },
  never,
  FileSystem.FileSystem | Path.Path | ProcessRunner.ProcessRunner
> {
  const hostPlatform = yield* HostProcess.Platform;
  const hostArch = yield* HostProcess.Architecture;
  const support = isApksimHostSupported(hostPlatform, hostArch);
  if (!support.supported) {
    return { binary: null, reason: support.reason };
  }

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const env = yield* HostProcess.Environment;
  const home = env.HOME?.trim() || (yield* HostProcess.HomeDirectory).trim();
  const trimmedConfigured = configuredPath.trim();

  let executablePath: string | null = null;
  if (trimmedConfigured.length > 0) {
    const candidate = expandTildePosix(trimmedConfigured, home);
    if (!(yield* isExecutableFile(fs, candidate))) {
      return {
        binary: null,
        reason: `apksim binary was not found at ${candidate}.`,
      };
    }
    executablePath = candidate;
  } else {
    const pathCandidates = (env.PATH ?? "")
      .split(":")
      .filter((entry) => entry.length > 0)
      .map((entry) => path.join(entry, "apksim"));
    const standardCandidates = [
      ...STANDARD_APKSIM_PATHS,
      ...(home.length > 0 ? [path.join(home, ".local", "bin", "apksim")] : []),
    ];
    const candidates = [...new Set([...pathCandidates, ...standardCandidates])];
    for (const candidate of candidates) {
      if (yield* isExecutableFile(fs, candidate)) {
        executablePath = candidate;
        break;
      }
    }
    if (executablePath === null) {
      return { binary: null, reason: APKSIM_NOT_FOUND_REASON };
    }
  }

  const runner = yield* ProcessRunner.ProcessRunner;
  const version = yield* runner
    .run({
      command: executablePath,
      args: ["--version"],
      timeout: VERSION_PROBE_TIMEOUT,
      timeoutBehavior: "timedOutResult",
    })
    .pipe(
      Effect.map((result) =>
        result.timedOut || result.code !== 0
          ? null
          : parseApksimVersion(`${result.stdout}\n${result.stderr}`),
      ),
      Effect.orElseSucceed(() => null),
    );

  return {
    binary: { executablePath, version },
    reason: null,
  };
});

export const isMacOsSandboxBlockedApkPath = (
  apkPath: string,
  homeDir: string,
  platform: NodeJS.Platform,
): boolean => {
  if (platform !== "darwin") return false;
  const trimmedApk = apkPath.trim();
  const trimmedHome = homeDir.trim();
  if (trimmedApk.length === 0 || trimmedHome.length === 0) return false;

  const normalizedHome = normalizePosixPath(trimmedHome).toLowerCase();
  const normalizedApk = normalizePosixPath(
    expandTildePosix(trimmedApk, normalizePosixPath(trimmedHome)),
  ).toLowerCase();
  const prefix = normalizedHome === "/" ? "" : normalizedHome;
  return MACOS_SANDBOX_BLOCKED_SUBPATHS.some((subpath) => {
    const blockedDir = `${prefix}/${subpath.toLowerCase()}`;
    return normalizedApk === blockedDir || normalizedApk.startsWith(`${blockedDir}/`);
  });
};

export const runApksimCompat = Effect.fn("ApksimBinary.runApksimCompat")(function* (
  executablePath: string,
  apkPath: string,
): Effect.fn.Return<string | null, never, ProcessRunner.ProcessRunner> {
  const runner = yield* ProcessRunner.ProcessRunner;
  const result = yield* runner
    .run({
      command: executablePath,
      args: ["compat", "--json", "--", apkPath],
      timeout: COMPAT_TIMEOUT,
      timeoutBehavior: "timedOutResult",
    })
    .pipe(Effect.orElseSucceed(() => null));

  if (result === null || result.timedOut) {
    return null;
  }
  return summarizeApksimCompatOutput(result.stdout, result.stderr);
});

// Enclosing discoverWorkspaceApks owns the span across bounded directory traversal.
const scanApkDirectory = Effect.fnUntraced(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  directory: string,
  depth: number,
  maxDepth: number,
  visitedDirs: Map<string, number>,
  discovered: Map<string, { readonly entryPath: string; readonly mtimeMs: number }>,
): Effect.fn.Return<void> {
  const remaining = maxDepth - depth;
  const canonicalDir = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => directory));
  const previousRemaining = visitedDirs.get(canonicalDir);
  if (previousRemaining !== undefined && previousRemaining >= remaining) return;
  if (previousRemaining === undefined && visitedDirs.size >= MAX_VISITED_DIRS) return;
  visitedDirs.set(canonicalDir, remaining);

  const entries = yield* fs
    .readDirectoryEntries(directory)
    .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<FileSystem.DirectoryEntry>));

  yield* Effect.forEach(entries, (entry) =>
    Effect.gen(function* () {
      if (SKIPPED_DIRECTORY_NAMES.has(entry.name)) return;
      const entryPath = path.join(directory, entry.name);
      // Do not recurse into directory symlinks so traversal stays inside the workspace.
      if (entry.type === "Directory") {
        if (depth < maxDepth) {
          yield* scanApkDirectory(
            fs,
            path,
            entryPath,
            depth + 1,
            maxDepth,
            visitedDirs,
            discovered,
          );
        }
        return;
      }
      if (
        (entry.type !== "File" && entry.type !== "SymbolicLink") ||
        !APK_EXTENSION_PATTERN.test(entry.name)
      ) {
        return;
      }
      const stat = yield* fs.stat(entryPath).pipe(Effect.orElseSucceed(() => null));
      if (stat === null || stat.type !== "File") return;
      const canonicalFile = yield* fs
        .realPath(entryPath)
        .pipe(Effect.orElseSucceed(() => entryPath));
      const mtimeMs = Option.getOrUndefined(stat.mtime)?.getTime() ?? 0;
      if (!discovered.has(canonicalFile)) {
        discovered.set(canonicalFile, { entryPath, mtimeMs });
      }
    }),
  );
});

const isPathWithinRoot = (candidate: string, root: string, platform: NodeJS.Platform): boolean => {
  const normalizedCandidate = normalizePosixPath(candidate);
  const normalizedRoot = normalizePosixPath(root);
  const left = platform === "darwin" ? normalizedCandidate.toLowerCase() : normalizedCandidate;
  const right = platform === "darwin" ? normalizedRoot.toLowerCase() : normalizedRoot;
  if (right === "/") return left.startsWith("/");
  return left === right || left.startsWith(`${right}/`);
};

export const discoverWorkspaceApks = Effect.fn("ApksimBinary.discoverWorkspaceApks")(function* (
  workspaceRoot: string,
): Effect.fn.Return<ReadonlyArray<string>, never, FileSystem.FileSystem | Path.Path> {
  const trimmedRoot = workspaceRoot.trim();
  if (trimmedRoot.length === 0) return [];

  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const resolvedRoot = path.resolve(trimmedRoot);
  const canonicalRoot = yield* fs
    .realPath(resolvedRoot)
    .pipe(Effect.orElseSucceed(() => resolvedRoot));
  const visitedDirs = new Map<string, number>();
  const discovered = new Map<string, { readonly entryPath: string; readonly mtimeMs: number }>();

  const scanTargets: ReadonlyArray<{ readonly directory: string; readonly maxDepth: number }> = [
    { directory: resolvedRoot, maxDepth: 1 },
    ...WORKSPACE_APK_CANDIDATE_DIRS.map((relativeDir) => ({
      directory: path.join(resolvedRoot, relativeDir),
      maxDepth: BUILD_OUTPUT_MAX_DEPTH,
    })),
  ];

  yield* Effect.forEach(scanTargets, ({ directory, maxDepth }) =>
    Effect.gen(function* () {
      if (directory !== resolvedRoot) {
        const canonicalTarget = yield* fs
          .realPath(directory)
          .pipe(Effect.orElseSucceed(() => null));
        if (
          canonicalTarget === null ||
          !isPathWithinRoot(canonicalTarget, canonicalRoot, platform)
        ) {
          return;
        }
      }
      yield* scanApkDirectory(fs, path, directory, 1, maxDepth, visitedDirs, discovered);
    }),
  );

  return [...discovered.values()]
    .toSorted((a, b) =>
      b.mtimeMs !== a.mtimeMs
        ? b.mtimeMs - a.mtimeMs
        : a.entryPath < b.entryPath
          ? -1
          : a.entryPath > b.entryPath
            ? 1
            : 0,
    )
    .slice(0, MAX_DISCOVERED_APKS)
    .map((item) => item.entryPath);
});
