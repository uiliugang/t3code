import {
  canonicalJsonDigest,
  type EffectiveSkill,
  type EnvironmentId,
  type OrchestrationV2AppThread,
  type Project,
  type ProjectId,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type RepositoryIdentity,
  resolveActiveRepositoryBindings,
  resolveRepositoryKey,
  type ServerProvider,
  type ServerSettings,
  type SkillCliExport,
  type SkillDigest,
  type SkillId,
  type SkillSyncedState,
  type TagId,
  type TagRegistrySnapshot,
  type ToolScope,
} from "@t3tools/contracts";
import type { ProviderSyncedUserSkillsSnapshot } from "@t3tools/provider-core/server/driver";
import type { McpProviderManagedSkillsPlan } from "@t3tools/provider-core/server/mcpSession";
import {
  type ExternalEffectiveSkillInput,
  type LocalSkillPackage,
  normalizeEffectiveSkillProviderKind,
  resolveEffectiveSkills,
  resolveThreadEffectiveTagIds,
} from "@t3tools/shared/effectiveSkills";
import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import {
  managedSkillsWarmFingerprint,
  normalizeToolScopeForKey,
} from "../mcp/resolveAgentTools.ts";
import type * as SkillProjectionRegistry from "./SkillProjectionRegistry.ts";

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const CLAUDE_EXPORT_DIR_PATTERN = /(?:^|[\\/])\.claude[\\/]skills$/i;
const CODEX_EXPORT_DIR_PATTERN = /(?:^|[\\/])(?:\.agents|\.codex)[\\/]skills$/i;
const ANTIGRAVITY_EXPORT_DIR_PATTERN =
  /(?:^|[\\/])\.gemini[\\/](?:config|antigravity-cli)[\\/]skills$/i;
const PROJECT_SKILL_SCOPES: ReadonlySet<string> = new Set(["project", "repo", "local"]);
const FS_PROBE_CONCURRENCY = 16;

function normalizePathForComparison(value: string): string {
  const trimmed = value.trim().replaceAll("\\", "/");
  return trimmed.length > 1 ? trimmed.replace(/\/+$/g, "") : trimmed;
}

function isPathInside(parent: string, child: string): boolean {
  const normalizedParent = normalizePathForComparison(parent);
  const normalizedChild = normalizePathForComparison(child);
  if (normalizedParent.length === 0 || normalizedChild.length === 0) return false;
  return normalizedChild === normalizedParent || normalizedChild.startsWith(`${normalizedParent}/`);
}

function isClaudeCliExport(
  cliExport: SkillCliExport,
  providerInstanceId: ProviderInstanceId,
): boolean {
  if (cliExport.status !== "exported") return false;
  return (
    cliExport.targetId === providerInstanceId ||
    cliExport.targetId === "claude-user" ||
    cliExport.targetId.startsWith("claude") ||
    CLAUDE_EXPORT_DIR_PATTERN.test(cliExport.directory)
  );
}

function isCodexCliExport(
  cliExport: SkillCliExport,
  providerInstanceId: ProviderInstanceId,
): boolean {
  if (cliExport.status !== "exported") return false;
  return (
    cliExport.targetId === "directory:shared" ||
    cliExport.targetId === providerInstanceId ||
    cliExport.targetId === "codex-shared" ||
    cliExport.targetId.startsWith("codex") ||
    CODEX_EXPORT_DIR_PATTERN.test(cliExport.directory)
  );
}

function isAntigravityCliExport(
  cliExport: SkillCliExport,
  providerInstanceId: ProviderInstanceId,
): boolean {
  if (cliExport.status !== "exported") return false;
  return (
    cliExport.targetId === providerInstanceId ||
    cliExport.targetId === "antigravity" ||
    cliExport.targetId.startsWith("antigravity:") ||
    ANTIGRAVITY_EXPORT_DIR_PATTERN.test(cliExport.directory)
  );
}

interface ResolveThreadEffectiveTagsInput {
  readonly thread: Pick<
    OrchestrationV2AppThread,
    "projectId" | "workspace" | "workspaceConfiguration" | "scratchTags" | "inheritedTagIds"
  >;
  readonly environmentId: EnvironmentId;
  readonly tagSnapshot: TagRegistrySnapshot;
  readonly project?: Project | undefined;
  readonly isScratch?: boolean | undefined;
  readonly resolveRepositoryIdentity?:
    | ((workspaceRoot: string) => Effect.Effect<RepositoryIdentity | null | undefined>)
    | undefined;
}

