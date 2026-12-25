import { resolveProviderSkillsForCwd, resolveProviderSkillSourceKind } from "./providerSkills.ts";
import { normalizeProjectPathForComparison } from "./state/projects.ts";
import type { MergedTagRegistry } from "./state/tags.ts";
import {
  resolveRepositoryKey,
  type EffectiveSkill,
  type EnvironmentId,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  type ProjectWorkspaceConfig,
  type RepositoryIdentity,
  type ServerProvider,
  type ServerProviderSkill,
  type ServerSettings,
  type SkillDigest,
  type SkillId,
  type SkillInstallation,
  type SkillSyncedState,
  type TagId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import {
  normalizeEffectiveSkillProviderKind,
  resolveEffectiveSkills,
  resolveThreadEffectiveTagIds,
  type ExternalEffectiveSkillInput,
  type LocalSkillPackage,
} from "@t3tools/shared/effectiveSkills";

const EMPTY_TAG_IDS: ReadonlyArray<TagId> = [];

export interface ComposerThreadSkillContextProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly title?: string | undefined;
  readonly workspaceRoot: string;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
  readonly isScratch?: true | undefined;
  readonly workspaceConfig?: ProjectWorkspaceConfig | undefined;
}

export interface ComposerThreadSkillContextThread {
  readonly projectId?: ProjectId | undefined;
  readonly workspace?: OrchestrationV2ThreadShell["workspace"] | undefined;
  readonly workspaceConfiguration?:
    | OrchestrationV2ThreadShell["workspaceConfiguration"]
    | undefined;
  readonly scratchTags?: OrchestrationV2ThreadShell["scratchTags"] | undefined;
  readonly inheritedTagIds?: ReadonlyArray<TagId> | undefined;
  readonly source?:
    | {
        readonly workspace?: OrchestrationV2ThreadShell["workspace"] | undefined;
        readonly workspaceConfiguration?:
          | OrchestrationV2ThreadShell["workspaceConfiguration"]
          | undefined;
        readonly scratchTags?: OrchestrationV2ThreadShell["scratchTags"] | undefined;
      }
    | undefined;
}

/**
 * Aligns Composer repository-key, scratch-tag, and inherited-tag resolution with server-side
 * `EffectiveSkillResolver.resolveThreadEffectiveTags` and sidebar tag projection.
 */
