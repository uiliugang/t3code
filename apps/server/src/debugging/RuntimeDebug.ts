import { browserSteps, makeBrowserReplay } from "./browserReplay.ts";
import {
  AuthSessionId,
  type ChatAttachment,
  type ChatImageAttachment,
  ChatAttachmentId,
  ChatImageAttachment as ChatImageAttachmentSchema,
  DebugPlan,
  ProviderDriverKind,
  type DebugRound,
  type RuntimeDebugAction,
  RuntimeDebugError,
  RuntimeDebugSession,
  type ThreadId,
  getProviderAttachmentLimitError,
  isProviderSendTurnSupportedImageMimeType,
  isRuntimeModeAbove,
  linkOriginIsFenced,
  resolveProjectProviderInstanceEnabled,
  textGeneratorForSelection,
} from "@t3tools/contracts";
import { providerTextGenerationAcceptsImages } from "@t3tools/shared/model";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous fingerprints bind a reviewed change to a checkout and its exact bytes.
import * as NodeCrypto from "node:crypto";
import * as SessionStore from "../auth/SessionStore.ts";
import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import {
  parseThreadSegmentFromAttachmentId,
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  planAttachmentClaim,
  resolveAttachmentPath,
  toSafeThreadAttachmentSegment,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import {
  checkedPath,
  checkoutIdentity,
  publishEdit,
  readDisk,
  type DiskVersion,
} from "../checkpointing/selectiveUndoFiles.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGenerators from "../textGeneration/TextGenerators.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import { worktreeDependencyEnvironment } from "../workspace/worktreeDependencyEnvironment.ts";
import {
  Answer,
  applyPlanToFile,
  assessment,
  buildMultiPlan,
  debugPrompt,
  MAX_PLAN_EDITS,
  MAX_PLAN_FILES,
  MAX_PLAN_FIELDS,
  planFilePaths,
  probeAfter,
  removeProbesFromFile,
  removeProbesFromPlans,
  sanitize,
  type PlanSourceFile,
} from "./debugPlan.ts";

const PROBE_FILE = /[.][cm]?[jt]sx?$/;
const SOURCE_FILE = /[.](?:[cm]?[jt]sx?|py|go|rs|java|rb|kt|swift|cpp|c|php|vue|svelte)$/;
const MAX_RUNS = 5;
const KNOWN_ACTIONS = new Set(["write", "ignore", "observe"]);
type ProbeAction = "write" | "ignore" | "observe";

type ExpandRequest = Extract<RuntimeDebugAction["request"], { type: "expand" }>;
const Stored = Schema.Struct({
  ...RuntimeDebugSession.fields,
  attachments: Schema.optionalKey(Schema.Array(ChatImageAttachmentSchema)),
  cleanupPlans: Schema.optionalKey(Schema.Array(DebugPlan)),
  owner: AuthSessionId,
  identity: Schema.String,
  workspace: Schema.String,
});
type Stored = typeof Stored.Type;
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Stored));
const encode = Schema.encodeEffect(Schema.fromJsonString(Stored));
const stale = new RuntimeDebugError({
  message: "Debug session, source or target changed. Refresh and review a new plan.",
});
const blocked = new RuntimeDebugError({ message: "Debugging is disabled or access has expired." });
const unavailable = new RuntimeDebugError({
  message: "Check repository, relative file path, permissions and connection.",
});
const imagesUnsupported = new RuntimeDebugError({
  message:
    "The selected model channel does not accept images for debugging. Remove the images or choose another model; your draft is unchanged.",
});
const permanentFixScope = new RuntimeDebugError({
  message:
    "Permanent fixes are limited to one file. Use temporary logging across files or apply one permanent fix at a time.",
});
const threadImagesUnavailable = new RuntimeDebugError({
  message:
    "Only images attached to this thread in this environment can be analyzed. Check the attachments and try again.",
});
const isDebugError = Schema.is(RuntimeDebugError);
const mapError = (cause: unknown) => (isDebugError(cause) ? cause : unavailable);
const disk = <A>(op: () => Promise<A>) => Effect.tryPromise({ try: op, catch: () => unavailable });
const fingerprint = (data: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(data)).digest("hex");
const pending = (s: Stored) =>
  s.cleanup === "pending" || s.cleanup === "manual" || s.cleanup === "unknown";

function safeRelativePath(path: string) {
  if (!path || path.length > 512 || sanitize(path) !== path || /[\\:\0\r\n]/.test(path))
    return false;
  return path
    .split("/")
    .every((part) => !!part && part !== "." && part !== ".." && !/^\.git[. ]*$/i.test(part));
}

function combinedHash(
  s: { readonly root: string; readonly identity: string },
  primary: string,
  entries: ReadonlyArray<{ readonly path: string; readonly hash: string }>,
  version: string,
) {
  if (entries.length === 1 && entries[0]?.path === primary) return entries[0]!.hash;
  return fingerprint([
    s.root,
    primary,
    s.identity,
    version,
    entries.map((entry) => ({ path: entry.path, hash: entry.hash })),
  ]);
}