export const resolveThreadEffectiveTags = Effect.fn(
  "EffectiveSkillResolver.resolveThreadEffectiveTags",
)(function* (input: ResolveThreadEffectiveTagsInput) {
  const tagsById = new Map(input.tagSnapshot.tags.map((tag) => [tag.id, tag]));
  const repositoryKeys = new Set<string>();
  const project = input.project;
  const singleRepoIdentity =
    project?.repositoryIdentity != null && (project.workspaceConfig?.roots.length ?? 0) <= 1
      ? project.repositoryIdentity
      : null;

  // Helper shares the enclosing resolveThreadEffectiveTags span.
  const addRepositoryPath = Effect.fnUntraced(function* (sourcePath: string) {
    let identity: RepositoryIdentity | null | undefined =
      singleRepoIdentity !== null &&
      project !== undefined &&
      normalizePathForComparison(sourcePath) === normalizePathForComparison(project.workspaceRoot)
        ? singleRepoIdentity
        : undefined;
    if (identity === undefined && input.resolveRepositoryIdentity !== undefined) {
      identity = yield* input
        .resolveRepositoryIdentity(sourcePath)
        .pipe(Effect.orElseSucceed(() => undefined));
    }
    repositoryKeys.add(
      resolveRepositoryKey({
        environmentId: input.environmentId,
        workspaceRoot: sourcePath,
        repositoryIdentity: identity,
      }),
    );
  });

  const bindings = input.thread.workspace?.bindings;
  if (bindings !== undefined && bindings.length > 0) {
    for (const binding of bindings) {
      yield* addRepositoryPath(binding.sourcePathAtBind);
    }
  } else {
    const roots = input.thread.workspaceConfiguration?.roots ?? project?.workspaceConfig?.roots;
    if (roots !== undefined && roots.length > 0) {
      for (const root of roots) {
        yield* addRepositoryPath(root.sourcePath);
      }
    } else if (project !== undefined && input.isScratch !== true) {
      yield* addRepositoryPath(project.workspaceRoot);
    }
  }

  const repositoryTagIds: Array<TagId> = [];
  if (repositoryKeys.size > 0) {
    for (const binding of resolveActiveRepositoryBindings(input.tagSnapshot)) {
      if (repositoryKeys.has(binding.repositoryKey)) {
        repositoryTagIds.push(binding.tagId);
      }
    }
  }

  // Only manual scratch tags authorize skills; auto-recommended tags never carry security scope.
  const scratchTagIds =
    input.thread.scratchTags?.source === "manual" ? input.thread.scratchTags.tagIds : [];
  const inheritedParentTagIds = input.thread.inheritedTagIds ?? [];

  const resolved = resolveThreadEffectiveTagIds({
    repositoryTagIds,
    scratchTagIds,
    inheritedParentTagIds,
    tagsById,
  });

  return {
    ...resolved,
    sortedActiveTagIds: Array.from(resolved.activeTagIds).sort(compareStrings),
  };
});

interface LegacySkillBindingHint {
  readonly skillId: SkillId;
  readonly targetId: string;
  readonly directory: string;
  readonly entryName: string;
}

interface EvaluateManagedSkillsInput {
  readonly environmentId: EnvironmentId;
  readonly providerInstanceId: ProviderInstanceId;
  readonly providerKind: ProviderDriverKind;
  readonly thread: OrchestrationV2AppThread;
  readonly settings: ServerSettings;
  readonly syncedState: SkillSyncedState;
  readonly tagSnapshot: TagRegistrySnapshot;
  readonly stateDir: string;
  readonly project?: Project | undefined;
  readonly isScratch?: boolean | undefined;
  readonly providers?: ReadonlyArray<ServerProvider> | undefined;
  readonly providerSyncedSkills?: ProviderSyncedUserSkillsSnapshot | undefined;
  readonly activeLeasedVersions?: ReadonlySet<string> | undefined;
  readonly legacyBindings?: ReadonlyArray<LegacySkillBindingHint> | undefined;
  readonly resolveRepositoryIdentity?:
    | ((workspaceRoot: string) => Effect.Effect<RepositoryIdentity | null | undefined>)
    | undefined;
  readonly fileSystem: FileSystem.FileSystem;
  readonly path: Path.Path;
}

interface EvaluatedManagedSkills {
  readonly providerKind: ReturnType<typeof normalizeEffectiveSkillProviderKind>;
  readonly nativeProjectionEntries: ReadonlyArray<{
    readonly skillId: SkillId;
    readonly digest: SkillDigest;
    readonly declaredName: string;
    readonly packageDir: string;
  }>;
  readonly previewPlan: McpProviderManagedSkillsPlan;
  readonly warmKey: string;
}

const canonicalFilePath = (
  fileSystem: FileSystem.FileSystem,
  pathApi: Pick<Path.Path, "join" | "dirname" | "basename" | "resolve">,
  filePath: string,
) =>
  fileSystem.realPath(filePath).pipe(
    Effect.catch(() =>
      fileSystem.realPath(pathApi.dirname(filePath)).pipe(
        Effect.map((realDir) => pathApi.join(realDir, pathApi.basename(filePath))),
        Effect.orElseSucceed(() => pathApi.resolve(filePath)),
      ),
    ),
  );

const canonicalDirectoryPath = (
  fileSystem: FileSystem.FileSystem,
  pathApi: Pick<Path.Path, "resolve">,
  dirPath: string,
) => fileSystem.realPath(dirPath).pipe(Effect.orElseSucceed(() => pathApi.resolve(dirPath)));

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
  const rawSkills =
    workspaceSnapshot !== undefined &&
    !(workspaceSnapshot.slashCommandsPending === true && workspaceSnapshot.skills.length === 0)
      ? workspaceSnapshot.skills
      : provider.skills;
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

function skillMatchesAgentScope(skill: EffectiveSkill, scope: ToolScope): boolean {
  const candidates = [
    skill.skillId,
    skill.declaredName,
    skill.invocationName,
    ...skill.aliases,
  ].map((name) => name.trim().toLowerCase());
  if (scope.mode === "inherit") {
    const excluded = new Set((scope.exclude ?? []).map((name) => name.trim().toLowerCase()));
    return !candidates.some((name) => excluded.has(name));
  }
  const included = new Set(scope.include.map((name) => name.trim().toLowerCase()));
  return candidates.some((name) => included.has(name));
}

