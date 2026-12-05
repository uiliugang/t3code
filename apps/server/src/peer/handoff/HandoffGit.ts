import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import { branchNameFromHeadRef } from "../../vcs/gitRefs.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";

/** A bundle larger than one upload can carry is refused; push the branch first. */
export const MAX_HANDOFF_BUNDLE_BYTES = 50 * 1024 * 1024;

/** The work a thread hands off: its branch tip and the working tree on top of it. */
export interface HandoffPackage {
  /** The git bundle: commits not on any remote, plus the snapshot commit. */
  readonly bundlePath: string;
  readonly bundleBytes: number;
  /** The branch the work is on, or null for a detached checkout. */
  readonly branch: string | null;
  /** The branch tip. The thread's committed work ends here. */
  readonly tip: string;
  /** A commit on top of `tip` holding the working tree, untracked files included. */
  readonly snapshot: string;
  /** The remote commit the bundle builds on, for a peer to fetch when it lacks it. */
  readonly baseRemoteUrl: string | null;
  readonly projectSubpath: string;
}

/** `cwd` has no commit to hand off. */
export class HandoffNotARepositoryError extends Schema.TaggedError<HandoffNotARepositoryError>()(
  "HandoffNotARepositoryError",
  { cwd: Schema.String },
) {
  override get message(): string {
    return `${this.cwd} is not a git checkout with a commit.`;
  }
}

/** The unpushed work is more than one upload carries. */
export class HandoffTooLargeError extends Schema.TaggedError<HandoffTooLargeError>()(
  "HandoffTooLargeError",
  { bundleBytes: Schema.Number },
) {
  override get message(): string {
    return `The unpushed work is ${Math.ceil(this.bundleBytes / 1024 / 1024)} MiB, over the ${MAX_HANDOFF_BUNDLE_BYTES / 1024 / 1024} MiB a handoff carries. Push the branch, then hand off again.`;
  }
}

/** The checkout here lacks the commits the bundle builds on, even after fetching. */
export class HandoffMissingBaseError extends Schema.TaggedError<HandoffMissingBaseError>()(
  "HandoffMissingBaseError",
  {},
) {
  override get message(): string {
    return "This checkout lacks the commits the handoff builds on, even after fetching. Push the branch where it came from, then hand off again.";
  }
}

/** The branch is checked out in another worktree here, at another commit. */
export class HandoffBranchCheckedOutError extends Schema.TaggedError<HandoffBranchCheckedOutError>()(
  "HandoffBranchCheckedOutError",
  { branch: Schema.String },
) {
  override get message(): string {
    return `${this.branch} is checked out in another worktree here and differs. Switch that checkout off it, then hand off again.`;
  }
}

/** The branch here has commits the handed-off work lacks. */
export class HandoffBranchDivergedError extends Schema.TaggedError<HandoffBranchDivergedError>()(
  "HandoffBranchDivergedError",
  { branch: Schema.String },
) {
  override get message(): string {
    return `${this.branch} here has commits the handed-off work lacks. Reconcile the branches, then hand off again.`;
  }
}

/**
 * A git step failed, or left something other than what the handoff needs.
 * `step` says which; the git failure, when there is one, is the cause.
 */
export class HandoffGitStepError extends Schema.TaggedError<HandoffGitStepError>()(
  "HandoffGitStepError",
  {
    step: Schema.String,
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return this.detail ?? `git ${this.step} failed.`;
  }
}

export type HandoffGitError =
  | HandoffNotARepositoryError
  | HandoffTooLargeError
  | HandoffMissingBaseError
  | HandoffBranchCheckedOutError
  | HandoffBranchDivergedError
  | HandoffGitStepError;

/**
 * Moves a thread's git work as one bundle: commits no remote has, plus a snapshot commit of
 * the working tree. Applying it touches only the checkout it creates, moves an existing
 * branch only forward, and undoes what it did when a step fails.
 */
