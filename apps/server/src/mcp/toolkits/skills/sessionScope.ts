import {
  DEFAULT_SERVER_SETTINGS,
  type EffectiveSkill,
  type EffectiveSkillDisabledReason,
  type EnvironmentId,
  isEnvironmentAllowedByPropagation,
  type OrchestrationV2AppThread,
  type OrchestrationV2ThreadShell,
  type Project,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  type SkillDefinition,
  type SkillId,
  type SkillRelease,
  type SkillSyncedState,
  type TagId,
  type TagRegistrySnapshot,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import {
  type EffectiveSkillsResult,
  type ExternalEffectiveSkillInput,
  type LocalSkillPackage,
  normalizeEffectiveSkillProviderKind,
  resolveEffectiveSkills,
} from "@t3tools/shared/effectiveSkills";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../../config.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as ProviderInstanceRegistry from "../../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettingsService from "../../../serverSettings.ts";
import {
  applyAgentSkillsScopeToEffective,
  resolveThreadEffectiveTags,
} from "../../../skills/EffectiveSkillResolver.ts";
import type * as SkillManager from "../../../skills/SkillManager.ts";
import * as SkillSyncStore from "../../../skills/SkillSyncStore.ts";
import * as TagService from "../../../tags/TagService.ts";
import type * as McpInvocationContext from "../../McpInvocationContext.ts";

const PROJECT_SKILL_SCOPES: ReadonlySet<string> = new Set(["project", "repo", "local"]);
const HARD_SCOPE_DISABLED_REASONS: ReadonlySet<EffectiveSkillDisabledReason> = new Set([
  "propagation-denied",
  "environment-out-of-scope",
  "tag-out-of-scope",
  "pending-tags",
]);
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const INTERNAL_SKILL_DIR_PATTERN =
  /(?:^|\/)skills\/(versions|active|baselines|projections|staging|backups|tools)(?:\/([^/]+))?(?:\/|$)/i;

export const PROPAGATION_POLICY_UI_ONLY_MESSAGE =
  "Relaxing skill propagation policy or scope boundaries via MCP is not permitted; propagation permissions must be confirmed by the user in the UI.";

export function hasForbiddenSkillMutationPayload(operation: unknown): boolean {
  let candidate = operation;
  if (typeof candidate === "string") {
    try {
      candidate = JSON.parse(candidate) as unknown;
    } catch {
      return false;
    }
  }
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    return false;
  }
  const record = candidate as Record<string, unknown>;
  if (
    "propagation" in record ||
    "scope" in record ||
    "propagationPolicy" in record ||
    "skillSyncBridgeOptIn" in record
  ) {
    return true;
  }
  const type = typeof record.type === "string" ? record.type.toLowerCase() : "";
  if (
    type.includes("propagation") ||
    type.includes("scope") ||
    type === "updatepolicyorscope" ||
    type === "skills.updatepolicyorscope"
  ) {
    return true;
  }
  if (Array.isArray(record.operations)) {
    return record.operations.some(hasForbiddenSkillMutationPayload);
  }
  return false;
}

export interface SessionSkillServices {
  readonly serverSettings: Option.Option<ServerSettingsService.ServerSettingsService["Service"]>;
  readonly tagService: Option.Option<TagService.TagService["Service"]>;
  readonly projectionStore: Option.Option<ProjectionStore.ProjectionStoreV2["Service"]>;
  readonly threadManagement: Option.Option<
    ThreadManagementService.ThreadManagementService["Service"]
  >;
  readonly projectService: Option.Option<ProjectService.ProjectService["Service"]>;
  readonly providerInstanceRegistry: Option.Option<
    ProviderInstanceRegistry.ProviderInstanceRegistry["Service"]
  >;
  readonly providerRegistry: Option.Option<ProviderRegistry.ProviderRegistry["Service"]>;
  readonly serverConfig: Option.Option<ServerConfig.ServerConfig["Service"]>;
  readonly managedFolders: Option.Option<ManagedProjectFolders.ManagedProjectFolders["Service"]>;
  readonly repositoryIdentityResolver: Option.Option<
    RepositoryIdentityResolver.RepositoryIdentityResolver["Service"]
  >;
  readonly fileSystem: Option.Option<FileSystem.FileSystem>;
  readonly path: Option.Option<Path.Path>;
}

