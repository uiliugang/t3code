import {
  resolveProviderSkillsForCwd,
  resolveProviderSkillSourceKind,
} from "@t3tools/client-runtime/providerSkills";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  type EffectiveSkill,
  type EnvironmentId,
  type ProjectId,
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

export interface ComposerEffectiveSkill extends ServerProviderSkill {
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
}

function normalizePath(pathValue: string): string {
  return pathValue.replaceAll("\\", "/").replace(/\/+$/, "");
}

function isManagedSnapshotPath(
  skillPath: string,
  exportedEntryPrefixes: ReadonlySet<string>,
): boolean {
  const normalized = normalizePath(skillPath);
  if (
    normalized.includes("/skills/versions/") ||
    normalized.includes("/skills/projections/") ||
    normalized.startsWith("managed://")
  ) {
    return true;
  }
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
    const sourceKind = resolveProviderSkillSourceKind(rawSkill);
    const isProject = sourceKind === "repo" || sourceKind === "project";
    if (!isProject && isManagedSnapshotPath(rawSkill.path, exportedPaths)) {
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
        name: skill.declaredName,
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
