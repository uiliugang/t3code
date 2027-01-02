import {
  AgentSnapshot,
  CommandId,
  type EnvironmentId,
  GitRefName,
  linkOriginIsFenced,
  MessageId,
  type ModelSelection,
  ThreadId,
  OrchestratorMcpFailure,
  type OrchestrationV2ThreadLaunchWorkspaceStrategy,
  ProjectId,
  type TaskFolderError,
  type Project as ProjectRecord,
  type ProjectWorkspaceRoot,
  resolveRepositoryKey,
  type ServerProvider,
  type TagError,
  type TagId,
  type UsageLimitSourceSnapshots,
  T3_PROJECT_FILE_NAME,
  trimAsciiWhitespace,
  TrimmedNonEmptyString,
  WorkspaceRootId,
  isBotLaneThreadId,
} from "@t3tools/contracts";
import type { Tool } from "effect/ai";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  PENDING_ATTACHMENT_THREAD_SEGMENT,
  parseThreadSegmentFromAttachmentId,
} from "../../../attachmentStore.ts";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import { outputRequestProblem } from "../../../orchestration-v2/runOutput.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as ThreadMessageIntake from "../../../orchestration-v2/ThreadMessageIntake.ts";
import * as Claims from "../../../orchestration-v2/AttachmentClaims.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import { mutateProjectWithClone } from "../../../project/ProjectMutation.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as TagService from "../../../tags/TagService.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as BranchIssueService from "../../../sourceControl/BranchIssueService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as BotMemoryService from "../../../assistant/BotMemoryService.ts";
import * as BotSupervisionLaneService from "../../../assistant/BotSupervisionLaneService.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "../../../usage/UsageLimitSources.ts";
import * as DateTime from "effect/DateTime";
import * as Exit from "effect/Exit";
import * as SqlClient from "effect/sql/SqlClient";
import { isMainOrMasterBranch } from "@t3tools/shared/git";
import { replaceHiddenModel } from "@t3tools/shared/listedModels";
import { worktreeMainBranchOnly } from "../../../git/worktreeBranchPolicy.ts";
import {
  exhaustedProviderQuota,
  exhaustedQuotaReason,
  resolveNewThreadModelSelection,
} from "@t3tools/shared/usageLimits";
import {
  resolveProjectFileBackedSetting,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
} from "../../delegatedTaskModes.ts";

const decodeAgentSnapshot = Schema.decodeUnknownEffect(AgentSnapshot);
import * as LaunchNotices from "../../LaunchNotices.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as OrchestrationMcp from "../../OrchestratorMcpService.ts";
import { firstLineTitle } from "../../firstLineTitle.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerMcpClient from "../../../peer/PeerMcpClient.ts";
import * as PeerModelCatalogService from "../../../peer/PeerModelCatalogService.ts";
import * as PeerRouteDecisionStore from "../../../peer/PeerRouteDecisionStore.ts";
import { resolveMatchingRepoEnvironments } from "../../../peer/PeerRepoMatching.ts";
import {
  executableRemoteCandidateEnvironmentIds,
  resolveProviderQuotaStatus,
  sanitizeProviderUnavailableReasons,
  selectCrossEnvironmentModelCandidate,
  serverProviderModelToCatalogModel,
} from "../../../peer/CrossEnvironmentModelSelection.ts";
import { prepareRemoteWorkspaceContext } from "../../../peer/RemoteWorkspaceContextGuard.ts";
import {
  launchCommandId,
  loadCaller,
  newCommandId,
  readCaller,
  resolveProjectId,
  unavailable,
} from "../../threadAccess.ts";
import { resolveImportedModelSelection } from "./importModelSelection.ts";
import { watchBotLaunchedThreadInSettings } from "../../../assistant/botSupervisionLists.ts";
import { type ProjectListRow, ProjectToolkit } from "./tools.ts";

const isAboveCeilingError = Schema.is(OrchestratorRuntimeModeAboveCeilingError);
const isMissingRequiredToolsError = Schema.is(ThreadLaunch.ThreadLaunchMissingRequiredToolsError);
const isMissingFolderError = Schema.is(WorkspacePaths.WorkspaceRootNotExistsError);
const isNotFolderError = Schema.is(WorkspacePaths.WorkspaceRootNotDirectoryError);

function projectFailure(error: Project.ProjectServiceError) {
  if (error._tag === "ProjectOperationError")
    return isMissingFolderError(error.cause) || isNotFolderError(error.cause)
      ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.cause.message })
      : unavailable();
  const message =
    error._tag === "ProjectInvalidError"
      ? error.detail
      : error._tag === "ProjectNotFoundError"
        ? "The project was not found."
        : error._tag === "ProjectConflictError"
          ? "The workspace is already registered to a project."
          : "The project is not empty; force=true is required to delete it.";
  return new OrchestratorMcpFailure({ code: "invalid_request", message });
}

function worktreeCheckHint(
  error:
    | ThreadLaunch.ThreadLaunchBaseRefError
    | ThreadLaunch.ThreadLaunchBranchExistsError
    | ThreadLaunch.ThreadLaunchBranchConflictError
    | ThreadLaunch.ThreadLaunchNotRepositoryError
    | ThreadLaunch.ThreadLaunchRepositoryUnusableError
    | TaskFolderError,
  strategy: { readonly startFromOrigin?: boolean | undefined },
) {
  if (error._tag === "TaskFolderError")
    return "Pass `repositories` paths from the project's tracked Git folders.";
  if (error._tag === "ThreadLaunchRepositoryUnusableError")
    return `Fix the repository's Git configuration, or use workspaceStrategy: {type: "root"}.`;
  if (error._tag === "ThreadLaunchNotRepositoryError")
    return `Use workspaceStrategy: {type: "root"}, or pass the projectId of a Git repository.`;
  if (error._tag === "ThreadLaunchBranchExistsError")
    return "Pass a branch name that does not exist yet, or omit branch to get a generated name.";
  if (error._tag === "ThreadLaunchBranchConflictError") {
    const sibling = error.branch.replaceAll("/", "-");
    return `Use a name that does not nest under or contain an existing branch${
      sibling === error.branch ? "" : `, such as "${sibling}"`
    }.`;
  }
  return `Pass a branch, tag, or commit that exists there${
    strategy.startFromOrigin === true
      ? "; no remote of the project has it either."
      : ", or set startFromOrigin:true if it exists only on a remote."
  }`;
}

/**
 * Require project worktrees so launches cannot target arbitrary host directories. Returns the
 * path Git registered, so the thread stays bound to that worktree.
 */
const projectWorktreePath = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const registered = yield* git
    .findWorktreePath(workspaceRoot, worktreePath)
    .pipe(Effect.orElseSucceed(() => null));
  if (registered !== null) return registered;
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "worktreePath must be one of the project's git worktrees. t3_worktree_list shows them.",
  });
});

/** The composer falls back to the project's t3.json when no setting picks the mode. */
const projectFileThreadEnvMode = Effect.fn("mcp.projectFileThreadEnvMode")(function* (
  workspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const contents = yield* fileSystem
    .readFileString(`${workspaceRoot}/${T3_PROJECT_FILE_NAME}`)
    .pipe(Effect.orElseSucceed(() => null));
  return resolveProjectFileBackedSetting(
    "defaultThreadEnvMode",
    null,
    contents === null ? null : parseT3ProjectFile(contents),
  ).value;
});

// Anchored to the fatal line: other diagnostics, such as a dubious-ownership refusal, quote the path.
const NON_REPOSITORY_FATAL =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/im;

const resolveRemoteDefaultBranch = Effect.fn("mcp.resolveRemoteDefaultBranch")(function* (
  workspaceRoot: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  return yield* git.resolvePrimaryRemoteName(workspaceRoot).pipe(
    Effect.flatMap((remoteName) =>
      git.resolveDefaultBranchName(workspaceRoot, remoteName).pipe(
        Effect.map((branchName) =>
          branchName === null
            ? null
            : {
                ref: GitRefName.make(`${remoteName}/${branchName}`),
                branchName,
              },
        ),
      ),
    ),
    Effect.orElseSucceed(() => null),
  );
});

