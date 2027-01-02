import {
  resolveProjectScripts,
  setupProjectScript,
  projectScriptAppliesToRoots,
} from "@t3tools/shared/projectScripts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import {
  resolveProjectSettings,
  resolveProjectFileBackedSetting,
} from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import { isTemporaryWorktreeBranch } from "@t3tools/shared/git";
import * as ServerSettings from "../serverSettings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Option from "effect/Option";
import {
  CheckpointRef,
  GitCommandError,
  ScheduledTaskId,
  T3_PROJECT_FILE_NAME,
  WorktreeSubmodules,
  ProjectId,
  type ProjectScript,
  ProjectWorkspaceConfig,
  ThreadId,
  ThreadWorkspaceRevision,
  WorkspaceExecutionResource,
  WorkspaceRevisionId,
  WorkspaceRootBinding,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  trimAsciiWhitespace,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Cause from "effect/Cause";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import type { PreparedCheckout } from "../vcs/worktreeCheckoutCache.ts";
import {
  isMainWorktreeBase,
  worktreeMainBranchError,
  worktreeMainBranchOnly,
} from "../git/worktreeBranchPolicy.ts";
import * as WorkspaceRepositoryResolver from "./WorkspaceRepositoryResolver.ts";
import { withWorkspaceLease } from "./workspaceLease.ts";
import { sameDirectoryIdentity } from "./directoryIdentity.ts";
import {
  applyCarriedCheckoutChanges,
  readCarriedCheckoutChanges,
  type CarriedCheckoutChanges,
} from "./carryCheckoutChanges.ts";
import {
  checkoutExistsOrFail,
  findMatchingSnapshotResource,
  loadManagedWorktreeSnapshotResources,
  resolveMissingCarryBase,
  type ManagedWorktreeSnapshotResource,
} from "./missingCarryFallback.ts";
import * as WorktreeReuseService from "./WorktreeReuseService.ts";

const PreparedResource = Schema.Struct({
  source: WorkspaceExecutionResource,
  path: Schema.String,
  branch: Schema.NullOr(Schema.String),
  baseCommit: Schema.String,
  baseRef: Schema.String,
  submodules: Schema.NullOr(WorktreeSubmodules),
  submodulesReady: Schema.Boolean,
  carryCheckoutRoot: Schema.optional(Schema.String),
  changesCarried: Schema.optional(Schema.Boolean),
  resource: Schema.optional(WorkspaceExecutionResource),
  setup: Schema.Literals(["pending", "running", "failed", "done"]),
  ready: Schema.Boolean,
});
export const Preparation = Schema.Struct({
  id: WorkspaceRevisionId,
  threadId: ThreadId,
  projectId: ProjectId,
  config: ProjectWorkspaceConfig,
  mode: Schema.Literals(["existing", "isolated"]),
  containerPath: Schema.optional(Schema.NullOr(Schema.String)),
  generatedBranchName: Schema.optional(
    Schema.Struct({ branch: Schema.String, exactName: Schema.Boolean }),
  ),
  bindings: Schema.Array(WorkspaceRootBinding),
  resources: Schema.Array(PreparedResource),
  createdAt: Schema.String,
});
const json = Schema.fromJsonString(Preparation);

export class WorkspacePreparationError extends Schema.TaggedError<
  WorkspacePreparationError,
  { readonly brand: unique symbol }
>()("WorkspacePreparationError", {
  threadId: ThreadId,
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message() {
    return this.detail;
  }
}

export class WorkspaceProvisioner extends Context.Service<
  WorkspaceProvisioner,
  {
    readonly prepare: (input: {
      readonly threadId: ThreadId;
      readonly projectId: ProjectId;
      readonly config: ProjectWorkspaceConfig;
      readonly scripts?: readonly ProjectScript[];
      readonly strategy: OrchestrationV2ThreadLaunchWorkspaceStrategy;
      readonly generatedBranchName?: GitVcsDriver.CreateWorktreeOptions["generatedBranchName"];
      readonly childWorktree?: boolean;
      readonly mainBranchBaseline?: boolean;
      readonly skipTaskBranch?: boolean;
      readonly canSwitchTaskBranch?: (cwd: string) => Effect.Effect<boolean>;
      readonly carryChanges?: boolean;
      readonly carrySourceThreadId?: ThreadId;
      readonly carrySourceBranch?: string | null;
      readonly carrySourceWorkspace?: ThreadWorkspaceRevision;
      readonly carrySourceWorktreePath?: string | null;
      readonly worktreeReuseOrigin?: WorktreeReuseService.WorktreeReuseOrigin | undefined;
      readonly scheduledTaskId?: ScheduledTaskId | undefined;
    }) => Effect.Effect<
      {
        readonly workspace: ThreadWorkspaceRevision;
        readonly completion: Effect.Effect<void, WorkspacePreparationError>;
        readonly cancel: Effect.Effect<void>;
      },
      WorkspacePreparationError | GitCommandError
    >;
  }
>()("t3/workspace/WorkspaceProvisioner") {}

const isWorkspacePreparationError = Schema.is(WorkspacePreparationError);
const isGitCommandError = Schema.is(GitCommandError);

export const layer = Layer.effect(
  WorkspaceProvisioner,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    const sql = yield* SqlClient.SqlClient;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const random = yield* SecureRandom.SecureRandom;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const settingsService = yield* Effect.serviceOption(ServerSettings.ServerSettingsService);
    const home = yield* HostProcess.HomeDirectory;
    const resolver = yield* WorkspaceRepositoryResolver.WorkspaceRepositoryResolver;
    const git = yield* GitVcsDriver.GitVcsDriver;
    const setup = yield* ProjectSetupScriptRunner.ProjectSetupScriptRunner;
    const checkpoints = yield* CheckpointStore.CheckpointStore;
    const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
    const terminals = yield* TerminalManager.TerminalManager;
    const worktreeReuse = yield* Effect.serviceOption(WorktreeReuseService.WorktreeReuseService);
    const save = Effect.fn("WorkspaceProvisioner.save")(function* (state: typeof Preparation.Type) {
      const payload = yield* Schema.encodeEffect(json)(state);
      yield* sql`INSERT INTO workspace_preparations (thread_id, payload_json)
      VALUES (${state.threadId}, ${payload})
      ON CONFLICT(thread_id) DO UPDATE SET payload_json = excluded.payload_json`;
    });
    const missingCarryGitOps = {
      resolveCommitSha: (cwd: string, refName: string) =>
        git
          .execute({
            operation: "WorkspaceProvisioner.resolveCarryFallbackCommit",
            cwd,
            args: ["rev-parse", "--verify", "--quiet", "--end-of-options", `${refName}^{commit}`],
            allowNonZeroExit: true,
            routine: true,
          })
          .pipe(
            Effect.map((result) => {
              if (result.exitCode !== 0) return null;
              const sha = result.stdout.trim();
              return sha.length > 0 ? sha : null;
            }),
            Effect.orElseSucceed(() => null),
          ),
      resolvePublishedBranchRef: (cwd: string, branch: string) =>
        git.resolvePublishedBranchRef(cwd, branch).pipe(
          Effect.catchIf(
            (error) => error.operation !== "GitVcsDriver.resolvePublishedBranchRef.ambiguous",
            () => Effect.succeed(null),
          ),
        ),
      resolvePrimaryRemoteName: (cwd: string) =>
        git.resolvePrimaryRemoteName(cwd).pipe(Effect.orElseSucceed(() => null)),
      resolveDefaultBranchName: (cwd: string, remoteName: string) =>
        git.resolveDefaultBranchName(cwd, remoteName).pipe(Effect.orElseSucceed(() => null)),
      listLocalBranchNames: (cwd: string) =>
        git.listLocalBranchNames(cwd).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
    };
    const allocateDirectoryNames = Effect.fn("WorkspaceProvisioner.allocateDirectoryNames")(
      function* (directory: string, names: ReadonlyArray<string>) {
        yield* fs.makeDirectory(directory, { recursive: true });
        // Probe on the destination volume so its filename equivalence rules decide collisions.
        const probe = yield* fs.makeTempDirectoryScoped({
          directory,
          prefix: ".t3-workspace-names-",
        });
        for (const name of names) {
          yield* fs.writeFileString(path.join(probe, name), "", { flag: "wx" }).pipe(
            Effect.catchIf(
              (error) => error.reason._tag === "AlreadyExists",
              () => Effect.void,
            ),
          );
        }
        const allocated = [];
        for (const name of names) {
          let candidate = name;
          if ((yield* fs.readFileString(path.join(probe, name))).length > 0) {
            let suffix = 2;
            do {
              candidate = `${name}-${suffix++}`;
            } while (yield* fs.exists(path.join(probe, candidate)));
          }
          yield* fs.writeFileString(path.join(probe, candidate), "allocated");
          allocated.push(candidate);
        }
        return allocated;
      },
      Effect.scoped,
    );

    return WorkspaceProvisioner.of({
      prepare: Effect.fn("WorkspaceProvisioner.prepare")(
        function* (input) {
          const terminalIds: string[] = [];
          let activeReusedTransferId: string | null = null;
          return yield* withWorkspaceLease(
            `prepare:${input.threadId}`,
            Effect.gen(function* () {
              if (
                input.strategy.type === "worktree" &&
                input.worktreeReuseOrigin !== undefined &&
                Option.isSome(worktreeReuse)
              ) {
                yield* worktreeReuse.value.recordOrigin({
                  threadId: input.threadId,
                  origin: input.worktreeReuseOrigin,
                  projectId: input.projectId,
                  ...(input.scheduledTaskId === undefined
                    ? {}
                    : { scheduledTaskId: input.scheduledTaskId }),
                });
              }
              const rows = yield* sql<{
                payload_json: string;
              }>`SELECT payload_json FROM workspace_preparations WHERE thread_id = ${input.threadId}`;
              const settings = Option.isSome(settingsService)
                ? yield* settingsService.value.getSettings
                : null;
              const projectSettings =
                settings === null
                  ? null
                  : resolveProjectSettings(settings, input.projectId).settings;
              const willAttemptWorktreeReuse =
                input.strategy.type === "worktree" &&
                input.carryChanges !== true &&
                input.worktreeReuseOrigin !== undefined &&
                Option.isSome(worktreeReuse) &&
                settings?.botWorktreeReuse === true &&
                input.config.roots.filter((root) => root.defaultSelected).length === 1;
              const strictBase =
                !input.mainBranchBaseline &&
                projectSettings !== null &&
                worktreeMainBranchOnly(projectSettings, input.childWorktree);
              const carryChangesByPath = new Map<string, CarriedCheckoutChanges>();
              // Closed once checkouts finish so unused staged clones do not sit through setup scripts.
              const checkoutScope = yield* Scope.fork(yield* Effect.scope);
              const preparedCheckouts = new Map<string, PreparedCheckout>();
              let state: typeof Preparation.Type;
              if (rows[0]) {
                state = yield* Schema.decodeEffect(json)(rows[0].payload_json);
                if (state.projectId !== input.projectId)
                  return yield* new WorkspacePreparationError({
                    threadId: input.threadId,
                    detail: "Workspace preparation belongs to another project.",
                  });
              } else {
                yield* tracker.stageStatus(input.threadId, "fetch", "running");
                if (
                  input.config.roots.some(
                    (root) => root.defaultSelected && root.accessIntent === "read_only",
                  )
                )
                  return yield* new WorkspacePreparationError({
                    threadId: input.threadId,
                    detail:
                      "Read-only repository roots are not supported by the current providers.",
                  });
                const token = yield* random.uuidV4().pipe(Effect.orDie);
                const workspaceSetup = settings
                  ? setupProjectScript(
                      resolveProjectScripts(settings, {
                        id: input.projectId,
                        scripts: input.scripts ?? [],
                      }),
                    )
                  : null;
                const config = workspaceSetup
                  ? {
                      ...input.config,
                      roots: input.config.roots.map(({ setupScript: _setup, ...root }) => ({
                        ...root,
                        ...(projectScriptAppliesToRoots(workspaceSetup, [root.id])
                          ? { setupScript: workspaceSetup }
                          : {}),
                      })),
                    }
                  : input.config;
                const worktreesDirectory = resolveWorktreesDirectory(
                  settings?.worktreesDirectory ?? "",
                  serverConfig.worktreesDir,
                  path,
                  home,
                );
                if (worktreesDirectory === null)
                  return yield* new WorkspacePreparationError({
                    threadId: input.threadId,
                    detail: "Set an absolute worktree location on this environment.",
                  });
                const submodules = projectSettings?.worktreeSubmodules ?? null;
                const carryChanges =
                  input.strategy.type === "worktree" && input.carryChanges === true;
                const selectedRoots = config.roots.filter((root) => root.defaultSelected);
                const pins =
                  input.strategy.type === "worktree" ? input.strategy.pinnedCommits : undefined;
                if (
                  pins &&
                  (pins.length !== selectedRoots.length ||
                    selectedRoots.some((root) => !pins.some((pin) => pin.path === root.sourcePath)))
                ) {
                  return yield* new WorkspacePreparationError({
                    threadId: input.threadId,
                    detail: "Comparison baseline does not match the selected repositories.",
                  });
                }
                const isSingleRoot = selectedRoots.length === 1;
                const carryCheckoutByRootId = new Map<string, string>();
                let snapshotResources: ReadonlyArray<ManagedWorktreeSnapshotResource> | null = null;
                const getSnapshotResources = () =>
                  Effect.suspend(() => {
                    if (snapshotResources !== null) return Effect.succeed(snapshotResources);
                    if (input.carrySourceThreadId === undefined) {
                      snapshotResources = [];
                      return Effect.succeed(snapshotResources);
                    }
                    return loadManagedWorktreeSnapshotResources(
                      sql,
                      input.carrySourceThreadId,
                    ).pipe(
                      Effect.tap((loaded) =>
                        Effect.sync(() => {
                          snapshotResources = loaded;
                        }),
                      ),
                    );
                  });
                const launchRoots = [];
                const baseRefs = new Map<string, string>();
                let sharedBaseRefCheckedCount = 0;
                let sharedBaseRefMatchedCount = 0;
                for (const root of config.roots) {
                  const carryBinding = carryChanges
                    ? (input.carrySourceWorkspace?.bindings.find(
                        (binding) => binding.rootId === root.id,
                      ) ??
                      input.carrySourceWorkspace?.bindings.find(
                        (binding) =>
                          path.resolve(binding.sourcePathAtBind) === path.resolve(root.sourcePath),
                      ))
                    : undefined;
                  const carryResource =
                    carryBinding === undefined
                      ? undefined
                      : input.carrySourceWorkspace?.resources.find(
                          (entry) => entry.id === carryBinding.resourceId,
                        );
                  const carryCwd = carryChanges
                    ? input.carrySourceWorkspace !== undefined
                      ? (carryResource?.checkoutRoot ?? carryBinding?.executionPath ?? null)
                      : isSingleRoot && input.carrySourceWorktreePath != null
                        ? input.carrySourceWorktreePath
                        : root.sourcePath
                    : null;
                  const taskBranch =
                    root.defaultSelected && input.strategy.type === "root" && !input.skipTaskBranch
                      ? yield* git.prepareTaskBranch({
                          cwd: root.sourcePath,
                          branch: `t3/${token.slice(0, 8)}`,
                          startFromOrigin: projectSettings?.newWorktreesStartFromOrigin ?? true,
                          ...(input.canSwitchTaskBranch === undefined
                            ? {}
                            : { canSwitchBranch: input.canSwitchTaskBranch(root.sourcePath) }),
                        })
                      : null;
                  let baseRef: string;
                  if (carryChanges) {
                    baseRef = root.defaultBaseRef ?? "HEAD";
                  } else if (input.strategy.type === "worktree") {
                    const pinned = pins?.find((item) => item.path === root.sourcePath);
                    const perRoot = pinned?.commit ?? input.strategy.baseRefByRootId?.[root.id];
                    if (perRoot !== undefined) {
                      baseRef = perRoot;
                    } else if (input.strategy.sharedBaseRef !== undefined && root.defaultSelected) {
                      sharedBaseRefCheckedCount += 1;
                      const exists = yield* git
                        .execute({
                          operation: "WorkspaceProvisioner.checkSharedBaseRef",
                          cwd: root.sourcePath,
                          args: [
                            "rev-parse",
                            "--verify",
                            "--quiet",
                            "--end-of-options",
                            `${input.strategy.sharedBaseRef}^{commit}`,
                          ],
                          allowNonZeroExit: true,
                          routine: true,
                        })
                        .pipe(Effect.map((result) => result.exitCode === 0));
                      if (exists) {
                        sharedBaseRefMatchedCount += 1;
                        baseRef = input.strategy.sharedBaseRef;
                      } else {
                        baseRef = isSingleRoot
                          ? input.strategy.baseRef
                          : (root.defaultBaseRef ?? "HEAD");
                      }
                    } else {
                      baseRef = isSingleRoot
                        ? input.strategy.baseRef
                        : (root.defaultBaseRef ?? "HEAD");
                    }
                  } else {
                    baseRef = taskBranch?.branch ?? root.defaultBaseRef ?? "HEAD";
                  }
                  let recordedBaseRef = baseRef;
                  let inheritedSourceBase = false;
                  if (carryChanges && carryCwd !== null && root.defaultSelected) {
                    const carryExists = yield* checkoutExistsOrFail(fs, carryCwd);
                    if (carryExists) {
                      const headSha = (yield* git.execute({
                        operation: "WorkspaceProvisioner.resolveCarryHead",
                        cwd: carryCwd,
                        args: ["rev-parse", "--verify", "HEAD^{commit}"],
                      })).stdout.trim();
                      const carryBranch = yield* git
                        .execute({
                          operation: "WorkspaceProvisioner.resolveCarryBranch",
                          cwd: carryCwd,
                          args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
                        })
                        .pipe(
                          Effect.map((result) => result.stdout.trim()),
                          Effect.orElseSucceed(() => ""),
                        );
                      const carryToplevel = yield* fs.realPath(
                        (yield* git.execute({
                          operation: "WorkspaceProvisioner.resolveCarryToplevel",
                          cwd: carryCwd,
                          args: ["rev-parse", "--show-toplevel"],
                        })).stdout.replace(/\r?\n$/, ""),
                      );
                      baseRef = headSha;
                      recordedBaseRef = carryBranch.length > 0 ? carryBranch : headSha;
                      carryCheckoutByRootId.set(root.id, carryToplevel);
                      inheritedSourceBase = true;
                    } else {
                      const snapshotResource = yield* findMatchingSnapshotResource({
                        fs,
                        path,
                        platform,
                        resources: yield* getSnapshotResources(),
                        checkoutRoot: carryCwd,
                        commonDir: carryResource?.identity.commonDir,
                      });
                      const verifiedSourceBranches = [
                        ...(isSingleRoot && input.carrySourceBranch != null
                          ? [input.carrySourceBranch]
                          : []),
                        ...(carryBinding?.launchBranch ? [carryBinding.launchBranch] : []),
                      ];
                      const savedWorktreeHead = yield* git
                        .findSavedWorktreeHead({ cwd: root.sourcePath, path: carryCwd })
                        .pipe(Effect.orElseSucceed(() => null));
                      const fallback = yield* resolveMissingCarryBase({
                        sourcePath: root.sourcePath,
                        defaultBaseRef: root.defaultBaseRef,
                        verifiedSourceBranches,
                        snapshotResource,
                        savedWorktreeHead,
                        git: missingCarryGitOps,
                      });
                      baseRef = fallback.baseRef;
                      recordedBaseRef = fallback.recordedBaseRef;
                      inheritedSourceBase = fallback.source !== "default-fallback";
                    }
                  }
                  if (
                    (!carryChanges || !inheritedSourceBase) &&
                    root.defaultSelected &&
                    input.strategy.type === "worktree" &&
                    strictBase
                  ) {
                    if (baseRef === "HEAD" && root.defaultBaseRef === undefined) {
                      const branches = yield* git.listLocalBranchNames(root.sourcePath);
                      baseRef =
                        branches.find((name) => name === "main") ??
                        branches.find((name) => name === "master") ??
                        baseRef;
                    }
                    const allowed = yield* isMainWorktreeBase(
                      git,
                      root.sourcePath,
                      baseRef,
                      input.childWorktree,
                    );
                    if (!allowed)
                      return yield* new WorkspacePreparationError({
                        threadId: input.threadId,
                        detail: `${root.alias}: ${worktreeMainBranchError(input.childWorktree)}`,
                      });
                    recordedBaseRef = baseRef;
                  }
                  if (
                    !carryChanges &&
                    root.defaultSelected &&
                    input.strategy.type === "worktree" &&
                    (input.strategy.startFromOrigin ??
                      projectSettings?.newWorktreesStartFromOrigin ??
                      true)
                  ) {
                    if (settings?.fastWorktreeCheckout === true && !willAttemptWorktreeReuse) {
                      preparedCheckouts.set(
                        root.id,
                        yield* git
                          .prepareWorktreeCheckout(root.sourcePath, baseRef)
                          .pipe(Scope.provide(checkoutScope)),
                      );
                    }
                    const remote = yield* git
                      .fetchWorktreeBaseCommit({
                        cwd: root.sourcePath,
                        refName: baseRef,
                        onProgress: (fetchProgress) =>
                          tracker.stage(input.threadId, "fetch", { fetchProgress }),
                      })
                      .pipe(
                        Effect.tapError((error) =>
                          tracker.stageStatus(input.threadId, "fetch", "failed", error.detail),
                        ),
                      );
                    if (remote !== null) {
                      baseRef = remote.commitSha;
                      recordedBaseRef = `refs/remotes/${remote.remoteRefName}`;
                      if (
                        strictBase &&
                        !(yield* isMainWorktreeBase(
                          git,
                          root.sourcePath,
                          recordedBaseRef,
                          input.childWorktree,
                        ))
                      ) {
                        return yield* new WorkspacePreparationError({
                          threadId: input.threadId,
                          detail: `${root.alias}: ${worktreeMainBranchError(input.childWorktree)}`,
                        });
                      }
                    }
                  }
                  baseRefs.set(root.id, recordedBaseRef);
                  launchRoots.push({ ...root, defaultBaseRef: baseRef });
                }
                if (
                  !carryChanges &&
                  !isSingleRoot &&
                  input.strategy.type === "worktree" &&
                  input.strategy.sharedBaseRef !== undefined &&
                  input.strategy.sharedBaseRef !== "HEAD" &&
                  sharedBaseRefCheckedCount > 0 &&
                  sharedBaseRefMatchedCount === 0
                ) {
                  return yield* new WorkspacePreparationError({
                    threadId: input.threadId,
                    detail: `Base ref '${input.strategy.sharedBaseRef}' was not found in any selected repository.`,
                  });
                }
                let resolved = yield* resolver.resolve({ ...config, roots: launchRoots });
                let existingIsolated = false;
                if (input.strategy.type === "existing_worktree") {
                  if (resolved.resources.length !== 1)
                    return yield* new WorkspacePreparationError({
                      threadId: input.threadId,
                      detail:
                        "Select the workspace roots or create a complete worktree group. A single existing worktree cannot represent this workspace.",
                    });
                  if (
                    Option.isSome(worktreeReuse) &&
                    !(yield* worktreeReuse.value.ensurePathFreeOfTransfers(
                      input.strategy.worktreePath,
                    ))
                  ) {
                    return yield* new WorkspacePreparationError({
                      threadId: input.threadId,
                      detail: `Cannot use the worktree at ${input.strategy.worktreePath}; an unresolved worktree reuse transfer still references this path.`,
                    });
                  }
                  const checkout = yield* resolver.inspect(input.strategy.worktreePath);
                  const source = resolved.resources[0]!.identity;
                  if (
                    checkout.commonDir !== source.commonDir ||
                    !sameDirectoryIdentity(
                      checkout.commonDirIdentity,
                      source.commonDirIdentity,
                      platform,
                    )
                  )
                    return yield* new WorkspacePreparationError({
                      threadId: input.threadId,
                      detail: "The selected checkout belongs to another repository.",
                    });
                  if (
                    input.strategy.branch !== undefined &&
                    (yield* git.resolveBranchName(checkout.checkoutRoot, "HEAD")) !==
                      input.strategy.branch
                  )
                    return yield* new WorkspacePreparationError({
                      threadId: input.threadId,
                      detail: "The selected checkout branch changed. Prepare the checkout again.",
                    });
                  const selected = yield* resolver.resolve({
                    roots: config.roots.map((root) => {
                      const binding = resolved.bindings.find((item) => item.rootId === root.id);
                      return binding
                        ? {
                            ...root,
                            sourcePath: path.join(checkout.checkoutRoot, binding.relativeSubpath),
                            defaultBaseRef: "HEAD",
                          }
                        : root;
                    }),
                  });
                  existingIsolated = checkout.checkoutRoot !== source.checkoutRoot;
                  const sourceBindings = resolved.bindings;
                  resolved = {
                    ...selected,
                    bindings: selected.bindings.map((binding) => ({
                      ...binding,
                      sourcePathAtBind: sourceBindings.find(
                        (item) => item.rootId === binding.rootId,
                      )!.sourcePathAtBind,
                    })),
                  };
                  for (const binding of resolved.bindings) baseRefs.set(binding.rootId, "HEAD");
                }
                const isolated = input.strategy.type === "worktree";
                let containerPath = isolated
                  ? path.join(worktreesDirectory, `workspace-${token}`)
                  : resolved.bindings.length >= 2
                    ? path.join(serverConfig.stateDir, "workspaces", "sessions", token)
                    : null;
                if (containerPath !== null) {
                  yield* fs.makeDirectory(containerPath, { recursive: true });
                  containerPath = yield* fs
                    .realPath(containerPath)
                    .pipe(Effect.orElseSucceed(() => containerPath));
                }
                const generatedBranchName =
                  isolated &&
                  (input.strategy.branch === undefined ||
                    isTemporaryWorktreeBranch(input.strategy.branch))
                    ? input.generatedBranchName
                    : undefined;
                const resources = [];
                const directoryNames = isolated
                  ? yield* allocateDirectoryNames(
                      worktreesDirectory,
                      resolved.resources.map((source) => source.name),
                    )
                  : [];
                for (const [index, source] of resolved.resources.entries()) {
                  const binding = resolved.bindings.find((item) => item.resourceId === source.id)!;
                  const targetPath = isolated
                    ? path.join(containerPath!, directoryNames[index]!)
                    : source.checkoutRoot;
                  const carryCheckoutRoot = carryChanges
                    ? carryCheckoutByRootId.get(binding.rootId)
                    : undefined;
                  if (carryCheckoutRoot !== undefined) {
                    const changes = yield* readCarriedCheckoutChanges({
                      git,
                      fs,
                      sourceCwd: carryCheckoutRoot,
                      commit: binding.launchBaseCommit!,
                    });
                    carryChangesByPath.set(targetPath, changes);
                  }
                  resources.push({
                    source,
                    path: targetPath,
                    branch: isolated
                      ? `${input.strategy.branch ?? `t3-multi-${token}`}${resolved.resources.filter((entry) => entry.storeId === source.storeId).length > 1 ? `-${index + 1}` : ""}`
                      : null,
                    baseCommit: binding.launchBaseCommit!,
                    baseRef: baseRefs.get(binding.rootId)!,
                    submodules,
                    submodulesReady: !isolated,
                    ...(carryCheckoutRoot === undefined ? {} : { carryCheckoutRoot }),
                    ...(isolated ? {} : { resource: source }),
                    setup:
                      input.strategy.type === "existing_worktree"
                        ? ("done" as const)
                        : ("pending" as const),
                    ready: false,
                  });
                }
                state = {
                  id: WorkspaceRevisionId.make(token),
                  threadId: input.threadId,
                  projectId: input.projectId,
                  config,
                  mode: isolated || existingIsolated ? "isolated" : "existing",
                  containerPath,
                  ...(generatedBranchName === undefined ? {} : { generatedBranchName }),
                  bindings: resolved.bindings.map((binding) => ({
                    ...binding,
                    launchBaseRef: baseRefs.get(binding.rootId)!,
                  })),
                  resources,
                  createdAt: DateTime.formatIso(yield* DateTime.now),
                };
                yield* save(state);
              }

              yield* tracker.stageStatus(input.threadId, "fetch", "done");
              const update = Effect.fn("WorkspaceProvisioner.updateResource")(function* (
                index: number,
                patch: Partial<typeof PreparedResource.Type>,
              ) {
                const item = { ...state.resources[index]!, ...patch };
                state = {
                  ...state,
                  resources: state.resources.map((entry, i) => (i === index ? item : entry)),
                };
                yield* save(state);
                return item;
              });
              yield* tracker.stageStatus(input.threadId, "checkout", "running");
              let reusedIdleWorktree = false;
              const allowWorktreeReuse =
                state.resources.length === 1 &&
                input.strategy.type === "worktree" &&
                input.carryChanges !== true &&
                input.strategy.pinnedCommits === undefined &&
                input.worktreeReuseOrigin !== undefined &&
                Option.isSome(worktreeReuse);
              for (let index = 0; index < state.resources.length; index++) {
                let item = state.resources[index]!;
                yield* resolver.verify(item.source.identity);
                // Reconcile or reject any unresolved worktree-reuse transfer referencing item.path
                // for managed preparations (including retries where `item.resource` was persisted
                // before confirmation completed).
                if (
                  state.mode === "isolated" &&
                  Option.isSome(worktreeReuse) &&
                  !(yield* worktreeReuse.value.ensurePathFreeOfTransfers(item.path))
                ) {
                  return yield* new WorkspacePreparationError({
                    threadId: input.threadId,
                    detail: `Cannot recover the prepared checkout at ${item.path}; an unresolved worktree reuse transfer still references this path.`,
                  });
                }
                if (item.resource === undefined) {
                  let createdThisPass = false;
                  yield* fs.makeDirectory(path.dirname(item.path), { recursive: true });
                  if (!(yield* fs.exists(item.path))) {
                    if (
                      rows[0] &&
                      strictBase &&
                      input.carryChanges !== true &&
                      item.carryCheckoutRoot === undefined
                    ) {
                      const allowed = yield* isMainWorktreeBase(
                        git,
                        item.source.checkoutRoot,
                        item.baseRef,
                        input.childWorktree,
                      );
                      const stable =
                        /^(?:(?:refs\/heads\/)?(?:main|master)|refs\/remotes\/.+)$/.test(
                          item.baseRef,
                        ) || item.baseRef === item.baseCommit;
                      const matches =
                        stable ||
                        (allowed &&
                          (yield* git.resolveCommit({
                            cwd: item.source.checkoutRoot,
                            revision: item.baseRef,
                          })).commitSha === item.baseCommit);
                      if (!allowed || !matches)
                        return yield* new WorkspacePreparationError({
                          threadId: input.threadId,
                          detail: `${item.source.checkoutRoot}: ${worktreeMainBranchError(input.childWorktree)}`,
                        });
                    }
                    const reused = allowWorktreeReuse
                      ? yield* worktreeReuse.value.tryAcquire({
                          targetThreadId: input.threadId,
                          projectId: input.projectId,
                          repositoryCwd: item.source.checkoutRoot,
                          targetBaseRef: item.baseCommit,
                          baseRefName: item.baseRef,
                          newBranch: item.branch!,
                          ...(state.generatedBranchName === undefined
                            ? {}
                            : { generatedBranchName: state.generatedBranchName }),
                          ...(input.childWorktree ? { childWorktree: true } : {}),
                          ...(input.mainBranchBaseline ? { inheritedSourceBase: true } : {}),
                          targetPath: item.path,
                          origin: input.worktreeReuseOrigin!,
                          ...(input.scheduledTaskId === undefined
                            ? {}
                            : { scheduledTaskId: input.scheduledTaskId }),
                          onAcquired: (acquisition) => {
                            activeReusedTransferId = acquisition.transferId;
                          },
                        })
                      : null;
                    if (reused !== null) {
                      reusedIdleWorktree = true;
                      activeReusedTransferId = reused.transferId;
                      createdThisPass = true;
                      item = yield* update(index, { branch: reused.branch });
                    } else {
                      if (
                        allowWorktreeReuse &&
                        !(yield* worktreeReuse.value.ensurePathFreeOfTransfers(item.path))
                      ) {
                        return yield* new WorkspacePreparationError({
                          threadId: input.threadId,
                          detail: `Cannot prepare checkout at ${item.path}; an unresolved worktree reuse transfer still references this path.`,
                        });
                      }
                      let preparedCheckout: PreparedCheckout | undefined;
                      for (const binding of state.bindings) {
                        if (binding.resourceId !== item.source.id) continue;
                        const prepared = preparedCheckouts.get(binding.rootId);
                        if (prepared !== undefined) {
                          preparedCheckouts.delete(binding.rootId);
                          preparedCheckout = prepared;
                          break;
                        }
                      }
                      const created = yield* withWorkspaceLease(
                        item.source.identity.commonDir,
                        git.createWorktree(
                          {
                            cwd: item.source.checkoutRoot,
                            refName: item.baseCommit,
                            baseRefName: item.baseRef,
                            newRefName: item.branch!,
                            path: item.path,
                          },
                          {
                            submodules: "none",
                            fastCheckout: settings?.fastWorktreeCheckout ?? false,
                            ...(preparedCheckout === undefined ? {} : { preparedCheckout }),
                            ...(item.carryCheckoutRoot !== undefined
                              ? { refreshIndexBeforeReturning: true }
                              : {}),
                            ...(state.generatedBranchName === undefined
                              ? {}
                              : { generatedBranchName: state.generatedBranchName }),
                          },
                        ),
                      );
                      createdThisPass = true;
                      item = yield* update(index, { branch: created.worktree.refName });
                    }
                  }
                  const identity = yield* resolver.inspect(item.path);
                  const branch = trimAsciiWhitespace(
                    (yield* git.execute({
                      operation: "WorkspaceProvisioner.verify",
                      cwd: item.path,
                      args: ["symbolic-ref", "--short", "HEAD"],
                    })).stdout,
                  );
                  const head = trimAsciiWhitespace(
                    (yield* git.execute({
                      operation: "WorkspaceProvisioner.verify",
                      cwd: item.path,
                      args: ["rev-parse", "HEAD"],
                    })).stdout,
                  );
                  if (
                    identity.commonDir !== item.source.identity.commonDir ||
                    branch !== item.branch ||
                    head !== item.baseCommit
                  )
                    return yield* new WorkspacePreparationError({
                      threadId: input.threadId,
                      detail: `Cannot recover the prepared checkout at ${item.path}; its identity or branch changed.`,
                    });
                  if (item.carryCheckoutRoot !== undefined && item.changesCarried !== true) {
                    if (!createdThisPass) {
                      yield* git.execute({
                        operation: "WorkspaceProvisioner.resetCarryCheckout",
                        cwd: item.path,
                        args: ["reset", "--hard", item.baseCommit],
                      });
                      yield* git.execute({
                        operation: "WorkspaceProvisioner.cleanCarryCheckout",
                        cwd: item.path,
                        args: ["clean", "-fd"],
                      });
                    }
                    const changes =
                      carryChangesByPath.get(item.path) ??
                      (yield* readCarriedCheckoutChanges({
                        git,
                        fs,
                        sourceCwd: item.carryCheckoutRoot,
                        commit: item.baseCommit,
                      }));
                    yield* applyCarriedCheckoutChanges({
                      git,
                      fs,
                      path,
                      targetCheckoutRoot: item.path,
                      changes,
                    }).pipe(
                      Effect.onError(() =>
                        Effect.gen(function* () {
                          let allRemoved = true;
                          for (const [index, prepared] of state.resources.entries()) {
                            if (prepared.branch === null) continue;
                            const removed = yield* withWorkspaceLease(
                              prepared.source.identity.commonDir,
                              git
                                .removeWorktree({
                                  cwd: prepared.source.checkoutRoot,
                                  path: prepared.path,
                                  force: true,
                                })
                                .pipe(
                                  Effect.andThen(
                                    git
                                      .deleteLocalBranch({
                                        cwd: prepared.source.checkoutRoot,
                                        refName: prepared.branch,
                                        force: true,
                                      })
                                      .pipe(Effect.ignore),
                                  ),
                                  Effect.as(true),
                                  Effect.orElseSucceed(() => false),
                                ),
                            );
                            if (removed) {
                              const { resource: _resource, ...pending } = prepared;
                              state = {
                                ...state,
                                resources: state.resources.map((entry, entryIndex) =>
                                  entryIndex === index
                                    ? {
                                        ...pending,
                                        changesCarried: false,
                                        ready: false,
                                        setup: "pending",
                                        submodulesReady: false,
                                      }
                                    : entry,
                                ),
                              };
                            } else {
                              allRemoved = false;
                            }
                          }
                          yield* (
                            allRemoved
                              ? sql`DELETE FROM workspace_preparations WHERE thread_id = ${input.threadId}`
                              : save(state)
                          ).pipe(Effect.ignore);
                        }),
                      ),
                    );
                    item = yield* update(index, { changesCarried: true });
                  }
                  const root = state.config.roots.find((entry) =>
                    state.bindings.some(
                      (binding) =>
                        binding.rootId === entry.id && binding.resourceId === item.source.id,
                    ),
                  )!;
                  const resolved = yield* resolver.resolve({
                    roots: [
                      {
                        ...root,
                        sourcePath: item.path,
                        defaultBaseRef: "HEAD",
                        defaultSelected: true,
                      },
                    ],
                  });
                  let transferConfirmed = true;
                  item = yield* update(index, {
                    resource: {
                      ...resolved.resources[0]!,
                      name: item.source.name,
                      ownership: "managed",
                    },
                  }).pipe(
                    // Confirm the transfer atomically with durable `$.resource` persistence so no
                    // interrupt window can strand the transfer row after preparation ownership transfers.
                    Effect.tap(() =>
                      activeReusedTransferId !== null && Option.isSome(worktreeReuse)
                        ? Effect.suspend(() => {
                            const transferId = activeReusedTransferId!;
                            activeReusedTransferId = null;
                            return worktreeReuse.value.confirmTransfer(transferId).pipe(
                              Effect.tap((confirmed) =>
                                Effect.sync(() => {
                                  transferConfirmed = confirmed;
                                }),
                              ),
                            );
                          })
                        : Effect.void,
                    ),
                    Effect.flatMap((updatedItem) => {
                      if (transferConfirmed) return Effect.succeed(updatedItem);
                      // Clear `resource` so retries do not adopt an unconfirmed or replaced checkout.
                      const { resource: _resource, ...withoutResource } = updatedItem;
                      state = {
                        ...state,
                        resources: state.resources.map((entry, entryIndex) =>
                          entryIndex === index ? withoutResource : entry,
                        ),
                      };
                      return save(state).pipe(Effect.ignore, Effect.as(withoutResource));
                    }),
                    Effect.uninterruptible,
                  );
                  if (!transferConfirmed) {
                    return yield* new WorkspacePreparationError({
                      threadId: input.threadId,
                      detail: `Cannot confirm the reused checkout at ${item.path}; its identity changed.`,
                    });
                  }
                }
                yield* resolver.verify(item.resource!.identity);
              }
              yield* Scope.close(checkoutScope, Exit.void);
              yield* tracker.stageStatus(
                input.threadId,
                "checkout",
                "done",
                reusedIdleWorktree
                  ? WorktreeReuseService.WORKTREE_REUSED_CHECKOUT_DETAIL
                  : undefined,
              );
              let initializedSubmodules = false;
              for (let index = 0; index < state.resources.length; index++) {
                let item = state.resources[index]!;
                if (item.ready) continue;
                if (!item.submodulesReady) {
                  const file = yield* fs
                    .readFileString(path.join(item.path, T3_PROJECT_FILE_NAME))
                    .pipe(
                      Effect.map(parseT3ProjectFile),
                      Effect.orElseSucceed(() => null),
                    );
                  const mode = resolveProjectFileBackedSetting(
                    "worktreeSubmodules",
                    item.submodules,
                    file,
                  ).value;
                  if (mode !== "none" && (yield* fs.exists(path.join(item.path, ".gitmodules")))) {
                    initializedSubmodules = true;
                    yield* tracker.stageStatus(input.threadId, "submodules", "running");
                    yield* withWorkspaceLease(
                      item.source.identity.commonDir,
                      git.execute({
                        operation: "WorkspaceProvisioner.submodules",
                        cwd: item.path,
                        args: [
                          "submodule",
                          "update",
                          "--init",
                          ...(mode === "recursive" ? ["--recursive"] : []),
                        ],
                      }),
                    );
                  }
                  item = yield* update(index, { submodulesReady: true });
                }
                if (item.setup === "running")
                  return yield* new WorkspacePreparationError({
                    threadId: input.threadId,
                    detail: `Setup completion is unknown in ${item.path}. Inspect the setup terminal before retrying; prepared checkouts have been retained.`,
                  });
              }
              yield* tracker.stageStatus(
                input.threadId,
                "submodules",
                initializedSubmodules ? "done" : "skipped",
              );
              const completions: Array<Effect.Effect<void, WorkspacePreparationError>> = [];
              const scripts = state.resources.map((item, index) => ({
                index,
                root:
                  state.mode === "isolated" && !item.ready && item.setup !== "done"
                    ? state.config.roots.find(
                        (entry) =>
                          entry.setupScript &&
                          projectScriptAppliesToRoots(entry.setupScript, [entry.id]) &&
                          state.bindings.some(
                            (binding) =>
                              binding.rootId === entry.id && binding.resourceId === item.source.id,
                          ),
                      )
                    : undefined,
              }));
              const runSetup = Effect.fn("WorkspaceProvisioner.runSetup")(function* (
                index: number,
                root: (typeof state.config.roots)[number],
              ) {
                const item = yield* update(index, { setup: "running" });
                yield* tracker.stageStatus(input.threadId, "setup-script", "running");
                const result = yield* setup.runForThread({
                  threadId: input.threadId,
                  repositoryRootIds: [root.id],
                  script: { ...root.setupScript!, id: `${root.id}-${root.setupScript!.id}` },
                  worktreePath: path.join(
                    item.path,
                    state.bindings.find((binding) => binding.rootId === root.id)!.relativeSubpath,
                  ),
                  project: {
                    id: input.projectId,
                    workspaceRoot: item.source.checkoutRoot,
                    scripts: [
                      {
                        ...root.setupScript!,
                        id: `${root.id}-${root.setupScript!.id}`,
                        runOnWorktreeCreate: true,
                      },
                    ],
                  },
                  observeCompletion: {
                    onOutputLine: (line) =>
                      tracker.appendTail(input.threadId, "setup-script", line),
                  },
                });
                if (result.status === "started") {
                  terminalIds.push(result.terminalId);
                  yield* tracker.update(input.threadId, (snapshot) => ({
                    ...snapshot,
                    setupScript: {
                      name: result.scriptName,
                      command: result.scriptCommand,
                      terminalId: result.terminalId,
                    },
                  }));
                  const complete = Effect.gen(function* () {
                    const completed =
                      result.completion === undefined ? null : yield* result.completion;
                    yield* tracker.appendTail(
                      input.threadId,
                      "setup-script",
                      `${root.alias}: exited with ${completed?.exitCode ?? "no exit code"}`,
                    );
                    if (completed?.exitCode !== 0) {
                      yield* update(index, {
                        setup: completed?.exitCode == null ? "running" : "failed",
                      });
                      return yield* new WorkspacePreparationError({
                        threadId: input.threadId,
                        detail: result.async
                          ? `Setup failed in ${item.path}; inspect the setup terminal. The agent has already been released.`
                          : `Setup failed in ${item.path}; the worktree group was not bound. Prepared repositories are retained for retry.`,
                      });
                    }
                    yield* update(index, { setup: "done" });
                  }).pipe(
                    Effect.mapError((cause) =>
                      isWorkspacePreparationError(cause)
                        ? cause
                        : new WorkspacePreparationError({
                            threadId: input.threadId,
                            detail: "Could not record setup completion.",
                            cause,
                          }),
                    ),
                  );
                  if (result.async) completions.push(complete);
                  else yield* complete;
                } else {
                  yield* update(index, { setup: "done" });
                }
              });
              for (const { index, root } of scripts) {
                if (root?.setupScript?.async === false) yield* runSetup(index, root);
              }
              if (
                !scripts.some(({ root }) => root?.setupScript && root.setupScript.async !== false)
              )
                yield* tracker.stageStatus(
                  input.threadId,
                  "setup-script",
                  scripts.some(({ root }) => root?.setupScript) ? "done" : "skipped",
                );
              yield* tracker.stageStatus(input.threadId, "baseline", "running");
              for (const [index, item] of state.resources.entries()) {
                if (item.ready) continue;
                yield* checkpoints.captureCheckpoint({
                  cwd: item.path,
                  checkpointRef: CheckpointRef.make(
                    `refs/t3/workspace-baselines/${state.id}/${index}`,
                  ),
                });
              }
              yield* tracker.stageStatus(input.threadId, "baseline", "done");
              for (const { index, root } of scripts) {
                if (root?.setupScript && root.setupScript.async !== false)
                  yield* runSetup(index, root);
                const item = state.resources[index]!;
                if (!item.ready)
                  yield* update(index, {
                    ready: true,
                    ...(item.setup === "pending" ? { setup: "done" as const } : {}),
                  });
              }
              if (completions.length === 0)
                yield* tracker.stageStatus(
                  input.threadId,
                  "setup-script",
                  scripts.some(({ root }) => root?.setupScript) ? "done" : "skipped",
                );
              const resources = state.resources.map((item) => item.resource!);
              const bindings = [];
              for (const binding of state.bindings) {
                const item = state.resources.find(
                  (entry) => entry.source.id === binding.resourceId,
                )!;
                const branch = yield* git
                  .execute({
                    operation: "WorkspaceProvisioner.branch",
                    cwd: item.path,
                    args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
                  })
                  .pipe(
                    Effect.map((result) => result.stdout.trim()),
                    Effect.orElseSucceed(() => null),
                  );
                bindings.push({
                  ...binding,
                  resourceId: item.resource!.id,
                  executionPath: path.join(item.path, binding.relativeSubpath),
                  launchBranch: branch,
                });
              }
              const workspace = ThreadWorkspaceRevision.make({
                id: state.id,
                projectId: state.projectId,
                sourceProjectVersion: state.config.version,
                previousRevisionId: null,
                containerPath: state.containerPath ?? null,
                mode: state.mode,
                resources,
                bindings,
                createdAt: state.createdAt,
              });
              const single = bindings.length === 1 ? bindings[0] : undefined;
              yield* tracker.update(input.threadId, (snapshot) => ({
                ...snapshot,
                worktreePath: single?.executionPath ?? workspace.containerPath ?? null,
                branch: single?.launchBranch ?? null,
              }));
              const cancel = Effect.forEach(
                terminalIds,
                (terminalId) =>
                  terminals
                    .close({ threadId: input.threadId, terminalId, deleteHistory: true })
                    .pipe(Effect.ignore),
                { discard: true },
              );
              return {
                workspace,
                cancel,
                completion: Effect.gen(function* () {
                  let failure: WorkspacePreparationError | undefined;
                  yield* Effect.forEach(
                    completions,
                    (completion) =>
                      completion.pipe(
                        Effect.catch((error) => {
                          failure ??= error;
                          return tracker.stageStatus(
                            input.threadId,
                            "setup-script",
                            "failed",
                            error.detail,
                          );
                        }),
                      ),
                    { discard: true },
                  );
                  if (failure) return yield* failure;
                  if (completions.length > 0)
                    yield* tracker.stageStatus(input.threadId, "setup-script", "done");
                }),
              };
            }),
          ).pipe(
            Effect.onError((cause) =>
              Effect.gen(function* () {
                if (activeReusedTransferId !== null && Option.isSome(worktreeReuse)) {
                  const transferId = activeReusedTransferId;
                  activeReusedTransferId = null;
                  yield* worktreeReuse.value.abortTransfer(transferId);
                }
                yield* Effect.forEach(
                  terminalIds,
                  (terminalId) =>
                    terminals
                      .close({
                        threadId: input.threadId,
                        terminalId,
                        deleteHistory: Cause.hasInterruptsOnly(cause),
                      })
                      .pipe(Effect.ignore),
                  { discard: true },
                );
              }),
            ),
          );
        },
        (effect, input) =>
          Effect.scoped(effect).pipe(
            Effect.mapError((cause) =>
              isWorkspacePreparationError(cause) || isGitCommandError(cause)
                ? cause
                : new WorkspacePreparationError({
                    threadId: input.threadId,
                    detail:
                      "Workspace preparation failed. Prepared repositories were retained for retry.",
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);
