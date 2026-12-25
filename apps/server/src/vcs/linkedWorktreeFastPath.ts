import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

const MAX_POINTER_FILE_BYTES = 16 * 1024;
const MAX_COMMON_CONFIG_BYTES = 1024 * 1024;
const VALID_HEAD_PATTERN = /^(?:ref:[ \t]*refs\/\S+|[0-9a-f]{40}|[0-9a-f]{64})$/i;

const findSectionClose = (text: string): number => {
  let inQuotes = false;
  let escaped = false;
  for (let index = 1; index < text.length; index++) {
    const ch = text[index]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inQuotes) {
      if (ch === "\\") escaped = true;
      else if (ch === '"') inQuotes = false;
      continue;
    }
    if (ch === '"') inQuotes = true;
    else if (ch === "]") return index;
  }
  return -1;
};

// Bail out to `git rev-parse` when repo config may override bare/worktree semantics or include external files.
const isUnsafeCommonConfig = (configText: string): boolean => {
  for (const rawLine of configText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    let rest = line;
    while (rest.startsWith("[")) {
      if (/^\[include(?:if\b|\s|\])/i.test(rest)) return true;
      const closeIndex = findSectionClose(rest);
      if (closeIndex === -1) return true;
      rest = rest.slice(closeIndex + 1).trim();
    }
    if (rest.length === 0 || rest.startsWith("#") || rest.startsWith(";")) continue;
    const eqIndex = rest.indexOf("=");
    if (eqIndex === -1) {
      if (/^(?:bare|worktree)(?:\s|[#;]|$)/i.test(rest)) return true;
      continue;
    }
    const key = rest.slice(0, eqIndex).trim().toLowerCase();
    if (key === "worktree") return true;
    if (key === "bare") {
      const value = rest
        .slice(eqIndex + 1)
        .replace(/[#;].*$/, "")
        .trim()
        .toLowerCase();
      if (value !== "false") return true;
    }
  }
  return false;
};

export interface LinkedWorktreeFastPathResult {
  readonly checkoutRoot: string;
  readonly gitDir: string;
  readonly commonDir: string;
}

const isInsideDirectory = (path: Path.Path, directory: string, candidate: string): boolean => {
  const relative = path.relative(directory, candidate);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative)) ||
    (relative.startsWith("..") && relative !== ".." && !relative.startsWith(`..${path.sep}`))
  );
};

// Shared by enclosing VCS/workspace inspection spans without emitting per-file child spans.
const readSmallSingleLineFile = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
) {
  const info = yield* fileSystem.lstat(filePath);
  if (info.type !== "File" || Number(info.size) > MAX_POINTER_FILE_BYTES) {
    return null;
  }
  const content = yield* fileSystem.readFileString(filePath);
  const trimmed = content.replace(/\r?\n$/, "");
  if (trimmed.length === 0 || /[\r\n]/.test(trimmed)) {
    return null;
  }
  return trimmed;
});

const hasUnsafeEnvGitConfig = (env: NodeJS.ProcessEnv): boolean => {
  if (env.GIT_CONFIG_PARAMETERS) {
    return true;
  }
  const rawCount = env.GIT_CONFIG_COUNT;
  if (rawCount === undefined || rawCount === "") {
    return false;
  }
  if (!/^\d+$/.test(rawCount)) {
    return true;
  }
  const count = Number(rawCount);
  if (!Number.isSafeInteger(count) || count > 256) {
    return true;
  }
  for (let index = 0; index < count; index++) {
    const key = (env[`GIT_CONFIG_KEY_${index}`] ?? "").trim().toLowerCase();
    if (
      key === "core.bare" ||
      key === "core.worktree" ||
      key === "include.path" ||
      key.startsWith("includeif.")
    ) {
      return true;
    }
  }
  return false;
};

// Shared by enclosing VCS/workspace inspection spans without emitting per-file child spans.
const isOptionalConfigFileSafe = Effect.fnUntraced(function* (
  fileSystem: FileSystem.FileSystem,
  configPath: string,
) {
  const exists = yield* fileSystem.exists(configPath);
  if (!exists) {
    return true;
  }
  const info = yield* fileSystem.stat(configPath);
  if (info.type !== "File" || Number(info.size) > MAX_COMMON_CONFIG_BYTES) {
    return false;
  }
  const text = yield* fileSystem.readFileString(configPath);
  return !isUnsafeCommonConfig(text);
});

