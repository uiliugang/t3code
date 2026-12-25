import {
  type EnvironmentId,
  type OrchestrationV2AppThread,
  type Project,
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
} from "@t3tools/contracts";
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

import { managedSkillsWarmFingerprint } from "../mcp/resolveAgentTools.ts";
import type * as SkillProjectionRegistry from "./SkillProjectionRegistry.ts";

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

const CLAUDE_EXPORT_DIR_PATTERN = /(?:^|[\\/])\.claude[\\/]skills$/i;
const CODEX_EXPORT_DIR_PATTERN = /(?:^|[\\/])(?:\.agents|\.codex)[\\/]skills$/i;
const PROJECT_SKILL_SCOPES: ReadonlySet<string> = new Set(["project", "repo", "local"]);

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
  readonly activeLeasedVersions?: ReadonlySet<string> | undefined;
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
  readonly threadCwd: string | null;
  readonly skillsRoot: string;
}): {
  readonly projectSkills: ReadonlyArray<ExternalEffectiveSkillInput>;
  readonly providerNativeSkills: ReadonlyArray<ExternalEffectiveSkillInput>;
} {
  const provider = input.providers?.find((entry) => entry.instanceId === input.providerInstanceId);
  if (provider === undefined) {
    return { projectSkills: [], providerNativeSkills: [] };
  }
  const workspaceSnapshot =
    input.threadCwd === null
      ? undefined
      : provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.threadCwd);
  const rawSkills = workspaceSnapshot?.skills ?? provider.skills;
  const projectSkills: Array<ExternalEffectiveSkillInput> = [];
  const providerNativeSkills: Array<ExternalEffectiveSkillInput> = [];

  for (const skill of rawSkills) {
    if (!skill.enabled) continue;
    if (isPathInside(input.skillsRoot, skill.path)) continue;
    const isProjectSkill =
      (skill.scope !== undefined && PROJECT_SKILL_SCOPES.has(skill.scope)) ||
      (input.threadCwd !== null && isPathInside(input.threadCwd, skill.path));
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

export const evaluateManagedSkillsForSession = Effect.fn(
  "EffectiveSkillResolver.evaluateManagedSkillsForSession",
)(function* (input: EvaluateManagedSkillsInput): Effect.fn.Return<EvaluatedManagedSkills> {
  const pathApi = input.path;
  const skillsRoot = pathApi.join(input.stateDir, "skills");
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
  const { projectSkills, providerNativeSkills } = extractProviderSnapshotSkills({
    providers: input.providers,
    providerInstanceId: input.providerInstanceId,
    threadCwd,
    skillsRoot,
  });

  const installationsBySkillId = new Map(
    input.syncedState.installations.map((installation) => [installation.skillId, installation]),
  );
  const localPackages: ReadonlyArray<LocalSkillPackage> = input.syncedState.releases.map(
    (release) => ({
      release,
      packageDir: pathApi.join(versionsRoot, release.skillId, release.digest),
    }),
  );

  const tagsById = new Map(input.tagSnapshot.tags.map((tag) => [tag.id, tag]));
  const effective = resolveEffectiveSkills({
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
  });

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

  let claudeExportDedupeNames: ReadonlyArray<string> | undefined;
  let codexExtraRoots: ReadonlyArray<string> | undefined;
  let codexDisabledPaths: ReadonlyArray<string> | undefined;

  if (providerKind === "claudeAgent") {
    const projectDeclaredNames = new Set(
      projectSkills.map((skill) => skill.name.trim().toLowerCase()),
    );
    const dedupeNames = new Set<string>();
    for (const skill of effective.skills) {
      if (skill.origin !== "managed") continue;
      if (skill.disabledReason === "shadowed-by-project-skill") continue;
      const installation = installationsBySkillId.get(skill.skillId);
      if (installation === undefined) continue;
      for (const cliExport of installation.cliExports) {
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
    const allRootSet = new Set<string>();

    const fileExists = (filePath: string) =>
      input.fileSystem.exists(filePath).pipe(Effect.orElseSucceed(() => false));

    for (const entry of nativeProjectionEntries) {
      if (yield* fileExists(pathApi.join(entry.packageDir, "SKILL.md"))) {
        const canonical = yield* canonicalDirectoryPath(
          input.fileSystem,
          pathApi,
          entry.packageDir,
        );
        enabledRootSet.add(canonical);
        allRootSet.add(canonical);
      }
    }

    for (const definition of input.syncedState.definitions) {
      if (definition.deleted.value !== null) continue;
      const installation = installationsBySkillId.get(definition.id);
      if (
        installation === undefined ||
        installation.environmentId !== input.environmentId ||
        installation.installedDigest === null
      ) {
        continue;
      }
      const dir = pathApi.join(versionsRoot, definition.id, installation.installedDigest);
      if (yield* fileExists(pathApi.join(dir, "SKILL.md"))) {
        allRootSet.add(yield* canonicalDirectoryPath(input.fileSystem, pathApi, dir));
      }
    }

    for (const versionKey of input.activeLeasedVersions ?? []) {
      const slashIndex = versionKey.indexOf("/");
      if (slashIndex <= 0 || slashIndex === versionKey.length - 1) continue;
      const skillId = versionKey.slice(0, slashIndex);
      const digest = versionKey.slice(slashIndex + 1);
      const dir = pathApi.join(versionsRoot, skillId, digest);
      if (yield* fileExists(pathApi.join(dir, "SKILL.md"))) {
        allRootSet.add(yield* canonicalDirectoryPath(input.fileSystem, pathApi, dir));
      }
    }

    const sortedRoots = Array.from(allRootSet).sort(compareStrings);
    if (sortedRoots.length > 0) {
      codexExtraRoots = sortedRoots;
    }

    const disabledPathSet = new Set<string>();
    for (const root of sortedRoots) {
      if (!enabledRootSet.has(root)) {
        disabledPathSet.add(
          yield* canonicalFilePath(input.fileSystem, pathApi, pathApi.join(root, "SKILL.md")),
        );
      }
    }
    for (const skill of effective.skills) {
      if (skill.origin !== "managed") continue;
      const installation = installationsBySkillId.get(skill.skillId);
      if (installation === undefined) continue;
      for (const cliExport of installation.cliExports) {
        if (!isCodexCliExport(cliExport, input.providerInstanceId)) continue;
        const exportSkillFile = pathApi.join(cliExport.directory, cliExport.entryName, "SKILL.md");
        disabledPathSet.add(yield* canonicalFilePath(input.fileSystem, pathApi, exportSkillFile));
      }
    }
    if (disabledPathSet.size > 0) {
      codexDisabledPaths = Array.from(disabledPathSet).sort(compareStrings);
    }
  }

  const previewPlan: McpProviderManagedSkillsPlan = {
    setFingerprint: effective.setFingerprint,
    contentFingerprint: effective.contentFingerprint,
    activeTagIds: resolvedTags.sortedActiveTagIds,
    skills: effective.skills,
    enabledManaged: effective.enabledManaged,
    mcpFallbackSkills,
    ...(claudeExportDedupeNames === undefined ? {} : { claudeExportDedupeNames }),
    ...(codexExtraRoots === undefined ? {} : { codexExtraRoots }),
    ...(codexDisabledPaths === undefined ? {} : { codexDisabledPaths }),
  };

  return {
    providerKind,
    nativeProjectionEntries,
    previewPlan,
    warmKey: managedSkillsWarmFingerprint(previewPlan) ?? "",
  };
});

export const leaseManagedSkillsPlan = Effect.fn("EffectiveSkillResolver.leaseManagedSkillsPlan")(
  function* (
    evaluated: EvaluatedManagedSkills,
    projectionRegistry: SkillProjectionRegistry.SkillProjectionRegistry["Service"],
  ): Effect.fn.Return<McpProviderManagedSkillsPlan, never, Scope.Scope> {
    if (evaluated.nativeProjectionEntries.length === 0) {
      return evaluated.previewPlan;
    }

    if (evaluated.providerKind === "claudeAgent") {
      const lease = yield* projectionRegistry
        .leaseClaudePluginProjection(evaluated.nativeProjectionEntries)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Failed to lease Claude managed skills projection.", { cause }).pipe(
              Effect.as(undefined),
            ),
          ),
        );
      return lease === undefined
        ? evaluated.previewPlan
        : { ...evaluated.previewPlan, claudePluginDir: lease.directory };
    }

    if (evaluated.providerKind === "codex") {
      const lease = yield* projectionRegistry
        .leaseCodexVersionRoots(evaluated.nativeProjectionEntries)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Failed to lease Codex managed skills version roots.", {
              cause,
            }).pipe(Effect.as(undefined)),
          ),
        );
      if (lease === undefined) return evaluated.previewPlan;
      const mergedRoots = Array.from(
        new Set([...(evaluated.previewPlan.codexExtraRoots ?? []), ...lease.roots]),
      ).sort(compareStrings);
      return {
        ...evaluated.previewPlan,
        ...(mergedRoots.length === 0 ? {} : { codexExtraRoots: mergedRoots }),
      };
    }

    if (evaluated.providerKind === "pi") {
      const lease = yield* projectionRegistry
        .leasePiProjection(evaluated.nativeProjectionEntries)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Failed to lease Pi managed skills projection.", { cause }).pipe(
              Effect.as(undefined),
            ),
          ),
        );
      return lease === undefined
        ? evaluated.previewPlan
        : { ...evaluated.previewPlan, piProjectionDir: lease.directory };
    }

    return evaluated.previewPlan;
  },
);