export const captureSessionSkillServices: Effect.Effect<SessionSkillServices> = Effect.gen(
  function* () {
    return {
      serverSettings: yield* Effect.serviceOption(ServerSettingsService.ServerSettingsService),
      tagService: yield* Effect.serviceOption(TagService.TagService),
      projectionStore: yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2),
      threadManagement: yield* Effect.serviceOption(
        ThreadManagementService.ThreadManagementService,
      ),
      projectService: yield* Effect.serviceOption(ProjectService.ProjectService),
      providerInstanceRegistry: yield* Effect.serviceOption(
        ProviderInstanceRegistry.ProviderInstanceRegistry,
      ),
      providerRegistry: yield* Effect.serviceOption(ProviderRegistry.ProviderRegistry),
      serverConfig: yield* Effect.serviceOption(ServerConfig.ServerConfig),
      managedFolders: yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders),
      repositoryIdentityResolver: yield* Effect.serviceOption(
        RepositoryIdentityResolver.RepositoryIdentityResolver,
      ),
      fileSystem: yield* Effect.serviceOption(FileSystem.FileSystem),
      path: yield* Effect.serviceOption(Path.Path),
    };
  },
);

export interface ResolvedSessionSkills {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly syncedState: SkillSyncedState;
  readonly definitionsById: ReadonlyMap<SkillId, SkillDefinition>;
  readonly releasesByKey: ReadonlyMap<string, SkillRelease>;
  readonly effective: EffectiveSkillsResult;
  readonly effectiveManagedById: ReadonlyMap<SkillId, EffectiveSkill>;
  readonly thread: OrchestrationV2AppThread | OrchestrationV2ThreadShell | null;
  readonly activeTagIds: ReadonlySet<TagId>;
}

function normalizePathForComparison(value: string): string {
  const trimmed = value.trim().replaceAll("\\", "/");
  return trimmed.length > 1 ? trimmed.replace(/\/+$/g, "") : trimmed;
}

function isPathInside(parent: string, child: string): boolean {
  const normalizedParent = normalizePathForComparison(parent);
  const normalizedChild = normalizePathForComparison(child);
  if (normalizedParent.length === 0 || normalizedChild.length === 0) return false;
  if (normalizedParent === "/") return normalizedChild.startsWith("/");
  return normalizedChild === normalizedParent || normalizedChild.startsWith(`${normalizedParent}/`);
}

function stripFileUrlPrefix(value: string): string {
  if (!value.toLowerCase().startsWith("file://")) return value;
  try {
    const pathname = decodeURIComponent(new URL(value).pathname);
    return /^\/[a-zA-Z]:\//.test(pathname) ? pathname.slice(1) : pathname;
  } catch {
    return value;
  }
}

export function looksLikeLocalSkillLocator(locator: string): boolean {
  const trimmed = locator.trim();
  if (trimmed.length === 0) return false;
  return (
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith(".\\") ||
    trimmed.startsWith("..\\") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    trimmed.toLowerCase().startsWith("file://")
  );
}

export function isRelativeLocalSkillLocator(locator: string): boolean {
  const trimmed = locator.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.toLowerCase().startsWith("file://")) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.hostname.length > 0 && parsed.hostname.toLowerCase() !== "localhost") {
        return true;
      }
      const pathname = decodeURIComponent(parsed.pathname);
      const unwrapped = /^\/[a-zA-Z]:\//.test(pathname) ? pathname.slice(1) : pathname;
      return !/^(\/|[a-zA-Z]:[\\/])/.test(unwrapped);
    } catch {
      return true;
    }
  }
  if (
    trimmed === "~" ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("\\") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed)
  ) {
    return false;
  }
  return looksLikeLocalSkillLocator(trimmed);
}

