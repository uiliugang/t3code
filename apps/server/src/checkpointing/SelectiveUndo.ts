import {
  type AuthSessionId,
  type OrchestrationV2TurnItem,
  type SelectiveUndoBlock,
  SelectiveUndoError,
  type SelectiveUndoInput,
  type SelectiveUndoResult,
  type SelectiveUndoScope,
  type SelectiveUndoSelection,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous fingerprints also bind in-memory plan objects outside Effect operations.
import * as NodeCrypto from "node:crypto";
import * as Path from "effect/Path";
import * as SessionStore from "../auth/SessionStore.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import {
  checkedPath,
  checkoutIdentity,
  type DiskVersion,
  maxUndoBytes,
  publishEdit,
  readDisk,
} from "./selectiveUndoFiles.ts";
import {
  applyBlocks,
  blocked,
  planBlocks,
  recordedEdits,
  type UndoSource,
} from "./selectiveUndoPlan.ts";

type FileResult = SelectiveUndoResult["files"][number];
type PreviewRequest = Extract<SelectiveUndoInput["request"], { type: "preview" | "restore" }>;
interface ReceiptFile extends SelectiveUndoSelection {
  source: UndoSource;
  mode: number;
}
interface Receipt {
  id: string;
  runId: string;
  head: string;
  branch: string;
  lastOrdinal: number;
  files: ReceiptFile[];
}
interface Plan {
  file: FileResult;
  change?: {
    disk: DiskVersion;
    next: string | null;
    mode: number;
    index: string;
    pending: NonNullable<SelectiveUndoSelection["hunk"]>;
  };
}

class UndoDiskError extends Schema.TaggedError<UndoDiskError>()("UndoDiskError", {
  cause: Schema.Defect(),
}) {}

const diskOperation = <A>(operation: () => Promise<A>) =>
  Effect.tryPromise({
    try: operation,
    catch: (cause) => new UndoDiskError({ cause }),
  });

function planSize(plans: readonly Plan[]) {
  return Buffer.byteLength(JSON.stringify(plans));
}

