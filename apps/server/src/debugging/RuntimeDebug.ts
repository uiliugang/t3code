import { browserSteps, makeBrowserReplay } from "./browserReplay.ts";
import {
  AuthSessionId,
  type DebugRound,
  type RuntimeDebugAction,
  RuntimeDebugError,
  RuntimeDebugSession,
  type ThreadId,
  isRuntimeModeAbove,
  linkOriginIsFenced,
  resolveProjectProviderInstanceEnabled,
} from "@t3tools/contracts";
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
  checkedPath,
  checkoutIdentity,
  publishEdit,
  readDisk,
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
  applyPlan,
  assessment,
  buildPlan,
  debugPrompt,
  removeProbes,
  sanitize,
} from "./debugPlan.ts";

const Stored = Schema.Struct({
  ...RuntimeDebugSession.fields,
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
const isDebugError = Schema.is(RuntimeDebugError);
const mapError = (cause: unknown) => (isDebugError(cause) ? cause : unavailable);
const disk = <A>(op: () => Promise<A>) => Effect.tryPromise({ try: op, catch: () => unavailable });
const fingerprint = (data: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(data)).digest("hex");
const pending = (s: Stored) =>
  s.cleanup === "pending" || s.cleanup === "manual" || s.cleanup === "unknown";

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
    const { owner: _owner, identity: _identity, workspace: _workspace, ...view } = state;
    return !recoveryOnly && (yield* settings.getSettings).runtimeDebugEnabled
      ? view
      : {
          ...view,
          rounds: [],
          problem: "",
          target: "",
          fix: null,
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
  const readSource = Effect.fn("RuntimeDebug.readSource")(function* (s: Stored) {
    if (
      !s.file ||
      !/[.](?:[cm]?[jt]sx?|py|go|rs|java|rb|kt|swift|cpp|c|php|vue|svelte)$/.test(s.file) ||
      sanitize(s.file) !== s.file
    )
      return yield* unavailable;
    const path = yield* disk(() => checkedPath(s.root, s.file));
    if (yield* internal(path)) return yield* blocked;
    const current = yield* disk(() => readDisk(path));
    if (current.text === null) return yield* unavailable;
    return { current, text: current.text };
  });
  const snapshot = Effect.fn("RuntimeDebug.snapshot")(function* (s: Stored) {
    const { current, text } = yield* readSource(s);
    return {
      current,
      text,
      hash: fingerprint([s.root, s.file, s.identity, current, yield* version(s)]),
    };
  });
  const cleanup = Effect.fn("RuntimeDebug.cleanup")(function* (s: Stored, owner: AuthSessionId) {
    const plan = s.plan;
    if (!pending(s) || plan?.kind !== "probe") return { ...s, plan: null };
    return yield* files
      .withWriteLock(
        paths.join(s.root, s.file),
        Effect.gen(function* () {
          // A deleted or moved thread no longer names the checkout that received these probes.
          if (!(yield* sessions.isSessionActive(owner))) return yield* blocked;
          yield* workspaces.assertContains(s.root);
          if (plan.file !== s.file || (yield* disk(() => checkoutIdentity(s.root))) !== s.identity)
            return yield* stale;
          const snap = yield* readSource(s);
          const { text, conflicts } = removeProbes(snap.text, plan);
          if (text !== snap.text) {
            const result = yield* disk(() =>
              publishEdit(s.root, s.identity, s.file, snap.current, text, snap.current.mode),
            );
            if (result !== "applied") return yield* unavailable;
          }
          return conflicts.length
            ? { ...s, cleanup: "manual" as const, details: conflicts.join("\n") }
            : { ...s, cleanup: "clean" as const, details: "", plan: null };
        }),
      )
      .pipe(
        Effect.orElseSucceed(() => ({
          ...s,
          cleanup: "unknown" as const,
          details: "Check access and the original checkout, then retry cleanup.",
        })),
      );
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
    const timer = timers.get(s.threadId);
    if (timer) yield* Fiber.interrupt(timer);
    timers.delete(s.threadId);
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
      const snap = s.file ? yield* snapshot(s) : null;
      const cwd = yield* fs.makeTempDirectoryScoped();
      yield* check(s, s.owner);
      const answer = yield* runner({
        operation: "generateReviewGuide",
        modelSelection: s.model,
        cwd,
        responseTimeout: "2 minutes",
        outputSchema: Answer,
        prompt: debugPrompt(s, snap?.text ?? "", intent, instructions),
      });
      if (snap && snap.hash !== (yield* snapshot(s)).hash) return yield* stale;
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
          ? buildPlan(answer, snap.text, {
              id: NodeCrypto.randomUUID(),
              kind: intent,
              browser,
              file: s.file,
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
      const snap = yield* snapshot(s);
      if (snap.hash !== s.plan.fingerprint || s.plan.deadline <= (yield* Clock.currentTimeMillis))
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
    task: Effect.Effect<Stored, Effect.Error<ReturnType<typeof analyze> | ReturnType<typeof run>>>,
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
          if (result._tag === "Failure")
            return yield* stop(
              s,
              false,
              isDebugError(result.failure)
                ? result.failure.message
                : "Operation failed. Check access, dependencies and model support or reproduce manually.",
            );
          if (s.phase === "running") {
            if (s.plan && (yield* Clock.currentTimeMillis) >= s.plan.deadline)
              return yield* stop(s, false, "Plan expired. Verification aborted.");
            yield* stop(result.success, false, "Finished one run. Analyze the observed result.");
          } else {
            const next = yield* save(result.success);
            if (next.plan) yield* armTimer(next);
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
        if (!(yield* settings.getSettings).runtimeDebugEnabled) return yield* blocked;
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
        const target = yield* resolve(threadId, request.repository);
        const state: Stored = {
          ...target,
          owner,
          threadId,
          id: NodeCrypto.randomUUID(),
          revision: s?.revision ?? 0,
          repository: request.repository,
          model: request.model,
          problem: sanitize(request.problem),
          file: request.file,
          target: sanitize(request.target),
          plan: null,
          fix: null,
          cleanup: "none",
          details: "",
          notice: "",
          phase: "analyzing",
          rounds: [],
        };
        const first: DebugRound = {
          id: NodeCrypto.randomUUID(),
          at: yield* Clock.currentTimeMillis,
          version: yield* version(state),
          command: "",
          source: "report",
          evidence: state.problem,
          assessment: null,
        };
        const next = yield* save({ ...state, rounds: [first] });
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
      yield* check(s, owner);
      if (
        ["write", "run", "preview"].includes(request.type) &&
        (yield* projection.getThread(threadId)).interactionMode === "plan"
      )
        return yield* blocked;
      if (s.phase === "running" || s.phase === "analyzing" || s.rounds.length >= 40)
        return yield* stale;
      if (
        ((request.type === "analyze" && request.browser) ||
          (s.plan?.browser && ["confirm", "write", "preview"].includes(request.type))) &&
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
        const round: DebugRound = {
          id: NodeCrypto.randomUUID(),
          source: request.source,
          at: yield* Clock.currentTimeMillis,
          version: yield* version(s),
          command: "",
          evidence: sanitize(request.evidence),
          assessment: null,
        };
        yield* save({ ...s, rounds: [...s.rounds, round], notice: "" });
        return;
      }
      if (
        request.type === "analyze" &&
        (s.phase === "ready" || s.phase === "proposed") &&
        !pending(s)
      ) {
        const { file, intent, command, instructions } = request;
        if (sanitize(file) !== file || sanitize(command) !== command) return yield* blocked;
        if (request.browser && !browserSteps(command))
          return yield* new RuntimeDebugError({
            message: "Use up to twelve browser steps ending with read.",
          });
        if (intent === "probe" && (!command.trim() || !/[.][cm]?[jt]sx?$/.test(file)))
          return yield* new RuntimeDebugError({
            message: "Specify a single Node.js reproduction command and a JS or TS file.",
          });
        if (
          intent === "fix" &&
          (!file || !s.rounds.at(-1)?.assessment?.causes.some((c) => c.status === "confirmed"))
        )
          return yield* stale;
        const timer = timers.get(threadId);
        if (timer) yield* Fiber.interrupt(timer);
        timers.delete(threadId);
        const next = yield* save({ ...s, owner, file, phase: "analyzing", notice: "", plan: null });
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
        const next = yield* save({ ...s, owner, phase: "running", notice: "" });
        return yield* launch(next, run(next, command, request.type === "preview"));
      }
      if (
        !plan ||
        (request.type !== "confirm" && request.type !== "write") ||
        plan.id !== request.planId ||
        s.phase !== (request.type === "confirm" ? "proposed" : "approved")
      )
        return yield* stale;
      yield* files
        .withWriteLock(
          paths.join(s.root, s.file),
          Effect.gen(function* () {
            const snap = yield* snapshot(s);
            if (
              plan.deadline <= (yield* Clock.currentTimeMillis) ||
              snap.hash !== plan.fingerprint
            ) {
              yield* stop(s, false, stale.message);
              return yield* stale;
            }
            if (request.type === "confirm") {
              yield* save({ ...s, owner, phase: "approved" });
              return;
            }
            const next = applyPlan(snap.text, plan);
            if (!next) return yield* stale;
            yield* check(s, owner);
            // Keep the exact removal receipt durable before exposing even one temporary line.
            const writing = yield* save({
              ...s,
              owner,
              cleanup: plan.kind === "probe" ? "pending" : s.cleanup,
              phase: "ready",
            });
            const result = yield* settings
              .withSettingsSnapshot((current) =>
                current.runtimeDebugEnabled
                  ? disk(() =>
                      publishEdit(
                        s.root,
                        s.identity,
                        s.file,
                        snap.current,
                        next,
                        snap.current.mode,
                      ),
                    )
                  : Effect.fail(blocked),
              )
              .pipe(Effect.orElseSucceed(() => "failed"));
            if (result !== "applied") return yield* unavailable;
            if (plan.kind === "fix") {
              const timer = timers.get(threadId);
              if (timer) yield* Fiber.interrupt(timer);
              timers.delete(threadId);
              yield* save({
                ...writing,
                plan: null,
                fix: { ...plan, appliedAt: yield* Clock.currentTimeMillis },
                notice: "Permanent change applied. Repeat the original steps.",
              });
            } else {
              const published = yield* snapshot(s);
              if (published.text !== next) return yield* stale;
              yield* save({
                ...writing,
                phase: "armed",
                plan: { ...plan, fingerprint: published.hash },
              });
            }
          }),
        )
        .pipe(
          Effect.tapError(() =>
            Effect.gen(function* () {
              const live = yield* load(threadId);
              if (live && live.plan?.id === plan.id)
                yield* stop(live, false, "Write not verified. Check the file and cleanup status.");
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