/** Resolves the default worktree base (remote default, local main/master when restricted, then current branch); unborn or detached HEAD stays shared. */
const defaultWorktreeStrategy = Effect.fn("mcp.defaultWorktreeStrategy")(function* (
  workspaceRoot: string,
  options?: { readonly mainBranchOnly?: boolean },
): Effect.fn.Return<
  OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
  OrchestratorMcpFailure,
  GitVcsDriver.GitVcsDriver
> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const unreadable = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Could not read the project's current branch for the new worktree. No thread was created. Retry, or pass workspaceStrategy.",
  });
  const commit = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      // Not peeled: a branch whose tip object is missing still resolves, so only an unborn HEAD exits 1.
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      // NON_REPOSITORY_FATAL reads English.
      env: { LANGUAGE: "C" },
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  // Only Git saying "no commit yet" (exit 1) or "not a repository" keeps the launch shared.
  if (commit?.exitCode === 1 || (commit !== null && NON_REPOSITORY_FATAL.test(commit.stderr)))
    return undefined;
  if (commit?.exitCode !== 0) return yield* unreadable;
  // symbolic-ref skips the index, so a held index lock cannot drop the launch into the shared checkout.
  const head = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (head?.exitCode === 1) return undefined;
  const branch = head?.exitCode === 0 ? trimAsciiWhitespace(head.stdout) : "";
  if (branch.length === 0) return yield* unreadable;
  const mainBranchOnly = options?.mainBranchOnly === true;
  const remoteDefault = yield* resolveRemoteDefaultBranch(workspaceRoot);
  if (
    remoteDefault !== null &&
    (!mainBranchOnly || isMainOrMasterBranch(remoteDefault.branchName))
  ) {
    return { type: "worktree" as const, baseRef: remoteDefault.ref };
  }
  if (mainBranchOnly && !isMainOrMasterBranch(branch)) {
    const localBranches = yield* git
      .listLocalBranchNames(workspaceRoot)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const mainBranch =
      localBranches.find((name) => name === "main") ??
      localBranches.find((name) => name === "master");
    if (mainBranch !== undefined) {
      return { type: "worktree" as const, baseRef: GitRefName.make(mainBranch) };
    }
  }
  return { type: "worktree" as const, baseRef: GitRefName.make(branch) };
});

const access = Effect.gen(function* () {
  yield* readCaller();
  return yield* Project.ProjectService;
});

/** Settings, not the project record, hold the default model and actions that new threads use. */
const withSavedProjectSettings = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService.pipe(
    Effect.flatMap((service) => service.getSettings),
    Effect.mapError(unavailable),
  );
  return (project: ProjectRecord) => {
    const resolved = resolveProjectSettings(settings, project.id, project);
    return {
      ...project,
      defaultModelSelection:
        resolved.sources.defaultModelSelection === "project"
          ? resolved.settings.defaultModelSelection
          : null,
      scripts: resolveProjectScripts(settings, project),
      autoPull: resolved.settings.defaultAutoPull,
    };
  };
});

// The project is already committed, so a failed Settings read must not report the create as failed.
const withSavedProjectSettingsAfterCreate = withSavedProjectSettings.pipe(
  Effect.orElseSucceed(() => (project: ProjectRecord) => project),
);

/** Clients outside a thread keep the full row: the CLI and linked environments can run an older version. */
const agentProjectRow = ({
  id,
  title,
  workspaceRoot,
  repositoryIdentity,
  trackedFolders,
  pinnedAt,
  archivedAt,
}: ProjectListRow): ProjectListRow => ({
  id,
  title,
  workspaceRoot,
  ...(repositoryIdentity == null
    ? {}
    : { repositoryIdentity: { canonicalKey: repositoryIdentity.canonicalKey } }),
  ...(trackedFolders === undefined || trackedFolders.length === 0 ? {} : { trackedFolders }),
  ...(pinnedAt == null ? {} : { pinnedAt }),
  ...(archivedAt == null ? {} : { archivedAt }),
});

const notifyAfterRemoteLaunch = Effect.fn("mcp.notifyAfterRemoteLaunch")(function* (
  input: Pick<Tool.Parameters<typeof ProjectToolkit.tools.t3_thread_launch>, "notifyOnCompletion">,
  environmentId: EnvironmentId,
  launched: Tool.Success<typeof ProjectToolkit.tools.t3_thread_launch>,
) {
  const { caller } = yield* loadCaller();
  const settings =
    caller === undefined
      ? null
      : yield* ServerSettings.ServerSettingsService.pipe(
          Effect.flatMap((service) => service.getSettings),
          Effect.orElseSucceed(() => null),
        );
  const callerIsBot =
    caller !== undefined &&
    settings !== null &&
    settings.botEnabled &&
    (caller.id === settings.botThreadId || isBotLaneThreadId(caller.id));
  const shouldNotify =
    caller !== undefined &&
    (input.notifyOnCompletion === true || (input.notifyOnCompletion !== false && callerIsBot));
  if (shouldNotify && launched.runId !== null) {
    yield* (yield* LaunchNotices.LaunchNotices).watch({
      callerId: caller.id,
      environmentId,
      threadId: launched.threadId,
      projectId: launched.projectId,
      runId: launched.runId,
      link: launched.link ?? null,
    });
  }
  return launched;
});

const isLaunchDefinitelyNotDispatched = (error: OrchestratorMcpFailure): boolean => {
  if (PeerMcpClient.isPeerLinkExpiredFailure(error)) return true;
  if (PeerMcpClient.isPeerTransportFailure(error)) {
    return (
      error.loss.kind === "unreachable" ||
      error.loss.kind === "sessionNotStarted" ||
      (error.loss.kind === "gateway" && !error.loss.toolRequestSent)
    );
  }
  return (
    error.code === "provider_unavailable" ||
    error.code === "model_unavailable" ||
    error.code === "invalid_request" ||
    error.code === "target_required" ||
    error.code === "capability_denied" ||
    error.code === "runtime_mode_escalation_denied" ||
    error.code === "interaction_mode_escalation_denied"
  );
};
const mapTagError = (error: TagError): OrchestratorMcpFailure =>
  error.reason === "storage"
    ? unavailable()
    : new OrchestratorMcpFailure({
        code: "invalid_request",
        message: error.message,
      });