export function resolveComposerThreadSkillContext(input: {
  readonly environmentId: EnvironmentId;
  readonly projects: ReadonlyArray<ComposerThreadSkillContextProject>;
  readonly activeProjectId: ProjectId | null;
  readonly activeThreadShell: ComposerThreadSkillContextThread | null;
  readonly draftSelectedProjectIds?: ReadonlyArray<ProjectId> | undefined;
  readonly draftInitialScratchTagIds?: ReadonlyArray<TagId> | undefined;
  readonly inheritedParentTagIds?: ReadonlyArray<TagId> | undefined;
}): {
  readonly repositoryKeys: ReadonlyArray<string>;
  readonly scratchTagIds: ReadonlyArray<TagId>;
  readonly inheritedParentTagIds: ReadonlyArray<TagId>;
} {
  const envProjects = input.projects.filter(
    (project) => project.environmentId === input.environmentId,
  );
  const singleRepoByPath = new Map<string, ComposerThreadSkillContextProject>();
  for (const project of envProjects) {
    if (project.isScratch === true) continue;
    if ((project.workspaceConfig?.roots.length ?? 0) >= 2) continue;
    singleRepoByPath.set(normalizeProjectPathForComparison(project.workspaceRoot), project);
  }

  const resolvedProjectId = input.activeProjectId ?? input.activeThreadShell?.projectId ?? null;
  const activeProject =
    resolvedProjectId !== null
      ? envProjects.find((candidate) => candidate.id === resolvedProjectId)
      : undefined;
  const singleRepoIdentity =
    activeProject?.repositoryIdentity != null &&
    (activeProject.workspaceConfig?.roots.length ?? 0) <= 1
      ? activeProject.repositoryIdentity
      : null;

  const resolvePathKey = (sourcePath: string): string => {
    const normalizedPath = normalizeProjectPathForComparison(sourcePath);
    const matchingSingle = singleRepoByPath.get(normalizedPath);
    if (matchingSingle !== undefined) {
      return resolveRepositoryKey({
        environmentId: input.environmentId,
        workspaceRoot: matchingSingle.workspaceRoot,
        repositoryIdentity: matchingSingle.repositoryIdentity,
      });
    }
    if (
      singleRepoIdentity !== null &&
      activeProject !== undefined &&
      normalizedPath === normalizeProjectPathForComparison(activeProject.workspaceRoot)
    ) {
      return resolveRepositoryKey({
        environmentId: input.environmentId,
        workspaceRoot: activeProject.workspaceRoot,
        repositoryIdentity: singleRepoIdentity,
      });
    }
    return resolveRepositoryKey({
      environmentId: input.environmentId,
      workspaceRoot: sourcePath,
      repositoryIdentity: null,
    });
  };

  const repositoryKeys = new Set<string>();
  const addProjectPaths = (project: ComposerThreadSkillContextProject | undefined) => {
    if (project === undefined || project.isScratch === true) return;
    const roots = project.workspaceConfig?.roots;
    if (roots !== undefined && roots.length > 0) {
      for (const root of roots) {
        repositoryKeys.add(resolvePathKey(root.sourcePath));
      }
      return;
    }
    repositoryKeys.add(resolvePathKey(project.workspaceRoot));
  };

  if (input.activeThreadShell !== null) {
    const bindings =
      input.activeThreadShell.workspace?.bindings ??
      input.activeThreadShell.source?.workspace?.bindings;
    if (bindings !== undefined && bindings.length > 0) {
      for (const binding of bindings) {
        repositoryKeys.add(resolvePathKey(binding.sourcePathAtBind));
      }
    } else {
      const roots =
        input.activeThreadShell.workspaceConfiguration?.roots ??
        input.activeThreadShell.source?.workspaceConfiguration?.roots ??
        activeProject?.workspaceConfig?.roots;
      if (roots !== undefined && roots.length > 0) {
        for (const root of roots) {
          repositoryKeys.add(resolvePathKey(root.sourcePath));
        }
      } else if (activeProject !== undefined && activeProject.isScratch !== true) {
        repositoryKeys.add(resolvePathKey(activeProject.workspaceRoot));
      }
    }
  } else if (
    input.draftSelectedProjectIds !== undefined &&
    input.draftSelectedProjectIds.length > 0
  ) {
    for (const selectedId of input.draftSelectedProjectIds) {
      addProjectPaths(envProjects.find((candidate) => candidate.id === selectedId));
    }
  } else {
    addProjectPaths(activeProject);
  }

  // Only manual scratch tags authorize skills; auto-recommended tags never carry security scope.
  let scratchTagIds: ReadonlyArray<TagId> = EMPTY_TAG_IDS;
  if (input.activeThreadShell !== null) {
    const threadScratchTags =
      input.activeThreadShell.scratchTags ?? input.activeThreadShell.source?.scratchTags;
    if (threadScratchTags?.source === "manual") {
      scratchTagIds = threadScratchTags.tagIds;
    }
  } else if (input.draftInitialScratchTagIds !== undefined) {
    scratchTagIds = input.draftInitialScratchTagIds;
  }

  const inheritedParentTagIds =
    input.inheritedParentTagIds ?? input.activeThreadShell?.inheritedTagIds ?? EMPTY_TAG_IDS;

  return {
    repositoryKeys: Array.from(repositoryKeys),
    scratchTagIds,
    inheritedParentTagIds,
  };
}

export interface ComposerEffectiveSkill extends ServerProviderSkill {
  readonly aliases?: ReadonlyArray<string> | undefined;
  readonly managedSkillId?: SkillId | undefined;
  readonly managedDigest?: SkillDigest | null | undefined;
  readonly managedOrigin?: EffectiveSkill["origin"] | undefined;
  readonly managedDeliveryMode?: EffectiveSkill["deliveryMode"] | undefined;
}

export function isComposerManagedSkill(
  skill: ServerProviderSkill,
): skill is ComposerEffectiveSkill & { readonly managedSkillId: SkillId } {
  if (!("managedSkillId" in skill)) return false;
  const candidate = skill as ComposerEffectiveSkill;
  return typeof candidate.managedSkillId === "string" && candidate.managedSkillId.length > 0;
}

export interface ResolveComposerEffectiveSkillsInput {
  readonly environmentId: EnvironmentId;
  readonly skillSyncSupported: boolean;
  readonly skillSyncedState: SkillSyncedState | null | undefined;
  readonly providerStatus: ServerProvider | null | undefined;
  readonly cwd: string | null | undefined;
  readonly tagRegistry: Pick<MergedTagRegistry, "tagsById" | "tagIdsByRepositoryKey">;
  readonly repositoryKeys: ReadonlyArray<string>;
  readonly scratchTagIds: ReadonlyArray<TagId>;
  readonly inheritedParentTagIds?: ReadonlyArray<TagId> | undefined;
  readonly serverSettings:
    | Pick<
        ServerSettings,
        | "disabledManagedSkillIds"
        | "disabledSkills"
        | "projectSettingsOverrides"
        | "skillSyncBridgeOptIn"
      >
    | null
    | undefined;
  readonly projectId: ProjectId | null | undefined;
  readonly threadToolOverrides: ThreadToolOverrides | null | undefined;
  readonly peerTrusted?: boolean | undefined;
  readonly stateDir?: string | null | undefined;
}