export class HandoffGit extends Context.Service<
  HandoffGit,
  {
    /** Packages `cwd`'s branch and working tree into a bundle in `outDir`. */
    readonly pack: (input: {
      readonly cwd: string;
      readonly handoffId: string;
      readonly outDir: string;
    }) => Effect.Effect<HandoffPackage, HandoffGitError>;
    /**
     * Whether `cwd` is a Git checkout with at least one commit, and where in its
     * repository it sits. Reads only; a failure is reported as no repository.
     */
    readonly inspectCheckout: (
      cwd: string,
    ) => Effect.Effect<{ readonly isRepository: boolean; readonly projectSubpath: string }>;
    /**
     * Applies a package in `repoRoot`: a new worktree at `worktreePath` on its
     * branch, with the working tree as it was. Nothing is left behind on failure.
     */
    readonly apply: (input: {
      readonly repoRoot: string;
      readonly worktreePath: string;
      readonly handoffId: string;
      readonly bundlePath: string;
      readonly branch: string | null;
      readonly tip: string;
      readonly snapshot: string;
      readonly projectSubpath?: string;
    }) => Effect.Effect<
      /** `undo` takes the checkout and the branch change back out, for a caller that fails later. */
      {
        readonly branch: string | null;
        readonly projectPath: string;
        readonly undo: Effect.Effect<void>;
      },
      HandoffGitError
    >;
  }
>()("t3/peer/handoff/HandoffGit") {}

const IDENTITY = {
  GIT_AUTHOR_NAME: "T3 Code",
  GIT_AUTHOR_EMAIL: "t3code@users.noreply.github.com",
  GIT_COMMITTER_NAME: "T3 Code",
  GIT_COMMITTER_EMAIL: "t3code@users.noreply.github.com",
};

const handoffRef = (handoffId: string, name: string) => `refs/t3code/handoff/${handoffId}/${name}`;

/**
 * The checkout holds what another machine sent, and a repository can keep its hooks in the
 * working tree (a relative `core.hooksPath`), so no hook may run on it.
 */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

/** A Git LFS pointer is three lines; all three must be there for the file to be one. */
const LFS_POINTER_PATTERNS = [
  /^version https:\/\/(?:git-lfs[.]github[.]com|hawser[.]github[.]com)\/spec\/v1$/m,
  /^oid sha256:[0-9a-f]{64}$/m,
  /^size [0-9]+$/m,
];

/** A blob longer than this cannot be an LFS pointer, so its content need not be read. */
const LFS_POINTER_MAX_BYTES = 1024;

/** `git log --raw` over a large change can exceed the process runner's 1 MiB default. */
const RAW_LOG_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

/** Blob ids per `cat-file` call, so each call's output stays well under the default cap. */
const BLOB_BATCH_SIZE = 500;

const batchesOf = (items: ReadonlyArray<string>): Array<ReadonlyArray<string>> => {
  const batches: Array<ReadonlyArray<string>> = [];
  for (let start = 0; start < items.length; start += BLOB_BATCH_SIZE)
    batches.push(items.slice(start, start + BLOB_BATCH_SIZE));
  return batches;
};

const isLfsPointer = (content: string) =>
  LFS_POINTER_PATTERNS.every((pattern) => pattern.test(content));

/** The per-handoff branch a move lands on when the branch here cannot take it. */
const handoffBranchSuffix = (handoffId: string) =>
  handoffId.slice(0, 8).replace(/[^A-Za-z0-9_-]/g, "-");

