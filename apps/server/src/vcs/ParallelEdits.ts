import {
  type EditBlock,
  type ParallelEdit,
  type ParallelEditPreference,
  type ParallelEditRequest,
  type ParallelEditSnapshot,
  type ThreadId,
  ThreadWorkspaceRevision,
  type WorkspaceCheckoutIdentity,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import { CLOUD_CONNECT_SUBJECT, type AuthenticatedSession } from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { NOISE_SESSION_SUBJECT } from "../auth/SessionStore.ts";
import { CLOUD_LINKED_USER_ID } from "../cloud/config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceRepositoryResolver from "../workspace/WorkspaceRepositoryResolver.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import { readPackedHeadRefs, resolveWorktreeHeadFastPath } from "./linkedWorktreeFastPath.ts";
import { trackFindings, type Finding } from "./parallelEditFindings.ts";
import { focus, overlaps, parseBlocks } from "./parallelEditRanges.ts";
import { worktreeStartShaConfigKey } from "./worktreeBranchConfig.ts";

type Target = {
  threadId: ThreadId;
  title: string;
  batch: string | null;
  branch: string | null;
  cwd: string;
  name: string;
  start: string | null;
};
function repositoryIdentity(a: WorkspaceCheckoutIdentity, b: WorkspaceCheckoutIdentity) {
  return [a.commonDir, a.commonDirIdentity, a.gitDirIdentity, b.gitDirIdentity].join("\0");
}
type Checkout = Target & WorkspaceCheckoutIdentity;
type Change = { path: string; untracked: boolean; ambiguous: boolean };
type Review = { limited: boolean; findings: Finding[] };
const empty: ParallelEditSnapshot = { limited: false, edits: [], detail: null };
const decodeWorkspace = Schema.decodeUnknownOption(Schema.fromJsonString(ThreadWorkspaceRevision));
const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const diffOptions = ["--no-ext-diff", "--no-textconv", "--no-color", "--ignore-submodules=all"];
const MAX_SCOPED_PATHSPECS = 128;
const MAX_SCOPED_PATHSPEC_BYTES = 8_000;
const NON_REPO_PEER_TTL_MS = 30_000;
const MAX_NON_REPO_PEERS = 512;

function canScopePathspecs(paths: readonly string[]) {
  if (paths.length === 0 || paths.length > MAX_SCOPED_PATHSPECS) return false;
  let totalLength = 0;
  for (const entry of paths) {
    if (!entry || entry.includes("\0") || entry.includes("\uFFFD")) return false;
    totalLength += entry.length + 1;
    if (totalLength > MAX_SCOPED_PATHSPEC_BYTES) return false;
  }
  return true;
}

function isAllModifiedWithoutRenames(tracked: string): boolean {
  if (!tracked) return true;
  const fields = tracked.split("\0");
  if (fields.length < 3 || fields[fields.length - 1] !== "" || (fields.length - 1) % 2 !== 0) {
    return false;
  }
  for (let i = 0; i < fields.length - 1; i += 2) {
    if (fields[i] !== "M" || !fields[i + 1] || fields[i + 1]!.includes("\uFFFD")) {
      return false;
    }
  }
  return true;
}

function extractTrackedPaths(tracked: string): string[] | null {
  if (!tracked) return [];
  const paths: string[] = [];
  const fields = tracked.split("\0");
  for (let i = 0; i < fields.length - 1;) {
    const kind = fields[i++]!;
    const original = fields[i++]!;
    if (!/^(?:[AMD]|R\d+)$/.test(kind)) return null;
    const renamed = kind.startsWith("R") ? fields[i++]! : original;
    if (!renamed || !original || original.includes("\uFFFD") || renamed.includes("\uFFFD"))
      return null;
    paths.push(original);
    if (renamed !== original) paths.push(renamed);
  }
  return paths;
}

export class ParallelEdits extends Context.Service<
  ParallelEdits,
  {
    readonly watch: (
      request: ParallelEditRequest,
      session: AuthenticatedSession,
    ) => Stream.Stream<ParallelEditSnapshot>;
    readonly ignore: (
      request: ParallelEditPreference,
      session: AuthenticatedSession,
    ) => Effect.Effect<void>;
    readonly resolve: (
      request: Pick<ParallelEditPreference, "threadId" | "id">,
    ) => Effect.Effect<ThreadId | null>;
  }
>()("t3/vcs/ParallelEdits") {}

function changes(tracked: string, untracked: string) {
  const files = new Map<string, Change>();
  const fields = tracked.split("\0");
  for (let i = 0; i < fields.length - 1;) {
    const kind = fields[i++]!;
    const original = fields[i++]!;
    const path = kind.startsWith("R") ? fields[i++]! : original;
    if (!path || !original || original.includes("\uFFFD") || path.includes("\uFFFD")) return null;
    files.set(original, { path, untracked: false, ambiguous: !/^(?:[AMD]|R\d+)$/.test(kind) });
  }
  for (const path of untracked.split("\0")) {
    if (!path) continue;
    if (path.includes("\uFFFD")) return null;
    files.set(path, { path, untracked: true, ambiguous: files.has(path) });
  }
  return files;
}

function snapshot(review: Review, viewer: string, detailId?: string): ParallelEditSnapshot {
  const selected = review.findings.find(({ edit }) => edit.id === detailId);
  return {
    limited: review.limited,
    edits: review.findings.flatMap(({ edit, ignoredBy }) =>
      detailId && edit.id !== detailId
        ? []
        : [
            {
              ...edit,
              ignored: ignoredBy.has(viewer),
              ...(edit.reason
                ? { base: null, overlap: edit.reason === "pending" ? edit.overlap : null }
                : {}),
            },
          ],
    ),
    detail:
      selected && !selected.edit.reason
        ? {
            id: selected.edit.id,
            current: focus(selected.current, selected.edit.overlap),
            other: focus(selected.other, selected.edit.overlap),
          }
        : null,
  };
}

const make = Effect.gen(function* () {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const repositories = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
  const folders = yield* TaskFolderStore.TaskFolderStore;
  const sql = yield* SqlClient.SqlClient;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;
  const secrets = yield* Effect.serviceOption(ServerSecretStore.ServerSecretStore);
  const random = yield* SecureRandom.SecureRandom;
  const slots = yield* Semaphore.make(6);
  const nonRepoPeers = new Map<string, number>();
  const recordNonRepoPeer = (cwd: string, expiresAt: number) => {
    nonRepoPeers.delete(cwd);
    if (nonRepoPeers.size >= MAX_NON_REPO_PEERS) {
      const oldest = nonRepoPeers.keys().next().value;
      if (oldest !== undefined) nonRepoPeers.delete(oldest);
    }
    nonRepoPeers.set(cwd, expiresAt);
  };
  // Shares the enclosing ParallelEdits.scan span; invalidates cached non-repo peers immediately if .git appears.
  const hasCachedNonRepoPeer = Effect.fnUntraced(function* (cwd: string, now: number) {
    const expiresAt = nonRepoPeers.get(cwd);
    if (expiresAt === undefined) return false;
    if (now >= expiresAt) {
      nonRepoPeers.delete(cwd);
      return false;
    }
    const stillWithoutDotGit = yield* fs.lstat(path.join(cwd, ".git")).pipe(
      Effect.as(false),
      Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(true)),
      Effect.orElseSucceed(() => false),
    );
    if (!stillWithoutDotGit) {
      nonRepoPeers.delete(cwd);
      return false;
    }
    return true;
  });

  const viewer = Effect.fn("ParallelEdits.viewer")(function* (session: AuthenticatedSession) {
    // Pairing labels and subjects aren't people. Only Connect ties different sessions
    // to the same verified account. Never accept a client-supplied account identifier.
    if (
      (session.subject === CLOUD_CONNECT_SUBJECT || session.subject === NOISE_SESSION_SUBJECT) &&
      Option.isSome(secrets)
    ) {
      const user = yield* secrets.value
        .get(CLOUD_LINKED_USER_ID)
        .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(user)) return `connect:${new TextDecoder().decode(user.value)}`;
    }
    return session.proofKeyThumbprint
      ? `device:${session.proofKeyThumbprint}`
      : `session:${session.sessionId}`;
  });

  const targets = Effect.fn("ParallelEdits.targets")(function* () {
    const rows = yield* sql<{
      threadId: ThreadId;
      title: string;
      batch: string | null;
      branch: string | null;
      cwd: string | null;
      workspace: string | null;
    }>`
      SELECT thread_id AS threadId, json_extract(payload_json, '$.title') AS title,
        json_extract(payload_json, '$.fanoutBatchId') AS batch,
        json_extract(payload_json, '$.branch') AS branch,
        json_extract(payload_json, '$.worktreePath') AS cwd,
        json_extract(payload_json, '$.workspace') AS workspace
      FROM orchestration_v2_projection_threads INDEXED BY orchestration_v2_projection_threads_active_shell_idx
      WHERE deleted_at IS NULL AND archived_at IS NULL
        AND json_extract(payload_json, '$.settledOverride') IS NOT 'settled'
        AND json_extract(payload_json, '$.settledAt') IS NULL
        AND (json_extract(payload_json, '$.worktreePath') IS NOT NULL
          OR json_type(payload_json, '$.workspace.resources') = 'array')
    `;
    const tasks = new Map((yield* folders.list).map((task) => [task.projectPath, task]));
    return rows.flatMap((row): Target[] => {
      if (row.workspace) {
        const workspace = Option.getOrNull(decodeWorkspace(row.workspace));
        if (!workspace) return [];
        return workspace.resources.map((resource) => ({
          ...row,
          name: resource.name,
          cwd: resource.checkoutRoot,
          start:
            workspace.bindings.find((binding) => binding.resourceId === resource.id)
              ?.launchBaseCommit ?? null,
        }));
      }
      if (!row.cwd) return [];
      const task = tasks.get(row.cwd);
      const result: Target[] =
        task?.projectIsWorktree === false
          ? []
          : [
              {
                ...row,
                cwd: row.cwd,
                name: task ? path.basename(task.projectRoot) : "",
                start: null,
              },
            ];
      for (const repo of task?.repositories ?? []) {
        result.push({ ...row, cwd: repo.worktreePath, name: repo.name, start: null });
      }
      return result;
    });
  });

  const scan = Effect.fn("ParallelEdits.scan")(
    function* (threadId: ThreadId, previous: Review) {
      const all = yield* targets();
      const own = all.filter((item) => item.threadId === threadId);
      const failed = new Set<Target>();
      const candidates = all.filter(
        (item) => !item.batch || item.batch !== own[0]?.batch || item.threadId === threadId,
      );
      if (!own.length || candidates.length === own.length) return { limited: false, findings: [] };
      const inspectedByCwd = new Map<string, WorkspaceCheckoutIdentity | null | "failed">();
      // Shares the enclosing ParallelEdits.scan span while deduplicating shared checkout paths.
      const inspectCwds = Effect.fnUntraced(function* (
        cwds: readonly string[],
        useNonRepoCache: boolean,
      ) {
        const now = yield* Clock.currentTimeMillis;
        yield* Effect.forEach(
          cwds,
          (cwd) =>
            Effect.gen(function* () {
              if (useNonRepoCache && (yield* hasCachedNonRepoPeer(cwd, now))) {
                inspectedByCwd.set(cwd, null);
                return;
              }
              yield* repositories.inspectIfRepository(cwd).pipe(
                slots.withPermits(1),
                Effect.tap((identity) =>
                  Effect.sync(() => {
                    inspectedByCwd.set(cwd, identity);
                    if (identity === null) {
                      recordNonRepoPeer(cwd, now + NON_REPO_PEER_TTL_MS);
                    } else {
                      nonRepoPeers.delete(cwd);
                    }
                  }),
                ),
                Effect.catch(() =>
                  Effect.sync(() => {
                    nonRepoPeers.delete(cwd);
                    inspectedByCwd.set(cwd, "failed");
                  }),
                ),
              );
            }),
          { concurrency: 6, discard: true },
        );
      });
      const ownCwds = [...new Set(own.map((item) => item.cwd))];
      yield* inspectCwds(ownCwds, false);
      if (ownCwds.every((cwd) => inspectedByCwd.get(cwd) === null)) {
        return { limited: false, findings: [] };
      }
      const peerCwds = [...new Set(candidates.map((item) => item.cwd))].filter(
        (cwd) => !inspectedByCwd.has(cwd),
      );
      yield* inspectCwds(peerCwds, true);
      const checkouts: Checkout[] = [];
      for (const item of candidates) {
        const identity = inspectedByCwd.get(item.cwd);
        if (identity === "failed") failed.add(item);
        else if (identity) checkouts.push({ ...item, ...identity });
      }
      const pairs = checkouts
        .filter((item) => item.threadId === threadId)
        .flatMap((a) =>
          checkouts
            .filter(
              (b) =>
                b.threadId !== threadId &&
                a.commonDir === b.commonDir &&
                a.commonDirIdentity === b.commonDirIdentity &&
                a.gitDir !== b.gitDir &&
                a.checkoutRoot !== b.checkoutRoot,
            )
            .map((b) => ({ a, b })),
        );

      // Coalesce HEAD, path lists and patches across concurrent peers using a single-flight cache.
      const commandArgs = new Map<string, readonly [cwd: string, args: ReadonlyArray<string>]>();
      const commandCache = yield* Cache.make({
        capacity: 4096,
        timeToLive: Duration.infinity,
        lookup: (key: string) => {
          const entry = commandArgs.get(key);
          if (!entry) return Effect.succeed(null);
          const [cwd, args] = entry;
          return git
            .execute({
              operation: "ParallelEdits.read",
              cwd,
              args: ["--literal-pathspecs", "-c", "core.fsmonitor=false", ...args],
              env: { GIT_OPTIONAL_LOCKS: "0", GIT_NO_LAZY_FETCH: "1", LC_ALL: "C" },
              allowNonZeroExit: true,
              timeoutMs: 3000,
              routine: true,
              raisesOomScore: true,
              maxOutputBytes: 96 * 1024,
              appendTruncationMarker: true,
              stopAtOutputLimit: true,
            })
            .pipe(
              slots.withPermits(1),
              Effect.orElseSucceed(() => null),
            );
        },
      });
      const run = (cwd: string, args: ReadonlyArray<string>) =>
        Effect.suspend(() => {
          const key = [cwd, ...args].join("\0");
          if (!commandArgs.has(key)) commandArgs.set(key, [cwd, args]);
          return Cache.get(commandCache, key);
        });
      const text = (cwd: string, args: ReadonlyArray<string>) =>
        run(cwd, args).pipe(
          Effect.map((r) => (r && !r.stdoutTruncated && r.exitCode === 0 ? r.stdout : null)),
        );
      const packedHeadRefsCache = yield* Cache.make({
        capacity: 64,
        timeToLive: Duration.infinity,
        lookup: (commonDir: string) =>
          readPackedHeadRefs(commonDir).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          ),
      });
      const loadPackedHeadRefs = (commonDir: string) => Cache.get(packedHeadRefsCache, commonDir);
      const resolveHead = Effect.fn("ParallelEdits.revision")(function* (c: Checkout) {
        const fastHead = yield* resolveWorktreeHeadFastPath(c, { loadPackedHeadRefs }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
        );
        const head =
          fastHead?.commitSha ??
          (yield* text(c.checkoutRoot, ["rev-parse", "--verify", "HEAD"]))?.trim();
        return head && sha.test(head) ? head : null;
      });
      const headInputs = new Map<string, Checkout>();
      const headCache = yield* Cache.make({
        capacity: 512,
        timeToLive: Duration.infinity,
        lookup: (key: string) => {
          const checkout = headInputs.get(key);
          if (!checkout) return Effect.succeed(null);
          return resolveHead(checkout);
        },
      });
      const headOf = (c: Checkout) =>
        Effect.suspend(() => {
          const key = [c.checkoutRoot, c.gitDir, c.commonDir].join("\0");
          if (!headInputs.has(key)) headInputs.set(key, c);
          return Cache.get(headCache, key);
        });
      // Shares the enclosing ParallelEdits.compare span; skips git config when not needed.
      const startOf = Effect.fnUntraced(function* (c: Checkout) {
        const candidate =
          c.start ??
          (c.branch
            ? (yield* text(c.checkoutRoot, [
                "config",
                "--local",
                "--get",
                worktreeStartShaConfigKey(c.branch),
              ]))?.trim()
            : null);
        return candidate && sha.test(candidate) ? candidate : null;
      });
      // Shares the enclosing ParallelEdits.compare span; runs only when both worktrees share a start SHA.
      const isAncestor = Effect.fnUntraced(function* (
        cwd: string,
        ancestor: string,
        descendant: string,
      ) {
        if (ancestor === descendant) return true;
        return (
          (yield* run(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]))?.exitCode === 0
        );
      });
      // Shares the enclosing ParallelEdits.list span while avoiding repeated full working-tree scans.
      const trackedChanges = Effect.fnUntraced(function* (
        cwd: string,
        head: string,
        base: string,
        scopedPaths?: readonly string[],
      ) {
        if (scopedPaths && canScopePathspecs(scopedPaths)) {
          // A `--no-renames` pathspec probe matches every change on `scopedPaths` (including
          // renames out of a path, which report as `D`). Empty or all-`M` outputs are identical
          // to unscoped `-M`, while `D`/`A`/etc. fall through for full rename resolution.
          const scopedResult = yield* run(cwd, [
            "diff",
            ...diffOptions,
            "--no-renames",
            "--name-status",
            "-z",
            base,
            "--",
            ...scopedPaths,
          ]);
          if (!scopedResult || scopedResult.exitCode !== 0) return null;
          if (!scopedResult.stdoutTruncated && isAllModifiedWithoutRenames(scopedResult.stdout)) {
            return scopedResult.stdout;
          }
        }
        const wtResult = yield* run(cwd, [
          "diff",
          ...diffOptions,
          "-M",
          "--name-status",
          "-z",
          head,
          "--",
        ]);
        if (!wtResult || wtResult.exitCode !== 0) return null;
        const wtTracked = wtResult.stdoutTruncated ? null : wtResult.stdout;
        if (base === head) return wtTracked;
        if (wtTracked === "") {
          return yield* text(cwd, [
            "diff",
            ...diffOptions,
            "-M",
            "--name-status",
            "-z",
            base,
            head,
            "--",
          ]);
        }
        if (wtTracked !== null) {
          const wtPaths = extractTrackedPaths(wtTracked);
          if (wtPaths !== null) {
            const commitNames = yield* text(cwd, [
              "diff",
              ...diffOptions,
              "--no-renames",
              "--name-only",
              "-z",
              base,
              head,
              "--",
            ]);
            if (commitNames === "") return wtTracked;
            if (commitNames !== null && !commitNames.includes("\uFFFD")) {
              const union = [
                ...new Set([...commitNames.split("\0").filter(Boolean), ...wtPaths]),
              ].sort();
              if (canScopePathspecs(union)) {
                return yield* text(cwd, [
                  "diff",
                  ...diffOptions,
                  "-M",
                  "--name-status",
                  "-z",
                  base,
                  "--",
                  ...union,
                ]);
              }
            }
          }
        }
        return yield* text(cwd, ["diff", ...diffOptions, "-M", "--name-status", "-z", base, "--"]);
      });
      const list = Effect.fn("ParallelEdits.list")(function* (
        cwd: string,
        head: string,
        base: string,
        scopedPaths?: readonly string[],
      ) {
        const canScope = scopedPaths !== undefined && canScopePathspecs(scopedPaths);
        const untrackedArgs = canScope
          ? ["ls-files", "--others", "--exclude-standard", "-z", "--", ...scopedPaths]
          : ["ls-files", "--others", "--exclude-standard", "-z"];
        const [tracked, newFiles] = yield* Effect.all(
          [
            trackedChanges(cwd, head, base, canScope ? scopedPaths : undefined),
            text(cwd, untrackedArgs),
          ],
          { concurrency: 2 },
        );
        return tracked === null || newFiles === null ? null : changes(tracked, newFiles);
      });
      const blocks = Effect.fn("ParallelEdits.blocks")(function* (
        cwd: string,
        base: string,
        original: string,
        file: Change,
      ): Effect.fn.Return<{ blocks: EditBlock[]; reason: ParallelEdit["reason"] }> {
        if (file.ambiguous) return { blocks: [], reason: "mapping" };
        const options = [...diffOptions, "-U0", "--inter-hunk-context=0", "--no-indent-heuristic"];
        const diff = yield* run(
          cwd,
          file.untracked
            ? ["diff", "--no-index", ...options, "--", "/dev/null", file.path]
            : [
                "diff",
                ...options,
                "-M",
                base,
                "--",
                original,
                ...(original !== file.path ? [file.path] : []),
              ],
        );
        if (!diff || (diff.exitCode !== 0 && !(file.untracked && diff.exitCode === 1)))
          return { blocks: [], reason: "pending" };
        if (diff.stdoutTruncated) return { blocks: [], reason: "limit" };
        if (/^Binary files /m.test(diff.stdout) || diff.stdout.includes("\uFFFD"))
          return { blocks: [], reason: "binary" };
        if (
          /^(?:new file mode |deleted file mode |index .* )1[26]0000/m.test(diff.stdout) ||
          (diff.stdout.match(/^diff --git /gm)?.length ?? 0) > 1
        )
          return { blocks: [], reason: "mapping" };
        const parsed = parseBlocks(diff.stdout);
        return parsed ? { blocks: parsed, reason: null } : { blocks: [], reason: "limit" };
      });

      const { result, retain, reuse } = trackFindings(
        threadId,
        previous.findings,
        checkouts,
        failed,
      );
      let remaining = 64;
      const compare = Effect.fn("ParallelEdits.compare")(function* ({
        a,
        b,
      }: {
        a: Checkout;
        b: Checkout;
      }) {
        const cwd = a.checkoutRoot;
        const peerCwd = b.checkoutRoot;
        const repositoryKey = repositoryIdentity(a, b);
        const prior = previous.findings.filter(
          (f) => f.repositoryKey === repositoryKey && f.edit.peer === b.threadId,
        );
        const unavailable = () => {
          result.limited = true;
          prior.forEach((f) => retain(f));
        };
        const [leftHead, rightHead] = yield* Effect.all([headOf(a), headOf(b)], {
          concurrency: 2,
        });
        if (!leftHead || !rightHead) return unavailable();
        let sharedStart: string | null = null;
        const leftStart = yield* startOf(a);
        if (leftStart !== null) {
          const rightStart = yield* startOf(b);
          if (rightStart === leftStart) {
            const [leftOk, rightOk] = yield* Effect.all(
              [isAncestor(cwd, leftStart, leftHead), isAncestor(peerCwd, rightStart, rightHead)],
              { concurrency: 2 },
            );
            if (leftOk && rightOk) sharedStart = leftStart;
          }
        }
        const common = sharedStart ?? (leftHead === rightHead ? leftHead : null);
        const merge = common ? null : yield* run(cwd, ["merge-base", "--all", leftHead, rightHead]);
        if (!common && (!merge || merge.exitCode > 1 || merge.stdoutTruncated))
          return unavailable();
        const candidate = common ?? merge?.stdout.trim();
        const base = candidate && sha.test(candidate) ? candidate : null;
        if (!base) result.limited = true;
        const local = yield* list(cwd, leftHead, base ?? leftHead);
        if (!local) return unavailable();
        if (base && local.size === 0) return;
        const localPaths =
          local.size > 0 && local.size <= MAX_SCOPED_PATHSPECS
            ? [...local.keys()].sort()
            : undefined;
        const remote = yield* list(peerCwd, rightHead, base ?? rightHead, localPaths);
        if (!remote) return unavailable();
        if (!base) prior.forEach((f) => retain(f, "baseline"));
        for (const [original, file] of local) {
          const otherFile = remote.get(original);
          if (!otherFile) continue;
          const old = prior.filter(({ edit }) => edit.original === original);
          if (!base && old.length) continue;
          if (--remaining < 0) {
            result.limited = true;
            old.forEach((f) => retain(f, "limit"));
            continue;
          }
          const [current, other] = base
            ? yield* Effect.all(
                [blocks(cwd, base, original, file), blocks(peerCwd, base, original, otherFile)],
                { concurrency: 2 },
              )
            : nullBlocks;
          let reason = current.reason ?? other.reason;
          const hits = reason ? [] : overlaps(current.blocks, other.blocks);
          if (hits.length > 128 || result.findings.length + hits.length > 256) {
            result.limited = true;
            reason = "limit";
            hits.length = 0;
          }
          if (reason && old.length) {
            old.forEach((f) => retain(f, reason));
            continue;
          }
          for (const overlap of hits.length ? hits : [null]) {
            const existing = reuse(old, base, overlap);
            const id = existing?.edit.id ?? (yield* random.uuidV4().pipe(Effect.orDie));
            result.findings.push({
              edit: {
                id,
                peer: b.threadId,
                title: b.title,
                repository: a.name || path.basename(path.dirname(a.commonDir)),
                cwd,
                peerCwd,
                original,
                path: file.path,
                peerPath: otherFile.path,
                base,
                overlap,
                ignored: false,
                reason,
              },
              source: a.cwd,
              target: b.cwd,
              repositoryKey,
              current: current.blocks,
              other: other.blocks,
              ignoredBy: existing?.ignoredBy ?? new Set(),
            });
          }
        }
      });
      yield* Effect.forEach(pairs, compare, { concurrency: 4, discard: true });
      result.findings.sort((a, b) => a.edit.id.localeCompare(b.edit.id));
      return result;
    },
    Effect.provideService(GitVcsDriver.RepositoryHooks, { _tag: "none" }),
  );

  const states = new Map<
    ThreadId,
    {
      review: Review;
      checkedAt: number;
      gate: Semaphore.Semaphore;
      readers: number;
    }
  >();
  const enabled = settings.getSettings.pipe(
    Effect.map((s) => s.parallelEditWarnings),
    Effect.orElseSucceed(() => false),
  );
  const watch: ParallelEdits["Service"]["watch"] = (request, session) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const changes = yield* settings.subscribeChanges;
        const scope = yield* viewer(session);
        return Stream.fromEffect(enabled).pipe(
          Stream.concat(changes.pipe(Stream.map((s) => s.parallelEditWarnings))),
          Stream.changes,
          Stream.switchMap((on) => {
            if (!on) {
              states.clear();
              nonRepoPeers.clear();
              return Stream.succeed(empty);
            }
            return Stream.unwrap(
              Effect.gen(function* () {
                const key = request.threadId;
                const state = states.get(key) ?? {
                  review: { limited: false, findings: [] },
                  checkedAt: -Infinity,
                  gate: Semaphore.makeUnsafe(1),
                  readers: 0,
                };
                states.delete(key);
                states.set(key, state);
                state.readers++;
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    state.readers--;
                    if (!state.readers) {
                      state.checkedAt = -Infinity;
                      state.review.findings = state.review.findings.map((f) => ({
                        ...f,
                        current: [],
                        other: [],
                      }));
                    }
                    for (const [id, entry] of states) {
                      if (states.size <= 64) break;
                      if (!entry.readers) states.delete(id);
                    }
                  }),
                );
                const sample = state.gate.withPermits(1)(
                  Effect.gen(function* () {
                    const now = yield* Clock.currentTimeMillis;
                    if (now - state.checkedAt > 900) {
                      state.review = yield* scan(key, state.review).pipe(
                        Effect.orElseSucceed(() => ({
                          limited: true,
                          findings: state.review.findings.map((f) => ({
                            ...f,
                            edit: { ...f.edit, reason: "pending" as const },
                            current: [],
                            other: [],
                          })),
                        })),
                      );
                      state.checkedAt = yield* Clock.currentTimeMillis;
                    }
                    return snapshot(state.review, scope, request.detailId);
                  }),
                );
                return Stream.fromEffectSchedule(sample, Schedule.spaced("1250 millis")).pipe(
                  Stream.changes,
                );
              }),
            );
          }),
        );
      }),
    );
  const ignore = Effect.fn("ParallelEdits.ignore")(function* (
    input: ParallelEditPreference,
    session: AuthenticatedSession,
  ) {
    if (!(yield* enabled)) return;
    const scope = yield* viewer(session);
    const finding = states.get(input.threadId)?.review.findings.find((f) => f.edit.id === input.id);
    if (!finding?.edit.overlap || finding.edit.reason) return;
    if (input.ignored) finding.ignoredBy.add(scope);
    else finding.ignoredBy.delete(scope);
  });
  const resolve = Effect.fn("ParallelEdits.resolve")(
    function* (input: Pick<ParallelEditPreference, "threadId" | "id">) {
      const state = states.get(input.threadId);
      if (!state?.readers || !(yield* enabled)) return null;
      const finding = state.review.findings.find((f) => f.edit.id === input.id);
      if (!finding || finding.edit.reason === "pending") return null;
      const { edit } = finding;
      const active = yield* targets();
      const source = active.find(
        (item) => item.threadId === input.threadId && item.cwd === finding.source,
      );
      const peer = active.find(
        (item) => item.threadId === edit.peer && item.cwd === finding.target,
      );
      if (!source || !peer || (source.batch && source.batch === peer.batch)) return null;
      const a = yield* repositories.inspectIfRepository(source.cwd);
      const b = yield* repositories.inspectIfRepository(peer.cwd);
      if (
        !a ||
        !b ||
        a.commonDir !== b.commonDir ||
        a.commonDirIdentity !== b.commonDirIdentity ||
        finding.repositoryKey !== repositoryIdentity(a, b)
      )
        return null;
      return (yield* enabled) && state.review.findings.some((f) => f.edit.id === input.id)
        ? peer.threadId
        : null;
    },
    Effect.orElseSucceed(() => null),
  );
  return ParallelEdits.of({ watch, ignore, resolve });
});

const nullBlocks = [
  { blocks: [], reason: "baseline" },
  { blocks: [], reason: "baseline" },
] as const;

export const layer = Layer.effect(ParallelEdits, make).pipe(
  Layer.provide(WorkspaceRepositoryResolver.layer),
  Layer.provide(TaskFolderStore.layer),
  Layer.provide(GitVcsDriver.layer),
);