// Shared by enclosing VCS/workspace inspection spans without emitting per-repository child spans.
export const isCommonDirSafeForLinkedWorktreeFastPath = Effect.fnUntraced(
  function* (commonDir: string) {
    const env = yield* HostProcess.Environment;
    if (hasUnsafeEnvGitConfig(env)) {
      return false;
    }
    const currentUid = yield* HostProcess.UserId;
    if (currentUid === undefined) {
      return false;
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const commonStat = yield* fileSystem.stat(commonDir);
    if (commonStat.type !== "Directory" || !Option.contains(commonStat.uid, currentUid)) {
      return false;
    }
    const objectsStat = yield* fileSystem.stat(path.join(commonDir, "objects"));
    if (objectsStat.type !== "Directory") {
      return false;
    }
    const configPath = path.join(commonDir, "config");
    const configStat = yield* fileSystem.stat(configPath);
    if (configStat.type !== "File" || Number(configStat.size) > MAX_COMMON_CONFIG_BYTES) {
      return false;
    }
    const configText = yield* fileSystem.readFileString(configPath);
    return !isUnsafeCommonConfig(configText);
  },
  Effect.orElseSucceed(() => false),
);

/**
 * Validates a standard linked worktree checkout directly from its bidirectional `.git` /
 * `<commonDir>/worktrees/<name>` metadata links, returning `null` for any unusual layout
 * (main worktrees, symlinks/git-annex, submodules, unsafe config overrides, or ownership
 * mismatch) so callers fall back to `git rev-parse`.
 */
// Shared by enclosing `listWorktreePaths` / `WorkspaceRepositoryResolver.inspect` spans.
export const resolveLinkedWorktreeFastPath = Effect.fnUntraced(
  function* (
    physicalCheckoutRoot: string,
    options?: {
      readonly expectedCommonDir?: string;
      readonly expectedCommonDirVerified?: boolean;
    },
  ) {
    const env = yield* HostProcess.Environment;
    if (hasUnsafeEnvGitConfig(env)) {
      return null;
    }
    const currentUid = yield* HostProcess.UserId;
    if (currentUid === undefined) {
      return null;
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const checkoutStat = yield* fileSystem.stat(physicalCheckoutRoot);
    if (checkoutStat.type !== "Directory" || !Option.contains(checkoutStat.uid, currentUid)) {
      return null;
    }

    const dotGitLine = yield* readSmallSingleLineFile(
      fileSystem,
      path.join(physicalCheckoutRoot, ".git"),
    );
    if (dotGitLine === null || !dotGitLine.startsWith("gitdir: ")) {
      return null;
    }
    const rawGitDir = dotGitLine.slice("gitdir: ".length);
    if (rawGitDir.length === 0) {
      return null;
    }

    const adminDir = yield* fileSystem.realPath(path.resolve(physicalCheckoutRoot, rawGitDir));
    const adminStat = yield* fileSystem.stat(adminDir);
    if (adminStat.type !== "Directory" || !Option.contains(adminStat.uid, currentUid)) {
      return null;
    }
    const headContent = yield* readSmallSingleLineFile(fileSystem, path.join(adminDir, "HEAD"));
    if (
      headContent === null ||
      !VALID_HEAD_PATTERN.test(headContent) ||
      !(yield* isOptionalConfigFileSafe(fileSystem, path.join(adminDir, "config.worktree"))) ||
      (yield* fileSystem.exists(path.join(adminDir, "config")))
    ) {
      return null;
    }

    const commonDirRaw = yield* readSmallSingleLineFile(
      fileSystem,
      path.join(adminDir, "commondir"),
    );
    if (commonDirRaw === null) {
      return null;
    }
    const commonDir = yield* fileSystem.realPath(path.resolve(adminDir, commonDirRaw));
    if (
      options?.expectedCommonDir !== undefined &&
      path.relative(options.expectedCommonDir, commonDir) !== ""
    ) {
      return null;
    }
    if (path.relative(path.join(commonDir, "worktrees"), path.dirname(adminDir)) !== "") {
      return null;
    }
    if (isInsideDirectory(path, commonDir, physicalCheckoutRoot)) {
      return null;
    }

    const gitDirBackRaw = yield* readSmallSingleLineFile(fileSystem, path.join(adminDir, "gitdir"));
    if (gitDirBackRaw === null) {
      return null;
    }
    const registered = path.resolve(adminDir, gitDirBackRaw);
    if (path.basename(registered) !== ".git") {
      return null;
    }
    const registeredRoot = yield* fileSystem.realPath(path.dirname(registered));
    if (path.relative(registeredRoot, physicalCheckoutRoot) !== "") {
      return null;
    }

    const commonDirSafe =
      options?.expectedCommonDir !== undefined && options.expectedCommonDirVerified === true
        ? true
        : yield* isCommonDirSafeForLinkedWorktreeFastPath(commonDir);
    if (!commonDirSafe) {
      return null;
    }

    return {
      checkoutRoot: physicalCheckoutRoot,
      gitDir: adminDir,
      commonDir,
    } satisfies LinkedWorktreeFastPathResult;
  },
  Effect.orElseSucceed(() => null),
);