function projectEnvDisabledReason(
  skill: EffectiveSkill,
  settings: ServerSettings,
  projectId: ProjectId | undefined,
): "disabled-by-project" | "disabled-by-environment" | undefined {
  const projectOverrides =
    projectId === undefined ? undefined : settings.projectSettingsOverrides[projectId];
  const projectDisabledManaged = projectOverrides?.disabledManagedSkillIds;
  const projectDisabledSkills = projectOverrides?.disabledSkills;
  const declaredKey = skill.declaredName.toLowerCase();
  const invocationKey = skill.invocationName.toLowerCase();

  const lookupProjectSkill = (): boolean | undefined => {
    if (projectDisabledSkills === undefined) return undefined;
    let byDeclared: boolean | undefined;
    let byInvocation: boolean | undefined;
    for (const [name, disabled] of Object.entries(projectDisabledSkills)) {
      if (typeof disabled !== "boolean") continue;
      const lowered = name.toLowerCase();
      if (lowered === declaredKey) byDeclared = disabled;
      else if (lowered === invocationKey) byInvocation = disabled;
    }
    return byDeclared ?? byInvocation;
  };

  if (skill.origin === "managed") {
    const projectById = projectDisabledManaged?.[skill.skillId];
    if (typeof projectById === "boolean") {
      return projectById ? "disabled-by-project" : undefined;
    }
  }

  const projectByName = lookupProjectSkill();
  if (projectByName !== undefined) {
    return projectByName ? "disabled-by-project" : undefined;
  }

  if (skill.origin === "managed" && settings.disabledManagedSkillIds.includes(skill.skillId)) {
    return "disabled-by-environment";
  }

  const envDisabledLower = new Set(settings.disabledSkills.map((name) => name.toLowerCase()));
  if (envDisabledLower.has(declaredKey) || envDisabledLower.has(invocationKey)) {
    return "disabled-by-environment";
  }
  return undefined;
}

export function applyAgentSkillsScopeToEffective(
  effective: ReturnType<typeof resolveEffectiveSkills>,
  scope: ToolScope | undefined,
  settings: ServerSettings,
  projectId: ProjectId | undefined,
): ReturnType<typeof resolveEffectiveSkills> {
  if (scope === undefined) return effective;
  const skills = effective.skills.map((skill) => {
    if (!skill.enabled) return skill;
    const lockedReason = projectEnvDisabledReason(skill, settings, projectId);
    if (lockedReason !== undefined) {
      return {
        ...skill,
        enabled: false,
        disabledReason: lockedReason,
      };
    }
    if (skillMatchesAgentScope(skill, scope)) return skill;
    return {
      ...skill,
      enabled: false,
      disabledReason: "disabled-by-thread" as const,
    };
  });
  const enabledManaged = skills.filter((skill) => skill.origin === "managed" && skill.enabled);
  const scopeKey = canonicalJsonDigest(normalizeToolScopeForKey(scope));
  const setFingerprint = JSON.stringify({
    base: effective.setFingerprint,
    agentScope: scopeKey,
    enabledManaged: enabledManaged
      .map((skill) => `${skill.skillId}:${skill.invocationName}:${skill.deliveryMode}`)
      .sort(compareStrings),
  });
  const contentFingerprint = JSON.stringify({
    base: effective.contentFingerprint,
    agentScope: scopeKey,
    enabledManaged: enabledManaged
      .map((skill) => `${skill.skillId}:${skill.digest ?? ""}:${skill.deliveryMode}`)
      .sort(compareStrings),
  });
  return {
    ...effective,
    skills,
    enabledManaged,
    setFingerprint,
    contentFingerprint,
  };
}