export interface PathResolutionOptions {
  readonly includeStagingBase?: boolean;
}

function inferProviderKindFromInstanceId(instanceId: ProviderInstanceId): ProviderDriverKind {
  const lower = String(instanceId).toLowerCase();
  if (lower === "claudeagent" || lower.startsWith("claude")) {
    return "claudeAgent" as ProviderDriverKind;
  }
  if (lower === "codex" || lower.startsWith("codex")) {
    return "codex" as ProviderDriverKind;
  }
  if (lower === "pi" || lower.startsWith("pi:") || lower.startsWith("pi-")) {
    return "pi" as ProviderDriverKind;
  }
  if (lower === "antigravity" || lower.startsWith("antigravity")) {
    return "antigravity" as ProviderDriverKind;
  }
  if (lower === "opencode" || lower.startsWith("opencode")) {
    return "opencode" as ProviderDriverKind;
  }
  if (lower === "cursor" || lower.startsWith("cursor")) {
    return "cursor" as ProviderDriverKind;
  }
  return "acp" as ProviderDriverKind;
}

function extractProviderSnapshotSkills(input: {
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
  readonly providerInstanceId: ProviderInstanceId;
  readonly threadCwds: ReadonlyArray<string>;
  readonly skillsRoots: ReadonlyArray<string>;
}): {
  readonly projectSkills: ReadonlyArray<ExternalEffectiveSkillInput>;
  readonly providerNativeSkills: ReadonlyArray<ExternalEffectiveSkillInput>;
} {
  const provider = input.providers?.find((entry) => entry.instanceId === input.providerInstanceId);
  if (provider === undefined) {
    return { projectSkills: [], providerNativeSkills: [] };
  }
  const normalizedThreadCwds = new Set(input.threadCwds.map(normalizePathForComparison));
  const workspaceSnapshot =
    normalizedThreadCwds.size === 0
      ? undefined
      : provider.workspaceSnapshots?.find((snapshot) =>
          normalizedThreadCwds.has(normalizePathForComparison(snapshot.cwd)),
        );
  const rawSkills = workspaceSnapshot?.skills ?? provider.skills;
  const projectSkills: Array<ExternalEffectiveSkillInput> = [];
  const providerNativeSkills: Array<ExternalEffectiveSkillInput> = [];

  for (const skill of rawSkills) {
    if (!skill.enabled) continue;
    if (input.skillsRoots.some((root) => isPathInside(root, skill.path))) continue;
    const isProjectSkill =
      skill.scope !== undefined
        ? PROJECT_SKILL_SCOPES.has(skill.scope.toLowerCase())
        : input.threadCwds.some((cwd) => isPathInside(cwd, skill.path));
    const entry: ExternalEffectiveSkillInput = {
      name: skill.name,
      ...(skill.description === undefined ? {} : { description: skill.description }),
      packageDir: skill.path,
      disableModelInvocation: skill.userInvocationOnly === true,
      userInvocable: skill.userInvocable ?? true,
    };
    if (isProjectSkill) {
      projectSkills.push(entry);
    } else {
      providerNativeSkills.push(entry);
    }
  }

  return { projectSkills, providerNativeSkills };
}