const make = Effect.gen(function* () {
  const processes = yield* VcsProcess.VcsProcess;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const git = (
    cwd: string,
    args: ReadonlyArray<string>,
    options: {
      readonly env?: NodeJS.ProcessEnv;
      readonly allowNonZeroExit?: boolean;
      readonly stdin?: string;
      readonly onStdoutChunk?: (chunk: Uint8Array) => void;
      readonly maxOutputBytes?: number;
    } = {},
  ) =>
    processes
      .run({
        operation: "HandoffGit",
        command: "git",
        cwd,
        args,
        timeoutMs: 120_000,
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
        ...(options.onStdoutChunk === undefined ? {} : { onStdoutChunk: options.onStdoutChunk }),
        ...(options.maxOutputBytes === undefined ? {} : { maxOutputBytes: options.maxOutputBytes }),
        ...(options.allowNonZeroExit === undefined
          ? {}
          : { allowNonZeroExit: options.allowNonZeroExit }),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new HandoffGitStepError({
              step: (args[0] === "-c" ? args[2] : args[0]) ?? "git",
              cause,
            }),
        ),
        // The caller sees only the step; git's own reason goes to the log.
        Effect.tapError((error) =>
          Effect.logWarning("handoff-git.step-failed", { step: error.step, cause: error.cause }),
        ),
      );

  const out = (cwd: string, args: ReadonlyArray<string>) =>
    git(cwd, args).pipe(Effect.map((result) => result.stdout.trim()));

  const ok = (cwd: string, args: ReadonlyArray<string>) =>
    git(cwd, args, { allowNonZeroExit: true }).pipe(Effect.map((result) => result.exitCode === 0));

  const projectSubpath = (cwd: string) =>
    git(cwd, ["rev-parse", "--show-prefix"]).pipe(
      Effect.map(({ stdout }) => stdout.replace(/\/\r?\n$/, "").replace(/\r?\n$/, "")),
    );

  const remoteHasRefs = (cwd: string, remote: string) =>
    git(cwd, ["for-each-ref", "--count=1", "--format=%(refname)", `refs/remotes/${remote}`], {
      allowNonZeroExit: true,
    }).pipe(Effect.map((result) => result.exitCode === 0 && result.stdout.trim() !== ""));

  // The peer fetches the rest of the history from one remote; prefer the one the
  // checkout tracks its work from, and fall back to a fork's upstream.
  const baseRemote = Effect.fn("HandoffGit.baseRemote")(function* (cwd: string) {
    if (yield* remoteHasRefs(cwd, "origin")) return "origin";
    if (yield* remoteHasRefs(cwd, "upstream")) return "upstream";
    return null;
  });

  const remoteUrl = (cwd: string, remote: string) =>
    git(cwd, ["remote", "get-url", remote], { allowNonZeroExit: true }).pipe(
      Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() : null)),
    );

  const lfsCheckFailed = () =>
    new HandoffGitStepError({
      step: "grep",
      detail: "The checkout could not be checked for Git LFS files.",
    });

  /**
   * Refuses a handoff whose own changes add, change or remove a submodule, or add or
   * change a Git LFS pointer. Files the base already carries, untouched, stay allowed.
   */
  const requirePortableChanges = Effect.fn("HandoffGit.requirePortableChanges")(function* (
    cwd: string,
    revisions: ReadonlyArray<string>,
  ) {
    let partial = "";
    let hasSubmodule = false;
    const blobs = new Set<string>();
    const inspect = (line: string) => {
      if (!line.startsWith(":")) return;
      const [oldMode, newMode, , newSha] = line.slice(1).split(" ");
      if (oldMode === "160000" || newMode === "160000") {
        hasSubmodule = true;
        return;
      }
      if (
        (newMode === "100644" || newMode === "100755") &&
        newSha !== undefined &&
        !/^0+$/.test(newSha)
      ) {
        blobs.add(newSha);
      }
    };
    yield* git(
      cwd,
      ["log", "--format=", "--raw", "--no-renames", "--no-abbrev", "-m", "--root", ...revisions],
      {
        maxOutputBytes: RAW_LOG_MAX_OUTPUT_BYTES,
        onStdoutChunk: (chunk) => {
          const lines = (partial + Buffer.from(chunk).toString("utf8")).split("\n");
          partial = lines.pop() ?? "";
          for (const line of lines) inspect(line);
        },
      },
    );
    inspect(partial);
    if (hasSubmodule) {
      return yield* new HandoffGitStepError({
        step: "ls-tree",
        detail: "Thread moves do not support repositories with Git submodules.",
      });
    }
    if (blobs.size === 0) return;

    // Batch the reads: a large change can list thousands of blobs, and one
    // `cat-file` call would outgrow the process runner's default output cap.
    const small: string[] = [];
    for (const batch of batchesOf([...blobs])) {
      const check = yield* git(cwd, ["cat-file", "--batch-check"], {
        allowNonZeroExit: true,
        stdin: `${batch.join("\n")}\n`,
      });
      if (check.exitCode !== 0) return yield* lfsCheckFailed();
      for (const line of check.stdout.split("\n")) {
        if (line === "") continue;
        const [sha, type, size] = line.split(" ");
        if (sha === undefined || type !== "blob" || size === undefined) {
          return yield* lfsCheckFailed();
        }
        // Only a small blob can be a pointer; reading anything larger would be waste.
        if (Number(size) <= LFS_POINTER_MAX_BYTES) small.push(sha);
      }
    }
    if (small.length === 0) return;

    for (const batch of batchesOf(small)) {
      const chunks: Array<Buffer> = [];
      const result = yield* git(cwd, ["cat-file", "--batch"], {
        allowNonZeroExit: true,
        stdin: `${batch.join("\n")}\n`,
        onStdoutChunk: (chunk) => chunks.push(Buffer.from(chunk)),
      });
      if (result.exitCode !== 0) return yield* lfsCheckFailed();
      const output = Buffer.concat(chunks);
      let offset = 0;
      while (offset < output.length) {
        const headerEnd = output.indexOf(0x0a, offset);
        if (headerEnd < 0) break;
        const [sha, type, size] = output.subarray(offset, headerEnd).toString("ascii").split(" ");
        const length = Number(size);
        if (sha === undefined || type !== "blob" || !Number.isInteger(length) || length < 0) {
          return yield* lfsCheckFailed();
        }
        const start = headerEnd + 1;
        if (isLfsPointer(output.subarray(start, start + length).toString("utf8"))) {
          return yield* new HandoffGitStepError({
            step: "grep",
            detail: "Thread moves do not support repositories with Git LFS files.",
          });
        }
        offset = start + length + 1;
      }
    }
  });

  const pack: HandoffGit["Service"]["pack"] = Effect.fn("HandoffGit.pack")(function* (input) {
    if (!(yield* ok(input.cwd, ["rev-parse", "--verify", "HEAD"]))) {
      return yield* new HandoffNotARepositoryError({ cwd: input.cwd });
    }
    const subpath = yield* projectSubpath(input.cwd);
    const tip = yield* out(input.cwd, ["rev-parse", "HEAD"]);
    const remote = yield* baseRemote(input.cwd);
    const branchName = yield* git(input.cwd, ["symbolic-ref", "--quiet", "HEAD"], {
      allowNonZeroExit: true,
    });
    const branch = branchName.exitCode === 0 ? branchNameFromHeadRef(branchName.stdout) : null;
    const gitDir = yield* out(input.cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]);
    const indexPath = path.join(gitDir, `t3-handoff-index-${input.handoffId}`);
    // The working tree as a commit on top of the tip, in a private index so
    // the user's staging is untouched. Ignored files stay behind.
    const snapshot = yield* Effect.gen(function* () {
      const env = { GIT_INDEX_FILE: indexPath, ...IDENTITY };
      yield* git(input.cwd, ["read-tree", "HEAD"], { env });
      // `:/` is the whole working tree, wherever in it the thread's checkout sits.
      yield* git(input.cwd, ["add", "--all", "--", ":/"], { env });
      const tree = (yield* git(input.cwd, ["write-tree"], { env })).stdout.trim();
      return (yield* git(
        input.cwd,
        ["commit-tree", tree, "-p", tip, "-m", `T3 Code handoff ${input.handoffId}`],
        { env },
      )).stdout.trim();
    }).pipe(
      Effect.ensuring(
        Effect.forEach([indexPath, `${indexPath}.lock`], (file) =>
          fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
        ),
      ),
    );
    // Check only what the bundle adds to the base; untouched submodules and LFS
    // pointers a repository already carries must not stop a move.
    const revisions = remote === null ? [snapshot] : [snapshot, "--not", `--remotes=${remote}`];
    const scope =
      (yield* out(input.cwd, ["rev-list", "--count", ...revisions])) === "0"
        ? [`${tip}..${snapshot}`]
        : revisions;
    yield* requirePortableChanges(input.cwd, scope);
    const snapshotRef = handoffRef(input.handoffId, "snapshot");
    yield* git(input.cwd, ["update-ref", snapshotRef, snapshot]);
    const bundlePath = path.join(input.outDir, `${input.handoffId}.bundle`);
    // Only what the base remote lacks: that is the one remote the peer fetches the rest from.
    const bundleArgs = ["bundle", "create", bundlePath, snapshotRef];
    if (remote !== null) bundleArgs.push("--not", `--remotes=${remote}`);
    yield* git(input.cwd, bundleArgs).pipe(
      Effect.ensuring(git(input.cwd, ["update-ref", "-d", snapshotRef]).pipe(Effect.ignore)),
    );
    const bundleBytes = Number(
      (yield* fileSystem.stat(bundlePath).pipe(
        Effect.mapError(
          (cause) =>
            new HandoffGitStepError({
              step: "bundle",
              detail: "The bundle was not written.",
              cause,
            }),
        ),
      )).size,
    );
    if (bundleBytes > MAX_HANDOFF_BUNDLE_BYTES) {
      yield* fileSystem.remove(bundlePath, { force: true }).pipe(Effect.ignore);
      return yield* new HandoffTooLargeError({ bundleBytes });
    }
    return {
      bundlePath,
      bundleBytes,
      branch,
      tip,
      snapshot,
      baseRemoteUrl: remote === null ? null : yield* remoteUrl(input.cwd, remote),
      projectSubpath: subpath,
    };
  });

  // One apply at a time: two racing for a path would each see it free, and the loser's
  // forced cleanup would take the winner's checkout.
  const applying = yield* Semaphore.make(1);
  const apply: HandoffGit["Service"]["apply"] = Effect.fn("HandoffGit.apply")(function* (input) {
    const fetched = handoffRef(input.handoffId, "snapshot");
    const undo: Array<Effect.Effect<void>> = [];
    // Read when it runs: the steps are pushed as the apply goes.
    const rollback = Effect.suspend(() =>
      Effect.forEach(undo.toReversed(), (step) => step, { discard: true }),
    );
    return yield* Effect.gen(function* () {
      const subpath = yield* projectSubpath(input.repoRoot);
      if (subpath !== (input.projectSubpath ?? "")) {
        return yield* new HandoffGitStepError({
          step: "worktree",
          detail: "Choose a destination project at the same path within its repository.",
        });
      }
      // The bundle builds on commits a remote has; try the one it names, then any.
      const verifyBundle = () => ok(input.repoRoot, ["bundle", "verify", input.bundlePath]);
      let verified = yield* verifyBundle();
      if (!verified) {
        yield* git(input.repoRoot, ["fetch", "--quiet", "origin"], { allowNonZeroExit: true });
        verified = yield* verifyBundle();
      }
      if (!verified) {
        yield* git(input.repoRoot, ["fetch", "--quiet", "--all", "--no-tags"], {
          allowNonZeroExit: true,
        });
        verified = yield* verifyBundle();
      }
      if (!verified) return yield* new HandoffMissingBaseError();
      // Git bundle v2/v3 headers list prerequisites as `-<sha> <subject>` before the first blank line.
      const prerequisites = yield* Effect.gen(function* () {
        const chunks: Array<Buffer> = [];
        let total = 0;
        let ended = false;
        const maxHeaderBytes = 256 * 1024;
        yield* fileSystem.stream(input.bundlePath).pipe(
          Stream.runForEachWhile((chunk) =>
            Effect.sync(() => {
              const part = Buffer.from(chunk.subarray(0, maxHeaderBytes - total));
              chunks.push(part);
              total += part.length;
              const combined = Buffer.concat(chunks);
              if (combined.includes("\n\n") || combined.includes("\r\n\r\n")) {
                ended = true;
                return false;
              }
              return total < maxHeaderBytes;
            }),
          ),
          Effect.orElseSucceed(() => undefined),
        );
        if (!ended) return [] as Array<string>;
        const raw = Buffer.concat(chunks).toString("utf8");
        const blankIndex = raw.search(/\r?\n\r?\n/);
        const header = blankIndex === -1 ? raw : raw.slice(0, blankIndex);
        return header.split(/\r?\n/).flatMap((line) => {
          const match = /^-([0-9a-f]{40,64})(?:\s|$)/.exec(line);
          return match?.[1] === undefined ? [] : [match[1]];
        });
      });
      yield* git(input.repoRoot, [
        "fetch",
        "--quiet",
        "--no-tags",
        input.bundlePath,
        `${handoffRef(input.handoffId, "snapshot")}:${fetched}`,
      ]);
      undo.push(git(input.repoRoot, ["update-ref", "-d", fetched]).pipe(Effect.ignore));
      if ((yield* out(input.repoRoot, ["rev-parse", fetched])) !== input.snapshot) {
        return yield* new HandoffGitStepError({
          step: "fetch",
          detail: "The bundle does not hold the snapshot it was sent with.",
        });
      }
      // The snapshot is the working tree on top of the tip, and of nothing else.
      const lineage = yield* out(input.repoRoot, ["rev-list", "--parents", "-n", "1", fetched]);
      if (lineage !== `${input.snapshot} ${input.tip}`) {
        return yield* new HandoffGitStepError({
          step: "fetch",
          detail: "The snapshot was not made on the commit it was sent with.",
        });
      }
      // Refuse only what this bundle adds; a submodule or LFS pointer the base
      // already carries, untouched, must not stop the move.
      const changes = prerequisites.length === 0 ? [fetched] : [fetched, "--not", ...prerequisites];
      yield* requirePortableChanges(input.repoRoot, changes);
      // The branch here may only move forward to the tip, and only when no
      // checkout has it, so nobody's work is overwritten.
      let branch = input.branch;
      if (branch !== null) {
        const ref = `refs/heads/${branch}`;
        const existing = yield* git(input.repoRoot, ["rev-parse", "--verify", "--quiet", ref], {
          allowNonZeroExit: true,
        });
        if (existing.exitCode === 0) {
          const current = existing.stdout.trim();
          const worktrees = yield* git(input.repoRoot, ["worktree", "list", "--porcelain"]);
          const checkedOut = worktrees.stdout.split("\n").some((line) => line === `branch ${ref}`);
          if (current !== input.tip) {
            if (
              !checkedOut &&
              (yield* ok(input.repoRoot, ["merge-base", "--is-ancestor", current, input.tip]))
            ) {
              // Compare-and-swap: fails if the branch moved since it was read.
              yield* git(input.repoRoot, ["update-ref", ref, input.tip, current]);
              undo.push(
                git(input.repoRoot, ["update-ref", ref, current, input.tip]).pipe(Effect.ignore),
              );
            } else {
              // Never move or overwrite the branch here: land on a branch of its own.
              const fallback = `${branch}-handoff-${handoffBranchSuffix(input.handoffId)}`;
              const fallbackRef = `refs/heads/${fallback}`;
              const taken = yield* git(
                input.repoRoot,
                ["rev-parse", "--verify", "--quiet", fallbackRef],
                { allowNonZeroExit: true },
              );
              if (taken.exitCode === 0) {
                branch = null;
              } else {
                yield* git(input.repoRoot, ["update-ref", fallbackRef, input.tip, ""]);
                undo.push(
                  git(input.repoRoot, ["update-ref", "-d", fallbackRef, input.tip]).pipe(
                    Effect.ignore,
                  ),
                );
                branch = fallback;
              }
            }
          }
          if (checkedOut && current === input.tip) branch = null;
        } else {
          yield* git(input.repoRoot, ["update-ref", ref, input.tip, ""]);
          // Only while it is still the tip: a branch someone moved on since keeps their commits.
          undo.push(git(input.repoRoot, ["update-ref", "-d", ref, input.tip]).pipe(Effect.ignore));
        }
      }
      // The removal below is forced, so it must never meet a checkout that was already there.
      if (yield* fileSystem.exists(input.worktreePath).pipe(Effect.orElseSucceed(() => true))) {
        return yield* new HandoffGitStepError({
          step: "worktree",
          detail: "A checkout already sits where this one would go.",
        });
      }
      // Registered first: a failing post-checkout hook leaves the worktree behind.
      undo.push(
        git(input.repoRoot, ["worktree", "remove", "--force", input.worktreePath]).pipe(
          Effect.ignore,
        ),
      );
      yield* git(input.repoRoot, [
        ...NO_HOOKS,
        ...(branch === null
          ? ["worktree", "add", "--detach", input.worktreePath, input.tip]
          : ["worktree", "add", input.worktreePath, branch]),
      ]);
      // The working tree as it was, untracked files included, then the
      // index back on the tip so the changes show as uncommitted.
      // The branch may have moved between the check above and the checkout.
      if ((yield* out(input.worktreePath, ["rev-parse", "HEAD"])) !== input.tip) {
        return yield* new HandoffGitStepError({
          step: "worktree",
          detail: "The branch moved while the handed-off work was being checked out.",
        });
      }
      // A sparse checkout would otherwise leave out handed-off files outside its patterns.
      yield* git(input.worktreePath, [
        ...NO_HOOKS,
        "checkout",
        "--no-overlay",
        "--ignore-skip-worktree-bits",
        input.snapshot,
        "--",
        ".",
      ]);
      // By path, so the index is reset without writing the branch someone may have moved since.
      yield* git(input.worktreePath, [...NO_HOOKS, "reset", "--quiet", input.tip, "--", "."]);
      const projectPath = path.join(input.worktreePath, subpath);
      if (subpath !== "") {
        const [checkout, project] = yield* Effect.all([
          fileSystem.realPath(input.worktreePath),
          fileSystem.realPath(projectPath),
        ]).pipe(Effect.orElseSucceed(() => [null, null] as const));
        const info = yield* fileSystem.stat(projectPath).pipe(Effect.orElseSucceed(() => null));
        if (
          checkout === null ||
          project !== path.join(checkout, subpath) ||
          info?.type !== "Directory"
        ) {
          return yield* new HandoffGitStepError({
            step: "worktree",
            detail: "The handed-off checkout no longer contains the project directory.",
          });
        }
      }
      yield* git(input.repoRoot, ["update-ref", "-d", fetched]).pipe(Effect.ignore);
      return { branch, projectPath, undo: rollback };
      // An interrupted apply is taken back like a failed one.
    }).pipe(
      Effect.onError(() => rollback),
      applying.withPermits(1),
    );
  });

  /** A cheap read of what a move would need: a checkout, and where the project sits in it. */
  const inspectCheckout: HandoffGit["Service"]["inspectCheckout"] = Effect.fn(
    "HandoffGit.inspectCheckout",
  )(function* (cwd) {
    const isRepository = yield* ok(cwd, ["rev-parse", "--verify", "HEAD"]).pipe(
      Effect.orElseSucceed(() => false),
    );
    if (!isRepository) return { isRepository: false, projectSubpath: "" };
    const subpath = yield* projectSubpath(cwd).pipe(Effect.orElseSucceed(() => ""));
    return { isRepository: true, projectSubpath: subpath };
  });

  return HandoffGit.of({ pack, apply, inspectCheckout });
});

export const layer = Layer.effect(HandoffGit, make);