function probeFieldsFromAfter(plan: DebugPlan, edit: DebugPlan["edits"][number]) {
  if (edit.fields?.length) return [...edit.fields];
  const fields: string[] = [];
  for (const match of edit.after.matchAll(/([a-zA-Z_][a-zA-Z0-9_]*): \(Number\.isSafeInteger/g)) {
    const field = match[1]!;
    if (!fields.includes(field)) fields.push(field);
  }
  if (fields.length) return fields;
  if (plan.fields?.length && plan.edits.length === 1) return [...plan.fields];
  return [];
}

function probeActionFromEdit(edit: DebugPlan["edits"][number]): ProbeAction {
  if (edit.action && KNOWN_ACTIONS.has(edit.action)) return edit.action;
  const match = /action:\s*"(write|ignore|observe)"/.exec(edit.after);
  return (match?.[1] as ProbeAction | undefined) ?? "write";
}

function mentionsDeadlineExtension(instructions: string) {
  if (/(?:不延长|不要延长|别延长|do not extend|don't extend|no extension)/i.test(instructions))
    return false;
  return /(?:延长|时限|截止|时间上限|extend\b|longer\s+deadline|more\s+time)/i.test(instructions);
}

function mentionsExtraRound(instructions: string) {
  return /(?:增加一轮|再来一轮|多一轮|再加一轮|another\s+round|add\s+(?:a|one|another)\s+round|extra\s+round|one\s+more\s+round)/i.test(
    instructions,
  );
}

type PlannedWrite = {
  readonly path: string;
  readonly before: DiskVersion;
  readonly afterText: string;
};

async function rollbackWrites(
  root: string,
  identity: string,
  writes: ReadonlyArray<PlannedWrite>,
): Promise<"applied" | "uncertain"> {
  let ok = true;
  for (const write of [...writes].reverse()) {
    try {
      const path = await checkedPath(root, write.path);
      const current = await readDisk(path);
      if (current.text === null || current.text === write.before.text) continue;
      if (current.text !== write.afterText) {
        ok = false;
        continue;
      }
      const result = await publishEdit(
        root,
        identity,
        write.path,
        current,
        write.before.text,
        write.before.mode,
      );
      if (result !== "applied") ok = false;
    } catch {
      ok = false;
    }
  }
  return ok ? "applied" : "uncertain";
}

async function publishAllWrites(
  root: string,
  identity: string,
  writes: ReadonlyArray<PlannedWrite>,
): Promise<"applied" | "failed" | "uncertain"> {
  const attempted: PlannedWrite[] = [];
  for (const write of writes) {
    attempted.push(write);
    let result: "applied" | "failed" | "uncertain" = "failed";
    try {
      result = await publishEdit(
        root,
        identity,
        write.path,
        write.before,
        write.afterText,
        write.before.mode,
      );
    } catch {
      result = "failed";
    }
    if (result !== "applied") {
      const rollback = await rollbackWrites(root, identity, attempted);
      return rollback === "applied" ? "failed" : "uncertain";
    }
  }
  return "applied";
}

export class RuntimeDebug extends Context.Service<
  RuntimeDebug,
  {
    readonly subscribe: (
      id: ThreadId,
    ) => Stream.Stream<RuntimeDebugSession | null, RuntimeDebugError>;
    readonly get: (
      threadId: ThreadId,
    ) => Effect.Effect<RuntimeDebugSession | null, RuntimeDebugError>;
    readonly awaitCurrent: (threadId: ThreadId) => Effect.Effect<void>;
    readonly act: (
      session: AuthSessionId,
      input: RuntimeDebugAction,
    ) => Effect.Effect<void, RuntimeDebugError>;
  }
>()("t3/debugging/RuntimeDebug") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const projection = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const providers = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const generators = yield* TextGenerators.TextGenerators;
  const sessions = yield* SessionStore.SessionStore;
  const workspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const internal = yield* makeIsServerInternalPath;
  const paths = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const config = yield* ServerConfig.ServerConfig;
  const vcs = yield* VcsProcess.VcsProcess;
  const processes = yield* ProcessRunner.ProcessRunner;
  const replay = yield* makeBrowserReplay;
  const sql = yield* SqlClient.SqlClient;
  const scope = yield* Effect.scope;
  const updates = yield* PubSub.sliding<ThreadId | null>(128);
  const gate = yield* Semaphore.make(1);
  const workers = new Map<ThreadId, Fiber.Fiber<void>>();
  const timers = new Map<ThreadId, Fiber.Fiber<void>>();
  const exclusive = gate.withPermits(1);

  const withWriteLocks = <A, E, R>(
    root: string,
    relativePaths: ReadonlyArray<string>,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> => {
    const unique = [...new Set(relativePaths)].sort();
    let wrapped: Effect.Effect<A, E, R> = effect;
    for (let index = unique.length - 1; index >= 0; index--) {
      wrapped = files.withWriteLock(paths.join(root, unique[index]!), wrapped);
    }
    return wrapped;
  };

  const modelChannelAcceptsImages = Effect.fn("RuntimeDebug.modelChannelAcceptsImages")(function* (
    model: RuntimeDebugSession["model"],
  ) {
    const current = yield* settings.getSettings;
    if (textGeneratorForSelection(current, model.instanceId) !== undefined) return false;
    const instance = yield* providers.getInstance(model.instanceId);
    return providerTextGenerationAcceptsImages(
      instance?.driverKind ?? ProviderDriverKind.make(String(model.instanceId)),
    );
  });

  const validateAttachmentLimits = (attachments: ReadonlyArray<ChatAttachment>) => {
    const error = getProviderAttachmentLimitError(attachments);
    return error === undefined
      ? Effect.void
      : Effect.fail(new RuntimeDebugError({ message: error }));
  };

  const cleanupCopiedThreadImages = (copiedPaths: ReadonlyArray<string>) =>
    Effect.forEach(copiedPaths, (path) => fs.remove(path, { force: true }).pipe(Effect.ignore), {
      discard: true,
    });

  const verifyThreadImages = Effect.fn("RuntimeDebug.verifyThreadImages")(function* (
    threadId: ThreadId,
    attachments: ReadonlyArray<ChatAttachment>,
  ) {
    if (attachments.length === 0) return [];
    const segment = toSafeThreadAttachmentSegment(threadId);
    const root = yield* fs.realPath(config.attachmentsDir).pipe(Effect.orElseSucceed(() => null));
    if (segment === null || root === null) return yield* threadImagesUnavailable;
    for (const attachment of attachments) {
      if (
        attachment.type !== "image" ||
        !isProviderSendTurnSupportedImageMimeType(attachment.mimeType) ||
        parseThreadSegmentFromAttachmentId(attachment.id) !== segment
      )
        return yield* threadImagesUnavailable;
      const path = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
      if (path === null) return yield* threadImagesUnavailable;
      const entry = yield* fs.lstat(path).pipe(Effect.orElseSucceed(() => null));
      if (entry === null || entry.type !== "File" || Number(entry.size) !== attachment.sizeBytes)
        return yield* threadImagesUnavailable;
      const real = yield* fs.realPath(path).pipe(Effect.orElseSucceed(() => null));
      if (real === null || paths.dirname(real) !== root) return yield* threadImagesUnavailable;
    }
    return attachments.filter(
      (attachment): attachment is ChatImageAttachment => attachment.type === "image",
    );
  });

  const normalizeThreadImages = Effect.fn("RuntimeDebug.normalizeThreadImages")(function* (
    threadId: ThreadId,
    attachments: ReadonlyArray<ChatImageAttachment>,
  ) {
    if (attachments.length === 0) return { attachments: [], copiedPaths: [] };
    if (new Set(attachments.map((attachment) => attachment.id)).size !== attachments.length)
      return yield* threadImagesUnavailable;
    yield* validateAttachmentLimits(attachments);
    const root = yield* fs.realPath(config.attachmentsDir).pipe(Effect.orElseSucceed(() => null));
    if (root === null) return yield* threadImagesUnavailable;
    const copiedPaths: string[] = [];
    return yield* Effect.gen(function* () {
      const normalized: ChatImageAttachment[] = [];
      for (const attachment of attachments) {
        if (
          attachment.type !== "image" ||
          !isProviderSendTurnSupportedImageMimeType(attachment.mimeType)
        )
          return yield* threadImagesUnavailable;
        if (
          parseThreadSegmentFromAttachmentId(attachment.id) === PENDING_ATTACHMENT_THREAD_SEGMENT
        ) {
          const claim = planAttachmentClaim({
            attachmentsDir: config.attachmentsDir,
            threadId,
            attachmentId: attachment.id,
          });
          if (!claim.ok)
            return yield* new RuntimeDebugError({
              message: `Attachment '${attachment.name}' cannot be used for debugging: ${claim.reason}.`,
            });
          const currentParent = yield* fs
            .realPath(paths.dirname(claim.currentPath))
            .pipe(Effect.orElseSucceed(() => null));
          if (currentParent === null || currentParent !== root)
            return yield* threadImagesUnavailable;
          const info = yield* fs.lstat(claim.currentPath).pipe(Effect.orElseSucceed(() => null));
          if (info === null || info.type !== "File" || Number(info.size) !== attachment.sizeBytes)
            return yield* threadImagesUnavailable;
          const claimedAttachment: ChatImageAttachment = {
            ...attachment,
            id: ChatAttachmentId.make(claim.finalId),
            mimeType: attachment.mimeType.toLowerCase(),
          };
          const expectedPath = resolveAttachmentPath({
            attachmentsDir: config.attachmentsDir,
            attachment: claimedAttachment,
          });
          if (expectedPath === null || expectedPath !== claim.finalPath)
            return yield* threadImagesUnavailable;
          const finalParent = yield* fs
            .realPath(paths.dirname(claim.finalPath))
            .pipe(Effect.orElseSucceed(() => null));
          if (finalParent === null || finalParent !== root) return yield* threadImagesUnavailable;
          const existingFinal = yield* fs
            .lstat(claim.finalPath)
            .pipe(Effect.orElseSucceed(() => null));
          if (existingFinal !== null) return yield* threadImagesUnavailable;
          const copied = yield* fs.copyFile(claim.currentPath, claim.finalPath).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
          if (!copied) {
            yield* fs.remove(claim.finalPath, { force: true }).pipe(Effect.ignore);
            return yield* threadImagesUnavailable;
          }
          copiedPaths.push(claim.finalPath);
          normalized.push(claimedAttachment);
        } else {
          normalized.push({ ...attachment, mimeType: attachment.mimeType.toLowerCase() });
        }
      }
      return {
        attachments: yield* verifyThreadImages(threadId, normalized),
        copiedPaths,
      };
    }).pipe(Effect.onError(() => cleanupCopiedThreadImages(copiedPaths)));
  });

  const load = Effect.fn("RuntimeDebug.load")(function* (id: ThreadId) {
    const [row] = yield* sql<{
      data: string;
    }>`SELECT data FROM runtime_debug WHERE thread_id=${id}`;
    return row ? yield* decode(row.data) : null;
  });
  const save = Effect.fn("RuntimeDebug.save")(function* (state: Stored) {
    const next = { ...state, revision: state.revision + 1 };
    yield* sql`INSERT INTO runtime_debug(thread_id, active, data) VALUES(${state.threadId},${state.phase === "ended" ? 0 : 1},${yield* encode(next)})
   ON CONFLICT(thread_id) DO UPDATE SET active=excluded.active,data=excluded.data`;
    yield* PubSub.publish(updates, state.threadId);
    return next;
  });
  const targetStatus = Effect.fn("RuntimeDebug.targetStatus")(function* (s: Stored) {
    const thread = yield* projection.findThread(s.threadId);
    if (!thread || thread.deletedAt) return "deleted";
    if (thread.projectId !== s.projectId || (thread.workspace?.id ?? "") !== s.workspace)
      return "moved";
    if (!thread.workspace) {
      const root =
        thread.worktreePath ??
        thread.projectWorkspaceRoot ??
        Option.getOrUndefined(yield* projects.getShell(thread.projectId))?.workspaceRoot;
      if (root !== s.root) return "moved";
    }
    return "current";
  });
  const get = Effect.fn("RuntimeDebug.get")(function* (id: ThreadId) {
    const state = yield* load(id);
    if (!state) return null;
    const status = yield* targetStatus(state);
    const recoveryOnly = status !== "current";
    if (recoveryOnly && !pending(state) && (status === "deleted" || state.phase === "ended"))
      return null;
    const {
      owner: _owner,
      identity: _identity,
      workspace: _workspace,
      attachments: _attachments,
      cleanupPlans: _cleanupPlans,
      ...view
    } = state;
    const hideExpansion = state.cleanup === "manual" || state.cleanup === "unknown";
    return !recoveryOnly && (yield* settings.getSettings).runtimeDebugEnabled
      ? hideExpansion
        ? { ...view, expansion: null }
        : view
      : {
          ...view,
          rounds: [],
          problem: "",
          target: "",
          files: [],
          fix: null,
          expansion: null,
          plan: !recoveryOnly && pending(state) ? view.plan : null,
        };
  }, Effect.mapError(mapError));

  const subscribe = (id: ThreadId) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(updates);
        return Stream.make(null).pipe(
          Stream.concat(Stream.fromSubscription(subscription)),
          Stream.filter((changed) => changed === null || changed === id),
          Stream.mapEffect(() => get(id)),
          Stream.changes,
        );
      }),
    );
  const resolve = Effect.fn("RuntimeDebug.resolve")(function* (
    threadId: ThreadId,
    repository: string,
  ) {
    const thread = yield* projection.getThread(threadId);
    if (
      thread.deletedAt ||
      thread.lineage.readOnlyWorkspace ||
      thread.lineage.sharedReadOnly ||
      thread.lineage.sideChat ||
      (thread.linkOrigin && linkOriginIsFenced(thread.linkOrigin)) ||
      isRuntimeModeAbove(thread.runtimeMode, settings.managedPolicy?.limits?.maxRuntimeMode)
    )
      return yield* blocked;
    const bindings = thread.workspace?.bindings;
    const binding = bindings?.find((b) =>
      repository ? b.alias === repository : bindings.length === 1,
    );
    if (bindings && (!binding || binding.accessIntent !== "write"))
      return yield* new RuntimeDebugError({
        message: "Choose a writable workspace repository alias.",
      });
    const root =
      binding?.executionPath ??
      thread.worktreePath ??
      thread.projectWorkspaceRoot ??
      Option.getOrUndefined(yield* projects.getShell(thread.projectId))?.workspaceRoot;
    if (!root || (!bindings && repository)) return yield* unavailable;
    yield* workspaces.assertContains(root);
    const identity = yield* disk(() => checkoutIdentity(root));
    return { root, projectId: thread.projectId, identity, workspace: thread.workspace?.id ?? "" };
  });
  const check = Effect.fn("RuntimeDebug.check")(function* (s: Stored, owner: AuthSessionId) {
    if (!(yield* sessions.isSessionActive(owner))) return yield* blocked;
    if (!(yield* settings.getSettings).runtimeDebugEnabled) return yield* blocked;
    const t = yield* resolve(s.threadId, s.repository);
    if (
      s.root !== t.root ||
      s.projectId !== t.projectId ||
      s.identity !== t.identity ||
      s.workspace !== t.workspace
    )
      return yield* stale;
  });
  const version = Effect.fn("RuntimeDebug.version")(
    function* (s: Stored) {
      const git = Effect.fn("RuntimeDebug.git")(function* (args: string[]) {
        const r = yield* vcs.run({
          operation: "RuntimeDebug.git",
          command: "git",
          cwd: s.root,
          args: ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
          maxOutputBytes: 4096,
          timeoutMs: 4000,
        });
        return sanitize(r.stdout.trim(), 1000) + (r.stdoutTruncated ? " …" : "");
      });
      return (
        (yield* git(["rev-parse", "HEAD"])) +
        "\n" +
        (yield* git(["status", "--short", "--branch", "--untracked-files=normal"]))
      );
    },
    Effect.orElseSucceed(() => "Version unavailable"),
  );
  const readSourcePath = Effect.fn("RuntimeDebug.readSourcePath")(function* (
    s: Stored,
    file: string,
  ) {
    if (!file || !SOURCE_FILE.test(file) || !safeRelativePath(file)) return yield* unavailable;
    const path = yield* disk(() => checkedPath(s.root, file));
    if (yield* internal(path)) return yield* blocked;
    const current = yield* disk(() => readDisk(path));
    if (current.text === null) return yield* unavailable;
    return { file, path, current, text: current.text };
  });
  const snapshotFiles = Effect.fn("RuntimeDebug.snapshotFiles")(function* (
    s: Stored,
    relativePaths: ReadonlyArray<string>,
    primary = s.file,
  ) {
    const unique = [...new Set(relativePaths)];
    if (unique.length === 0) return yield* unavailable;
    const gitVersion = yield* version(s);
    const entries: Array<{
      path: string;
      hash: string;
      current: DiskVersion;
      text: string;
    }> = [];
    for (const file of unique) {
      const source = yield* readSourcePath(s, file);
      const hash = fingerprint([s.root, file, s.identity, source.current, gitVersion]);
      entries.push({ path: file, hash, current: source.current, text: source.text });
    }
    const hash = combinedHash(s, primary, entries, gitVersion);
    return {
      hash,
      version: gitVersion,
      files: entries,
    };
  });
  const snapshotPlan = Effect.fn("RuntimeDebug.snapshotPlan")(function* (
    s: Stored,
    plan: DebugPlan,
  ) {
    return yield* snapshotFiles(s, planFilePaths(plan), plan.file);
  });
  const matchesPlan = (
    plan: DebugPlan,
    snap: {
      readonly hash: string;
      readonly files: ReadonlyArray<{ readonly path: string; readonly hash: string }>;
    },
  ) => {
    if (plan.fingerprint !== snap.hash) return false;
    if (!plan.files) return true;
    if (plan.files.length !== snap.files.length) return false;
    return plan.files.every(
      (entry, index) =>
        snap.files[index]?.path === entry.path && snap.files[index]?.hash === entry.hash,
    );
  };
  const matchesHash = (
    left: {
      readonly hash: string;
      readonly files: ReadonlyArray<{ readonly path: string; readonly hash: string }>;
    },
    right: {
      readonly hash: string;
      readonly files: ReadonlyArray<{ readonly path: string; readonly hash: string }>;
    },
  ) =>
    left.hash === right.hash &&
    left.files.length === right.files.length &&
    left.files.every(
      (entry, index) =>
        right.files[index]?.path === entry.path && right.files[index]?.hash === entry.hash,
    );

  const cleanup = Effect.fn("RuntimeDebug.cleanup")(function* (s: Stored, owner: AuthSessionId) {
    // Only approved plans whose probes may already exist on disk are cleaned. An unconfirmed
    // expansion has not been written, so its new files must not be touched.
    const probePlans = [s.plan, ...(s.cleanupPlans ?? [])].filter(
      (plan): plan is DebugPlan => plan?.kind === "probe",
    );
    if (!pending(s) || probePlans.length === 0)
      return { ...s, plan: null, expansion: null, cleanupPlans: [] };
    return yield* Effect.gen(function* () {
      // A deleted or moved thread no longer names the checkout that received these probes.
      if (!(yield* sessions.isSessionActive(owner))) return yield* blocked;
      yield* workspaces.assertContains(s.root);
      if (probePlans.some((plan) => plan.file !== s.file)) return yield* stale;
      for (const plan of probePlans) {
        for (const edit of plan.edits) {
          const file = edit.file ?? plan.file;
          if (!safeRelativePath(file)) return yield* stale;
        }
      }
      if ((yield* disk(() => checkoutIdentity(s.root))) !== s.identity) return yield* stale;
      const filesToClean = new Set<string>();
      for (const plan of probePlans) {
        for (const edit of plan.edits) filesToClean.add(edit.file ?? plan.file);
      }
      if (filesToClean.size === 0) {
        return {
          ...s,
          cleanup: "clean" as const,
          details: "",
          plan: null,
          expansion: null,
          cleanupPlans: [],
        };
      }
      const multi = filesToClean.size > 1;
      const conflicts: string[] = [];
      const failures: string[] = [];
      let manual = false;
      let unknown = false;
      for (const file of [...filesToClean].sort()) {
        const outcome = yield* files
          .withWriteLock(
            paths.join(s.root, file),
            Effect.gen(function* () {
              const source = yield* readSourcePath(s, file);
              const removed = removeProbesFromPlans(source.text, probePlans, file, true);
              if (removed.text !== source.text) {
                const result = yield* disk(() =>
                  publishEdit(
                    s.root,
                    s.identity,
                    file,
                    source.current,
                    removed.text,
                    source.current.mode,
                  ),
                );
                if (result !== "applied")
                  return { kind: "failed" as const, conflicts: removed.conflicts };
              }
              return { kind: "ok" as const, conflicts: removed.conflicts };
            }),
          )
          .pipe(
            Effect.orElseSucceed(() => ({
              kind: "failed" as const,
              conflicts: [] as string[],
            })),
          );
        if (outcome.kind === "failed") {
          unknown = true;
          failures.push(multi ? `${file}: cleanup unverified` : "cleanup unverified");
          for (const conflict of outcome.conflicts)
            conflicts.push(multi ? `${file}: ${conflict}` : conflict);
        } else if (outcome.conflicts.length) {
          manual = true;
          for (const conflict of outcome.conflicts)
            conflicts.push(multi ? `${file}: ${conflict}` : conflict);
        }
      }
      const details = [...conflicts, ...failures].join("\n");
      if (unknown) return { ...s, cleanup: "unknown" as const, details };
      if (manual) return { ...s, cleanup: "manual" as const, details };
      return {
        ...s,
        cleanup: "clean" as const,
        details: "",
        plan: null,
        expansion: null,
        cleanupPlans: [],
      };
    }).pipe(
      Effect.orElseSucceed(() => ({
        ...s,
        cleanup: "unknown" as const,
        details: "Check access and the original checkout, then retry cleanup.",
      })),
    );
  });

  const clearTimer = Effect.fn("RuntimeDebug.clearTimer")(function* (id: ThreadId) {
    const timer = timers.get(id);
    if (timer) yield* Fiber.interrupt(timer);
    timers.delete(id);
  });
  const stop = Effect.fn("RuntimeDebug.stop")(function* (
    s: Stored,
    end: boolean,
    notice: string,
    owner = s.owner,
  ) {
    const worker = workers.get(s.threadId);
    if (worker) yield* Fiber.interrupt(worker);
    workers.delete(s.threadId);
    yield* clearTimer(s.threadId);
    const cleaned = yield* cleanup(s, owner);
    const ended = end || (yield* targetStatus(s)) !== "current";
    yield* save({ ...cleaned, phase: ended ? "ended" : "ready", notice });
  });
  const stopAll = Effect.fn("RuntimeDebug.stopAll")(function* () {
    const rows = yield* sql<{ data: string }>`SELECT data FROM runtime_debug WHERE active=1`;
    for (const row of rows)
      yield* stop(
        yield* decode(row.data),
        true,
        "Stopped. Check cleanup before starting another run.",
      );
  }, exclusive);
  const changes = yield* settings.subscribeChanges;
  yield* stopAll().pipe(
    Effect.catch(() => Effect.logWarning("Runtime debugging recovery unavailable.")),
  );
  let enabled = (yield* settings.getSettings.pipe(Effect.option)).pipe(
    Option.map((s) => s.runtimeDebugEnabled),
    Option.getOrElse(() => false),
  );
  yield* changes.pipe(
    Stream.runForEach((v) => {
      if (enabled === v.runtimeDebugEnabled) return Effect.void;
      enabled = v.runtimeDebugEnabled;
      return enabled
        ? PubSub.publish(updates, null).pipe(Effect.asVoid)
        : stopAll().pipe(
            Effect.catch(() => Effect.logWarning("Check runtime debugging cleanup.")),
            Effect.andThen(PubSub.publish(updates, null)),
            Effect.asVoid,
          );
    }),
    Effect.forkScoped,
  );

  const armTimer = Effect.fn("RuntimeDebug.armTimer")(function* (s: Stored) {
    const plan = s.plan;
    if (!plan) return;
    const timer = yield* Effect.sleep(
      Math.max(0, plan.deadline - (yield* Clock.currentTimeMillis)),
    ).pipe(
      Effect.andThen(
        exclusive(
          Effect.gen(function* () {
            const live = yield* load(s.threadId);
            if (live?.plan?.id !== plan.id || live.phase === "ended") return;
            timers.delete(s.threadId);
            yield* stop(live, false, "Plan expired. Review a new plan to collect again.");
          }),
        ),
      ),
      Effect.catch(() => Effect.logWarning("Check expired runtime debugging plan.")),
      Effect.forkIn(scope),
    );
    timers.set(s.threadId, timer);
  });

  const analyze = Effect.fn("RuntimeDebug.analyze")(
    function* (
      s: Stored,
      intent: "review" | "probe" | "fix",
      instructions: string,
      command: string,
      browser = false,
    ) {
      const current = yield* settings.getSettings;
      if (
        !resolveProjectProviderInstanceEnabled(current, s.projectId, s.model.instanceId) &&
        !current.textGenerators[s.model.instanceId]?.enabled
      )
        return yield* blocked;
      const instance = yield* providers.getInstance(s.model.instanceId);
      const runner =
        (yield* generators.runner(s.model.instanceId)) ?? instance?.textGeneration.runStructured;
      if (!runner)
        return yield* new RuntimeDebugError({
          message: "This model cannot run structured analysis. You can still add manual evidence.",
        });
      const attachments = s.attachments ?? [];
      if (
        attachments.length > 0 &&
        (textGeneratorForSelection(current, s.model.instanceId) !== undefined ||
          !providerTextGenerationAcceptsImages(
            instance?.driverKind ?? ProviderDriverKind.make(String(s.model.instanceId)),
          ))
      )
        return yield* imagesUnsupported;
      const selectedFiles = s.files?.length ? s.files : s.file ? [s.file] : [];
      if (intent === "fix" && selectedFiles.length > 1) return yield* permanentFixScope;
      const snap = selectedFiles.length
        ? yield* snapshotFiles(s, selectedFiles, s.file || selectedFiles[0])
        : null;
      const cwd = yield* fs.makeTempDirectoryScoped();
      yield* check(s, s.owner);
      if (attachments.length > 0) yield* verifyThreadImages(s.threadId, attachments);
      const sources: PlanSourceFile[] =
        snap?.files.map((entry) => ({ path: entry.path, text: entry.text })) ?? [];
      const answer = yield* runner({
        operation: "generateReviewGuide",
        modelSelection: s.model,
        cwd,
        responseTimeout: "2 minutes",
        outputSchema: Answer,
        prompt: debugPrompt(s, sources.length ? sources : s.file, intent, instructions),
        ...(attachments.length > 0 ? { attachments } : {}),
      });
      if (
        snap &&
        !matchesHash(snap, yield* snapshotFiles(s, selectedFiles, s.file || selectedFiles[0]))
      )
        return yield* stale;
      const last = s.rounds.at(-1)!;
      const fixedAt = s.fix?.appliedAt;
      const before = s.rounds.findLast(
        (r) => fixedAt != null && r.at <= fixedAt && r.source === last.source && !!r.command,
      );
      const review = assessment(
        answer,
        fixedAt != null &&
          last.at > fixedAt &&
          last.source !== "report" &&
          (!before || before.command === last.command) &&
          !/truncated|timed out|aborted|unavailable|module_not_found|not found|cannot find module/i.test(
            last.evidence,
          ) &&
          (last.source !== "terminal" ||
            last.evidence.split("\n").slice(1).join("").trim().length > 0),
      );
      const rounds = last.assessment
        ? [...s.rounds, { ...last, id: NodeCrypto.randomUUID(), assessment: review }]
        : [...s.rounds.slice(0, -1), { ...last, assessment: review }];
      const plan =
        intent !== "review" &&
        snap &&
        (intent !== "fix" || review.causes.some((c) => c.status === "confirmed"))
          ? buildMultiPlan(answer, sources, {
              id: NodeCrypto.randomUUID(),
              kind: intent,
              browser,
              file: s.file || snap.files[0]!.path,
              ...(snap.files.length > 1
                ? { files: snap.files.map(({ path, hash }) => ({ path, hash })) }
                : {}),
              ...(intent === "probe" ? { runs: 1 } : {}),
              appliedAt: null,
              fingerprint: snap.hash,
              command,
              deadline: (yield* Clock.currentTimeMillis) + 600000,
            })
          : null;
      return {
        ...s,
        rounds,
        plan,
        expansion: null,
        phase: plan ? ("proposed" as const) : ("ready" as const),
        notice:
          !plan && intent !== "review"
            ? "No safe changes proposed. Check the evidence, file and requested scope."
            : "",
      };
    },
    Effect.scoped,
    Effect.timeout("3 minutes"),
  );

  const analyzeExpansion = Effect.fn("RuntimeDebug.analyzeExpansion")(
    function* (
      s: Stored,
      basePlan: DebugPlan,
      basePhase: "proposed" | "approved" | "armed",
      request: ExpandRequest,
    ) {
      const current = yield* settings.getSettings;
      if (
        !resolveProjectProviderInstanceEnabled(current, s.projectId, s.model.instanceId) &&
        !current.textGenerators[s.model.instanceId]?.enabled
      )
        return yield* blocked;
      const instance = yield* providers.getInstance(s.model.instanceId);
      const runner =
        (yield* generators.runner(s.model.instanceId)) ?? instance?.textGeneration.runStructured;
      if (!runner)
        return yield* new RuntimeDebugError({
          message: "This model cannot run structured analysis. You can still add manual evidence.",
        });
      yield* check(s, s.owner);
      const baseFiles = planFilePaths(basePlan);
      const selected = [...baseFiles];
      const requested = request.files?.length ? request.files : [];
      for (const file of requested) if (!selected.includes(file)) selected.push(file);
      if (selected.length > MAX_PLAN_FILES || !selected.includes(basePlan.file))
        return yield* stale;
      const primary = basePlan.file;
      const diskSnap = yield* snapshotFiles(s, selected, primary);
      const presentBase: Array<{
        path: string;
        hash: string;
        current: DiskVersion;
        text: string;
      }> = [];
      for (const path of baseFiles) {
        const entry = diskSnap.files.find((file) => file.path === path);
        if (!entry) return yield* stale;
        presentBase.push(entry);
      }
      const baseHash = combinedHash(s, basePlan.file, presentBase, diskSnap.version);
      if (!matchesPlan(basePlan, { hash: baseHash, files: presentBase })) return yield* stale;
      const sourceFiles: PlanSourceFile[] = [];
      for (const path of selected) {
        const entry = diskSnap.files.find((file) => file.path === path)!;
        let text = entry.text;
        if (basePhase === "armed" && baseFiles.includes(path)) {
          const stripped = removeProbesFromFile(entry.text, basePlan, path, false);
          if (stripped.conflicts.length) return yield* stale;
          text = stripped.text;
        }
        sourceFiles.push({ path, text });
      }
      const cwd = yield* fs.makeTempDirectoryScoped();
      const answer = yield* runner({
        operation: "generateReviewGuide",
        modelSelection: s.model,
        cwd,
        responseTimeout: "2 minutes",
        outputSchema: Answer,
        prompt: debugPrompt(s, sourceFiles, "probe", request.instructions, basePlan),
      });
      yield* check(s, s.owner);
      const after = yield* snapshotFiles(s, selected, primary);
      if (!matchesHash(diskSnap, after)) return yield* stale;

      const browser = request.browser ?? basePlan.browser;
      const command = request.command;
      const now = yield* Clock.currentTimeMillis;
      const extend = request.extendDeadline ?? mentionsDeadlineExtension(request.instructions);
      const deadline = extend ? Math.max(basePlan.deadline, now + 600000) : basePlan.deadline;
      if (deadline <= now) return yield* stale;
      const baseRuns = basePlan.runs ?? 1;
      const extraRounds =
        request.additionalRounds ?? (mentionsExtraRound(request.instructions) ? 1 : 0);
      if (
        !Number.isInteger(extraRounds) ||
        extraRounds < 0 ||
        extraRounds > 3 ||
        baseRuns + extraRounds > MAX_RUNS
      )
        return yield* new RuntimeDebugError({ message: "Requested rounds are outside the limit." });
      const runs = baseRuns + extraRounds;
      const multi = selected.length > 1 || Boolean(basePlan.files);
      const scope: Omit<DebugPlan, "edits"> = {
        id: basePlan.id,
        kind: "probe",
        browser,
        file: basePlan.file,
        ...(multi
          ? {
              files: selected.map((path) => ({
                path,
                hash: diskSnap.files.find((entry) => entry.path === path)!.hash,
              })),
            }
          : {}),
        appliedAt: basePlan.appliedAt,
        fingerprint: diskSnap.hash,
        command,
        deadline,
        runs,
      };
      const built = answer.edits.length > 0 ? buildMultiPlan(answer, sourceFiles, scope) : null;
      if (answer.edits.length > 0 && !built) {
        return {
          ...s,
          phase: basePhase,
          expansion: null,
          notice: "No safe scope change proposed. Check the evidence, files and requested scope.",
        };
      }
      const linesByFile = new Map(sourceFiles.map((file) => [file.path, file.text.split(/\r?\n/)]));
      for (const edit of basePlan.edits) {
        const file = edit.file ?? basePlan.file;
        if (linesByFile.get(file)?.[edit.line - 1] !== edit.before) return yield* stale;
      }
      const builtEdits = built?.edits ?? [];
      const builtByKey = new Map(
        builtEdits.map((edit, index) => [
          `${edit.file ?? basePlan.file}\0${edit.line}`,
          { edit, index },
        ]),
      );
      const usedBuilt = new Set<number>();
      const mergedEdits: DebugPlan["edits"][number][] = [];
      const fieldSet = new Set<string>(basePlan.fields ?? []);
      for (const baseEdit of basePlan.edits) {
        const baseFile = baseEdit.file ?? basePlan.file;
        const baseFields = probeFieldsFromAfter(basePlan, baseEdit);
        baseFields.forEach((field) => fieldSet.add(field));
        const replacement = builtByKey.get(`${baseFile}\0${baseEdit.line}`);
        if (replacement) {
          const candidateFields = replacement.edit.fields ?? [];
          if (
            replacement.edit.before !== baseEdit.before ||
            baseFields.some((field) => !candidateFields.includes(field))
          )
            return {
              ...s,
              phase: basePhase,
              expansion: null,
              notice:
                "No safe scope change proposed. Check the evidence, files and requested scope.",
            };
          mergedEdits.push(replacement.edit);
          usedBuilt.add(replacement.index);
          continue;
        }
        const action = probeActionFromEdit(baseEdit);
        const rebuilt = probeAfter(
          { ...scope, edits: [] },
          {
            file: baseFile,
            line: baseEdit.line,
            before: baseEdit.before,
            fields: baseFields,
            action,
          },
        );
        mergedEdits.push({
          ...baseEdit,
          file: baseFile,
          fields: baseFields,
          action,
          after: rebuilt,
        });
      }
      for (const field of built?.fields ?? []) fieldSet.add(field);
      for (const [index, edit] of builtEdits.entries()) {
        if (usedBuilt.has(index)) continue;
        mergedEdits.push(edit);
        for (const field of edit.fields ?? []) fieldSet.add(field);
      }
      if (fieldSet.size > MAX_PLAN_FIELDS || mergedEdits.length > MAX_PLAN_EDITS)
        return {
          ...s,
          phase: basePhase,
          expansion: null,
          notice: "No safe scope change proposed. Check the evidence, files and requested scope.",
        };
      const expansionPlan: DebugPlan = {
        ...scope,
        fields: [...fieldSet],
        edits: mergedEdits,
      };
      return {
        ...s,
        phase: basePhase,
        expansion: expansionPlan,
        notice: "",
      };
    },
    Effect.scoped,
    Effect.timeout("3 minutes"),
  );

  const run = Effect.fn("RuntimeDebug.run")(function* (
    s: Stored,
    command: string,
    browser = false,
  ) {
    const at = yield* Clock.currentTimeMillis;
    const current = yield* settings.getSettings;
    const versionAtStart = yield* version(s);
    yield* check(s, s.owner);
    if (s.plan) {
      const snap = yield* snapshotPlan(s, s.plan);
      if (!matchesPlan(s.plan, snap) || s.plan.deadline <= (yield* Clock.currentTimeMillis))
        return yield* stale;
    }
    if (browser) {
      const evidence = yield* replay(s, s.owner, command);
      const round: DebugRound = {
        id: NodeCrypto.randomUUID(),
        source: "preview",
        command,
        version: versionAtStart,
        at,
        evidence,
        assessment: null,
      };
      return { ...s, rounds: [...s.rounds, round], phase: "ready" as const, notice: "" };
    }
    const result = yield* processes.run({
      command: "/bin/sh",
      args: ["-c", command],
      cwd: s.root,
      env: {
        ...worktreeDependencyEnvironment(current, s.projectId),
        T3_DEBUG_RUN: s.plan?.id ?? "",
      },
      timeout: Math.min(600000, (s.plan?.deadline ?? at + 600000) - at),
      outputMode: "truncate",
      maxOutputBytes: 12000,
      timeoutBehavior: "timedOutResultWithOutput",
    });
    const evidence = sanitize(
      [
        result.timedOut
          ? "Timed out"
          : result.cancelled || result.signal
            ? "Aborted"
            : "Exit " + String(result.code),
        result.stdoutTruncated || result.stderrTruncated ? "[truncated]" : "",
        result.stderr,
        result.stdout,
      ].join("\n"),
    );
    const round: DebugRound = {
      id: NodeCrypto.randomUUID(),
      at,
      version: versionAtStart,
      command,
      evidence,
      source: "terminal",
      assessment: null,
    };
    return { ...s, rounds: [...s.rounds, round], phase: "ready" as const, notice: "" };
  });

  const launch = Effect.fn("RuntimeDebug.launch")(function* (
    s: Stored,
    task: Effect.Effect<
      Stored,
      Effect.Error<
        ReturnType<typeof analyze> | ReturnType<typeof analyzeExpansion> | ReturnType<typeof run>
      >
    >,
    options?: {
      readonly armTimer?: boolean;
      readonly preservePhaseOnFailure?: Stored["phase"];
    },
  ) {
    const work = Effect.gen(function* () {
      const expired = sessions
        .awaitInvalidation(s.owner)
        .pipe(Effect.andThen(Effect.fail(blocked)));
      const result = yield* task.pipe(Effect.raceFirst(expired), Effect.result);
      yield* exclusive(
        Effect.gen(function* () {
          const live = yield* load(s.threadId);
          if (!live || live.id !== s.id || live.revision !== s.revision) return;
          workers.delete(s.threadId);
          if (
            !(yield* settings.getSettings).runtimeDebugEnabled ||
            !(yield* sessions.isSessionActive(s.owner))
          )
            return yield* stop(s, true, "Access ended.");
          if (result._tag === "Failure") {
            if (options?.preservePhaseOnFailure) {
              return yield* save({
                ...live,
                phase: options.preservePhaseOnFailure,
                expansion: null,
                notice: isDebugError(result.failure)
                  ? result.failure.message
                  : "Operation failed. Check access, dependencies and model support or reproduce manually.",
              });
            }
            return yield* stop(
              s,
              false,
              isDebugError(result.failure)
                ? result.failure.message
                : "Operation failed. Check access, dependencies and model support or reproduce manually.",
            );
          }
          if (s.phase === "running") {
            const now = yield* Clock.currentTimeMillis;
            const plan = result.success.plan ?? s.plan;
            if (plan && now >= plan.deadline)
              return yield* stop(s, false, "Plan expired. Verification aborted.");
            if (plan?.kind === "probe" && (plan.runs ?? 1) > 1) {
              const remaining = (plan.runs ?? 1) - 1;
              yield* save({
                ...result.success,
                plan: { ...plan, runs: remaining },
                phase: "armed",
                expansion: null,
                notice: `Finished one run. ${remaining} ${remaining === 1 ? "round" : "rounds"} remaining.`,
              });
              return;
            }
            yield* stop(result.success, false, "Finished one run. Analyze the observed result.");
          } else {
            const next = yield* save(result.success);
            if (next.plan && options?.armTimer !== false) yield* armTimer(next);
          }
        }),
      );
    }).pipe(Effect.catch(() => Effect.logWarning("Check runtime debugging state.")));
    const worker = yield* work.pipe(Effect.interruptible, Effect.forkIn(scope));
    workers.set(s.threadId, worker);
  });
  const act = Effect.fn("RuntimeDebug.act")(
    function* (owner: AuthSessionId, input: RuntimeDebugAction) {
      const { threadId, request } = input;
      const s = yield* load(threadId);
      if (!(yield* sessions.isSessionActive(owner))) return yield* blocked;
      if (request.type === "start") {
        const current = yield* settings.getSettings;
        if (!current.runtimeDebugEnabled) return yield* blocked;
        if (s) {
          if (s.phase !== "ended" || pending(s)) return yield* stale;
          if (s.revision !== input.revision || s.id !== input.id) {
            // The new project sees no previous session once the original checkout is clean.
            if (input.id || input.revision !== 0 || (yield* targetStatus(s)) !== "moved")
              return yield* stale;
          }
        }
        if (
          !request.problem.trim() ||
          !request.target.trim() ||
          sanitize(request.file) !== request.file
        )
          return yield* unavailable;
        const requestedImages = request.attachments ?? [];
        if (requestedImages.length > 0 && !(yield* modelChannelAcceptsImages(request.model)))
          return yield* imagesUnsupported;
        const target = yield* resolve(threadId, request.repository);
        const prepared =
          requestedImages.length > 0
            ? yield* normalizeThreadImages(threadId, requestedImages)
            : { attachments: undefined, copiedPaths: [] as string[] };
        const state: Stored = {
          ...target,
          ...(prepared.attachments !== undefined ? { attachments: prepared.attachments } : {}),
          owner,
          threadId,
          id: NodeCrypto.randomUUID(),
          revision: s?.revision ?? 0,
          repository: request.repository,
          model: request.model,
          problem: sanitize(request.problem),
          file: request.file,
          files: request.file ? [request.file] : [],
          target: sanitize(request.target),
          plan: null,
          expansion: null,
          fix: null,
          cleanup: "none",
          details: "",
          notice: "",
          phase: "analyzing",
          rounds: [],
        };
        const next = yield* Effect.gen(function* () {
          const first: DebugRound = {
            id: NodeCrypto.randomUUID(),
            at: yield* Clock.currentTimeMillis,
            version: yield* version(state),
            command: "",
            source: "report",
            evidence: state.problem,
            assessment: null,
          };
          return yield* save({ ...state, rounds: [first] });
        }).pipe(Effect.onError(() => cleanupCopiedThreadImages(prepared.copiedPaths)));
        return yield* launch(next, analyze(next, "review", "", ""));
      }
      if (!s || s.id !== input.id || s.revision !== input.revision) return yield* stale;
      if (request.type === "cleanup" && pending(s) && s.phase !== "running")
        return yield* stop(s, s.phase === "ended", "", owner);
      if (s.phase === "ended") return yield* stale;
      if (request.type === "end" || request.type === "stop")
        return yield* stop(
          s,
          request.type === "end",
          s.phase === "running" ? "Verification aborted." : "Stopped.",
        );
      if (request.type === "reject" && (s.phase === "approved" || s.phase === "proposed"))
        return yield* stop(s, false, "Plan declined.");
      if (request.type === "rejectExpansion") {
        if (
          s.cleanup === "manual" ||
          s.cleanup === "unknown" ||
          !s.expansion ||
          s.expansion.id !== request.planId
        )
          return yield* stale;
        yield* save({
          ...s,
          expansion: null,
          notice: "Scope change declined. Original plan unchanged.",
        });
        return;
      }
      yield* check(s, owner);
      if (
        ["write", "run", "preview", "confirmExpansion"].includes(request.type) &&
        (yield* projection.getThread(threadId)).interactionMode === "plan"
      )
        return yield* blocked;
      if (request.type === "expand" && (s.phase === "running" || s.phase === "analyzing"))
        return yield* new RuntimeDebugError({
          message:
            "Wait for the current round to finish or stop it before proposing a scope change.",
        });
      if (s.phase === "running" || s.phase === "analyzing" || s.rounds.length >= 40)
        return yield* stale;
      const needsBrowser =
        (request.type === "analyze" && request.browser === true) ||
        (request.type === "expand" && (request.browser ?? s.plan?.browser) === true) ||
        (s.plan?.browser === true && ["confirm", "write", "preview"].includes(request.type)) ||
        (request.type === "confirmExpansion" && s.expansion?.browser === true);
      if (
        needsBrowser &&
        (!resolveProjectSettings(yield* settings.getSettings, s.projectId).settings
          .enableAgentBrowserAccess ||
          !URL.canParse(s.target) ||
          !/^https?:\/\//i.test(s.target) ||
          /[?#]|\[REDACTED\]/.test(s.target))
      )
        return yield* new RuntimeDebugError({
          message:
            "Browser logging requires authorized project browser access and the exact tab URL without query or fragment. Use manual reproduction instead.",
        });
      if (request.type === "report" && s.phase === "ready" && request.evidence.trim()) {
        const requestedImages = request.attachments ?? [];
        const knownIds = new Set((s.attachments ?? []).map((attachment) => attachment.id));
        if (requestedImages.length > 0) {
          if (!(yield* modelChannelAcceptsImages(s.model))) return yield* imagesUnsupported;
          yield* validateAttachmentLimits([
            ...(s.attachments ?? []),
            ...requestedImages.filter((attachment) => !knownIds.has(attachment.id)),
          ]);
        }
        const prepared = yield* normalizeThreadImages(threadId, requestedImages);
        const merged = [
          ...(s.attachments ?? []),
          ...prepared.attachments.filter((attachment) => !knownIds.has(attachment.id)),
        ];
        yield* Effect.gen(function* () {
          yield* validateAttachmentLimits(merged);
          const round: DebugRound = {
            id: NodeCrypto.randomUUID(),
            source: request.source,
            at: yield* Clock.currentTimeMillis,
            version: yield* version(s),
            command: "",
            evidence: sanitize(request.evidence),
            assessment: null,
          };
          yield* save({
            ...s,
            ...(merged.length ? { attachments: merged } : {}),
            rounds: [...s.rounds, round],
            notice: "",
          });
        }).pipe(Effect.onError(() => cleanupCopiedThreadImages(prepared.copiedPaths)));
        return;
      }
      if (request.type === "expand") {
        if (
          !s.plan ||
          s.plan.kind !== "probe" ||
          !["proposed", "approved", "armed"].includes(s.phase)
        )
          return yield* new RuntimeDebugError({
            message: "Only a confirmed temporary logging plan can be expanded.",
          });
        const { command, file } = request;
        if (sanitize(file) !== file || sanitize(command) !== command) return yield* blocked;
        const browser = request.browser ?? s.plan.browser;
        if (!file.trim() || !PROBE_FILE.test(file))
          return yield* new RuntimeDebugError({
            message: "Specify JS or TS source files and a Node.js reproduction command.",
          });
        if (browser && !browserSteps(command))
          return yield* new RuntimeDebugError({
            message: "Use up to twelve browser steps ending with read.",
          });
        if (!browser && !command.trim())
          return yield* new RuntimeDebugError({
            message: "Specify a Node.js reproduction command.",
          });
        const requestedFiles = request.files?.length ? request.files : [file];
        const selected = new Set(planFilePaths(s.plan));
        for (const path of requestedFiles) {
          if (sanitize(path) !== path || !safeRelativePath(path) || !PROBE_FILE.test(path))
            return yield* new RuntimeDebugError({
              message: "Specify safe relative JS or TS source paths.",
            });
          selected.add(path);
        }
        if (selected.size > MAX_PLAN_FILES)
          return yield* new RuntimeDebugError({
            message: `Up to ${MAX_PLAN_FILES} source files per plan.`,
          });
        if (
          request.additionalRounds !== undefined &&
          (!Number.isInteger(request.additionalRounds) ||
            request.additionalRounds < 0 ||
            request.additionalRounds > 3)
        )
          return yield* new RuntimeDebugError({
            message: "Requested rounds are outside the limit.",
          });
        const basePhase = s.phase as "proposed" | "approved" | "armed";
        const basePlan = s.plan;
        const next = yield* save({ ...s, owner, phase: "analyzing", expansion: null, notice: "" });
        return yield* launch(next, analyzeExpansion(next, basePlan, basePhase, request), {
          armTimer: false,
          preservePhaseOnFailure: basePhase,
        });
      }
      if (
        request.type === "analyze" &&
        (s.phase === "ready" || s.phase === "proposed") &&
        !pending(s)
      ) {
        const { file, intent, command, instructions } = request;
        if (sanitize(file) !== file || sanitize(command) !== command) return yield* blocked;
        const requested = request.files?.length ? request.files : file ? [file] : [];
        const selected: string[] = [];
        for (const path of requested) {
          if (sanitize(path) !== path || !safeRelativePath(path) || !SOURCE_FILE.test(path))
            return yield* new RuntimeDebugError({
              message: "Specify safe relative source paths inside the repository.",
            });
          if (selected.includes(path)) return yield* unavailable;
          if (intent === "probe" && !PROBE_FILE.test(path))
            return yield* new RuntimeDebugError({
              message: "Specify a Node.js reproduction command and JS or TS files.",
            });
          selected.push(path);
        }
        if (selected.length > MAX_PLAN_FILES)
          return yield* new RuntimeDebugError({
            message: `Up to ${MAX_PLAN_FILES} source files per plan.`,
          });
        if (intent === "fix" && selected.length > 1) return yield* permanentFixScope;
        if (request.files?.length && !selected.includes(file))
          return yield* new RuntimeDebugError({
            message: "Include the primary source file in the file list.",
          });
        if (request.browser && !browserSteps(command))
          return yield* new RuntimeDebugError({
            message: "Use up to twelve browser steps ending with read.",
          });
        if (
          intent === "probe" &&
          (!command.trim() || !file || !PROBE_FILE.test(file) || selected.length === 0)
        )
          return yield* new RuntimeDebugError({
            message: "Specify a Node.js reproduction command and JS or TS files.",
          });
        if (
          intent === "fix" &&
          (!file || !s.rounds.at(-1)?.assessment?.causes.some((c) => c.status === "confirmed"))
        )
          return yield* stale;
        yield* clearTimer(threadId);
        const next = yield* save({
          ...s,
          owner,
          file,
          files: selected,
          phase: "analyzing",
          notice: "",
          plan: null,
          expansion: null,
        });
        return yield* launch(next, analyze(next, intent, instructions, command, request.browser));
      }
      const plan = s.plan;
      if (
        (request.type === "run" || request.type === "preview") &&
        ((s.phase === "armed" && plan && plan.browser === (request.type === "preview")) ||
          (s.phase === "ready" && !pending(s)))
      ) {
        const command = request.command.trim();
        if (!command || sanitize(command) !== command || (plan && command !== plan.command))
          return yield* stale;
        const next = yield* save({
          ...s,
          owner,
          phase: "running",
          notice: "",
          expansion: null,
        });
        return yield* launch(next, run(next, command, request.type === "preview"));
      }
      if (request.type === "confirmExpansion") {
        const expansion = s.expansion;
        if (
          !expansion ||
          !plan ||
          plan.kind !== "probe" ||
          expansion.kind !== "probe" ||
          expansion.id !== request.planId ||
          expansion.id !== plan.id ||
          !["proposed", "approved", "armed"].includes(s.phase)
        )
          return yield* stale;
        const basePhase = s.phase as "proposed" | "approved" | "armed";
        const basePlan = plan;
        yield* withWriteLocks(
          s.root,
          planFilePaths(expansion),
          Effect.gen(function* () {
            const snap = yield* snapshotPlan(s, expansion);
            const now = yield* Clock.currentTimeMillis;
            if (expansion.deadline <= now || !matchesPlan(expansion, snap)) {
              if (basePhase !== "armed") {
                yield* stop(s, false, stale.message);
              }
              return yield* stale;
            }
            if (basePhase !== "armed") {
              const next = yield* save({
                ...s,
                owner,
                plan: expansion,
                expansion: null,
                files: planFilePaths(expansion),
                phase: "approved",
                notice: "Scope confirmed. Allow the file change to apply it.",
              });
              yield* clearTimer(threadId);
              yield* armTimer(next);
              return;
            }
            const basePaths = planFilePaths(basePlan);
            const presentBase: Array<{
              path: string;
              hash: string;
              current: DiskVersion;
              text: string;
            }> = [];
            for (const path of basePaths) {
              const entry = snap.files.find((file) => file.path === path);
              if (!entry) return yield* stale;
              presentBase.push(entry);
            }
            const baseHash = combinedHash(s, basePlan.file, presentBase, snap.version);
            if (!matchesPlan(basePlan, { hash: baseHash, files: presentBase })) return yield* stale;
            const expected = new Map<string, string>();
            for (const file of snap.files) {
              const stripped = removeProbesFromFile(file.text, basePlan, file.path, false);
              if (stripped.conflicts.length) return yield* stale;
              const nextText = applyPlanToFile(stripped.text, expansion, file.path);
              if (nextText === null) return yield* stale;
              expected.set(file.path, nextText);
            }
            yield* check(s, owner);
            const writes: PlannedWrite[] = snap.files
              .filter((file) => expected.get(file.path)! !== file.text)
              .map((file) => ({
                path: file.path,
                before: file.current,
                afterText: expected.get(file.path)!,
              }));
            // Persist the exact approved removal scope before writing: an interrupted or
            // partial write may leave either the previous probes or the expanded probes behind.
            const writing = yield* save({
              ...s,
              owner,
              plan: expansion,
              expansion: null,
              cleanupPlans: [basePlan],
              files: planFilePaths(expansion),
              cleanup: "pending",
              phase: "armed",
              notice: "",
            });
            const result = yield* settings
              .withSettingsSnapshot((current) =>
                current.runtimeDebugEnabled
                  ? disk(() => publishAllWrites(s.root, s.identity, writes))
                  : Effect.fail(blocked),
              )
              .pipe(Effect.orElseSucceed(() => "failed" as const));
            if (result !== "applied") return yield* unavailable;
            const published = yield* snapshotPlan(s, expansion);
            for (const file of published.files) {
              if (file.text !== expected.get(file.path)) return yield* stale;
            }
            const updatedPlan: DebugPlan = {
              ...expansion,
              ...(expansion.files
                ? { files: published.files.map(({ path, hash }) => ({ path, hash })) }
                : {}),
              fingerprint: published.hash,
            };
            const next = yield* save({
              ...writing,
              owner,
              plan: updatedPlan,
              expansion: null,
              cleanupPlans: [],
              files: planFilePaths(updatedPlan),
              cleanup: "pending",
              phase: "armed",
              notice: "Scope expanded. Temporary logging remains active.",
            });
            yield* clearTimer(threadId);
            yield* armTimer(next);
          }),
        ).pipe(
          Effect.tapError((error) =>
            Effect.gen(function* () {
              const live = yield* load(threadId);
              if (live && live.plan?.id === expansion.id && pending(live))
                yield* stop(
                  live,
                  false,
                  isDebugError(error) && error.message === stale.message
                    ? stale.message
                    : "Write not verified. Check the file and cleanup status.",
                );
            }),
          ),
        );
        return;
      }
      if (
        !plan ||
        (request.type !== "confirm" && request.type !== "write") ||
        plan.id !== request.planId ||
        s.phase !== (request.type === "confirm" ? "proposed" : "approved")
      )
        return yield* stale;
      yield* withWriteLocks(
        s.root,
        planFilePaths(plan),
        Effect.gen(function* () {
          if (request.type === "write" && plan.kind === "fix" && planFilePaths(plan).length > 1)
            return yield* permanentFixScope;
          const snap = yield* snapshotPlan(s, plan);
          if (plan.deadline <= (yield* Clock.currentTimeMillis) || !matchesPlan(plan, snap)) {
            yield* stop(s, false, stale.message);
            return yield* stale;
          }
          if (request.type === "confirm") {
            yield* save({ ...s, owner, phase: "approved", expansion: null });
            return;
          }
          const editFiles = [...new Set(plan.edits.map((edit) => edit.file ?? plan.file))];
          const nextTexts = new Map<string, string>();
          for (const file of editFiles) {
            const source = snap.files.find((entry) => entry.path === file);
            if (!source) return yield* stale;
            const next = applyPlanToFile(source.text, plan, file);
            if (next === null) return yield* stale;
            nextTexts.set(file, next);
          }
          yield* check(s, owner);
          // Keep the exact removal receipt durable before exposing even one temporary line.
          const writing = yield* save({
            ...s,
            owner,
            cleanup: plan.kind === "probe" ? "pending" : s.cleanup,
            cleanupPlans: [],
            phase: "ready",
            expansion: null,
          });
          const writes: PlannedWrite[] = snap.files
            .filter((file) => nextTexts.has(file.path))
            .map((file) => ({
              path: file.path,
              before: file.current,
              afterText: nextTexts.get(file.path)!,
            }));
          const result = yield* settings
            .withSettingsSnapshot((current) =>
              current.runtimeDebugEnabled
                ? disk(() => publishAllWrites(s.root, s.identity, writes))
                : Effect.fail(blocked),
            )
            .pipe(Effect.orElseSucceed(() => "failed" as const));
          if (result !== "applied") return yield* unavailable;
          if (plan.kind === "fix") {
            yield* clearTimer(threadId);
            yield* save({
              ...writing,
              plan: null,
              fix: { ...plan, appliedAt: yield* Clock.currentTimeMillis },
              notice: "Permanent change applied. Repeat the original steps.",
            });
          } else {
            const published = yield* snapshotPlan(s, plan);
            for (const file of published.files) {
              const expected =
                nextTexts.get(file.path) ??
                snap.files.find((entry) => entry.path === file.path)?.text;
              if (file.text !== expected) return yield* stale;
            }
            const updatedPlan: DebugPlan = {
              ...plan,
              ...(plan.files
                ? { files: published.files.map(({ path, hash }) => ({ path, hash })) }
                : {}),
              fingerprint: published.hash,
            };
            yield* save({ ...writing, phase: "armed", plan: updatedPlan });
          }
        }),
      ).pipe(
        Effect.tapError((error) =>
          Effect.gen(function* () {
            const live = yield* load(threadId);
            if (live && live.plan?.id === plan.id)
              yield* stop(
                live,
                false,
                isDebugError(error) && error.message === stale.message
                  ? stale.message
                  : "Write not verified. Check the file and cleanup status.",
              );
          }),
        ),
      );
    },
    Effect.uninterruptible,
    exclusive,
    Effect.mapError(mapError),
  );

  const awaitCurrent = Effect.fn("RuntimeDebug.awaitCurrent")(function* (id: ThreadId) {
    const worker = workers.get(id);
    if (worker) yield* Fiber.await(worker);
    yield* exclusive(Effect.void);
  });
  return RuntimeDebug.of({ get, act, awaitCurrent, subscribe });
});
export const layer = Layer.effect(RuntimeDebug, make);