const PROVIDER_SKILL_ROOT_PATTERN =
  /(?:^|\/)\.(?:claude|agents|codex|cursor|pi|opencode)\/skills\//i;
const INTERNAL_MANAGED_SKILL_PATH_PATTERN =
  /(?:^|\/)skills\/(?:versions|projections|active|baselines|library|working|staging)\/(?!SKILL\.md$)[^/]+/i;

function normalizePath(pathValue: string): string {
  const trimmed = pathValue.trim().replaceAll("\\", "/");
  return trimmed.length > 1 ? trimmed.replace(/\/+$/g, "") : trimmed;
}

function isPathInside(parent: string, child: string): boolean {
  const normalizedParent = normalizePath(parent);
  const normalizedChild = normalizePath(child);
  if (normalizedParent.length === 0 || normalizedChild.length === 0) return false;
  return normalizedChild === normalizedParent || normalizedChild.startsWith(`${normalizedParent}/`);
}

function isInternalManagedSkillPath(
  skillPath: string,
  stateDir: string | null | undefined,
): boolean {
  const normalized = normalizePath(skillPath);
  if (normalized.startsWith("managed://")) {
    return true;
  }
  if (stateDir != null && stateDir.trim().length > 0) {
    const skillsRoot = `${normalizePath(stateDir)}/skills`;
    if (isPathInside(skillsRoot, normalized)) {
      return true;
    }
  }
  if (PROVIDER_SKILL_ROOT_PATTERN.test(normalized)) {
    return false;
  }
  return INTERNAL_MANAGED_SKILL_PATH_PATTERN.test(normalized);
}

function isManagedCliExportPath(
  skillPath: string,
  exportedEntryPrefixes: ReadonlySet<string>,
): boolean {
  const normalized = normalizePath(skillPath);
  const dirWithoutSkillMd = normalized.replace(/\/SKILL\.md$/i, "");
  return exportedEntryPrefixes.has(normalized) || exportedEntryPrefixes.has(dirWithoutSkillMd);
}

function collectManagedExportPaths(
  installations: ReadonlyArray<SkillInstallation>,
): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const installation of installations) {
    for (const cliExport of installation.cliExports) {
      if (cliExport.status !== "exported") continue;
      const base = `${normalizePath(cliExport.directory)}/${cliExport.entryName}`;
      paths.add(base);
      paths.add(`${base}/SKILL.md`);
    }
  }
  return paths;
}

/**
 * Computes the Composer's unified skill list from `@t3tools/shared/effectiveSkills`,
 * enforcing environment/tag hard gates, `userInvocable`, and `disableModelInvocation`,
 * while smoothly falling back to `resolveProviderSkillsForCwd` for legacy servers or
 * before the synced state arrives.
 */