function fingerprint(value: unknown) {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function refused(path: string, reason: SelectiveUndoBlock["status"]): Plan {
  return { file: { path, action: "modify", blocks: [blocked(reason)] } };
}

function remember<A>(entries: Map<string, A>, key: string, value: A, capacity: number) {
  entries.delete(key);
  entries.set(key, value);
  if (entries.size > capacity) entries.delete(entries.keys().next().value!);
}

export class SelectiveUndo extends Context.Service<
  SelectiveUndo,
  {
    readonly execute: (
      sessionId: AuthSessionId,
      input: SelectiveUndoInput,
    ) => Effect.Effect<SelectiveUndoResult, SelectiveUndoError>;
  }
>()("t3/checkpointing/SelectiveUndo") {}

const isUndoError = Schema.is(SelectiveUndoError);

const make = Effect.gen(function* () {
  const paths = yield* Path.Path;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const vcs = yield* VcsProcess.VcsProcess;
  const settings = yield* ServerSettings.ServerSettingsService;
  const sessions = yield* SessionStore.SessionStore;
  const workspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const filesystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const internal = yield* makeIsServerInternalPath;
  const gate = yield* Semaphore.make(1);
  const receipts = new Map<string, Receipt>();
  const previews = new Map<string, { key: string; fingerprint: string; request: PreviewRequest }>();
  let generation = 0;
  const changes = yield* settings.subscribeChanges;
  yield* changes.pipe(
    Stream.runForEach((value) =>
      Effect.sync(() => {
        if (!value.selectiveUndoEnabled) {
          generation++;
          previews.clear();
        }
      }),
    ),
    Effect.forkScoped,
  );

  const git = Effect.fn("SelectiveUndo.git")(function* (cwd: string, args: string[]) {
    const result = yield* vcs.run({
      operation: "SelectiveUndo.git",
      command: "git",
      cwd,
      args: [
        "--no-optional-locks",
        "--no-replace-objects",
        "--literal-pathspecs",
        "-c",
        "core.fsmonitor=false",
        ...args,
      ],
      maxOutputBytes: maxUndoBytes,
      timeoutMs: 5000,
    });
    if (result.stdoutTruncated || result.stdoutInvalidUtf8)
      return yield* new SelectiveUndoError({ reason: "unavailable" });
    return result.stdout;
  });

  const resolveTarget = Effect.fn("SelectiveUndo.resolveTarget")(function* (
    scope: SelectiveUndoScope,
  ) {
    const { threadId, runId, repositoryTarget: target, repositoryPath } = scope;
    const thread = yield* projection.getThread(threadId);
    const context = yield* projection.getCheckpointContext(threadId);
    const invalid = new SelectiveUndoError({ reason: "target" });
    if (
      thread.deletedAt ||
      !context.runs.some(
        (run) => run.id === runId && ["completed", "interrupted", "cancelled"].includes(run.status),
      )
    )
      return yield* invalid;
    const workspace =
      thread.worktreePath ??
      thread.projectWorkspaceRoot ??
      Option.getOrUndefined(yield* projects.getShell(thread.projectId))?.workspaceRoot;
    if (!workspace) return yield* invalid;
    const matching = context.checkpointScopes.filter(
      (candidate) =>
        (candidate.repositoryPath ?? null) === repositoryPath &&
        candidate.kind === (repositoryPath ? "manual" : "root_run") &&
        (target ? candidate.workspace?.id === target.workspaceRevisionId : !candidate.workspace) &&
        context.checkpoints.some(
          (checkpoint) => checkpoint.scopeId === candidate.id && checkpoint.runId === runId,
        ),
    );
    const selected = matching[0];
    if (!selected || matching.length !== 1) return yield* invalid;
    let root = selected.cwd;
    if (target) {
      const resource = selected.workspace?.resources.find((item) => item.id === target.resourceId);
      if (
        target.threadId !== threadId ||
        thread.workspace?.id !== target.workspaceRevisionId ||
        !resource ||
        !thread.workspace.resources.some(
          (item) => item.id === resource.id && item.checkoutRoot === resource.checkoutRoot,
        )
      )
        return yield* invalid;
      root = resource.checkoutRoot;
    } else if (
      thread.workspace ||
      (!repositoryPath && paths.resolve(workspace) !== paths.resolve(root))
    ) {
      return yield* invalid;
    }
    const records = context.checkpoints.filter((checkpoint) => checkpoint.scopeId === selected.id);
    const to = records.find(
      (record) =>
        record.runId === runId &&
        (record.appRunOrdinal ?? record.ordinalWithinScope) === scope.turnCount,
    );
    const from = records.find(
      (record) => record.ordinalWithinScope === (to?.ordinalWithinScope ?? 0) - 1,
    );
    const checkpointRef = (checkpoint: typeof to) => {
      const record = target
        ? checkpoint?.resources?.find((item) => item.resourceId === target.resourceId)
        : checkpoint;
      return record?.status === "ready" ? record.ref : null;
    };
    const start = checkpointRef(from);
    const end = checkpointRef(to);
    if (!start || !end || !to) return yield* invalid;
    yield* workspaces.assertContains(root);
    const identity = yield* diskOperation(() => checkoutIdentity(root));
    const top = (yield* git(root, ["rev-parse", "--show-toplevel"])).trimEnd();
    if (top !== root) return yield* invalid;
    const subsequent = records
      .filter((record) => record.ordinalWithinScope > to.ordinalWithinScope && record.runId)
      .map((record) => ({ ordinal: record.ordinalWithinScope, ref: checkpointRef(record) }));
    return {
      workspace,
      root,
      identity,
      start,
      end,
      subsequent,
      lastOrdinal: subsequent.at(-1)?.ordinal ?? to.ordinalWithinScope,
    };
  });

  const refs = Effect.fn("SelectiveUndo.refs")(function* (
    target: Effect.Success<ReturnType<typeof resolveTarget>>,
  ) {
    const { root, start, end } = target;
    const values = (yield* git(root, ["rev-parse", "--verify", "HEAD"])).trim();
    const [from, to, startHead, endHead] = (yield* git(root, [
      "rev-parse",
      start,
      end,
      start + "^1",
      end + "^1",
    ]))
      .trim()
      .split("\n");
    if (!from || !to || !startHead || !endHead || !values)
      return yield* new SelectiveUndoError({ reason: "target" });
    const branch = yield* git(root, ["rev-parse", "--symbolic-full-name", "HEAD"]);
    return { from, to, startHead, endHead, head: values, branch };
  });

  // Check intermediate commits too. A commit followed by a revert must never make
  // a subsequently retyped copy of the agent's text eligible again.
  const history = Effect.fn("SelectiveUndo.history")(function* (
    root: string,
    start: string,
    end: string,
    path: string,
  ) {
    if (start === end) return [];
    yield* git(root, ["merge-base", "--is-ancestor", start, end]);
    const revisions = (yield* git(root, [
      "log",
      "--format=%H",
      "--first-parent",
      "--max-count=17",
      "--no-renames",
      start + ".." + end,
      "--",
      path,
    ]))
      .trim()
      .split("\n")
      .filter(Boolean);
    if (revisions.length > 16) return yield* new SelectiveUndoError({ reason: "unavailable" });
    return revisions.reverse();
  });

  const planFile = Effect.fn("SelectiveUndo.planFile")(function* (
    target: Effect.Success<ReturnType<typeof resolveTarget>>,
    ref: Effect.Success<ReturnType<typeof refs>>,
    selection: SelectiveUndoSelection,
    items: readonly OrchestrationV2TurnItem[],
    receipt?: Receipt,
  ): Effect.fn.Return<
    Plan,
    SelectiveUndoError | UndoDiskError | import("@t3tools/contracts").VcsError
  > {
    const { root } = target;
    const { path, hunk } = selection;
    const absolute = yield* diskOperation(() => checkedPath(root, path));
    if (yield* internal(absolute)) return refused(path, "unsupported");
    const disk = yield* diskOperation(() => readDisk(absolute));
    const index = yield* git(root, ["ls-files", "--stage", "-z", "--", path]);
    if (index && !/^100(?:644|755) [a-f0-9]+ 0\t[^\0]+\0$/.test(index))
      return refused(path, / [123]\t/.test(index) ? "unmerged" : "unsupported");
    const blobs = new Map<string, string>();
    const blob = Effect.fn("SelectiveUndo.blob")(function* (oid: string) {
      if (!oid) return null;
      const cached = blobs.get(oid);
      if (cached !== undefined) return cached;
      const text = yield* git(root, ["cat-file", "blob", oid]);
      if (text.includes("\0") || text.startsWith("version https://git-lfs.github.com/spec/"))
        return yield* new SelectiveUndoError({ reason: "unavailable" });
      blobs.set(oid, text);
      return text;
    });
    const version = Effect.fn("SelectiveUndo.version")(function* (commit: string) {
      const row = yield* git(root, ["ls-tree", "-z", commit, "--", path]);
      if (!row) return { text: null, mode: 0 };
      const match = /^(100644|100755) blob ([a-f0-9]+)\t([^\0]+)\0$/.exec(row);
      if (!match || match[3] !== path)
        return yield* new SelectiveUndoError({ reason: "unavailable" });
      return { text: yield* blob(match[2]!), mode: match[1] === "100755" ? 0o755 : 0o644 };
    });
    const prior = receipt?.files.find((file) => file.path === path);
    if (receipt && !prior) return refused(path, "incomplete");
    const before = prior ?? (yield* version(ref.from));
    const after = prior ? prior.source.after : (yield* version(ref.to)).text;
    const source = prior?.source ?? {
      before: "text" in before ? before.text : null,
      after,
      writes: recordedEdits(items, paths, target.workspace, absolute, after),
    };
    const start = receipt?.head ?? ref.startHead;
    const end = receipt?.head ?? ref.endHead;
    const initialHead = (yield* version(start)).text;
    const readHistory = Effect.fn("SelectiveUndo.readHistory")(function* (
      left: string,
      right: string,
    ) {
      const commits = yield* history(root, left, right, path);
      return yield* Effect.forEach(commits, (commit) =>
        version(commit).pipe(Effect.map((entry) => entry.text)),
      );
    });
    const during = yield* readHistory(start, end);
    const later = yield* readHistory(end, ref.head);
    const subsequent = target.subsequent.filter(
      (entry) => !receipt || entry.ordinal > receipt.lastOrdinal,
    );
    if (subsequent.length > 32) return refused(path, "incomplete");
    const checkpoints = yield* Effect.forEach(subsequent, (entry) =>
      entry.ref
        ? version(entry.ref).pipe(Effect.map((entry) => entry.text))
        : Effect.fail(new SelectiveUndoError({ reason: "unavailable" })),
    );
    const staged = yield* blob(index.split(" ")[1] ?? "");
    const { blocks, pending } = planBlocks(
      source,
      { initialHead, during, later, checkpoints, index: staged, current: disk.text },
      hunk,
      !!prior,
    );
    const action = source.before === null ? "remove" : source.after === null ? "create" : "modify";
    const file = { path, action, blocks } satisfies FileResult;
    if (!blocks.some((block) => block.status === "ready")) return { file };
    const next = applyBlocks(disk.text, blocks, action === "remove");
    if (next === undefined) return refused(path, "ambiguous");
    return {
      file,
      change: { disk, next, mode: disk.text === null ? before.mode : disk.mode, index, pending },
    };
  });

  const run = Effect.fn("SelectiveUndo.run")(function* (
    sessionId: AuthSessionId,
    input: SelectiveUndoInput,
  ) {
    const started = generation;
    if (!(yield* settings.getSettings).selectiveUndoEnabled)
      return yield* new SelectiveUndoError({ reason: "disabled" });
    if (!(yield* sessions.isSessionActive(sessionId)))
      return yield* new SelectiveUndoError({ reason: "expired" });
    if (input.request.type === "status" && receipts.size === 0)
      return {
        workspace: "",
        repository: "",
        files: [],
        restoring: false,
        stale: false,
        restorePaths: [],
      };
    const { scope } = input;
    const target = yield* resolveTarget(scope);
    const { root, workspace, identity } = target;
    const owner = fingerprint([sessionId, scope.threadId, root, identity]);
    const key = fingerprint([owner, scope]);
    const last = receipts.get(owner);
    const result = (
      files: SelectiveUndoResult["files"],
      restoring = false,
      stale = false,
    ): SelectiveUndoResult => {
      const receipt = receipts.get(owner);
      return {
        workspace,
        repository: root,
        files,
        restoring,
        stale,
        ...(receipt?.runId === scope.runId ? { receipt: receipt.id } : {}),
        restorePaths: receipt?.runId === scope.runId ? receipt.files.map((file) => file.path) : [],
      };
    };
    if (input.request.type === "status") return result([]);
    const token = input.request.type === "confirm" ? input.request.token : null;
    const preview = token ? previews.get(token) : undefined;
    if (token) previews.delete(token);
    const request = input.request.type === "confirm" ? preview?.request : input.request;
    if (!request || (preview && preview.key !== key))
      return yield* new SelectiveUndoError({ reason: "expired" });
    const restoring = request.type === "restore";
    if (restoring && (!last || request.receipt !== last.id || last.runId !== scope.runId))
      return yield* new SelectiveUndoError({ reason: "expired" });
    const selections = restoring
      ? last!.files.filter((file) => !request.exclude?.includes(file.path))
      : request.files;
    if (new Set(selections.map((file) => file.path)).size !== selections.length)
      return yield* new SelectiveUndoError({ reason: "target" });
    const ref = yield* refs(target);
    if (restoring && last!.branch !== ref.branch)
      return yield* new SelectiveUndoError({ reason: "target" });
    const items = restoring
      ? []
      : yield* projection.getTurnItemTail(scope.threadId, {
          runIds: [scope.runId],
          types: ["file_change"],
          limit: 129,
        });
    if (items.length > 128) return yield* new SelectiveUndoError({ reason: "unavailable" });
    const plans = yield* Effect.forEach(selections, (selection) =>
      planFile(target, ref, selection, items, restoring ? last : undefined).pipe(
        Effect.orElseSucceed(() => refused(selection.path, "unsupported")),
      ),
    );
    const files = plans.map((plan) => plan.file);
    if (planSize(plans) > 3 * 1024 * 1024)
      return yield* new SelectiveUndoError({ reason: "unavailable" });
    const permitted =
      plans.some((plan) => plan.change) &&
      files.every((file) =>
        file.blocks.every((block) =>
          ["ready", "retained", "unchanged", "staged", "committed"].includes(block.status),
        ),
      );
    if (started !== generation || !(yield* sessions.isSessionActive(sessionId)))
      return yield* new SelectiveUndoError({ reason: "expired" });
    const digest = fingerprint([target, ref, last?.id, plans]);
    if (!preview) {
      if (!permitted) return result(files, restoring);
      const id = NodeCrypto.randomUUID();
      remember(previews, id, { key, request, fingerprint: digest }, 128);
      return { ...result(files, restoring), token: id, replacesReceipt: !restoring && !!last };
    }
    if (!permitted || preview.fingerprint !== digest) return result(files, restoring, true);
    const remaining = new Map((restoring ? last!.files : []).map((file) => [file.path, file]));
    let applied = false;
    const completed: FileResult[] = [];
    let stop = false;
    for (const { file, change } of plans) {
      if (!change) {
        completed.push(file);
        continue;
      }
      const { path } = file;
      const publish = Effect.gen(function* () {
        const active = yield* resolveTarget(scope);
        if (
          fingerprint(active) !== fingerprint(target) ||
          fingerprint(yield* refs(active)) !== fingerprint(ref) ||
          change.index !== (yield* git(root, ["ls-files", "--stage", "-z", "--", path])) ||
          !(yield* sessions.isSessionActive(sessionId))
        )
          return "failed" as const;
        return yield* settings.withSettingsSnapshot((value) =>
          value.selectiveUndoEnabled && generation === started
            ? diskOperation(() =>
                publishEdit(root, identity, path, change.disk, change.next, change.mode),
              )
            : Effect.succeed("failed" as const),
        );
      });
      const outcome = stop
        ? "skipped"
        : yield* filesystem
            .withWriteLock(paths.join(root, path), publish)
            .pipe(Effect.orElseSucceed(() => "failed" as const));
      if (outcome === "applied") {
        applied = true;
        if (!restoring) {
          remaining.set(path, {
            path,
            mode: change.mode,
            source: { before: change.disk.text, after: change.next, writes: [] },
          });
        } else if (change.pending.length) {
          remaining.set(path, { ...remaining.get(path)!, hunk: change.pending });
        } else {
          remaining.delete(path);
        }
      } else {
        stop = true;
      }
      completed.push({
        ...file,
        blocks: file.blocks.map((block) =>
          block.status === "ready" ? { ...block, status: outcome } : block,
        ),
      });
    }
    if (applied) {
      if (!remaining.size) receipts.delete(owner);
      else
        remember(
          receipts,
          owner,
          {
            id: NodeCrypto.randomUUID(),
            runId: scope.runId,
            head: restoring ? last!.head : ref.head,
            branch: ref.branch,
            lastOrdinal: restoring ? last!.lastOrdinal : target.lastOrdinal,
            files: [...remaining.values()],
          },
          24,
        );
    }
    return result(completed, restoring);
  });

  const execute: SelectiveUndo["Service"]["execute"] = Effect.fn("SelectiveUndo.execute")(
    function (sessionId, input) {
      const operation = run(sessionId, input);
      return gate
        .withPermits(1)(
          input.request.type === "confirm" ? Effect.uninterruptible(operation) : operation,
        )
        .pipe(
          Effect.mapError((cause) =>
            isUndoError(cause) ? cause : new SelectiveUndoError({ reason: "unavailable" }),
          ),
        );
    },
  );
  return SelectiveUndo.of({ execute });
});

export const layer = Layer.effect(SelectiveUndo, make);