const validateCanonicalScratchTagId = Effect.fn("mcp.validateCanonicalScratchTagId")(function* (
  tagId: TagId,
) {
  const tags = yield* TagService.TagService;
  const [snapshot, canonicalIds] = yield* Effect.all([
    tags.snapshot.pipe(Effect.mapError(mapTagError)),
    tags.resolveCanonicalTagIds([tagId]).pipe(Effect.mapError(mapTagError)),
  ]);
  const canonicalId = canonicalIds[0];
  const active =
    canonicalId !== undefined &&
    snapshot.tags.some((tag) => tag.id === canonicalId && tag.deletedAt === null);
  if (!active) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Tag '${tagId}' does not exist or has been deleted.`,
    });
  }
  return canonicalId;
});

const listAllActiveProjects = Effect.fn("mcp.listAllActiveProjects")(function* () {
  const projects = yield* Project.ProjectService;
  const all: Array<ProjectRecord> = [];
  let cursor = 0;
  while (true) {
    const page = yield* projects
      .listPage({ cursor, limit: 100 })
      .pipe(Effect.mapError(unavailable));
    all.push(...page.projects);
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  return all;
});

const singleRepoSourcePath = (project: ProjectRecord): string =>
  project.workspaceConfig?.roots[0]?.sourcePath ?? project.workspaceRoot;

const resolveSingleRepoKey = Effect.fn("mcp.resolveSingleRepoKey")(function* (
  project: ProjectRecord,
  environmentId: EnvironmentId,
  resolver: RepositoryIdentityResolver.RepositoryIdentityResolver["Service"],
) {
  const sourcePath = singleRepoSourcePath(project);
  const identity =
    project.repositoryIdentity ??
    (yield* resolver.resolve(sourcePath).pipe(Effect.orElseSucceed(() => undefined)));
  return TrimmedNonEmptyString.make(
    resolveRepositoryKey({
      environmentId,
      workspaceRoot: sourcePath,
      repositoryIdentity: identity,
    }),
  );
});

function uniqueRootAliases(
  entries: ReadonlyArray<{ readonly project: ProjectRecord; readonly sourcePath: string }>,
): ReadonlyArray<string> {
  const used = new Set<string>();
  return entries.map(({ project, sourcePath }) => {
    const rawBase =
      (project.title.trim() || sourcePath.split(/[\\/]/).filter(Boolean).at(-1) || "repo")
        .slice(0, 80)
        .trim() || "repo";
    let candidate = rawBase;
    let suffix = 2;
    while (used.has(candidate)) {
      const tail = `-${suffix}`;
      candidate = `${rawBase.slice(0, Math.max(1, 80 - tail.length))}${tail}`;
      suffix += 1;
    }
    used.add(candidate);
    return candidate;
  });
}

const resolveLaunchTargetsToProjectId = Effect.fn("mcp.resolveLaunchTargetsToProjectId")(
  function* (input: {
    readonly commandId: CommandId;
    readonly projectIds?: ReadonlyArray<ProjectId> | undefined;
    readonly repositoryKeys?: ReadonlyArray<string> | undefined;
  }) {
    const projects = yield* Project.ProjectService;
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const selected: Array<ProjectRecord> = [];

    if (input.projectIds !== undefined) {
      const seen = new Set<ProjectId>();
      for (const id of input.projectIds) {
        if (seen.has(id)) continue;
        seen.add(id);
        const found = yield* projects.getById(id).pipe(Effect.mapError(unavailable));
        if (Option.isNone(found)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Project '${id}' was not found.`,
          });
        }
        const project = found.value;
        if (project.workspaceConfig !== undefined && project.workspaceConfig.roots.length > 1) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Project '${id}' contains multiple repositories. Pass single-repository projectIds instead.`,
          });
        }
        if (yield* folders.isScratchProject(project.id)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Scratch project '${id}' cannot be combined in a multi-repository launch.`,
          });
        }
        selected.push(project);
      }
    } else if (input.repositoryKeys !== undefined) {
      const environment = yield* ServerEnvironment.ServerEnvironment;
      const resolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      const descriptor = yield* environment.getDescriptor;
      const allProjects = yield* listAllActiveProjects();
      const byRepoKey = new Map<string, Array<ProjectRecord>>();
      for (const project of allProjects) {
        if (project.archivedAt !== null) continue;
        if (project.workspaceConfig !== undefined && project.workspaceConfig.roots.length > 1) {
          continue;
        }
        if (yield* folders.isScratchProject(project.id)) continue;
        const key = yield* resolveSingleRepoKey(project, descriptor.environmentId, resolver);
        const existing = byRepoKey.get(key);
        if (existing === undefined) {
          byRepoKey.set(key, [project]);
        } else {
          existing.push(project);
        }
      }
      const seenProjects = new Set<ProjectId>();
      for (const key of input.repositoryKeys) {
        const candidates = byRepoKey.get(key) ?? [];
        const distinctByPath = new Map<string, ProjectRecord>();
        for (const candidate of candidates) {
          const normalizedPath = singleRepoSourcePath(candidate).replace(/\/+$/u, "");
          if (!distinctByPath.has(normalizedPath)) {
            distinctByPath.set(normalizedPath, candidate);
          }
        }
        const uniqueCandidates = Array.from(distinctByPath.values());
        if (uniqueCandidates.length === 0) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Repository '${key}' was not found as a single-repository project in this environment.`,
          });
        }
        if (uniqueCandidates.length > 1) {
          const choices = uniqueCandidates
            .map((candidate) => `${candidate.id} (${singleRepoSourcePath(candidate)})`)
            .join(", ");
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `Repository '${key}' matches multiple local clones in this environment: ${choices}. Specify the exact clones using \`projectIds\` instead.`,
          });
        }
        const project = uniqueCandidates[0]!;
        if (seenProjects.has(project.id)) continue;
        seenProjects.add(project.id);
        selected.push(project);
      }
    }

    if (selected.length === 0) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "At least one single-repository project or repositoryKey is required.",
      });
    }
    if (selected.length === 1) {
      return selected[0]!.id;
    }

    // Sort deterministically so peerless multi-root project creation has no input-order bias.
    const sortedEntries = selected
      .map((project) => ({ project, sourcePath: singleRepoSourcePath(project) }))
      .toSorted((left, right) =>
        left.sourcePath !== right.sourcePath
          ? left.sourcePath < right.sourcePath
            ? -1
            : 1
          : left.project.id < right.project.id
            ? -1
            : left.project.id > right.project.id
              ? 1
              : 0,
      );
    const aliases = uniqueRootAliases(sortedEntries);
    const roots: ReadonlyArray<ProjectWorkspaceRoot> = sortedEntries.map(
      ({ project, sourcePath }, index) => {
        const sourceRoot = project.workspaceConfig?.roots[0];
        const defaultBaseRef = sourceRoot?.defaultBaseRef;
        const accessIntent = sourceRoot?.accessIntent ?? ("write" as const);
        return {
          id: WorkspaceRootId.make(project.id),
          alias: TrimmedNonEmptyString.make(aliases[index]!),
          sourcePath: TrimmedNonEmptyString.make(sourcePath),
          description: sourceRoot?.description ?? "",
          defaultSelected: true,
          accessIntent,
          ...(defaultBaseRef === undefined ? {} : { defaultBaseRef }),
        };
      },
    );
    if (roots.some((root) => root.accessIntent === "read_only")) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "Read-only repository roots cannot be launched together in a multi-repository thread with the current providers.",
      });
    }
    const multiRootCommandId = CommandId.make(`${input.commandId}:multi-root-project`);
    const created = yield* projects
      .create({
        commandId: multiRootCommandId,
        projectId: ProjectId.make(multiRootCommandId),
        title: TrimmedNonEmptyString.make(roots.map((root) => root.alias).join(" + ")),
        workspaceRoot: roots[0]!.sourcePath,
        workspaceConfig: { roots },
      })
      .pipe(Effect.mapError(projectFailure));
    return created.id;
  },
);