export const evaluateManagedSkillsForSession = Effect.fn(
  "EffectiveSkillResolver.evaluateManagedSkillsForSession",
)(function* (input: EvaluateManagedSkillsInput): Effect.fn.Return<EvaluatedManagedSkills> {
  const pathApi = input.path;
  const skillsRoot = pathApi.join(input.stateDir, "skills");
  const canonicalSkillsRoot = yield* canonicalDirectoryPath(input.fileSystem, pathApi, skillsRoot);
  const skillsRoots = Array.from(new Set([skillsRoot, canonicalSkillsRoot]));
  const versionsRoot = pathApi.join(skillsRoot, "versions");

  const resolvedTags = yield* resolveThreadEffectiveTags({
    thread: input.thread,
    environmentId: input.environmentId,
    tagSnapshot: input.tagSnapshot,
    project: input.project,
    isScratch: input.isScratch,
    resolveRepositoryIdentity: input.resolveRepositoryIdentity,
  });

  const threadCwd =
    input.thread.worktreePath ??
    input.project?.workspaceRoot ??
    input.thread.projectWorkspaceRoot ??
    null;
  const threadCwds =
    threadCwd === null
      ? []
      : Array.from(
          new Set([threadCwd, yield* canonicalDirectoryPath(input.fileSystem, pathApi, threadCwd)]),
        );
  const { projectSkills, providerNativeSkills } = extractProviderSnapshotSkills({
    providers: input.providers,
    providerInstanceId: input.providerInstanceId,
    threadCwds,
    skillsRoots,
  });

  const installationsBySkillId = new Map(
    input.syncedState.installations
      .filter((installation) => installation.environmentId === input.environmentId)
      .map((installation) => [installation.skillId, installation]),
  );
  const cliExportsBySkillId = new Map<SkillId, Array<SkillCliExport>>();
  for (const [skillId, installation] of installationsBySkillId) {
    if (installation.cliExports.length > 0) {
      cliExportsBySkillId.set(skillId, [...installation.cliExports]);
    }
  }
  for (const legacyBinding of input.legacyBindings ?? []) {
    const existing = cliExportsBySkillId.get(legacyBinding.skillId) ?? [];
    const normalizedDir = normalizePathForComparison(legacyBinding.directory);
    const alreadyPresent = existing.some(
      (entry) =>
        entry.status === "exported" &&
        (entry.targetId === legacyBinding.targetId ||
          normalizePathForComparison(entry.directory) === normalizedDir) &&
        entry.entryName === legacyBinding.entryName,
    );
    if (!alreadyPresent) {
      existing.push({
        targetId: legacyBinding.targetId,
        directory: legacyBinding.directory,
        entryName: legacyBinding.entryName,
        exportedDigest: null,
        status: "exported",
      });
      cliExportsBySkillId.set(legacyBinding.skillId, existing);
    }
  }
  const localPackages: ReadonlyArray<LocalSkillPackage> = input.syncedState.releases.map(
    (release) => ({
      release,
      packageDir: pathApi.join(versionsRoot, release.skillId, release.digest),
    }),
  );

  const tagsById = new Map(input.tagSnapshot.tags.map((tag) => [tag.id, tag]));
  const effective = applyAgentSkillsScopeToEffective(
    resolveEffectiveSkills({
      currentEnvironmentId: input.environmentId,
      peerTrusted: true,
      bridgeOptedIn: input.settings.skillSyncBridgeOptIn === true,
      provider: input.providerKind,
      definitions: input.syncedState.definitions,
      installationsBySkillId,
      localPackages,
      tagsById,
      activeTagIds: resolvedTags.activeTagIds,
      projectSkills,
      providerNativeSkills,
      environmentDisabledManagedSkillIds: input.settings.disabledManagedSkillIds,
      projectDisabledManagedSkillIds:
        input.settings.projectSettingsOverrides[input.thread.projectId]?.disabledManagedSkillIds,
      environmentDisabledSkills: input.settings.disabledSkills,
      projectDisabledSkills:
        input.settings.projectSettingsOverrides[input.thread.projectId]?.disabledSkills,
      threadToolOverrides: input.thread.toolOverrides,
    }),
    input.thread.agent?.skills,
    input.settings,
    input.thread.projectId,
  );

  const providerKind = normalizeEffectiveSkillProviderKind(input.providerKind);
  const nativeProjectionEntries = effective.enabledManaged.flatMap((skill) =>
    skill.deliveryMode === "native-projection" && skill.digest !== null && skill.packageDir !== null
      ? [
          {
            skillId: skill.skillId,
            digest: skill.digest,
            declaredName: skill.declaredName,
            packageDir: skill.packageDir,
          },
        ]
      : [],
  );
  const mcpFallbackSkills = effective.enabledManaged.filter(
    (skill) => skill.deliveryMode === "mcp-fallback",
  );
  const definitionsById = new Map(
    input.syncedState.definitions.map((definition) => [definition.id, definition]),
  );
  const tagMatchedSkillIds = mcpFallbackSkills
    .filter((skill) => definitionsById.get(skill.skillId)?.scope.value.tags.mode === "selected")
    .map((skill) => skill.skillId)
    .sort(compareStrings);

  let claudeExportDedupeNames: ReadonlyArray<string> | undefined;
  let codexExtraRoots: ReadonlyArray<string> | undefined;
  let codexDisabledNames: ReadonlyArray<string> | undefined;
  let codexDisabledPaths: ReadonlyArray<string> | undefined;
  let nativeIndexedSkillIds: ReadonlyArray<SkillId> | undefined;

  if (providerKind === "claudeAgent") {
    const projectDeclaredNames = new Set(
      projectSkills.map((skill) => skill.name.trim().toLowerCase()),
    );
    const dedupeNames = new Set<string>();
    for (const skill of effective.skills) {
      if (skill.origin !== "managed") continue;
      if (skill.disabledReason === "shadowed-by-project-skill") continue;
      const cliExports = cliExportsBySkillId.get(skill.skillId);
      if (cliExports === undefined) continue;
      for (const cliExport of cliExports) {
        if (!isClaudeCliExport(cliExport, input.providerInstanceId)) continue;
        if (projectDeclaredNames.has(cliExport.entryName.toLowerCase())) continue;
        dedupeNames.add(cliExport.entryName);
      }
    }
    if (dedupeNames.size > 0) {
      claudeExportDedupeNames = Array.from(dedupeNames).sort(compareStrings);
    }
  } else if (providerKind === "codex") {
    const enabledRootSet = new Set<string>();
    // Per-call memoization only: disk and symlink changes stay visible on the next evaluation.
    const existsByPath = new Map<string, boolean>();
    const canonicalDirByPath = new Map<string, string>();
    const canonicalFileByPath = new Map<string, string>();

    const fileExists = (filePath: string) =>
      Effect.suspend(() => {
        const cached = existsByPath.get(filePath);
        if (cached !== undefined) return Effect.succeed(cached);
        return input.fileSystem.exists(filePath).pipe(
          Effect.orElseSucceed(() => false),
          Effect.tap((present) =>
            Effect.sync(() => {
              existsByPath.set(filePath, present);
            }),
          ),
        );
      });

    const canonicalDirectory = (dirPath: string) =>
      Effect.suspend(() => {
        const cached = canonicalDirByPath.get(dirPath);
        if (cached !== undefined) return Effect.succeed(cached);
        return canonicalDirectoryPath(input.fileSystem, pathApi, dirPath).pipe(
          Effect.tap((canonical) =>
            Effect.sync(() => {
              canonicalDirByPath.set(dirPath, canonical);
            }),
          ),
        );
      });

    const canonicalFile = (filePath: string) =>
      Effect.suspend(() => {
        const cached = canonicalFileByPath.get(filePath);
        if (cached !== undefined) return Effect.succeed(cached);
        return canonicalFilePath(input.fileSystem, pathApi, filePath).pipe(
          Effect.tap((canonical) =>
            Effect.sync(() => {
              canonicalFileByPath.set(filePath, canonical);
            }),
          ),
        );
      });

    const prewarm = <A>(paths: Iterable<string>, probe: (targetPath: string) => Effect.Effect<A>) =>
      Effect.forEach(Array.from(new Set(paths)), probe, {
        concurrency: FS_PROBE_CONCURRENCY,
        discard: true,
      });

    const nativeProjectionSkillFiles = nativeProjectionEntries.map((entry) =>
      pathApi.join(entry.packageDir, "SKILL.md"),
    );
    yield* prewarm(nativeProjectionSkillFiles, fileExists);
    const presentNativeProjectionEntries = nativeProjectionEntries.filter(
      (_, index) => existsByPath.get(nativeProjectionSkillFiles[index]!) === true,
    );
    yield* prewarm(
      presentNativeProjectionEntries.map((entry) => entry.packageDir),
      canonicalDirectory,
    );
    for (const entry of presentNativeProjectionEntries) {
      enabledRootSet.add(canonicalDirByPath.get(entry.packageDir)!);
    }

    // Only mount roots actually enabled & leased by this thread so every mounted Codex extraRoot
    // corresponds to an active SkillProjectionRegistry lease.
    const sortedRoots = Array.from(enabledRootSet).sort(compareStrings);
    if (sortedRoots.length > 0) {
      codexExtraRoots = sortedRoots;
    }

    const managedCodexExportDirs = new Set<string>();
    const codexExportDirs: Array<string> = [];
    for (const cliExports of cliExportsBySkillId.values()) {
      for (const cliExport of cliExports) {
        if (!isCodexCliExport(cliExport, input.providerInstanceId)) continue;
        codexExportDirs.push(pathApi.join(cliExport.directory, cliExport.entryName));
      }
    }
    yield* prewarm(codexExportDirs, canonicalDirectory);
    for (const exportDir of codexExportDirs) {
      managedCodexExportDirs.add(normalizePathForComparison(exportDir));
      managedCodexExportDirs.add(normalizePathForComparison(canonicalDirByPath.get(exportDir)!));
    }
    const managedCodexExportDirList = Array.from(managedCodexExportDirs);

    yield* prewarm(
      effective.skills.flatMap((skill) =>
        skill.enabled && skill.origin === "provider-native" && skill.packageDir !== null
          ? [skill.packageDir]
          : [],
      ),
      canonicalFile,
    );

    const activeEnabledNames = new Set<string>();
    for (const skill of effective.skills) {
      if (!skill.enabled) continue;
      if (skill.origin === "provider-native" && skill.packageDir !== null) {
        const normalizedRaw = normalizePathForComparison(skill.packageDir);
        const normalizedCanonical = normalizePathForComparison(
          canonicalFileByPath.get(skill.packageDir)!,
        );
        const isManagedExportCopy = managedCodexExportDirList.some(
          (exportDir) =>
            isPathInside(exportDir, normalizedRaw) || isPathInside(exportDir, normalizedCanonical),
        );
        if (isManagedExportCopy) continue;
      }
      activeEnabledNames.add(skill.declaredName.toLowerCase());
      activeEnabledNames.add(skill.invocationName.toLowerCase());
      for (const alias of skill.aliases) activeEnabledNames.add(alias.toLowerCase());
    }

    const disabledNameSet = new Set<string>();
    const disabledPathSet = new Set<string>();
    const disabledByNameSkillIds = new Set<string>();

    const exportIsolatedSkillIds: Array<SkillId> = [];
    for (const skill of effective.skills) {
      if (skill.origin !== "managed") continue;
      if (
        skill.enabled ||
        activeEnabledNames.has(skill.declaredName.toLowerCase()) ||
        activeEnabledNames.has(skill.invocationName.toLowerCase())
      ) {
        exportIsolatedSkillIds.push(skill.skillId);
      }
    }
    const isolatedExportSkillFiles: Array<string> = [];
    const isolatedExportParentDirs: Array<string> = [];
    for (const skillId of exportIsolatedSkillIds) {
      const cliExports = cliExportsBySkillId.get(skillId);
      if (cliExports === undefined) continue;
      for (const cliExport of cliExports) {
        if (!isCodexCliExport(cliExport, input.providerInstanceId)) continue;
        const exportDir = pathApi.join(cliExport.directory, cliExport.entryName);
        isolatedExportSkillFiles.push(pathApi.join(exportDir, "SKILL.md"));
        isolatedExportParentDirs.push(cliExport.directory);
      }
    }
    yield* prewarm(isolatedExportSkillFiles, canonicalFile);
    yield* prewarm(isolatedExportParentDirs, canonicalDirectory);

    const activeDefinitionsById = new Map(
      input.syncedState.definitions
        .filter((definition) => definition.deleted.value === null)
        .map((definition) => [definition.id, definition]),
    );
    const resolveInstalledRoot = Effect.fnUntraced(function* (skillId: SkillId) {
      const definition = activeDefinitionsById.get(skillId);
      if (definition === undefined) return undefined;
      const installation = installationsBySkillId.get(definition.id);
      if (installation === undefined || installation.installedDigest === null) {
        return undefined;
      }
      const dir = pathApi.join(versionsRoot, definition.id, installation.installedDigest);
      if (!(yield* fileExists(pathApi.join(dir, "SKILL.md")))) return undefined;
      return yield* canonicalDirectory(dir);
    });

    const addCodexExportDisabledPaths = Effect.fnUntraced(function* (skillId: SkillId) {
      const cliExports = cliExportsBySkillId.get(skillId);
      if (cliExports === undefined) return;
      for (const cliExport of cliExports) {
        if (!isCodexCliExport(cliExport, input.providerInstanceId)) continue;
        const exportDir = pathApi.join(cliExport.directory, cliExport.entryName);
        const exportSkillFile = pathApi.join(exportDir, "SKILL.md");
        const canonicalExportPath = yield* canonicalFile(exportSkillFile);
        // Legacy migrated symlink exports may resolve to an active enabled version root; skip those.
        if (enabledRootSet.has(pathApi.dirname(canonicalExportPath))) continue;
        disabledPathSet.add(canonicalExportPath);
        const canonicalParentDir = yield* canonicalDirectory(cliExport.directory);
        const symlinkExportPath = pathApi.join(canonicalParentDir, cliExport.entryName, "SKILL.md");
        if (symlinkExportPath !== canonicalExportPath) {
          disabledPathSet.add(symlinkExportPath);
        }
      }
    });

    for (const skill of effective.skills) {
      if (skill.origin !== "managed") continue;
      if (skill.enabled) {
        yield* addCodexExportDisabledPaths(skill.skillId);
        continue;
      }
      const hasEnabledNameConflict =
        activeEnabledNames.has(skill.declaredName.toLowerCase()) ||
        activeEnabledNames.has(skill.invocationName.toLowerCase());
      if (!hasEnabledNameConflict) {
        disabledNameSet.add(skill.declaredName);
        disabledByNameSkillIds.add(skill.skillId);
      } else {
        const installedRoot = yield* resolveInstalledRoot(skill.skillId);
        if (installedRoot !== undefined && !enabledRootSet.has(installedRoot)) {
          disabledPathSet.add(yield* canonicalFile(pathApi.join(installedRoot, "SKILL.md")));
        }
        yield* addCodexExportDisabledPaths(skill.skillId);
      }
    }

    const releasesByKey = new Map(
      input.syncedState.releases.map((release) => [
        `${release.skillId}/${release.digest}`,
        release,
      ]),
    );
    const leasedVersionEntries = Array.from(input.activeLeasedVersions ?? []).flatMap(
      (versionKey) => {
        const slashIndex = versionKey.indexOf("/");
        if (slashIndex <= 0 || slashIndex === versionKey.length - 1) return [];
        const skillId = versionKey.slice(0, slashIndex);
        const digest = versionKey.slice(slashIndex + 1);
        const dir = pathApi.join(versionsRoot, skillId, digest);
        return [{ versionKey, skillId, dir, skillFile: pathApi.join(dir, "SKILL.md") }];
      },
    );
    yield* prewarm(
      leasedVersionEntries.map((entry) => entry.skillFile),
      fileExists,
    );
    const existingLeasedVersionEntries = leasedVersionEntries.filter(
      (entry) => existsByPath.get(entry.skillFile) === true,
    );
    yield* prewarm(
      existingLeasedVersionEntries.map((entry) => entry.dir),
      canonicalDirectory,
    );
    yield* prewarm(
      existingLeasedVersionEntries
        .filter(
          (entry) =>
            !enabledRootSet.has(canonicalDirByPath.get(entry.dir)!) &&
            !disabledByNameSkillIds.has(entry.skillId),
        )
        .map((entry) => entry.skillFile),
      canonicalFile,
    );
    for (const entry of existingLeasedVersionEntries) {
      const canonical = canonicalDirByPath.get(entry.dir)!;
      if (enabledRootSet.has(canonical)) continue;
      if (disabledByNameSkillIds.has(entry.skillId)) {
        const leasedRelease = releasesByKey.get(entry.versionKey);
        if (leasedRelease !== undefined && !disabledNameSet.has(leasedRelease.declaredName)) {
          if (!activeEnabledNames.has(leasedRelease.declaredName.toLowerCase())) {
            disabledNameSet.add(leasedRelease.declaredName);
          } else {
            disabledPathSet.add(yield* canonicalFile(entry.skillFile));
          }
        }
        continue;
      }
      disabledPathSet.add(yield* canonicalFile(entry.skillFile));
    }

    if (disabledNameSet.size > 0) {
      codexDisabledNames = Array.from(disabledNameSet).sort(compareStrings);
    }
    if (disabledPathSet.size > 0) {
      codexDisabledPaths = Array.from(disabledPathSet).sort(compareStrings);
    }
  } else if (
    providerKind === "antigravity" &&
    mcpFallbackSkills.length > 0 &&
    (input.providerSyncedSkills?.entries.length ?? 0) > 0 &&
    (input.providerSyncedSkills?.userSkills.length ?? 0) > 0 &&
    providerNativeSkills.length > 0
  ) {
    // Use strict realPath (no dirname/resolve fallback) so deleted files or dangling symlinks fail closed.
    const strictRealPathCache = new Map<string, string | null>();
    const strictRealPath = Effect.fnUntraced(function* (targetPath: string) {
      const cached = strictRealPathCache.get(targetPath);
      if (cached !== undefined) return cached;
      const resolved = yield* input.fileSystem.realPath(targetPath).pipe(
        Effect.map(normalizePathForComparison),
        Effect.orElseSucceed(() => null),
      );
      strictRealPathCache.set(targetPath, resolved);
      return resolved;
    });

    const syncedByEntryName = new Map<
      string,
      Array<{
        readonly canonicalSourceRoot: string;
        readonly canonicalEntryDir: string;
        readonly packageDigest: string;
      }>
    >();
    for (const synced of input.providerSyncedSkills?.entries ?? []) {
      const canonicalSourceRoot = yield* strictRealPath(synced.sourceRoot);
      const canonicalEntryDir = yield* strictRealPath(
        pathApi.join(synced.destinationRoot, synced.entryName),
      );
      if (canonicalSourceRoot === null || canonicalEntryDir === null) continue;
      const list = syncedByEntryName.get(synced.entryName) ?? [];
      list.push({
        canonicalSourceRoot,
        canonicalEntryDir,
        packageDigest: synced.packageDigest,
      });
      syncedByEntryName.set(synced.entryName, list);
    }

    const batchNativeByName = new Map<string, Array<string>>();
    for (const batchSkill of input.providerSyncedSkills?.userSkills ?? []) {
      if (!batchSkill.enabled || batchSkill.userInvocationOnly === true) {
        continue;
      }
      const list = batchNativeByName.get(batchSkill.name) ?? [];
      list.push(batchSkill.path);
      batchNativeByName.set(batchSkill.name, list);
    }

    const nativeByName = new Map<string, Array<ExternalEffectiveSkillInput>>();
    for (const nativeSkill of providerNativeSkills) {
      if (nativeSkill.disableModelInvocation === true || nativeSkill.packageDir == null) {
        continue;
      }
      const list = nativeByName.get(nativeSkill.name) ?? [];
      list.push(nativeSkill);
      nativeByName.set(nativeSkill.name, list);
    }

    const nativeIndexedSet = new Set<SkillId>();
    for (const skill of mcpFallbackSkills) {
      if (
        skill.origin !== "managed" ||
        !skill.enabled ||
        !skill.eligible ||
        skill.digest === null ||
        skill.disableModelInvocation === true
      ) {
        continue;
      }
      const installation = installationsBySkillId.get(skill.skillId);
      if (installation === undefined || installation.installedDigest !== skill.digest) {
        continue;
      }
      const batchCandidates = batchNativeByName.get(skill.declaredName);
      const nativeCandidates = nativeByName.get(skill.declaredName);
      if (
        batchCandidates === undefined ||
        batchCandidates.length === 0 ||
        nativeCandidates === undefined ||
        nativeCandidates.length === 0
      ) {
        continue;
      }
      let verified = false;
      for (const cliExport of installation.cliExports) {
        if (
          !isAntigravityCliExport(cliExport, input.providerInstanceId) ||
          cliExport.exportedDigest === null ||
          cliExport.exportedDigest !== skill.digest
        ) {
          continue;
        }
        const syncedCandidates = syncedByEntryName.get(cliExport.entryName);
        if (syncedCandidates === undefined || syncedCandidates.length === 0) {
          continue;
        }
        const exportCanonicalDir = yield* strictRealPath(cliExport.directory);
        if (exportCanonicalDir === null) continue;
        for (const synced of syncedCandidates) {
          if (synced.packageDigest !== skill.digest) continue;
          if (synced.canonicalSourceRoot !== exportCanonicalDir) {
            continue;
          }
          let matchedInBatch = false;
          for (const batchPath of batchCandidates) {
            const batchCanonical = yield* strictRealPath(batchPath);
            if (batchCanonical !== null && isPathInside(synced.canonicalEntryDir, batchCanonical)) {
              matchedInBatch = true;
              break;
            }
          }
          if (!matchedInBatch) continue;
          for (const nativeCandidate of nativeCandidates) {
            if (nativeCandidate.packageDir == null) continue;
            const nativeCanonical = yield* strictRealPath(nativeCandidate.packageDir);
            if (
              nativeCanonical !== null &&
              isPathInside(synced.canonicalEntryDir, nativeCanonical)
            ) {
              verified = true;
              break;
            }
          }
          if (verified) break;
        }
        if (verified) break;
      }
      if (verified) {
        nativeIndexedSet.add(skill.skillId);
      }
    }
    if (nativeIndexedSet.size > 0) {
      nativeIndexedSkillIds = Array.from(nativeIndexedSet).sort(compareStrings);
    }
  }

  const previewPlan: McpProviderManagedSkillsPlan = {
    setFingerprint: effective.setFingerprint,
    contentFingerprint: effective.contentFingerprint,
    activeTagIds: resolvedTags.sortedActiveTagIds,
    skills: effective.skills,
    enabledManaged: effective.enabledManaged,
    mcpFallbackSkills,
    ...(tagMatchedSkillIds.length === 0 ? {} : { tagMatchedSkillIds }),
    ...(nativeIndexedSkillIds === undefined ? {} : { nativeIndexedSkillIds }),
    ...(claudeExportDedupeNames === undefined ? {} : { claudeExportDedupeNames }),
    ...(codexExtraRoots === undefined ? {} : { codexExtraRoots }),
    ...(codexDisabledNames === undefined ? {} : { codexDisabledNames }),
    ...(codexDisabledPaths === undefined ? {} : { codexDisabledPaths }),
  };

  return {
    providerKind,
    nativeProjectionEntries,
    previewPlan,
    warmKey: managedSkillsWarmFingerprint(previewPlan) ?? "",
  };
});