function isLoopbackOrAbsentOrigin(origin: string | undefined): boolean {
  if (origin === undefined || origin.trim().length === 0) return true;
  try {
    const parsed = new URL(origin);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function isLocalExecutionAvailable(scope: McpInvocationContext.McpInvocationScope): boolean {
  return (
    scope.client === undefined &&
    scope.thread !== undefined &&
    scope.thread.localExecutionAvailable !== false &&
    isLoopbackOrAbsentOrigin(scope.origin)
  );
}

export function isHardScopeGateFailure(reason: EffectiveSkillDisabledReason | undefined): boolean {
  return reason !== undefined && HARD_SCOPE_DISABLED_REASONS.has(reason);
}

export function isPropagationAllowedForEnv(
  definition: SkillDefinition,
  environmentId: EnvironmentId,
  settings: ServerSettings,
): boolean {
  return (
    definition.deleted.value === null &&
    isEnvironmentAllowedByPropagation(definition.propagation.value, environmentId, {
      peerTrusted: true,
      bridgeOptedIn: settings.skillSyncBridgeOptIn === true,
    })
  );
}

export function isPropagationAllowedForLinkedPeer(
  definition: SkillDefinition,
  selfEnvironmentId: EnvironmentId,
  peerEnvironmentId: EnvironmentId | undefined,
): boolean {
  if (definition.deleted.value !== null) return false;
  const policy = definition.propagation.value;
  if (policy.mode === "local-only") return false;
  if (policy.mode === "selected-environments") {
    return (
      peerEnvironmentId !== undefined &&
      peerEnvironmentId !== selfEnvironmentId &&
      policy.environmentIds.includes(peerEnvironmentId)
    );
  }
  return true;
}

export function isUnrestrictedFullAccessCaller(
  scope: McpInvocationContext.McpInvocationScope,
  thread: OrchestrationV2AppThread | OrchestrationV2ThreadShell | null,
): boolean {
  if (scope.client !== undefined) {
    return scope.client.access === "full-access" && scope.client.linked !== true;
  }
  if (scope.thread === undefined || thread === null || thread.deletedAt !== null) {
    return false;
  }
  return (
    thread.runtimeMode === "full-access" &&
    thread.interactionMode === "default" &&
    thread.lineage.sideChat !== true &&
    thread.lineage.readOnlyWorkspace !== true
  );
}

export interface SkillExportLocation {
  readonly skillId: SkillId;
  readonly directory: string;
  readonly entryName: string;
}

export type InternalSkillStorageTarget =
  | { readonly kind: "skill"; readonly area: string; readonly skillId: SkillId }
  | { readonly kind: "reserved"; readonly area: string };

const expandAndResolvePathCandidates = Effect.fn(
  "SkillsSessionScope.expandAndResolvePathCandidates",
)(function* (
  rawPath: string,
  services: SessionSkillServices,
  options?: PathResolutionOptions,
): Effect.fn.Return<ReadonlySet<string>> {
  const candidates = new Set<string>();
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return candidates;
  const home = yield* HostProcess.HomeDirectory;
  const expanded = expandHomePath(stripFileUrlPrefix(trimmed), home);

  candidates.add(normalizePathForComparison(trimmed));
  candidates.add(normalizePathForComparison(expanded));

  if (Option.isSome(services.path)) {
    const pathService = services.path.value;
    const resolvedTargets = [pathService.resolve(expanded)];
    if (
      options?.includeStagingBase === true &&
      Option.isSome(services.serverConfig) &&
      !pathService.isAbsolute(expanded)
    ) {
      resolvedTargets.push(
        pathService.resolve(
          services.serverConfig.value.stateDir,
          "skills",
          "staging",
          "_",
          expanded.replaceAll("\\", "/"),
        ),
      );
    }
    for (const resolved of resolvedTargets) {
      candidates.add(normalizePathForComparison(resolved));
      if (Option.isSome(services.fileSystem)) {
        const fileSystem = services.fileSystem.value;
        const real = yield* fileSystem
          .realPath(resolved)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (real !== undefined) {
          candidates.add(normalizePathForComparison(real));
        }
        const parentReal = yield* fileSystem.realPath(pathService.dirname(resolved)).pipe(
          Effect.map((dir) => pathService.join(dir, pathService.basename(resolved))),
          Effect.orElseSucceed(() => undefined),
        );
        if (parentReal !== undefined) {
          candidates.add(normalizePathForComparison(parentReal));
        }
      }
    }
  }

  return candidates;
});

const resolveStateSkillsRoots = Effect.fn("SkillsSessionScope.resolveStateSkillsRoots")(function* (
  services: SessionSkillServices,
): Effect.fn.Return<ReadonlyArray<string>> {
  const roots = new Set<string>();
  if (Option.isSome(services.serverConfig) && Option.isSome(services.path)) {
    const pathService = services.path.value;
    const stateDir = services.serverConfig.value.stateDir;
    const rawRoot = pathService.join(stateDir, "skills");
    roots.add(normalizePathForComparison(rawRoot));
    if (Option.isSome(services.fileSystem)) {
      const fileSystem = services.fileSystem.value;
      const realRoot = yield* fileSystem
        .realPath(rawRoot)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (realRoot !== undefined) {
        roots.add(normalizePathForComparison(realRoot));
      }
      const realStateDir = yield* fileSystem
        .realPath(stateDir)
        .pipe(Effect.orElseSucceed(() => undefined));
      if (realStateDir !== undefined) {
        roots.add(normalizePathForComparison(pathService.join(realStateDir, "skills")));
      }
    }
  }
  return [...roots];
});

export const resolveInternalSkillStorageTarget = Effect.fn(
  "SkillsSessionScope.resolveInternalSkillStorageTarget",
)(function* (
  rawPath: string,
  services: SessionSkillServices,
  options?: PathResolutionOptions,
): Effect.fn.Return<InternalSkillStorageTarget | null> {
  const candidates = yield* expandAndResolvePathCandidates(rawPath, services, options);
  if (candidates.size === 0) return null;
  const stateSkillsRoots = yield* resolveStateSkillsRoots(services);

  for (const candidate of candidates) {
    for (const root of stateSkillsRoots) {
      if (!isPathInside(root, candidate)) continue;
      const relative = candidate.slice(root.length).replace(/^\/+/, "");
      const [area, segment] = relative.split("/");
      if (area === "versions" || area === "active" || area === "baselines") {
        return segment !== undefined && segment.length > 0
          ? { kind: "skill", area, skillId: SkillSyncStore.legacySkillIdToSkillId(segment) }
          : { kind: "reserved", area };
      }
      if (area !== undefined && area.length > 0) {
        return { kind: "reserved", area };
      }
      return { kind: "reserved", area: "skills" };
    }
    const patternMatch = INTERNAL_SKILL_DIR_PATTERN.exec(candidate);
    if (patternMatch !== null) {
      const area = patternMatch[1]!.toLowerCase();
      const segment = patternMatch[2];
      if (
        (area === "versions" || area === "active" || area === "baselines") &&
        segment !== undefined &&
        segment.length > 0
      ) {
        return { kind: "skill", area, skillId: SkillSyncStore.legacySkillIdToSkillId(segment) };
      }
      return { kind: "reserved", area };
    }
  }

  return null;
});

export const isAncestorOfInternalSkillStorage = Effect.fn(
  "SkillsSessionScope.isAncestorOfInternalSkillStorage",
)(function* (
  rawPath: string,
  services: SessionSkillServices,
  options?: PathResolutionOptions,
): Effect.fn.Return<boolean> {
  const candidates = yield* expandAndResolvePathCandidates(rawPath, services, options);
  if (candidates.size === 0) return false;
  const stateSkillsRoots = yield* resolveStateSkillsRoots(services);
  for (const candidate of candidates) {
    for (const root of stateSkillsRoots) {
      if (isPathInside(candidate, root)) {
        return true;
      }
    }
  }
  return false;
});

function collectExportLocations(
  syncedState: SkillSyncedState,
  extraExports?: ReadonlyArray<SkillExportLocation>,
): ReadonlyArray<SkillExportLocation> {
  const locations: Array<SkillExportLocation> = [];
  for (const installation of syncedState.installations) {
    for (const cliExport of installation.cliExports) {
      locations.push({
        skillId: installation.skillId,
        directory: cliExport.directory,
        entryName: cliExport.entryName,
      });
    }
  }
  if (extraExports !== undefined) {
    for (const entry of extraExports) {
      locations.push(entry);
    }
  }
  return locations;
}

export const findExportOwnerSkillId = Effect.fn("SkillsSessionScope.findExportOwnerSkillId")(
  function* (
    rawPath: string,
    syncedState: SkillSyncedState,
    services: SessionSkillServices,
    extraExports?: ReadonlyArray<SkillExportLocation>,
    options?: PathResolutionOptions,
  ): Effect.fn.Return<SkillId | null> {
    const candidates = yield* expandAndResolvePathCandidates(rawPath, services, options);
    if (candidates.size === 0) return null;
    for (const entry of collectExportLocations(syncedState, extraExports)) {
      const exportDir = Option.isSome(services.path)
        ? services.path.value.join(entry.directory, entry.entryName)
        : `${entry.directory.replace(/[\\/]+$/, "")}/${entry.entryName}`;
      const exportRoots = yield* expandAndResolvePathCandidates(exportDir, services);
      for (const candidate of candidates) {
        for (const exportRoot of exportRoots) {
          if (isPathInside(exportRoot, candidate)) {
            return entry.skillId;
          }
        }
      }
    }
    return null;
  },
);

export const findExportOwnerSkillIdsOverlappingPath = Effect.fn(
  "SkillsSessionScope.findExportOwnerSkillIdsOverlappingPath",
)(function* (
  rawPath: string,
  syncedState: SkillSyncedState,
  services: SessionSkillServices,
  extraExports?: ReadonlyArray<SkillExportLocation>,
  options?: PathResolutionOptions,
): Effect.fn.Return<ReadonlyArray<SkillId>> {
  const candidates = yield* expandAndResolvePathCandidates(rawPath, services, options);
  if (candidates.size === 0) return [];
  const owners = new Set<SkillId>();
  for (const entry of collectExportLocations(syncedState, extraExports)) {
    if (owners.has(entry.skillId)) continue;
    const exportDir = Option.isSome(services.path)
      ? services.path.value.join(entry.directory, entry.entryName)
      : `${entry.directory.replace(/[\\/]+$/, "")}/${entry.entryName}`;
    const exportRoots = yield* expandAndResolvePathCandidates(exportDir, services);
    let matched = false;
    for (const candidate of candidates) {
      for (const exportRoot of exportRoots) {
        if (isPathInside(exportRoot, candidate) || isPathInside(candidate, exportRoot)) {
          owners.add(entry.skillId);
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
  }
  return [...owners];
});

export const resolveSessionSkills = Effect.fn("SkillsSessionScope.resolveSessionSkills")(function* (
  services: SessionSkillServices,
  skillManager: SkillManager.SkillManager["Service"],
  scope: McpInvocationContext.McpInvocationScope,
  existingSyncedState?: SkillSyncedState,
): Effect.fn.Return<ResolvedSessionSkills, import("@t3tools/contracts").SkillManagerError> {
  const syncedState = existingSyncedState ?? (yield* skillManager.listSyncedState);
  const environmentId = syncedState.environmentId ?? scope.environmentId;
  const settings = Option.isSome(services.serverSettings)
    ? yield* services.serverSettings.value.getSettings.pipe(
        Effect.orElseSucceed(() => DEFAULT_SERVER_SETTINGS),
      )
    : DEFAULT_SERVER_SETTINGS;
  const tagSnapshot: TagRegistrySnapshot = Option.isSome(services.tagService)
    ? yield* services.tagService.value.snapshot.pipe(
        Effect.orElseSucceed((): TagRegistrySnapshot => ({ tags: [], repositoryTags: [] })),
      )
    : { tags: [], repositoryTags: [] };

  let thread: OrchestrationV2AppThread | OrchestrationV2ThreadShell | null = null;
  let providerKind: ProviderDriverKind = "acp" as ProviderDriverKind;
  if (scope.thread !== undefined) {
    const threadId = scope.thread.threadId;
    if (Option.isSome(services.projectionStore)) {
      thread = yield* services.projectionStore.value
        .getThread(threadId)
        .pipe(Effect.orElseSucceed(() => null));
    }
    if (thread === null && Option.isSome(services.threadManagement)) {
      const threadManagement = services.threadManagement.value;
      thread = yield* threadManagement.getThreadRecords(threadId, []).pipe(
        Effect.map((records): OrchestrationV2AppThread | OrchestrationV2ThreadShell | null => {
          return records.thread;
        }),
        Effect.catchCause(() =>
          threadManagement.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null)),
        ),
      );
    }
    const instance = Option.isSome(services.providerInstanceRegistry)
      ? yield* services.providerInstanceRegistry.value
          .getInstance(scope.thread.providerInstanceId)
          .pipe(Effect.orElseSucceed(() => undefined))
      : undefined;
    providerKind =
      instance?.driverKind ?? inferProviderKindFromInstanceId(scope.thread.providerInstanceId);
  }

  let project: Project | undefined;
  let isScratch = false;
  let activeTagIds: ReadonlySet<TagId> = new Set();

  if (thread !== null && thread.deletedAt === null) {
    project = Option.isSome(services.projectService)
      ? Option.getOrUndefined(
          yield* services.projectService.value
            .getById(thread.projectId)
            .pipe(Effect.orElseSucceed(() => Option.none())),
        )
      : undefined;
    isScratch = Option.isSome(services.managedFolders)
      ? yield* services.managedFolders.value
          .isScratchProject(thread.projectId)
          .pipe(Effect.orElseSucceed(() => false))
      : project !== undefined &&
          (project.workspaceConfig === undefined || project.workspaceConfig.roots.length === 0) &&
          Option.isSome(services.serverConfig) &&
          Option.isSome(services.path) &&
          Option.isSome(services.fileSystem)
        ? yield* ManagedProjectFolders.isScratchWorkspaceRoot(
            project.workspaceRoot,
            services.serverConfig.value.baseDir,
            services.path.value,
            services.fileSystem.value,
          ).pipe(Effect.orElseSucceed(() => false))
        : false;

    const repositoryIdentityResolver = Option.getOrUndefined(services.repositoryIdentityResolver);
    const resolvedTags = yield* resolveThreadEffectiveTags({
      thread,
      environmentId,
      tagSnapshot,
      project,
      isScratch,
      resolveRepositoryIdentity: repositoryIdentityResolver
        ? (workspaceRoot) => repositoryIdentityResolver.resolve(workspaceRoot)
        : undefined,
    });
    activeTagIds = resolvedTags.activeTagIds;
  }

  const skillsRoots: Array<string> = [];
  let versionsRoot: string | undefined;
  if (Option.isSome(services.serverConfig) && Option.isSome(services.path)) {
    const rawSkillsRoot = services.path.value.join(services.serverConfig.value.stateDir, "skills");
    versionsRoot = services.path.value.join(rawSkillsRoot, "versions");
    skillsRoots.push(rawSkillsRoot);
    if (Option.isSome(services.fileSystem)) {
      const canonicalRoot = yield* services.fileSystem.value
        .realPath(rawSkillsRoot)
        .pipe(Effect.orElseSucceed(() => rawSkillsRoot));
      if (canonicalRoot !== rawSkillsRoot) skillsRoots.push(canonicalRoot);
    }
  }

  const threadUnavailable = scope.thread !== undefined && thread?.deletedAt !== null;

  let projectSkills: ReadonlyArray<ExternalEffectiveSkillInput> = [];
  let providerNativeSkills: ReadonlyArray<ExternalEffectiveSkillInput> = [];
  if (
    scope.thread !== undefined &&
    !threadUnavailable &&
    Option.isSome(services.providerRegistry)
  ) {
    const providers = yield* services.providerRegistry.value.getProviders.pipe(
      Effect.orElseSucceed(() => undefined),
    );
    const threadCwd =
      thread?.worktreePath ?? project?.workspaceRoot ?? thread?.projectWorkspaceRoot ?? null;
    const threadCwds: Array<string> = [];
    if (threadCwd !== null) {
      threadCwds.push(threadCwd);
      if (Option.isSome(services.fileSystem)) {
        const canonicalCwd = yield* services.fileSystem.value
          .realPath(threadCwd)
          .pipe(Effect.orElseSucceed(() => threadCwd));
        if (canonicalCwd !== threadCwd) threadCwds.push(canonicalCwd);
      }
    }
    const extracted = extractProviderSnapshotSkills({
      providers,
      providerInstanceId: scope.thread.providerInstanceId,
      threadCwds,
      skillsRoots,
    });
    projectSkills = extracted.projectSkills;
    providerNativeSkills = extracted.providerNativeSkills;
  }

  const installationsBySkillId = new Map(
    syncedState.installations
      .filter((installation) => installation.environmentId === environmentId)
      .map((installation) => [installation.skillId, installation]),
  );
  const localPackages: ReadonlyArray<LocalSkillPackage> = syncedState.releases.map((release) => ({
    release,
    packageDir:
      versionsRoot !== undefined && Option.isSome(services.path)
        ? services.path.value.join(versionsRoot, release.skillId, release.digest)
        : `/skills/versions/${release.skillId}/${release.digest}`,
  }));
  const tagsById = new Map(tagSnapshot.tags.map((tag) => [tag.id, tag]));
  const projectId = thread !== null && thread.deletedAt === null ? thread.projectId : undefined;
  const threadToolOverrides =
    thread !== null && thread.deletedAt === null && "toolOverrides" in thread
      ? thread.toolOverrides
      : undefined;
  const threadAgentSkills =
    thread !== null && thread.deletedAt === null && "agent" in thread
      ? thread.agent?.skills
      : undefined;

  const rawEffective = applyAgentSkillsScopeToEffective(
    resolveEffectiveSkills({
      currentEnvironmentId: environmentId,
      peerTrusted: true,
      bridgeOptedIn: settings.skillSyncBridgeOptIn === true,
      provider: normalizeEffectiveSkillProviderKind(providerKind),
      definitions: syncedState.definitions,
      installationsBySkillId,
      localPackages,
      tagsById,
      activeTagIds,
      projectSkills,
      providerNativeSkills,
      environmentDisabledManagedSkillIds: settings.disabledManagedSkillIds,
      projectDisabledManagedSkillIds:
        projectId === undefined
          ? undefined
          : settings.projectSettingsOverrides[projectId]?.disabledManagedSkillIds,
      environmentDisabledSkills: settings.disabledSkills,
      projectDisabledSkills:
        projectId === undefined
          ? undefined
          : settings.projectSettingsOverrides[projectId]?.disabledSkills,
      threadToolOverrides,
    }),
    threadUnavailable ? undefined : threadAgentSkills,
    settings,
    projectId,
  );

  // Fail closed when a thread-scoped caller references a missing or deleted thread so disabled overrides are never skipped.
  const effective: EffectiveSkillsResult = threadUnavailable
    ? {
        skills: rawEffective.skills.map((skill) => ({
          ...skill,
          eligible: false,
          enabled: false,
          disabledReason:
            skill.disabledReason !== undefined && isHardScopeGateFailure(skill.disabledReason)
              ? skill.disabledReason
              : "environment-out-of-scope",
        })),
        enabledManaged: [],
        setFingerprint: "",
        contentFingerprint: "",
      }
    : rawEffective;

  const definitionsById = new Map(
    syncedState.definitions.map((definition) => [definition.id, definition]),
  );
  const releasesByKey = new Map(
    syncedState.releases.map((release) => [`${release.skillId}\0${release.digest}`, release]),
  );
  const effectiveManagedById = new Map(
    effective.skills
      .filter((skill) => skill.origin === "managed")
      .map((skill) => [skill.skillId, skill]),
  );

  return {
    environmentId,
    settings,
    syncedState,
    definitionsById,
    releasesByKey,
    effective,
    effectiveManagedById,
    thread,
    activeTagIds,
  };
});