const launchesThread = McpToolAccess.startsThreads(
  (input: Tool.Parameters<typeof ProjectToolkit.tools.t3_thread_launch>) => input,
  (input, { runtimeMode, interactionMode, linkOrigin }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const context = yield* readCaller();
      const { caller } = context;
      // A retry with the same key replays the first launch: the ids derive
      // from the caller and the key, and the launch service replays a
      // command it already accepted.
      const commandId =
        input.clientRequestId === undefined
          ? yield* newCommandId()
          : yield* launchCommandId(scope.requestNamespace, input.clientRequestId);
      const threadId = ThreadId.make(commandId);
      const messageId = MessageId.make(commandId);
      const attachments = input.attachments ?? [];
      if (input.generateTitle === true && !input.message?.trim() && attachments.length === 0)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Title generation requires a message or attachments. No thread was created.",
        });
      const schemaProblem =
        input.outputSchema === undefined
          ? null
          : outputRequestProblem(input.outputSchema, {
              text: input.message ?? "",
              attachments: input.attachments,
            });
      if (schemaProblem !== null || (input.outputSchema !== undefined && !input.message?.trim()))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: schemaProblem ?? "outputSchema needs a message that asks for the result.",
        });
      if (attachments.some((attachment) => !Claims.attachmentIsPendingUpload(attachment)))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "A new thread accepts only pending attachment uploads.",
        });
      const targetSelectorCount =
        (input.projectId !== undefined ? 1 : 0) +
        (input.projectIds !== undefined ? 1 : 0) +
        (input.repositoryKeys !== undefined ? 1 : 0);
      const hasExplicitRepos = targetSelectorCount > 0;
      if (targetSelectorCount > 1)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Specify only one of projectId, projectIds, or repositoryKeys.",
        });
      if (input.scratch === true && (hasExplicitRepos || input.workspaceStrategy !== undefined))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "scratch:true picks its own project and folder; omit projectId, projectIds, repositoryKeys, and workspaceStrategy.",
        });
      const isScratchLaunch =
        input.scratch === true || (!hasExplicitRepos && input.tagId !== undefined);
      if (isScratchLaunch && input.workspaceStrategy !== undefined)
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            "Launching a scratch thread with tagId picks its own folder; omit workspaceStrategy.",
        });
      const canonicalScratchTagId =
        isScratchLaunch && input.tagId !== undefined
          ? yield* validateCanonicalScratchTagId(input.tagId)
          : undefined;
      const projectId = isScratchLaunch
        ? (yield* ManagedProjectFolders.ManagedProjectFolders.pipe(
            Effect.flatMap((folders) => folders.ensureScratchProject),
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: error.message,
                }),
            ),
          )).projectId
        : input.projectIds !== undefined || input.repositoryKeys !== undefined
          ? yield* resolveLaunchTargetsToProjectId({
              commandId,
              projectIds: input.projectIds,
              repositoryKeys: input.repositoryKeys,
            })
          : yield* resolveProjectId(context, input.projectId);
      const routeDecisionStoreOption = yield* Effect.serviceOption(
        PeerRouteDecisionStore.PeerRouteDecisionStore,
      );
      const sqlOption = yield* Effect.serviceOption(SqlClient.SqlClient);
      const routeDecisions = Option.isSome(routeDecisionStoreOption)
        ? routeDecisionStoreOption.value
        : yield* PeerRouteDecisionStore.makeStore(sqlOption);
      const decisionKey =
        input.clientRequestId === undefined
          ? undefined
          : `launch:${scope.requestNamespace}\0${input.clientRequestId}`;

      const executeLaunch = Effect.gen(function* () {
        // A retry of an accepted launch replays it: it keeps the model it started
        // with and skips the checks only a new launch needs, which the project
        // may no longer pass, such as a base branch deleted since.
        const launched =
          input.clientRequestId === undefined
            ? null
            : yield* context.threads.getThreadShell(threadId).pipe(Effect.mapError(unavailable));
        const launchedModel =
          launched === null || launched.deletedAt !== null ? undefined : launched.modelSelection;
        const replaying = launchedModel !== undefined;
        if (launched !== null && replaying && launched.projectId !== projectId)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A launch retry must use the original project.",
          });

        // Auto-route top-level launches (e.g. Bot Ship tasks) when a requested model is not available
        // locally but lives on a reachable linked environment with a matching repository.
        const peerModelCatalogOption = yield* Effect.serviceOption(
          PeerModelCatalogService.PeerModelCatalogService,
        );
        const peerForwardingOption = yield* Effect.serviceOption(PeerForwarding.PeerForwarding);
        const callerIsLinked =
          scope.client?.linked === true ||
          (caller?.linkOrigin !== undefined && linkOriginIsFenced(caller.linkOrigin));
        const { workspaceContextMode: _omittedWorkspaceContextMode, ...forwardableInput } = input;
        const pinnedDecision =
          !replaying && decisionKey !== undefined
            ? yield* routeDecisions.get(decisionKey)
            : undefined;
        if (
          !replaying &&
          pinnedDecision?.kind === "remote" &&
          Option.isSome(peerForwardingOption)
        ) {
          const replayedRemote = yield* peerForwardingOption.value.call(
            scope,
            ProjectToolkit.tools.t3_thread_launch,
            pinnedDecision.environmentId,
            {
              ...forwardableInput,
              environmentId: pinnedDecision.environmentId,
              ...(pinnedDecision.scratch === true
                ? { scratch: true }
                : {
                    projectId: pinnedDecision.remoteProjectId,
                    projectIds: undefined,
                    repositoryKeys: undefined,
                  }),
              ...(pinnedDecision.remotePrompt === undefined
                ? {}
                : { message: pinnedDecision.remotePrompt }),
              ...(pinnedDecision.providerInstanceId !== undefined &&
              pinnedDecision.model !== undefined
                ? {
                    modelSelection: {
                      instanceId: pinnedDecision.providerInstanceId,
                      model: pinnedDecision.model,
                      ...(pinnedDecision.options === undefined
                        ? {}
                        : { options: pinnedDecision.options }),
                    },
                  }
                : {}),
            },
          );
          return yield* notifyAfterRemoteLaunch(
            input,
            pinnedDecision.environmentId,
            replayedRemote,
          ).pipe(Effect.orElseSucceed(() => replayedRemote));
        }
        if (
          !replaying &&
          input.modelSelection !== undefined &&
          !callerIsLinked &&
          scope.linkedEnvironments !== false &&
          Option.isSome(peerModelCatalogOption) &&
          Option.isSome(peerForwardingOption)
        ) {
          const [localProviders, settings, quotaSources, nowDate, localProjectForScope] =
            yield* Effect.all([
              ProviderRegistry.ProviderRegistry.pipe(
                Effect.flatMap((registry) => registry.getProviders),
              ),
              ServerSettings.ServerSettingsService.pipe(
                Effect.flatMap((svc) => svc.getSettings),
                Effect.orElseSucceed(() => undefined),
              ),
              Effect.serviceOption(UsageLimitSources.UsageLimitSources).pipe(
                Effect.flatMap(
                  Option.match({
                    onNone: () => Effect.succeed([] as UsageLimitSourceSnapshots),
                    onSome: (svc) =>
                      svc.current.pipe(Effect.orElseSucceed(() => [] as UsageLimitSourceSnapshots)),
                  }),
                ),
              ),
              DateTime.now,
              Project.ProjectService.pipe(
                Effect.flatMap((projects) => projects.getById(projectId)),
                Effect.map(Option.getOrUndefined),
                Effect.orElseSucceed(() => undefined),
              ),
            ]);
          const nowMs = DateTime.toEpochMillis(nowDate);
          const requested = input.modelSelection;
          const localCwd =
            input.workspaceStrategy?.type === "existing_worktree"
              ? input.workspaceStrategy.worktreePath
              : localProjectForScope?.workspaceRoot;
          const scopedLocalProviders = OrchestrationMcp.withWorkspaceModels(
            localProviders,
            localCwd,
          );
          const localCandidates = scopedLocalProviders.map((provider) => {
            const models = provider.models.map((model) =>
              serverProviderModelToCatalogModel({
                provider,
                model,
                isFavorite: false,
                usageLimitSources: quotaSources,
                now: nowMs,
              }),
            );
            if (
              !models.some((entry) => entry.slug === requested.model) &&
              OrchestrationMcp.modelCatalogSwitchedByOptions(
                provider,
                requested.model,
                requested.options,
              ) !== undefined
            ) {
              models.push({
                slug: requested.model,
                name: requested.model,
                quotaStatus: resolveProviderQuotaStatus({
                  provider,
                  model: requested.model,
                  usageLimitSources: quotaSources,
                  now: nowMs,
                }),
              });
            }
            const quotaStatus = resolveProviderQuotaStatus({
              provider,
              model: null,
              usageLimitSources: quotaSources,
              now: nowMs,
            });
            const unavailableReasons = sanitizeProviderUnavailableReasons({
              provider,
              orchestrationCapable: true,
              quotaExhausted: quotaStatus === "exhausted",
            });
            return {
              provider,
              models,
              enabledForProject: provider.enabled,
              orchestrationCapable: true,
              executable: unavailableReasons.length === 0,
              quotaStatus,
              unavailableReasons,
            };
          });
          const localDirect = scopedLocalProviders.find((candidate) => {
            if (
              candidate.instanceId !== requested.instanceId ||
              !candidate.enabled ||
              !candidate.installed ||
              candidate.status === "error" ||
              candidate.auth.status === "unauthenticated"
            ) {
              return false;
            }
            const supportsRequested =
              candidate.models.length === 0 ||
              candidate.models.some(
                (model) =>
                  model.slug === requested.model ||
                  model.aliases?.some(
                    (alias) => alias.toLowerCase() === requested.model.toLowerCase(),
                  ),
              ) ||
              OrchestrationMcp.modelCatalogSwitchedByOptions(
                candidate,
                requested.model,
                requested.options,
              ) !== undefined;
            if (!supportsRequested) return false;
            return (
              resolveProviderQuotaStatus({
                provider: candidate,
                model: requested.model,
                usageLimitSources: quotaSources,
                now: nowMs,
              }) !== "exhausted"
            );
          });
          if (localDirect === undefined) {
            const explicitLocalInstanceId = scopedLocalProviders.some(
              (candidate) => candidate.instanceId === requested.instanceId,
            )
              ? requested.instanceId
              : undefined;
            const peerCatalogs = (yield* peerModelCatalogOption.value
              .listPeerCatalogs({ search: requested.model })
              .pipe(Effect.orElseSucceed(() => ({ environments: [] as const })))).environments;
            const candidateEnvIds = executableRemoteCandidateEnvironmentIds({
              requestedModel: requested.model,
              explicitProviderInstanceId: explicitLocalInstanceId,
              peerCatalogs,
            });
            const projectService = yield* Project.ProjectService;
            const repoResolver = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
            const repoMatch =
              !isScratchLaunch &&
              input.projectIds === undefined &&
              input.repositoryKeys === undefined &&
              candidateEnvIds.length > 1
                ? yield* resolveMatchingRepoEnvironments({
                    scope,
                    sourceProjectId: projectId,
                    candidateEnvironmentIds: candidateEnvIds,
                    forwarding: peerForwardingOption.value,
                    projects: projectService,
                    repositoryIdentities: repoResolver,
                  })
                : undefined;
            const routed = selectCrossEnvironmentModelCandidate({
              requestedModel: requested.model,
              explicitProviderInstanceId: explicitLocalInstanceId,
              localCandidates,
              peerCatalogs,
              peerModelRoutingPriority: settings?.peerModelRoutingPriority ?? [],
              matchingRepoEnvironmentIds: repoMatch?.matchingRepoEnvironmentIds,
            });
            if (routed.kind === "remote") {
              let remoteProjectId: ProjectId | undefined =
                repoMatch?.remoteProjectIdByEnvironment.get(routed.environmentId);
              let remotePromptMessage = input.message;
              let attachedLocalDiff:
                | import("@t3tools/contracts").DelegatedTaskAttachedLocalDiff
                | undefined;
              if (!isScratchLaunch) {
                if (input.projectIds !== undefined || input.repositoryKeys !== undefined) {
                  return yield* new OrchestratorMcpFailure({
                    code: "invalid_request",
                    message: `Model "${requested.model}" runs on linked environment "${routed.environmentLabel}", which cannot auto-map peerless multi-repo launches. Pass environmentId: "${routed.environmentId}" explicitly.`,
                  });
                }
                if (remoteProjectId === undefined) {
                  if (
                    localProjectForScope !== undefined &&
                    (localProjectForScope.workspaceConfig?.roots.length ?? 0) >= 2
                  ) {
                    return yield* new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: `Model "${requested.model}" runs on linked environment "${routed.environmentLabel}", and multi-root project "${localProjectForScope.title}" cannot be mapped automatically. Pass environmentId and projectId for "${routed.environmentLabel}".`,
                    });
                  }
                  const repositoryIdentity =
                    localProjectForScope === undefined
                      ? undefined
                      : ((yield* repoResolver.resolve(localProjectForScope.workspaceRoot)) ??
                        localProjectForScope.repositoryIdentity ??
                        undefined);
                  if (repositoryIdentity === undefined) {
                    return yield* new OrchestratorMcpFailure({
                      code: "target_required",
                      message: `Model "${requested.model}" runs on linked environment "${routed.environmentLabel}", but the source project has no Git repository identity to match there. Pass environmentId: "${routed.environmentId}" and target projectId explicitly.`,
                    });
                  }
                  const remoteRows: Array<ProjectListRow> = [];
                  let cursor: number | null = 0;
                  while (cursor !== null) {
                    const listed: Tool.Success<typeof ProjectToolkit.tools.t3_project_list> =
                      yield* peerForwardingOption.value.call(
                        scope,
                        ProjectToolkit.tools.t3_project_list,
                        routed.environmentId,
                        { cursor, limit: 100 },
                      );
                    remoteRows.push(...listed.projects);
                    cursor = listed.nextCursor;
                  }
                  const matches = projectsWithRepository(remoteRows, repositoryIdentity);
                  if (matches.length !== 1) {
                    return yield* new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message:
                        matches.length === 0
                          ? `Model "${requested.model}" runs on linked environment "${routed.environmentLabel}", but no project there has repository ${repositoryIdentity.canonicalKey}.`
                          : `Model "${requested.model}" runs on linked environment "${routed.environmentLabel}", where multiple projects match ${repositoryIdentity.canonicalKey}: ${matches.map((entry) => `${entry.title} (${entry.id})`).join(", ")}. Pass environmentId and projectId explicitly.`,
                    });
                  }
                  remoteProjectId = matches[0]!.id;
                }
                // Only skip dirty-checkout protection for worktrees explicitly confirmed independent of local edits.
                const isConfirmedIndependentWorktree =
                  input.workspaceStrategy?.type === "worktree" &&
                  input.workspaceStrategy.startFromOrigin === true;
                if (!isConfirmedIndependentWorktree && input.message?.trim()) {
                  const workspacePrep = yield* prepareRemoteWorkspaceContext({
                    parentThreadId: caller?.id,
                    parentThread: caller,
                    sourceProjectId: projectId,
                    targetEnvironmentLabel: routed.environmentLabel,
                    basePrompt: input.message,
                    workspaceContextMode: input.workspaceContextMode,
                    toolName: "t3_thread_launch",
                  });
                  remotePromptMessage = workspacePrep.remotePrompt;
                  attachedLocalDiff = workspacePrep.attachedLocalDiff;
                }
              }
              if (decisionKey !== undefined) {
                yield* routeDecisions.pin(decisionKey, {
                  kind: "remote",
                  environmentId: routed.environmentId,
                  environmentLabel: routed.environmentLabel,
                  providerInstanceId: routed.providerInstanceId,
                  model: routed.model,
                  ...(requested.options === undefined ? {} : { options: requested.options }),
                  sourceProjectId: projectId,
                  ...(remoteProjectId === undefined ? {} : { remoteProjectId }),
                  ...(isScratchLaunch ? { scratch: true } : {}),
                  ...(attachedLocalDiff === undefined
                    ? {}
                    : { attachedLocalDiff, remotePrompt: remotePromptMessage }),
                });
              }
              const remoteExit = yield* Effect.exit(
                peerForwardingOption.value.call(
                  scope,
                  ProjectToolkit.tools.t3_thread_launch,
                  routed.environmentId,
                  {
                    ...forwardableInput,
                    environmentId: routed.environmentId,
                    ...(isScratchLaunch
                      ? { scratch: true }
                      : {
                          projectId: remoteProjectId,
                          projectIds: undefined,
                          repositoryKeys: undefined,
                        }),
                    ...(remotePromptMessage === undefined ? {} : { message: remotePromptMessage }),
                    modelSelection: {
                      instanceId: routed.providerInstanceId,
                      model: routed.model,
                      ...(requested.options === undefined ? {} : { options: requested.options }),
                    },
                  },
                ),
              );
              if (Exit.isFailure(remoteExit)) {
                const causeError = remoteExit.cause.reasons.find((reason) => reason._tag === "Fail")
                  ?.error as OrchestratorMcpFailure | undefined;
                if (
                  causeError !== undefined &&
                  isLaunchDefinitelyNotDispatched(causeError) &&
                  decisionKey !== undefined
                ) {
                  yield* routeDecisions.clear(decisionKey);
                }
                return yield* Effect.failCause(remoteExit.cause);
              }
              return yield* notifyAfterRemoteLaunch(
                input,
                routed.environmentId,
                remoteExit.value,
              ).pipe(Effect.orElseSucceed(() => remoteExit.value));
            }
            if (routed.kind === "unavailable") {
              return yield* new OrchestratorMcpFailure({
                code: "provider_unavailable",
                message: `Model "${requested.model}" cannot run right now (${routed.canonical.reason}).`,
              });
            }
          }
        }
        const project =
          replaying && input.workspaceStrategy?.type !== "existing_worktree"
            ? undefined
            : yield* Project.ProjectService.pipe(
                Effect.flatMap((projects) => projects.getById(projectId)),
                Effect.mapError(unavailable),
                Effect.flatMap(
                  Option.match({
                    onNone: () =>
                      Effect.fail(
                        new OrchestratorMcpFailure({
                          code: "invalid_request",
                          message: "The project was not found.",
                        }),
                      ),
                    onSome: Effect.succeed,
                  }),
                ),
              );
        const projectSettings =
          replaying || project === undefined
            ? undefined
            : yield* ServerSettings.ServerSettingsService.pipe(
                Effect.flatMap((settings) => settings.getSettings),
                Effect.mapError(unavailable),
                Effect.map(
                  (settings) => resolveProjectSettings(settings, projectId, project).settings,
                ),
              );
        const mainBranchOnly =
          projectSettings !== undefined &&
          worktreeMainBranchOnly(projectSettings, input.delegatedFrom !== undefined);
        let workspaceStrategy: OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined;
        if (project !== undefined && input.workspaceStrategy?.type === "existing_worktree") {
          workspaceStrategy = {
            ...input.workspaceStrategy,
            worktreePath: yield* projectWorktreePath(
              project.workspaceRoot,
              input.workspaceStrategy.worktreePath,
            ),
          };
        } else if (input.workspaceStrategy?.type === "worktree") {
          const isMultiRootProject =
            project !== undefined && (project.workspaceConfig?.roots.length ?? 0) >= 2;
          if (isMultiRootProject) {
            // Multi-root projects use a neutral workspaceRoot; pass explicit baseRef as sharedBaseRef
            // and let WorkspaceProvisioner resolve per-root defaults without git-probing the neutral dir.
            const sharedBaseRef =
              input.workspaceStrategy.sharedBaseRef ?? input.workspaceStrategy.baseRef;
            workspaceStrategy = {
              ...input.workspaceStrategy,
              baseRef: input.workspaceStrategy.baseRef ?? sharedBaseRef ?? GitRefName.make("HEAD"),
              ...(sharedBaseRef === undefined ? {} : { sharedBaseRef }),
            };
          } else if (input.workspaceStrategy.baseRef !== undefined) {
            workspaceStrategy = {
              ...input.workspaceStrategy,
              baseRef: input.workspaceStrategy.baseRef,
            };
          } else if (replaying) {
            workspaceStrategy = {
              ...input.workspaceStrategy,
              baseRef: GitRefName.make("HEAD"),
            };
          } else if (project !== undefined) {
            const remoteDefault = yield* resolveRemoteDefaultBranch(project.workspaceRoot);
            let baseRef: typeof GitRefName.Type;
            if (
              remoteDefault !== null &&
              (!mainBranchOnly || isMainOrMasterBranch(remoteDefault.branchName))
            ) {
              baseRef = remoteDefault.ref;
            } else {
              const fallback = yield* defaultWorktreeStrategy(project.workspaceRoot, {
                mainBranchOnly,
              });
              baseRef =
                fallback?.type === "worktree"
                  ? fallback.baseRef
                  : (remoteDefault?.ref ?? GitRefName.make("HEAD"));
            }
            workspaceStrategy = {
              ...input.workspaceStrategy,
              baseRef,
            };
          }
        } else {
          workspaceStrategy = input.workspaceStrategy;
        }
        // The thread runs in this folder, whose own provider config can add models and options.
        const cwd =
          workspaceStrategy?.type === "existing_worktree"
            ? workspaceStrategy.worktreePath
            : project?.workspaceRoot;
        let validatedModelSelection = input.modelSelection;
        if (!replaying && input.modelSelection !== undefined) {
          const requestedSelection = input.modelSelection;
          const { instanceId, model } = requestedSelection;
          const registry = yield* ProviderRegistry.ProviderRegistry;
          const validateSelection = Effect.fn("mcp.validateLaunchModelSelection")(function* (
            providers: ReadonlyArray<ServerProvider>,
          ): Effect.fn.Return<ModelSelection, OrchestratorMcpFailure> {
            const provider = OrchestrationMcp.withWorkspaceModels(providers, cwd).find(
              (candidate) => candidate.instanceId === instanceId,
            );
            // Checked with the same provider snapshot that validates the options below.
            yield* refuseAgentModePick({
              callerRuntimeMode: context.limits.runtimeMode,
              picked: requestedSelection.options,
              descriptors: providerOptionDescriptors(provider),
              held:
                caller?.modelSelection.instanceId === instanceId
                  ? caller.modelSelection.options
                  : undefined,
            });
            if (provider === undefined) return requestedSelection;
            const optionCatalogModel = OrchestrationMcp.modelCatalogSwitchedByOptions(
              provider,
              model,
              requestedSelection.options,
            );
            if (optionCatalogModel === undefined) {
              yield* OrchestrationMcp.requireAdvertisedModel(provider, model);
            }
            const savedOptions =
              requestedSelection.options === undefined && projectSettings !== undefined
                ? OrchestrationMcp.savedModelOptions(projectSettings, provider, model)
                : undefined;
            if (savedOptions !== undefined) return { ...requestedSelection, options: savedOptions };
            const options = yield* OrchestrationMcp.validateModelOptions(
              provider,
              model,
              requestedSelection.options,
              optionCatalogModel,
            );
            return options === undefined || options === requestedSelection.options
              ? requestedSelection
              : { ...requestedSelection, options };
          });
          const checked = validateSelection(yield* registry.getProviders);
          validatedModelSelection = yield* cwd === undefined
            ? checked
            : checked.pipe(
                Effect.catchIf(
                  (error) => error.code === "model_unavailable" || error.code === "invalid_request",
                  () =>
                    Project.ProjectService.pipe(
                      Effect.flatMap((projects) => projects.workspaceScanDirectory(cwd)),
                      Effect.flatMap((scanCwd) =>
                        registry.refreshWorkspaceSnapshot({ instanceId, cwd, scanCwd }),
                      ),
                      Effect.flatMap(validateSelection),
                    ),
                ),
              );
        }
        // An outside caller that names no workspace follows the new-threads-in-a-worktree
        // default, as the composer does.
        const requestedStrategy =
          workspaceStrategy === undefined &&
          caller === undefined &&
          project !== undefined &&
          projectSettings !== undefined &&
          (projectSettings.defaultThreadEnvMode ??
            (yield* projectFileThreadEnvMode(project.workspaceRoot))) === "worktree"
            ? (project.workspaceConfig?.roots.length ?? 0) >= 2
              ? { type: "worktree" as const, baseRef: GitRefName.make("HEAD") }
              : yield* defaultWorktreeStrategy(project.workspaceRoot, { mainBranchOnly })
            : workspaceStrategy;
        // An omitted startFromOrigin follows the new-worktree setting, as the composer and
        // t3_worktree_handoff do. Otherwise a stale local branch silently becomes the base.
        const strategy =
          projectSettings !== undefined &&
          requestedStrategy?.type === "worktree" &&
          requestedStrategy.startFromOrigin === undefined
            ? {
                ...requestedStrategy,
                startFromOrigin: projectSettings.newWorktreesStartFromOrigin,
              }
            : requestedStrategy;
        // Reject unresolved base refs and blocked branch names before accepting a launch; worktree provisioning happens later.
        if (!replaying && strategy?.type === "worktree")
          yield* ThreadLaunch.ThreadLaunchService.pipe(
            Effect.flatMap((launches) =>
              launches.checkWorktreeBase({ projectId, workspaceStrategy: strategy }),
            ),
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: `${error.message} No thread was created. ${worktreeCheckHint(error, strategy)}`,
                }),
            ),
          );
        const usageLimitSources = Option.getOrUndefined(
          yield* Effect.serviceOption(UsageLimitSources.UsageLimitSources),
        );
        const quotaSources: UsageLimitSourceSnapshots = usageLimitSources
          ? yield* usageLimitSources.current
          : [];
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        // A caller outside a thread has nothing to inherit, so it starts with the
        // project's effective defaults, as the composer does. Its mode stays
        // within the ceiling it was approved with.
        const projectDefaults = caller === undefined ? projectSettings : undefined;
        const models = projectDefaults && {
          settings: projectDefaults,
          providers: yield* ProviderRegistry.ProviderRegistry.pipe(
            Effect.flatMap((registry) => registry.getProviders),
          ),
        };
        const resolvedSelection =
          launchedModel ??
          validatedModelSelection ??
          caller?.modelSelection ??
          (models
            ? resolveNewThreadModelSelection({
                defaultSelection: replaceHiddenModel(
                  models,
                  projectId,
                  models.settings.defaultModelSelection,
                ),
                fallbackSelection: replaceHiddenModel(
                  models,
                  projectId,
                  models.settings.fallbackModelSelection,
                ),
                ...models,
                projectId,
                now,
                usageLimitSources: quotaSources,
              }).selection
            : null) ??
          undefined;
        if (resolvedSelection === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Pass modelSelection: the project has no default model. orchestrator_capabilities lists providers and models.",
          });
        // A caller's own selection is inherited as it is, like a delegated task's.
        const modelSelection =
          !replaying &&
          OrchestrationMcp.isAgentCaller(scope) &&
          (validatedModelSelection !== undefined || caller === undefined)
            ? OrchestrationMcp.agentStartedSelection(
                resolvedSelection,
                yield* (yield* ProviderRegistry.ProviderRegistry).getProviders,
                cwd,
              )
            : resolvedSelection;
        let startedRuntimeMode =
          projectDefaults !== undefined && input.runtimeMode === undefined
            ? yield* resolveRuntimeMode(runtimeMode, projectDefaults.defaultRuntimeMode).pipe(
                Effect.orElseSucceed(() => runtimeMode),
              )
            : runtimeMode;
        if (!replaying) {
          const providers = yield* (yield* ProviderRegistry.ProviderRegistry).getProviders;
          const selectedProvider = providers.find(
            (provider) => provider.instanceId === modelSelection.instanceId,
          );
          if (input.delegatedFrom !== undefined || input.workflowRun !== undefined) {
            const exhausted = exhaustedProviderQuota({
              provider: selectedProvider,
              model: modelSelection.model,
              usageLimitSources: quotaSources,
              now,
            });
            if (exhausted !== undefined) {
              return yield* new OrchestratorMcpFailure({
                code: "provider_unavailable",
                message: `Provider ${modelSelection.instanceId} (model ${modelSelection.model}) cannot run this ${
                  input.workflowRun !== undefined ? "workflow step" : "delegated task"
                }: ${exhaustedQuotaReason(exhausted)}`,
              });
            }
          }
          startedRuntimeMode = yield* resolveRuntimeMode(startedRuntimeMode, input.runtimeMode, {
            modelSelection,
            supportedRuntimeModes: selectedProvider?.supportedRuntimeModes,
          });
        }
        // Optional automatic memory handoff when Router Bot launches a thread and auto mode is enabled.
        let launchMessageText = input.message ?? "";
        if (
          launchMessageText.trim().length > 0 &&
          McpInvocationContext.isBotCaller(scope) &&
          !launchMessageText.includes("<bot_memory_handoff")
        ) {
          const botMemoryOpt = yield* Effect.serviceOption(BotMemoryService.BotMemoryService);
          if (Option.isSome(botMemoryOpt)) {
            const packed = yield* botMemoryOpt.value
              .packForHandoff({
                query: launchMessageText,
                ...(input.title === undefined ? {} : { title: input.title }),
                projectId,
                tagIds: input.tagId === undefined ? undefined : [input.tagId],
                mode: "auto",
                targetThreadId: threadId,
              })
              .pipe(Effect.orElseSucceed(() => null));
            if (packed !== null && packed.block.length > 0) {
              launchMessageText = `${packed.block}\n\n${launchMessageText}`;
            }
          }
        }
        const decodedAgent =
          input.agent === undefined
            ? undefined
            : yield* decodeAgentSnapshot(input.agent).pipe(
                Effect.tapError((cause) =>
                  Effect.logWarning("Invalid agent snapshot in t3_thread_launch", { cause }),
                ),
                Effect.mapError(
                  () =>
                    new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: "Invalid agent snapshot.",
                    }),
                ),
              );
        const launchedFrom = McpInvocationContext.callerThread(scope);
        const result = yield* ThreadMessageIntake.launchThread({
          commandId,
          threadId,
          projectId,
          title: firstLineTitle(input.title) ?? input.title,
          ...(input.generateTitle === undefined ? {} : { generateTitle: input.generateTitle }),
          ...(input.generateTitle === true ? {} : { titleRenamed: true }),
          modelSelection,
          runtimeMode: startedRuntimeMode,
          interactionMode,
          // A worker gets its caller's tools as they are now; later changes stay with the caller.
          ...(caller?.toolOverrides === undefined ? {} : { toolOverrides: caller.toolOverrides }),
          workspaceStrategy: strategy ?? { type: "root" },
          // A blank message is no message: clients that fill every optional field send "".
          ...(!launchMessageText.trim() && attachments.length === 0
            ? {}
            : {
                initialMessage: {
                  messageId,
                  ...(caller === undefined ? {} : { senderThreadId: caller.id }),
                  // A linked environment's agent has no thread here; the link names it.
                  ...(caller === undefined && scope.client?.senderThread !== undefined
                    ? { linkedSender: scope.client.senderThread }
                    : {}),
                  text: launchMessageText,
                  attachments,
                  ...(input.outputSchema === undefined ? {} : { outputSchema: input.outputSchema }),
                },
              }),
          createdBy: "agent",
          creationSource: "mcp",
          ...(decodedAgent === undefined ? {} : { agent: decodedAgent }),
          ...(linkOrigin === undefined ? {} : { linkOrigin }),
          // Kept only alongside linkOrigin: thread.create drops it otherwise.
          ...(input.delegatedFrom === undefined
            ? {}
            : {
                delegatedFrom: {
                  environmentId: input.delegatedFrom.environmentId,
                  threadId: input.delegatedFrom.threadId,
                  title: input.delegatedFrom.title,
                  ...(scope.budgetAdmission === "owner" ? { budgetAdmission: true as const } : {}),
                },
              }),
          ...(launchedFrom === undefined ? {} : { launchedFrom }),
          // A link's word for it, like `delegatedFrom`: nothing else may name a run.
          ...(linkOrigin === undefined || input.workflowRun === undefined
            ? {}
            : { workflowRun: input.workflowRun }),
        }).pipe(
          Effect.mapError((error) => {
            if (error._tag === "AttachmentClaimError") {
              return new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error.message,
              });
            }
            if (error._tag === "ThreadManagementProviderInstanceDisabledError") {
              return new OrchestratorMcpFailure({
                code: "invalid_request",
                message: error.message,
              });
            }
            // The administrator's ceiling refuses the mode; say so rather than "unavailable".
            if (error._tag === "ThreadLaunchError" && isAboveCeilingError(error.cause)) {
              return new OrchestratorMcpFailure({
                code: "invalid_request",
                message: error.cause.message,
              });
            }
            if (error._tag === "ThreadLaunchError" && isMissingRequiredToolsError(error.cause)) {
              return new OrchestratorMcpFailure({
                code: "provider_unavailable",
                message: error.cause.message,
              });
            }
            return unavailable();
          }),
        );
        const thread = result.projection.thread;
        if (canonicalScratchTagId !== undefined && !replaying) {
          yield* context.threads
            .dispatch({
              type: "thread.setScratchTags",
              commandId: CommandId.make(`${commandId}:scratch-tags`),
              threadId: thread.id,
              tagIds: [canonicalScratchTagId],
              source: "manual",
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message:
                      error instanceof Error
                        ? error.message
                        : "Could not apply scratch tag to the launched thread.",
                  }),
              ),
            );
        }
        const run = result.projection.runs.find((run) => run.userMessageId === messageId);
        if (scope.thread !== undefined) {
          const settingsService = yield* ServerSettings.ServerSettingsService;
          const currentSettings = yield* settingsService.getSettings.pipe(
            Effect.orElseSucceed(() => null),
          );
          const callerThreadId = scope.thread.threadId;
          if (
            currentSettings !== null &&
            currentSettings.botEnabled &&
            (currentSettings.botThreadId === callerThreadId || isBotLaneThreadId(callerThreadId))
          ) {
            yield* watchBotLaunchedThreadInSettings({
              settingsService,
              currentSettings,
              threadId: thread.id,
            });
            const laneService = yield* Effect.serviceOption(
              BotSupervisionLaneService.BotSupervisionLaneService,
            );
            if (
              Option.isSome(laneService) &&
              typeof laneService.value.recordBotLaunchedThread === "function"
            ) {
              yield* laneService.value
                .recordBotLaunchedThread({
                  threadId: thread.id,
                  suppressCompletionWake: input.notifyOnCompletion === false,
                  notifiedRunId: input.notifyOnCompletion === true ? (run?.id ?? null) : null,
                })
                .pipe(Effect.ignore);
            }
          }
        }
        const link = McpInvocationContext.threadLinkFor(scope, thread.id, thread.title);
        if (input.notifyOnCompletion === true && caller !== undefined && run !== undefined)
          yield* (yield* LaunchNotices.LaunchNotices).watch({
            callerId: caller.id,
            environmentId: null,
            threadId: thread.id,
            projectId: thread.projectId,
            runId: run.id,
            link: link ?? null,
          });
        return {
          threadId: thread.id,
          link,
          projectId: thread.projectId,
          modelSelection: thread.modelSelection,
          runId: run?.id ?? null,
          status: run?.status ?? null,
        };
      });
      return yield* decisionKey === undefined
        ? executeLaunch
        : routeDecisions.withKeyLock(decisionKey, executeLaunch);
    }),
  // The launched thread carries the caller's link, if it has one.
  "stamped",
);