function stripDroppedNativeSkills(
  plan: McpProviderManagedSkillsPlan,
  droppedSkillIds: ReadonlySet<SkillId>,
): McpProviderManagedSkillsPlan {
  if (droppedSkillIds.size === 0) return plan;
  return {
    ...plan,
    skills: plan.skills.map((skill) =>
      skill.origin === "managed" &&
      skill.deliveryMode === "native-projection" &&
      droppedSkillIds.has(skill.skillId)
        ? { ...skill, enabled: false }
        : skill,
    ),
    enabledManaged: plan.enabledManaged.filter(
      (skill) =>
        !(skill.deliveryMode === "native-projection" && droppedSkillIds.has(skill.skillId)),
    ),
  };
}

function unleasedFallbackPlan(
  plan: McpProviderManagedSkillsPlan,
  providerKind: EvaluatedManagedSkills["providerKind"],
): McpProviderManagedSkillsPlan {
  return {
    ...plan,
    skills: plan.skills.map((skill) =>
      skill.origin === "managed" && skill.deliveryMode === "native-projection"
        ? { ...skill, enabled: false }
        : skill,
    ),
    enabledManaged: plan.enabledManaged.filter(
      (skill) => skill.deliveryMode !== "native-projection",
    ),
    claudePluginDir: undefined,
    piProjectionDir: undefined,
    ...(providerKind === "codex" ? { codexExtraRoots: [] } : {}),
  };
}