export function resolveComposerEffectiveSkills(
  input: ResolveComposerEffectiveSkillsInput,
): ReadonlyArray<ComposerEffectiveSkill> {
  const providerSkills = input.providerStatus
    ? resolveProviderSkillsForCwd(input.providerStatus, input.cwd)
    : [];

  if (!input.skillSyncSupported || !input.skillSyncedState) {
    return providerSkills;
  }

  const repositoryTagIds: Array<TagId> = [];
  for (const repositoryKey of input.repositoryKeys) {
    const ids = input.tagRegistry.tagIdsByRepositoryKey.get(repositoryKey);
    if (ids !== undefined) {
      repositoryTagIds.push(...ids);
    }
  }

  const resolvedTags = resolveThreadEffectiveTagIds({
    repositoryTagIds,
    scratchTagIds: input.scratchTagIds,
    ...(input.inheritedParentTagIds === undefined
      ? {}
      : { inheritedParentTagIds: input.inheritedParentTagIds }),
    tagsById: input.tagRegistry.tagsById,
  });

  const installations = input.skillSyncedState.installations.filter(
    (installation) => installation.environmentId === input.environmentId,
  );
  const exportedPaths = collectManagedExportPaths(installations);

  const projectSkills: Array<ExternalEffectiveSkillInput> = [];
  const providerNativeSkills: Array<ExternalEffectiveSkillInput> = [];
  const rawProjectByLowerName = new Map<string, ServerProviderSkill>();
  const rawNativeByLowerName = new Map<string, ServerProviderSkill>();

  for (const rawSkill of providerSkills) {
    if (!rawSkill.enabled) continue;
    // Exclude server-internal managed storage/projection paths before project-scope classification
    // so providers reporting projection directories as `scope: "local"` cannot shadow managed skills.
    if (isInternalManagedSkillPath(rawSkill.path, input.stateDir)) {
      continue;
    }
    const isProject =
      rawSkill.scope !== undefined && rawSkill.scope.trim().length > 0
        ? (() => {
            const sourceKind = resolveProviderSkillSourceKind(rawSkill);
            return sourceKind === "repo" || sourceKind === "project";
          })()
        : input.cwd != null &&
          input.cwd.trim().length > 0 &&
          isPathInside(input.cwd, rawSkill.path);
    if (!isProject && isManagedCliExportPath(rawSkill.path, exportedPaths)) {
      continue;
    }
    const lowerName = rawSkill.name.trim().toLowerCase();
    const externalEntry: ExternalEffectiveSkillInput = {
      name: rawSkill.name,
      ...(rawSkill.description === undefined ? {} : { description: rawSkill.description }),
      packageDir: rawSkill.path,
      disableModelInvocation: rawSkill.userInvocationOnly === true,
      userInvocable: rawSkill.userInvocable ?? true,
    };
    if (isProject) {
      if (!rawProjectByLowerName.has(lowerName)) {
        rawProjectByLowerName.set(lowerName, rawSkill);
      }
      projectSkills.push(externalEntry);
    } else {
      if (!rawNativeByLowerName.has(lowerName)) {
        rawNativeByLowerName.set(lowerName, rawSkill);
      }
      providerNativeSkills.push(externalEntry);
    }
  }

  const installationsBySkillId = new Map<SkillId, SkillInstallation>(
    installations.map((installation) => [installation.skillId, installation] as const),
  );
  const localPackages: ReadonlyArray<LocalSkillPackage> = input.skillSyncedState.releases.map(
    (release) => ({
      release,
      packageDir: `managed://${release.skillId}/${release.digest}`,
    }),
  );

  const projectOverride =
    input.projectId != null
      ? input.serverSettings?.projectSettingsOverrides?.[input.projectId]
      : undefined;

  const effective = resolveEffectiveSkills({
    currentEnvironmentId: input.environmentId,
    peerTrusted: input.peerTrusted ?? true,
    bridgeOptedIn: input.serverSettings?.skillSyncBridgeOptIn === true,
    provider: input.providerStatus
      ? normalizeEffectiveSkillProviderKind(input.providerStatus.driver)
      : "acp",
    definitions: input.skillSyncedState.definitions,
    installationsBySkillId,
    localPackages,
    tagsById: input.tagRegistry.tagsById,
    activeTagIds: resolvedTags.activeTagIds,
    projectSkills,
    providerNativeSkills,
    environmentDisabledManagedSkillIds: input.serverSettings?.disabledManagedSkillIds,
    projectDisabledManagedSkillIds: projectOverride?.disabledManagedSkillIds,
    environmentDisabledSkills: input.serverSettings?.disabledSkills,
    projectDisabledSkills: projectOverride?.disabledSkills,
    threadToolOverrides: input.threadToolOverrides ?? undefined,
  });

  const mapped: Array<ComposerEffectiveSkill> = [];
  for (const skill of effective.skills) {
    if (skill.origin === "managed") {
      mapped.push({
        name: skill.invocationName,
        ...(skill.aliases.length > 0 ? { aliases: skill.aliases } : {}),
        ...(skill.description.length > 0 ? { description: skill.description } : {}),
        path: `managed://${skill.skillId}/${skill.digest ?? "latest"}/SKILL.md`,
        scope: "personal",
        enabled: skill.eligible && skill.enabled,
        userInvocationOnly: skill.disableModelInvocation,
        userInvocable: skill.userInvocable,
        managedSkillId: skill.skillId,
        managedDigest: skill.digest,
        managedOrigin: skill.origin,
        managedDeliveryMode: skill.deliveryMode,
      });
      continue;
    }

    const lowerName = skill.declaredName.toLowerCase();
    const raw =
      skill.origin === "project"
        ? rawProjectByLowerName.get(lowerName)
        : rawNativeByLowerName.get(lowerName);
    mapped.push({
      ...(raw ?? {
        name: skill.declaredName,
        path: skill.packageDir ?? skill.declaredName,
        scope: skill.origin === "project" ? "project" : "personal",
        enabled: true,
      }),
      name: raw?.name ?? skill.declaredName,
      ...(skill.aliases.length > 0 ? { aliases: skill.aliases } : {}),
      ...(skill.description.length > 0 ? { description: skill.description } : {}),
      enabled: (raw?.enabled ?? true) && skill.eligible && skill.enabled,
      userInvocationOnly: skill.disableModelInvocation,
      userInvocable: skill.userInvocable,
      managedOrigin: skill.origin,
      managedDeliveryMode: skill.deliveryMode,
    });
  }

  return mapped;
}
