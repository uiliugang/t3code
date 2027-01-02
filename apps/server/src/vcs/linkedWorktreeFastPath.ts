import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

const MAX_POINTER_FILE_BYTES = 16 * 1024;
const MAX_COMMON_CONFIG_BYTES = 1024 * 1024;
const MAX_PACKED_REFS_BYTES = 16 * 1024 * 1024;
const VALID_HEAD_PATTERN = /^(?:ref:[ \t]*refs\/\S+|[0-9a-f]{40}|[0-9a-f]{64})$/i;
const LOWERCASE_COMMIT_OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const PACKED_HEAD_REF_LINE_PATTERN = /^([0-9a-f]{40}|[0-9a-f]{64}) (refs\/heads\/.+)$/;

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

// Sparse-checkout settings in config.worktree do not affect repository-wide PR lookup state; any
// other key, subsection, or syntax we cannot parse fails closed to isolated per-worktree state.
const isWorktreeConfigNeutralForPrLookup = (configText: string): boolean => {
  const normalized = configText.startsWith("\uFEFF") ? configText.slice(1) : configText;
  let currentSection: "core" | "index" | null = null;
  for (const rawLine of normalized.split(/\r?\n/)) {
    if (rawLine.includes("\\")) return false;
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith(";")) continue;
    let content = line;
    if (line.startsWith("[")) {
      const closeIndex = line.indexOf("]");
      if (closeIndex === -1) return false;
      const section = line.slice(1, closeIndex).trim().toLowerCase();
      if (section !== "core" && section !== "index") return false;
      currentSection = section;
      content = line.slice(closeIndex + 1).trim();
      if (content.length === 0) continue;
    }
    if (/[[\]"\\]/.test(content)) return false;
    if (currentSection === null) return false;
    const withoutComment = content.replace(/[#;].*$/, "").trim();
    if (withoutComment.length === 0) continue;
    const eqIndex = withoutComment.indexOf("=");
    const key = (eqIndex === -1 ? withoutComment : withoutComment.slice(0, eqIndex))
      .trim()
      .toLowerCase();
    const allowed =
      currentSection === "core"
        ? key === "sparsecheckout" || key === "sparsecheckoutcone"
        : key === "sparse";
    if (!allowed) return false;
  }
  return true;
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
const isOptionalWorktreeConfigNeutralForPrLookup = Effect.fnUntraced(
  function* (fileSystem: FileSystem.FileSystem, configPath: string) {
    const info = yield* fileSystem
      .lstat(configPath)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (info === null) return true;
    if (info.type !== "File" || Number(info.size) > MAX_POINTER_FILE_BYTES) {
      return false;
    }
    const text = yield* fileSystem.readFileString(configPath);
    return isWorktreeConfigNeutralForPrLookup(text);
  },
  Effect.orElseSucceed(() => false),
);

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

/**
 * Validates a standard main worktree checkout directly from its `.git` directory metadata,
 * returning `null` for linked worktrees, symlinks, bare repositories, unsafe config/env
 * overrides, or ownership mismatch so callers fall back to `git rev-parse`.
 */
// Shared by enclosing WorkspaceRepositoryResolver.inspect spans.
export const resolveMainWorktreeFastPath = Effect.fnUntraced(
  function* (physicalCheckoutRoot: string) {
    const env = yield* HostProcess.Environment;
    if (env.GIT_DIR || env.GIT_COMMON_DIR || env.GIT_WORK_TREE || hasUnsafeEnvGitConfig(env)) {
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

    const dotGitPath = path.join(physicalCheckoutRoot, ".git");
    const dotGitStat = yield* fileSystem.lstat(dotGitPath);
    if (dotGitStat.type !== "Directory") {
      return null;
    }
    const commonDir = yield* fileSystem.realPath(dotGitPath);
    const [
      headContent,
      hasCommonDirPointer,
      worktreeConfigSafe,
      commonDirSafe,
      hasRefs,
      hasReftable,
    ] = yield* Effect.all([
      readSmallSingleLineFile(fileSystem, path.join(commonDir, "HEAD")),
      fileSystem.exists(path.join(commonDir, "commondir")),
      isOptionalConfigFileSafe(fileSystem, path.join(commonDir, "config.worktree")),
      isCommonDirSafeForLinkedWorktreeFastPath(commonDir),
      fileSystem.stat(path.join(commonDir, "refs")).pipe(
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      ),
      fileSystem.stat(path.join(commonDir, "reftable")).pipe(
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      ),
    ]);
    if (
      headContent === null ||
      !VALID_HEAD_PATTERN.test(headContent) ||
      hasCommonDirPointer ||
      !worktreeConfigSafe ||
      !commonDirSafe ||
      (!hasRefs && !hasReftable)
    ) {
      return null;
    }
    return {
      checkoutRoot: physicalCheckoutRoot,
      gitDir: commonDir,
      commonDir,
    } satisfies LinkedWorktreeFastPathResult;
  },
  Effect.orElseSucceed(() => null),
);

interface WorktreeListFastPathCandidate {
  readonly worktree: string;
  readonly main: boolean;
  readonly physical: string;
}

interface StandardWorktreeListFastPathResult {
  readonly commonDir: string;
  readonly mainCheckoutRoot: string;
  readonly candidates: ReadonlyArray<WorktreeListFastPathCandidate>;
}

/**
 * Lists a standard repository's worktrees (main checkout plus registered linked worktrees)
 * directly from `<commonDir>/worktrees` metadata, skipping prunable entries whose checkout is
 * gone. Returns `null` for any unusual layout or metadata entry so callers fall back to
 * `git worktree list`.
 */
// Shared by enclosing `GitVcsDriver.listWorktreePaths` spans without per-worktree child spans.
export const resolveStandardWorktreeListFastPath = Effect.fnUntraced(
  function* (cwd: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const physicalCwd = yield* fileSystem.realPath(cwd).pipe(Effect.orElseSucceed(() => null));
    if (physicalCwd === null) return null;

    let mainWorktree = yield* resolveMainWorktreeFastPath(physicalCwd);
    if (mainWorktree === null) {
      const linked = yield* resolveLinkedWorktreeFastPath(physicalCwd);
      if (linked === null || path.basename(linked.commonDir) !== ".git") {
        return null;
      }
      const verifiedMain = yield* resolveMainWorktreeFastPath(path.dirname(linked.commonDir));
      if (verifiedMain === null || path.relative(verifiedMain.commonDir, linked.commonDir) !== "") {
        return null;
      }
      mainWorktree = verifiedMain;
    }
    const commonDir = mainWorktree.commonDir;
    const mainCheckoutRoot = mainWorktree.checkoutRoot;
    const candidates: Array<WorktreeListFastPathCandidate> = [
      { worktree: mainCheckoutRoot, main: true, physical: mainCheckoutRoot },
    ];

    const worktreesDir = path.join(commonDir, "worktrees");
    const entries = yield* fileSystem.readDirectory(worktreesDir).pipe(
      Effect.map((names) => names.toSorted()),
      Effect.catchReason("PlatformError", "NotFound", () =>
        Effect.succeed(null as ReadonlyArray<string> | null),
      ),
    );
    if (entries === null) {
      return {
        commonDir,
        mainCheckoutRoot,
        candidates,
      } satisfies StandardWorktreeListFastPathResult;
    }

    const linkedEntries = yield* Effect.forEach(
      entries,
      (entry) =>
        Effect.gen(function* () {
          const adminDir = path.join(worktreesDir, entry);
          const adminStat = yield* fileSystem.lstat(adminDir);
          if (adminStat.type !== "Directory") return null;
          const gitDirRaw = yield* readSmallSingleLineFile(
            fileSystem,
            path.join(adminDir, "gitdir"),
          );
          if (gitDirRaw === null) return null;
          const registered = path.resolve(adminDir, gitDirRaw);
          if (path.basename(registered) !== ".git") return null;
          const worktreeDir = path.normalize(path.dirname(registered));
          const physical = yield* fileSystem
            .realPath(worktreeDir)
            .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
          if (physical === null) return undefined;
          return {
            worktree: worktreeDir,
            main: false,
            physical,
          } satisfies WorktreeListFastPathCandidate;
        }),
      { concurrency: 8 },
    );
    if (linkedEntries.some((entry) => entry === null)) return null;
    for (const entry of linkedEntries) {
      if (entry !== null && entry !== undefined) candidates.push(entry);
    }
    return {
      commonDir,
      mainCheckoutRoot,
      candidates,
    } satisfies StandardWorktreeListFastPathResult;
  },
  Effect.orElseSucceed(() => null),
);

export interface WorktreeHeadFastPathResult {
  readonly commitSha: string;
  readonly branch: string | null;
}

const isSafeBranchRefName = (branch: string): boolean => {
  if (
    branch.length === 0 ||
    branch === ".invalid" ||
    branch.startsWith("/") ||
    branch.endsWith("/") ||
    branch.includes("//") ||
    branch.includes("..") ||
    branch.includes("\\") ||
    branch.includes("@{") ||
    /[~^:?*[\]]/.test(branch)
  ) {
    return false;
  }
  for (let index = 0; index < branch.length; index++) {
    const code = branch.charCodeAt(index);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  for (const segment of branch.split("/")) {
    if (
      segment.length === 0 ||
      segment === "." ||
      segment === ".." ||
      segment.startsWith(".") ||
      segment.endsWith(".lock")
    ) {
      return false;
    }
  }
  return true;
};

/**
 * Reads `refs/heads/*` entries from `<commonDir>/packed-refs` under the files ref backend.
 * Returns `null` when packed-refs cannot be trusted safely so callers fall back to Git.
 */
// Shared by enclosing ManagedWorktrees inspection passes without per-file spans.
export const readPackedHeadRefs = Effect.fnUntraced(
  function* (commonDir: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (yield* fileSystem.exists(path.join(commonDir, "reftable"))) {
      return null;
    }
    const packedRefsPath = path.join(commonDir, "packed-refs");
    const info = yield* fileSystem
      .lstat(packedRefsPath)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (info === null) {
      return new Map<string, string>() as ReadonlyMap<string, string>;
    }
    if (info.type !== "File" || Number(info.size) > MAX_PACKED_REFS_BYTES) {
      return null;
    }
    const content = yield* fileSystem.readFileString(packedRefsPath);
    const refs = new Map<string, string>();
    for (const line of content.split(/\r?\n/)) {
      if (line.length === 0 || line.startsWith("#") || line.startsWith("^")) continue;
      const match = PACKED_HEAD_REF_LINE_PATTERN.exec(line);
      if (match !== null) {
        refs.set(match[2]!, match[1]!);
      }
    }
    return refs as ReadonlyMap<string, string>;
  },
  Effect.orElseSucceed(() => null),
);

/**
 * Resolves `(commitSha, branch)` directly from `<gitDir>/HEAD` and `<commonDir>` files-backend
 * refs, returning `null` for reftable, symbolic branch refs, unborn HEAD, symlinks, or any
 * unexpected layout so callers fall back to `git rev-parse HEAD --symbolic-full-name HEAD`.
 */
// Shared by enclosing ManagedWorktrees.inspect spans without per-file spans.
export const resolveWorktreeHeadFastPath = Effect.fnUntraced(
  function* (
    identity: { readonly gitDir: string; readonly commonDir: string },
    options?: {
      readonly loadPackedHeadRefs?: (
        commonDir: string,
      ) => Effect.Effect<ReadonlyMap<string, string> | null>;
    },
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    if (
      (yield* fileSystem.exists(path.join(identity.commonDir, "reftable"))) ||
      (yield* fileSystem.exists(path.join(identity.gitDir, "reftable")))
    ) {
      return null;
    }
    const headLine = yield* readSmallSingleLineFile(fileSystem, path.join(identity.gitDir, "HEAD"));
    if (headLine === null) {
      return null;
    }
    if (LOWERCASE_COMMIT_OID_PATTERN.test(headLine)) {
      return { commitSha: headLine, branch: null } satisfies WorktreeHeadFastPathResult;
    }
    if (!headLine.startsWith("ref:")) {
      return null;
    }
    const target = headLine.slice("ref:".length).replace(/^[ \t]+/, "");
    if (!target.startsWith("refs/heads/")) {
      return null;
    }
    const branch = target.slice("refs/heads/".length);
    if (!isSafeBranchRefName(branch)) {
      return null;
    }
    const refsHeadsDir = path.join(identity.commonDir, "refs", "heads");
    const looseRefPath = path.join(refsHeadsDir, ...branch.split("/"));
    if (!isInsideDirectory(path, refsHeadsDir, looseRefPath)) {
      return null;
    }
    const looseInfo = yield* fileSystem
      .lstat(looseRefPath)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(null)));
    if (looseInfo !== null) {
      if (looseInfo.type !== "File" || Number(looseInfo.size) > MAX_POINTER_FILE_BYTES) {
        return null;
      }
      const realLoosePath = yield* fileSystem.realPath(looseRefPath);
      if (path.relative(looseRefPath, realLoosePath) !== "") {
        return null;
      }
      const looseSha = yield* readSmallSingleLineFile(fileSystem, looseRefPath);
      if (looseSha === null || !LOWERCASE_COMMIT_OID_PATTERN.test(looseSha)) {
        return null;
      }
      return { commitSha: looseSha, branch } satisfies WorktreeHeadFastPathResult;
    }
    const packedRefs = yield* options?.loadPackedHeadRefs
      ? options.loadPackedHeadRefs(identity.commonDir)
      : readPackedHeadRefs(identity.commonDir).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
    const packedSha = packedRefs?.get(target);
    if (packedSha === undefined || !LOWERCASE_COMMIT_OID_PATTERN.test(packedSha)) {
      return null;
    }
    return { commitSha: packedSha, branch } satisfies WorktreeHeadFastPathResult;
  },
  Effect.orElseSucceed(() => null),
);

/**
 * Resolves the shared `<commonDir>` for a standard main checkout or linked worktree so PR lookup
 * git state (remotes, refs, branch configs) can be shared across worktrees of the same repository.
 * Returns `null` if git env overrides, unsafe repo config, or a `config.worktree` carries
 * overrides beyond sparse-checkout settings.
 */
// Shared by enclosing GitManager PR lookup spans without emitting per-file child spans.
export const resolveSharedGitCommonDirForPrLookup = Effect.fnUntraced(
  function* (physicalCheckoutRoot: string) {
    const env = yield* HostProcess.Environment;
    if (env.GIT_DIR || env.GIT_COMMON_DIR || env.GIT_WORK_TREE || hasUnsafeEnvGitConfig(env)) {
      return null;
    }
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const linked = yield* resolveLinkedWorktreeFastPath(physicalCheckoutRoot);
    if (linked !== null) {
      const [worktreeConfigNeutral, commonWorktreeConfigNeutral] = yield* Effect.all([
        isOptionalWorktreeConfigNeutralForPrLookup(
          fileSystem,
          path.join(linked.gitDir, "config.worktree"),
        ),
        isOptionalWorktreeConfigNeutralForPrLookup(
          fileSystem,
          path.join(linked.commonDir, "config.worktree"),
        ),
      ]);
      if (!worktreeConfigNeutral || !commonWorktreeConfigNeutral) {
        return null;
      }
      return linked.commonDir;
    }
    const dotGitPath = path.join(physicalCheckoutRoot, ".git");
    const dotGitStat = yield* fileSystem.lstat(dotGitPath);
    if (dotGitStat.type !== "Directory") {
      return null;
    }
    const commonDir = yield* fileSystem.realPath(dotGitPath);
    const [headContent, hasCommonDirPointer, worktreeConfigNeutral, commonDirSafe] =
      yield* Effect.all([
        readSmallSingleLineFile(fileSystem, path.join(commonDir, "HEAD")),
        fileSystem.exists(path.join(commonDir, "commondir")),
        isOptionalWorktreeConfigNeutralForPrLookup(
          fileSystem,
          path.join(commonDir, "config.worktree"),
        ),
        isCommonDirSafeForLinkedWorktreeFastPath(commonDir),
      ]);
    if (
      headContent === null ||
      !VALID_HEAD_PATTERN.test(headContent) ||
      hasCommonDirPointer ||
      !worktreeConfigNeutral ||
      !commonDirSafe
    ) {
      return null;
    }
    return commonDir;
  },
  Effect.orElseSucceed(() => null),
);