export const layer = McpToolAccess.toLayer(ProjectToolkit, {
  t3_branch_issues_list: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const service = yield* BranchIssueService.BranchIssueService;
      return yield* service.list(input).pipe(Effect.mapError(unavailable));
    }),
  ),
  t3_branch_issue_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const service = yield* BranchIssueService.BranchIssueService;
      return yield* service.read(input).pipe(Effect.mapError(unavailable));
    }),
  ),
  t3_branch_issues_update: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const service = yield* BranchIssueService.BranchIssueService;
      return yield* service.update(input).pipe(Effect.mapError(unavailable));
    }),
  ),
  t3_thread_launch: McpToolAccess.afterForwarding(
    launchesThread,
    (input, environmentId, launched) =>
      notifyAfterRemoteLaunch(input, environmentId, launched).pipe(
        Effect.orElseSucceed(() => launched),
      ),
  ),
  t3_thread_import: McpToolAccess.startsThreads(
    (input) => input,
    (input, { runtimeMode, interactionMode, linkOrigin }) =>
      Effect.gen(function* () {
        // The receiving half of a move, which only arrives over a link.
        const scope = yield* McpInvocationContext.McpInvocationContext;
        if (scope.client?.linked !== true)
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a linked environment moving a thread here can import one.",
          });
        if (input.messages.some((message) => Option.isNone(DateTime.make(message.createdAt))))
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Every message needs a createdAt that is a date.",
          });
        // An imported attachment must be a pending upload of this move; claiming anything else
        // would let a linked environment reference another thread's files.
        if (
          input.messages.some((message) =>
            (message.attachments ?? []).some(
              (attachment) =>
                parseThreadSegmentFromAttachmentId(attachment.attachmentId) !==
                PENDING_ATTACHMENT_THREAD_SEGMENT,
            ),
          )
        )
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Imported attachments must be pending uploads from t3_attachment_prepare_upload.",
          });
        const projects = yield* access;
        const project = yield* projects
          .getById(input.projectId)
          .pipe(Effect.mapError(unavailable), Effect.map(Option.getOrUndefined));
        if (project === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "The project was not found.",
          });
        if (input.subagentBranches?.length && input.bundle === undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "Subagent branches require a Git bundle.",
          });
        if (input.worktreePath !== undefined && input.bundle !== undefined)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "A bundle lands in a new worktree; omit worktreePath.",
          });
        const worktreePath =
          input.worktreePath === undefined
            ? undefined
            : yield* projectWorktreePath(project.workspaceRoot, input.worktreePath);
        const cwd = worktreePath ?? project.workspaceRoot;
        const registry = yield* ProviderRegistry.ProviderRegistry;
        // Settings may be absent in a minimal test harness; the move still resolves on the
        // provider flags alone, so a failed read must not fail the import.
        const settings = yield* Effect.serviceOption(ServerSettings.ServerSettingsService).pipe(
          Effect.flatMap(
            Option.match({
              onNone: () => Effect.undefined,
              onSome: (service) => service.getSettings.pipe(Effect.orElseSucceed(() => undefined)),
            }),
          ),
        );
        const projectSettings =
          settings === undefined
            ? undefined
            : resolveProjectSettings(settings, input.projectId, project);
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        // The source machine's instance or model may not exist here, so map the selection onto
        // one of this machine's providers before anything reads it.
        const resolveSelection = (candidates: ReadonlyArray<ServerProvider>) =>
          resolveImportedModelSelection({
            requested: input.modelSelection,
            providers: OrchestrationMcp.withWorkspaceModels(candidates, cwd),
            ...(settings === undefined ? {} : { settings }),
            ...(projectSettings === undefined ? {} : { projectSettings }),
            projectId: input.projectId,
            now,
          });
        let providers = yield* registry.getProviders;
        let resolvedModelSelection = resolveSelection(providers).modelSelection;
        if (runtimeMode !== "full-access" && resolvedModelSelection.options?.length) {
          const workspaceSnapshot = providers
            .find((candidate) => candidate.instanceId === resolvedModelSelection.instanceId)
            ?.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
          if (workspaceSnapshot === undefined) {
            const scanCwd = yield* projects.workspaceScanDirectory(cwd);
            providers = yield* registry.refreshWorkspaceSnapshot({
              instanceId: resolvedModelSelection.instanceId,
              cwd,
              scanCwd,
            });
            resolvedModelSelection = resolveSelection(providers).modelSelection;
          }
        }
        const provider = OrchestrationMcp.withWorkspaceModels(providers, cwd).find(
          (candidate) => candidate.instanceId === resolvedModelSelection.instanceId,
        );
        yield* refuseAgentModePick({
          callerRuntimeMode: runtimeMode,
          picked: resolvedModelSelection.options,
          descriptors: providerOptionDescriptors(provider),
          held: undefined,
        });
        // A mode this provider does not offer steps down, so the thread shows what it runs in.
        const offeredMode = yield* resolveRuntimeMode(runtimeMode, undefined, {
          modelSelection: resolvedModelSelection,
          supportedRuntimeModes: provider?.supportedRuntimeModes,
        });
        const imports = yield* ThreadImportService.ThreadImportService;
        const handoffs = yield* HandoffImport.HandoffImport;
        const bundle = input.bundle;
        const workspace =
          bundle === undefined
            ? undefined
            : handoffs.applyBundle({
                project,
                handoffId: input.source.handoffId,
                bundle,
                subagentBranches: input.subagentBranches,
                uploadOwner: McpInvocationContext.pendingUploadOwner(scope),
                fenced: linkOrigin !== undefined && linkOriginIsFenced(linkOrigin),
              });
        return yield* imports
          .importThread({
            ...input,
            modelSelection: resolvedModelSelection,
            ...(worktreePath === undefined ? {} : { worktreePath }),
            runtimeMode: offeredMode,
            interactionMode,
            linkOrigin,
            ...(workspace === undefined ? {} : { workspace }),
          })
          .pipe(
            Effect.mapError((error) =>
              error._tag === "OrchestratorMcpFailure"
                ? error
                : new OrchestratorMcpFailure({
                    code:
                      error._tag === "ThreadImportProjectMismatchError" ||
                      error._tag === "ThreadImportOtherLinkError" ||
                      error._tag === "ThreadImportAttachmentError"
                        ? "invalid_request"
                        : "orchestration_error",
                    message: error.message,
                  }),
            ),
          );
      }),
    // A moved thread carries the link that moved it, like a launch.
    "stamped",
  ),
  t3_project_list: McpToolAccess.afterForwarding(
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const projects = yield* access;
        const scope = yield* McpInvocationContext.McpInvocationContext;
        // Identities are resolved: linked environments find this side's project by repository.
        const page = yield* projects
          .listPage({ cursor: input.cursor ?? 0, limit: input.limit ?? 20 })
          .pipe(Effect.mapError(unavailable));
        if (scope.thread !== undefined)
          return { ...page, projects: page.projects.map(agentProjectRow) };
        return { ...page, projects: page.projects.map(yield* withSavedProjectSettings) };
      }),
    ),
    (_input, _environmentId, listed) =>
      Effect.map(McpInvocationContext.McpInvocationContext, (scope) =>
        scope.thread === undefined
          ? listed
          : { ...listed, projects: listed.projects.map(agentProjectRow) },
      ),
  ),
  t3_project_read: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const projects = yield* access;
      const result = yield* projects.getById(input.projectId).pipe(Effect.mapError(unavailable));
      if (Option.isNone(result))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "The project was not found.",
        });
      return (yield* withSavedProjectSettings)(result.value);
    }),
  ),
  t3_project_create: McpToolAccess.writesEnvironment(
    ({ workspaceRoot: suppliedRoot, ...input }) =>
      Effect.gen(function* () {
        const workspaceRoot =
          suppliedRoot ??
          input.workspaceConfig?.roots.find((root) => root.defaultSelected)?.sourcePath;
        const projects = yield* Project.ProjectService;
        if (workspaceRoot === undefined) {
          // Only updates record model defaults; reject defaults that creation would silently drop.
          if (
            (input.scripts?.length ?? 0) > 0 ||
            (input.trackedFolders?.length ?? 0) > 0 ||
            input.createWorkspaceRootIfMissing !== undefined ||
            (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
          )
            return yield* new OrchestratorMcpFailure({
              code: "invalid_request",
              message:
                "A project started from its title takes only a title; set scripts or defaultModelSelection afterwards with t3_project_update.",
            });
          const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
          const created = yield* folders
            .createNamedProject({
              name: input.title,
              ...(input.scripts === undefined ? {} : { scripts: input.scripts }),
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code: "orchestration_error",
                    message: error.message,
                  }),
              ),
            );
          const project = yield* projects
            .getById(created.projectId)
            .pipe(
              Effect.mapError(unavailable),
              Effect.flatMap(
                Option.match({ onNone: () => Effect.fail(unavailable()), onSome: Effect.succeed }),
              ),
            );
          return {
            ...(yield* withSavedProjectSettingsAfterCreate)(project),
            ...(created.commitError === undefined ? {} : { commitError: created.commitError }),
          };
        }
        if (input.defaultModelSelection !== undefined && input.defaultModelSelection !== null)
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message:
              "Creating a project does not set its default model; set defaultModelSelection afterwards with t3_project_update.",
          });
        const commandId = yield* newCommandId();
        const created = yield* projects
          .create({ ...input, workspaceRoot, commandId, projectId: ProjectId.make(commandId) })
          .pipe(Effect.mapError(projectFailure));
        return (yield* withSavedProjectSettingsAfterCreate)(created);
      }),
    // Linked work may bring the repository it works in; an existing
    // registered workspace is still refused.
    { linkedCallers: "allowed" },
  ),
  t3_project_update: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const projects = yield* Project.ProjectService;
      const updated = yield* projects
        .update({ ...input, commandId: yield* newCommandId() })
        .pipe(Effect.mapError(projectFailure));
      return (yield* withSavedProjectSettings)(updated);
    }),
  ),
  t3_project_delete: McpToolAccess.writesEnvironment((input) =>
    Effect.gen(function* () {
      const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
      if (yield* folders.isScratchProject(input.projectId))
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message:
            '"No project" is the built-in scratch project and cannot be deleted through MCP. The user can remove it in Settings.',
        });
      const projects = yield* Project.ProjectService;
      const clones = yield* ProjectCloneTracker.ProjectCloneTracker;
      return yield* mutateProjectWithClone(projects, clones, {
        ...input,
        type: "project.delete",
        commandId: yield* newCommandId(),
      }).pipe(Effect.mapError(projectFailure));
    }),
  ),
  t3_project_clone: McpToolAccess.writesEnvironment(
    (input) =>
      Effect.gen(function* () {
        const repositories = yield* Repositories.SourceControlRepositoryService;
        // Agents' MCP calls have their own long budget, and an aborted call interrupts git.
        return yield* repositories.cloneRepository(input, { timeoutMs: null }).pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error.detail,
              }),
          ),
        );
      }),
    // An existing destination is never adopted.
    { linkedCallers: "allowed" },
  ),
});