export const leaseManagedSkillsPlan = Effect.fn("EffectiveSkillResolver.leaseManagedSkillsPlan")(
  function* (
    evaluated: EvaluatedManagedSkills,
    projectionRegistry: SkillProjectionRegistry.SkillProjectionRegistry["Service"],
  ): Effect.fn.Return<McpProviderManagedSkillsPlan, never, Scope.Scope> {
    if (evaluated.nativeProjectionEntries.length === 0) {
      return evaluated.previewPlan;
    }

    const projectionKind =
      evaluated.providerKind === "claudeAgent"
        ? ("claude" as const)
        : evaluated.providerKind === "codex"
          ? ("codex" as const)
          : evaluated.providerKind === "pi"
            ? ("pi" as const)
            : null;
    if (projectionKind === null) {
      return evaluated.previewPlan;
    }

    let healthyEntries = evaluated.nativeProjectionEntries;
    let basePlan = evaluated.previewPlan;
    if (projectionRegistry.filterHealthyEntries !== undefined) {
      const partitioned = yield* projectionRegistry.filterHealthyEntries(
        projectionKind,
        evaluated.nativeProjectionEntries,
      );
      if (partitioned.dropped.length > 0) {
        yield* Effect.logWarning(
          "Skipping missing or corrupted managed skill entries before projection lease.",
          {
            providerKind: evaluated.providerKind,
            dropped: partitioned.dropped.map((item) => ({
              skillId: item.entry.skillId,
              digest: item.entry.digest,
              reason: item.reason,
            })),
          },
        );
        const droppedIds = new Set(partitioned.dropped.map((item) => item.entry.skillId));
        basePlan = stripDroppedNativeSkills(basePlan, droppedIds);
      }
      healthyEntries = partitioned.healthy;
    }

    if (healthyEntries.length === 0) {
      return unleasedFallbackPlan(basePlan, evaluated.providerKind);
    }

    if (evaluated.providerKind === "claudeAgent") {
      const lease = yield* projectionRegistry
        .leaseClaudePluginProjection(healthyEntries)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Failed to lease Claude managed skills projection.", { cause }).pipe(
              Effect.as(undefined),
            ),
          ),
        );
      return lease === undefined
        ? unleasedFallbackPlan(basePlan, evaluated.providerKind)
        : { ...basePlan, claudePluginDir: lease.directory };
    }

    if (evaluated.providerKind === "codex") {
      const lease = yield* projectionRegistry.leaseCodexVersionRoots(healthyEntries).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to lease Codex managed skills version roots.", {
            cause,
          }).pipe(Effect.as(undefined)),
        ),
      );
      if (lease === undefined) {
        return unleasedFallbackPlan(basePlan, evaluated.providerKind);
      }
      const leasedRoots = Array.from(new Set(lease.roots)).sort(compareStrings);
      return {
        ...basePlan,
        codexExtraRoots: leasedRoots,
      };
    }

    const lease = yield* projectionRegistry
      .leasePiProjection(healthyEntries)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to lease Pi managed skills projection.", { cause }).pipe(
            Effect.as(undefined),
          ),
        ),
      );
    return lease === undefined
      ? unleasedFallbackPlan(basePlan, evaluated.providerKind)
      : { ...basePlan, piProjectionDir: lease.directory };
  },
);
