import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";
import {
  canonicalJsonDigest,
  isEnvironmentAllowedByPropagation,
  resolveCanonicalTagId,
  SkillId,
  type DisabledManagedSkillIds,
  type DisabledManagedSkillIdsProjectOverride,
  type DisabledSkills,
  type DisabledSkillsProjectOverride,
  type EffectiveSkill,
  type EffectiveSkillDeliveryMode,
  type EffectiveSkillDisabledReason,
  type EnvironmentId,
  type ProviderDriverKind,
  type SkillDefinition,
  type SkillInstallation,
  type SkillNativeFeature,
  type SkillRelease,
  type TagEntity,
  type TagId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";

export type EffectiveSkillProviderKind =
  | "codex"
  | "claudeAgent"
  | "pi"
  | "antigravity"
  | "opencode"
  | "cursor"
  | "acp";

export interface EffectiveSkillProviderInput {
  readonly kind: EffectiveSkillProviderKind | ProviderDriverKind;
  readonly supportsNativeProjection?: boolean | undefined;
  readonly supportedNativeFeatures?:
    | ReadonlySet<SkillNativeFeature>
    | ReadonlyArray<SkillNativeFeature>
    | undefined;
  readonly claudePluginName?: string | undefined;
}

export interface EffectiveSkillProviderCapabilities {
  readonly kind: EffectiveSkillProviderKind;
  readonly supportsNativeProjection: boolean;
  readonly supportedNativeFeatures: ReadonlySet<SkillNativeFeature>;
  readonly claudePluginName: string;
}

export interface ResolveThreadEffectiveTagIdsInput {
  readonly repositoryTagIds: ReadonlyArray<TagId>;
  readonly scratchTagIds: ReadonlyArray<TagId>;
  readonly inheritedParentTagIds?: ReadonlyArray<TagId> | undefined;
  readonly tagsById: ReadonlyMap<TagId, TagEntity>;
}

export interface ThreadEffectiveTagIds {
  readonly activeTagIds: ReadonlySet<TagId>;
  readonly knownActiveTagIds: ReadonlySet<TagId>;
}

export interface LocalSkillPackage {
  readonly release: SkillRelease;
  readonly packageDir: string | null;
}

export interface ExternalEffectiveSkillInput {
  readonly skillId?: SkillId | undefined;
  readonly name: string;
  readonly invocationName?: string | undefined;
  readonly aliases?: ReadonlyArray<string> | undefined;
  readonly description?: string | undefined;
  readonly packageDir?: string | null | undefined;
  readonly disableModelInvocation?: boolean | undefined;
  readonly userInvocable?: boolean | undefined;
}

export interface EffectiveSkillsContext {
  readonly currentEnvironmentId: EnvironmentId;
  readonly peerTrusted?: boolean | undefined;
  readonly bridgeOptedIn?: boolean | undefined;
  readonly provider: EffectiveSkillProviderKind | ProviderDriverKind | EffectiveSkillProviderInput;
  readonly definitions: ReadonlyArray<SkillDefinition>;
  readonly installationsBySkillId: ReadonlyMap<SkillId, SkillInstallation>;
  readonly localPackages: ReadonlyArray<LocalSkillPackage>;
  readonly tagsById: ReadonlyMap<TagId, TagEntity>;
  readonly activeTagIds?: ReadonlySet<TagId> | undefined;
  readonly repositoryTagIds?: ReadonlyArray<TagId> | undefined;
  readonly scratchTagIds?: ReadonlyArray<TagId> | undefined;
  readonly inheritedParentTagIds?: ReadonlyArray<TagId> | undefined;
  readonly projectSkills?: ReadonlyArray<ExternalEffectiveSkillInput> | undefined;
  readonly providerNativeSkills?: ReadonlyArray<ExternalEffectiveSkillInput> | undefined;
  readonly environmentDisabledManagedSkillIds?: DisabledManagedSkillIds | undefined;
  readonly projectDisabledManagedSkillIds?: DisabledManagedSkillIdsProjectOverride | undefined;
  readonly environmentDisabledSkills?: DisabledSkills | undefined;
  readonly projectDisabledSkills?: DisabledSkillsProjectOverride | undefined;
  readonly threadToolOverrides?: ThreadToolOverrides | undefined;
}

export interface EffectiveSkillsResult {
  readonly skills: ReadonlyArray<EffectiveSkill>;
  readonly enabledManaged: ReadonlyArray<EffectiveSkill>;
  readonly setFingerprint: string;
  readonly contentFingerprint: string;
}

const DEFAULT_CLAUDE_PLUGIN_NAME = "t3";
const SKILL_SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const CLAUDE_NATIVE_FEATURES: ReadonlySet<SkillNativeFeature> = new Set([
  "hooks",
  "allowed-tools",
  "context-fork",
]);
const EMPTY_NATIVE_FEATURES: ReadonlySet<SkillNativeFeature> = new Set();

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export function normalizeEffectiveSkillProviderKind(
  driver: EffectiveSkillProviderKind | ProviderDriverKind,
): EffectiveSkillProviderKind {
  const value: string = driver;
  switch (value) {
    case "codex":
    case "claudeAgent":
    case "pi":
    case "antigravity":
    case "opencode":
    case "cursor":
    case "acp":
      return value;
    default:
      return "acp";
  }
}

export function resolveEffectiveSkillProviderCapabilities(
  provider: EffectiveSkillProviderKind | ProviderDriverKind | EffectiveSkillProviderInput,
): EffectiveSkillProviderCapabilities {
  const input: EffectiveSkillProviderInput =
    typeof provider === "string" ? { kind: provider } : provider;
  const kind = normalizeEffectiveSkillProviderKind(input.kind);

  let supportsNativeProjection: boolean;
  switch (kind) {
    case "codex":
    case "claudeAgent":
      supportsNativeProjection = input.supportsNativeProjection ?? true;
      break;
    case "pi":
      supportsNativeProjection = input.supportsNativeProjection === true;
      break;
    case "antigravity":
    case "opencode":
    case "cursor":
    case "acp":
      supportsNativeProjection = false;
      break;
  }

  // MCP fallback delivers instructions and file reads only; it cannot execute native features.
  const supportedNativeFeatures: ReadonlySet<SkillNativeFeature> = !supportsNativeProjection
    ? EMPTY_NATIVE_FEATURES
    : input.supportedNativeFeatures !== undefined
      ? new Set(input.supportedNativeFeatures)
      : kind === "claudeAgent"
        ? CLAUDE_NATIVE_FEATURES
        : EMPTY_NATIVE_FEATURES;

  const trimmedPluginName = input.claudePluginName?.trim();
  const claudePluginName =
    trimmedPluginName !== undefined && trimmedPluginName.length > 0
      ? trimmedPluginName
      : DEFAULT_CLAUDE_PLUGIN_NAME;

  return {
    kind,
    supportsNativeProjection,
    supportedNativeFeatures,
    claudePluginName,
  };
}

export function resolveThreadEffectiveTagIds(
  input: ResolveThreadEffectiveTagIdsInput,
): ThreadEffectiveTagIds {
  const knownActiveTagIds = new Set<TagId>();
  for (const tag of input.tagsById.values()) {
    if (tag.deletedAt === null && tag.mergedIntoTagId === null) {
      knownActiveTagIds.add(tag.id);
    }
  }

  const activeTagIds = new Set<TagId>();
  const lists = [
    input.repositoryTagIds,
    input.scratchTagIds,
    ...(input.inheritedParentTagIds === undefined ? [] : [input.inheritedParentTagIds]),
  ];
  for (const list of lists) {
    for (const rawTagId of list) {
      const canonical = resolveCanonicalTagId(rawTagId, input.tagsById);
      if (canonical === null) continue;
      // `resolveCanonicalTagId` returns the raw id when absent from `tagsById`; require a live entity.
      const entity = input.tagsById.get(canonical);
      if (entity === undefined || entity.deletedAt !== null || entity.mergedIntoTagId !== null) {
        continue;
      }
      activeTagIds.add(entity.id);
    }
  }

  return { activeTagIds, knownActiveTagIds };
}

interface PreferenceLookup {
  readonly threadManagedSkillIds: ReadonlyMap<string, boolean>;
  readonly threadSkills: ReadonlyMap<string, boolean>;
  readonly projectDisabledManagedSkillIds: ReadonlyMap<string, boolean>;
  readonly projectDisabledSkills: ReadonlyMap<string, boolean>;
  readonly environmentDisabledManagedSkillIds: ReadonlySet<string>;
  readonly environmentDisabledSkills: ReadonlySet<string>;
}

type PreferenceOutcome =
  | { readonly enabled: true }
  | { readonly enabled: false; readonly disabledReason: EffectiveSkillDisabledReason };

function buildExactBooleanMap(
  record: Readonly<Record<string, boolean>> | undefined,
): ReadonlyMap<string, boolean> {
  const map = new Map<string, boolean>();
  if (record === undefined) return map;
  for (const [id, value] of Object.entries(record)) {
    if (typeof value === "boolean") {
      map.set(id, value);
    }
  }
  return map;
}

function buildLowerCaseBooleanMap(
  record: Readonly<Record<string, boolean>> | undefined,
): ReadonlyMap<string, boolean> {
  const map = new Map<string, boolean>();
  if (record === undefined) return map;
  for (const [name, value] of Object.entries(record)) {
    if (typeof value === "boolean") {
      map.set(name.toLowerCase(), value);
    }
  }
  return map;
}

function lookupNameSwitch(
  map: ReadonlyMap<string, boolean>,
  declaredName: string,
  invocationName: string,
): boolean | undefined {
  const declaredKey = declaredName.toLowerCase();
  const byDeclared = map.get(declaredKey);
  if (byDeclared !== undefined) return byDeclared;
  const invocationKey = invocationName.toLowerCase();
  return invocationKey === declaredKey ? undefined : map.get(invocationKey);
}

function resolveManagedPreference(
  skillId: SkillId,
  declaredName: string,
  invocationName: string,
  prefs: PreferenceLookup,
): PreferenceOutcome {
  const threadById = prefs.threadManagedSkillIds.get(skillId);
  if (threadById !== undefined) {
    return threadById
      ? { enabled: true }
      : { enabled: false, disabledReason: "disabled-by-thread" };
  }
  const threadByName = lookupNameSwitch(prefs.threadSkills, declaredName, invocationName);
  if (threadByName !== undefined) {
    return threadByName
      ? { enabled: true }
      : { enabled: false, disabledReason: "disabled-by-thread" };
  }

  const projectById = prefs.projectDisabledManagedSkillIds.get(skillId);
  if (projectById !== undefined) {
    return projectById
      ? { enabled: false, disabledReason: "disabled-by-project" }
      : { enabled: true };
  }
  const projectByName = lookupNameSwitch(prefs.projectDisabledSkills, declaredName, invocationName);
  if (projectByName !== undefined) {
    return projectByName
      ? { enabled: false, disabledReason: "disabled-by-project" }
      : { enabled: true };
  }

  if (
    prefs.environmentDisabledManagedSkillIds.has(skillId) ||
    prefs.environmentDisabledSkills.has(declaredName.toLowerCase()) ||
    prefs.environmentDisabledSkills.has(invocationName.toLowerCase())
  ) {
    return { enabled: false, disabledReason: "disabled-by-environment" };
  }

  return { enabled: true };
}

function resolveExternalPreference(
  declaredName: string,
  invocationName: string,
  prefs: PreferenceLookup,
): PreferenceOutcome {
  const threadByName = lookupNameSwitch(prefs.threadSkills, declaredName, invocationName);
  if (threadByName !== undefined) {
    return threadByName
      ? { enabled: true }
      : { enabled: false, disabledReason: "disabled-by-thread" };
  }

  const projectByName = lookupNameSwitch(prefs.projectDisabledSkills, declaredName, invocationName);
  if (projectByName !== undefined) {
    return projectByName
      ? { enabled: false, disabledReason: "disabled-by-project" }
      : { enabled: true };
  }

  if (
    prefs.environmentDisabledSkills.has(declaredName.toLowerCase()) ||
    prefs.environmentDisabledSkills.has(invocationName.toLowerCase())
  ) {
    return { enabled: false, disabledReason: "disabled-by-environment" };
  }

  return { enabled: true };
}

function evaluateTagScope(
  scope: SkillDefinition["scope"]["value"]["tags"],
  activeTagIds: ReadonlySet<TagId>,
  tagsById: ReadonlyMap<TagId, TagEntity>,
): "matched" | "pending-tags" | "tag-out-of-scope" {
  if (scope.mode === "all") return "matched";
  if (scope.ids.length === 0) return "tag-out-of-scope";

  let hasPendingTag = false;
  for (const rawTagId of scope.ids) {
    const canonical = resolveCanonicalTagId(rawTagId, tagsById);
    if (canonical === null) continue;
    const entity = tagsById.get(canonical);
    if (entity === undefined) {
      hasPendingTag = true;
      continue;
    }
    if (entity.deletedAt !== null || entity.mergedIntoTagId !== null) continue;
    if (activeTagIds.has(entity.id)) return "matched";
  }

  return hasPendingTag ? "pending-tags" : "tag-out-of-scope";
}

function normalizePackageDir(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function packageKey(skillId: SkillId, digest: string): string {
  return `${skillId}\0${digest}`;
}

function synthesizeExternalSkillId(
  origin: "project" | "provider-native",
  declaredName: string,
): SkillId {
  const lowered = declaredName.toLowerCase();
  const sanitized = lowered.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  const direct = `${origin}.${sanitized}`;
  if (sanitized === lowered && SKILL_SAFE_SEGMENT_PATTERN.test(direct)) {
    return SkillId.make(direct);
  }
  const digest = canonicalJsonDigest([origin, lowered]);
  const maxSlugLength = 128 - origin.length - 1 - 1 - digest.length;
  const slug = (sanitized.length > 0 ? sanitized : "skill").slice(0, maxSlugLength);
  return SkillId.make(`${origin}.${slug}.${digest}`);
}

function compareExternalSkills(left: EffectiveSkill, right: EffectiveSkill): number {
  const byLower = compareStrings(left.declaredName.toLowerCase(), right.declaredName.toLowerCase());
  if (byLower !== 0) return byLower;
  return compareStrings(left.skillId, right.skillId);
}

function hashFingerprintEntries(entries: ReadonlyArray<ReadonlyArray<string | null>>): string {
  if (entries.length === 0) return "";
  return bytesToHex(sha256(utf8ToBytes(JSON.stringify(entries))));
}

export function resolveEffectiveSkills(context: EffectiveSkillsContext): EffectiveSkillsResult {
  const providerCaps = resolveEffectiveSkillProviderCapabilities(context.provider);
  const deliveryMode: EffectiveSkillDeliveryMode = providerCaps.supportsNativeProjection
    ? "native-projection"
    : "mcp-fallback";
  const peerTrusted = context.peerTrusted ?? false;
  const bridgeOptedIn = context.bridgeOptedIn ?? false;

  const { activeTagIds } = resolveThreadEffectiveTagIds({
    repositoryTagIds: context.repositoryTagIds ?? [],
    scratchTagIds: context.scratchTagIds ?? [],
    inheritedParentTagIds: [
      ...(context.activeTagIds === undefined ? [] : Array.from(context.activeTagIds)),
      ...(context.inheritedParentTagIds ?? []),
    ],
    tagsById: context.tagsById,
  });

  const prefs: PreferenceLookup = {
    threadManagedSkillIds: buildExactBooleanMap(context.threadToolOverrides?.managedSkillIds),
    threadSkills: buildLowerCaseBooleanMap(context.threadToolOverrides?.skills),
    projectDisabledManagedSkillIds: buildExactBooleanMap(context.projectDisabledManagedSkillIds),
    projectDisabledSkills: buildLowerCaseBooleanMap(context.projectDisabledSkills),
    environmentDisabledManagedSkillIds: new Set(context.environmentDisabledManagedSkillIds ?? []),
    environmentDisabledSkills: new Set(
      (context.environmentDisabledSkills ?? []).map((name) => name.toLowerCase()),
    ),
  };

  const occupiedNames = new Set<string>();
  const projectDeclaredNames = new Set<string>();
  const projectEffectiveSkills: Array<EffectiveSkill> = [];

  for (const input of context.projectSkills ?? []) {
    const declaredName = input.name.trim();
    if (declaredName.length === 0) continue;
    const declaredKey = declaredName.toLowerCase();
    if (projectDeclaredNames.has(declaredKey)) continue;
    projectDeclaredNames.add(declaredKey);

    const trimmedInvocation = input.invocationName?.trim();
    const invocationName =
      trimmedInvocation !== undefined && trimmedInvocation.length > 0
        ? trimmedInvocation
        : declaredName;
    const aliases = (input.aliases ?? [])
      .map((alias) => alias.trim())
      .filter((alias) => alias.length > 0);
    const preference = resolveExternalPreference(declaredName, invocationName, prefs);

    occupiedNames.add(declaredKey);
    occupiedNames.add(invocationName.toLowerCase());
    for (const alias of aliases) occupiedNames.add(alias.toLowerCase());

    projectEffectiveSkills.push({
      skillId: input.skillId ?? synthesizeExternalSkillId("project", declaredName),
      origin: "project",
      declaredName,
      invocationName,
      aliases,
      description: input.description ?? "",
      digest: null,
      packageDir: normalizePackageDir(input.packageDir),
      deliveryMode: "provider-native",
      eligible: true,
      enabled: preference.enabled,
      ...(preference.enabled ? {} : { disabledReason: preference.disabledReason }),
      disableModelInvocation: input.disableModelInvocation ?? false,
      userInvocable: input.userInvocable ?? true,
    });
  }
  projectEffectiveSkills.sort(compareExternalSkills);

  const packagesByKey = new Map<string, LocalSkillPackage>();
  for (const pkg of context.localPackages) {
    const key = packageKey(pkg.release.skillId, pkg.release.digest);
    const existing = packagesByKey.get(key);
    if (
      existing === undefined ||
      (normalizePackageDir(existing.packageDir) === null &&
        normalizePackageDir(pkg.packageDir) !== null)
    ) {
      packagesByKey.set(key, pkg);
    }
  }

  const activeDefinitionsById = new Map<SkillId, SkillDefinition>();
  for (const definition of context.definitions) {
    if (definition.deleted.value !== null) continue;
    if (!activeDefinitionsById.has(definition.id)) {
      activeDefinitionsById.set(definition.id, definition);
    }
  }
  const sortedDefinitions = Array.from(activeDefinitionsById.values()).sort((left, right) =>
    compareStrings(left.id, right.id),
  );

  const claimedManagedNames = new Set<string>();
  const managedEffectiveSkills: Array<EffectiveSkill> = [];

  for (const definition of sortedDefinitions) {
    const rawInstallation = context.installationsBySkillId.get(definition.id);
    const installation =
      rawInstallation !== undefined &&
      rawInstallation.skillId === definition.id &&
      rawInstallation.environmentId === context.currentEnvironmentId
        ? rawInstallation
        : undefined;
    const installedDigest = installation?.installedDigest ?? null;
    const localPackage =
      installedDigest === null
        ? undefined
        : packagesByKey.get(packageKey(definition.id, installedDigest));
    const release = localPackage?.release;
    const packageDir = normalizePackageDir(localPackage?.packageDir);

    const declaredName = release?.declaredName ?? definition.meta.value.name;
    const description = release?.description ?? definition.meta.value.description;
    const disableModelInvocation = release?.capabilities.disableModelInvocation ?? false;
    const userInvocable = release?.capabilities.userInvocable ?? true;

    const invocationName =
      providerCaps.kind === "claudeAgent" && deliveryMode === "native-projection"
        ? `${providerCaps.claudePluginName}:${declaredName}`
        : declaredName;
    const aliases =
      providerCaps.kind === "claudeAgent" && deliveryMode === "native-projection"
        ? [declaredName]
        : [];

    let hardGateFailure: EffectiveSkillDisabledReason | undefined;
    if (
      !isEnvironmentAllowedByPropagation(
        definition.propagation.value,
        context.currentEnvironmentId,
        { peerTrusted, bridgeOptedIn },
      )
    ) {
      hardGateFailure = "propagation-denied";
    } else if (
      definition.scope.value.environments.mode === "selected" &&
      !definition.scope.value.environments.ids.includes(context.currentEnvironmentId)
    ) {
      hardGateFailure = "environment-out-of-scope";
    } else {
      const tagOutcome = evaluateTagScope(
        definition.scope.value.tags,
        activeTagIds,
        context.tagsById,
      );
      if (tagOutcome !== "matched") {
        hardGateFailure = tagOutcome;
      } else if (
        installation === undefined ||
        installedDigest === null ||
        release === undefined ||
        packageDir === null
      ) {
        hardGateFailure = "package-not-ready";
      } else if (
        release.capabilities.nativeFeaturesRequired.some(
          (feature) => !providerCaps.supportedNativeFeatures.has(feature),
        )
      ) {
        hardGateFailure = "provider-incompatible";
      } else {
        const declaredKey = declaredName.toLowerCase();
        if (projectDeclaredNames.has(declaredKey)) {
          hardGateFailure = "shadowed-by-project-skill";
        } else if (claimedManagedNames.has(declaredKey)) {
          hardGateFailure = "name-collision";
        } else {
          claimedManagedNames.add(declaredKey);
          occupiedNames.add(declaredKey);
          occupiedNames.add(invocationName.toLowerCase());
          for (const alias of aliases) occupiedNames.add(alias.toLowerCase());
        }
      }
    }

    if (hardGateFailure !== undefined) {
      managedEffectiveSkills.push({
        skillId: definition.id,
        origin: "managed",
        declaredName,
        invocationName,
        aliases,
        description,
        digest: installedDigest,
        packageDir,
        deliveryMode,
        eligible: false,
        enabled: false,
        disabledReason: hardGateFailure,
        disableModelInvocation,
        userInvocable,
      });
      continue;
    }

    const preference = resolveManagedPreference(definition.id, declaredName, invocationName, prefs);
    managedEffectiveSkills.push({
      skillId: definition.id,
      origin: "managed",
      declaredName,
      invocationName,
      aliases,
      description,
      digest: installedDigest,
      packageDir,
      deliveryMode,
      eligible: true,
      enabled: preference.enabled,
      ...(preference.enabled ? {} : { disabledReason: preference.disabledReason }),
      disableModelInvocation,
      userInvocable,
    });
  }

  const seenProviderNativeNames = new Set<string>();
  const providerNativeEffectiveSkills: Array<EffectiveSkill> = [];
  for (const input of context.providerNativeSkills ?? []) {
    const declaredName = input.name.trim();
    if (declaredName.length === 0) continue;
    const trimmedInvocation = input.invocationName?.trim();
    const invocationName =
      trimmedInvocation !== undefined && trimmedInvocation.length > 0
        ? trimmedInvocation
        : declaredName;
    const declaredKey = declaredName.toLowerCase();
    const invocationKey = invocationName.toLowerCase();
    if (
      occupiedNames.has(declaredKey) ||
      occupiedNames.has(invocationKey) ||
      seenProviderNativeNames.has(declaredKey)
    ) {
      continue;
    }
    seenProviderNativeNames.add(declaredKey);

    const aliases = (input.aliases ?? [])
      .map((alias) => alias.trim())
      .filter((alias) => alias.length > 0);
    const preference = resolveExternalPreference(declaredName, invocationName, prefs);

    providerNativeEffectiveSkills.push({
      skillId: input.skillId ?? synthesizeExternalSkillId("provider-native", declaredName),
      origin: "provider-native",
      declaredName,
      invocationName,
      aliases,
      description: input.description ?? "",
      digest: null,
      packageDir: normalizePackageDir(input.packageDir),
      deliveryMode: "provider-native",
      eligible: true,
      enabled: preference.enabled,
      ...(preference.enabled ? {} : { disabledReason: preference.disabledReason }),
      disableModelInvocation: input.disableModelInvocation ?? false,
      userInvocable: input.userInvocable ?? true,
    });
  }
  providerNativeEffectiveSkills.sort(compareExternalSkills);

  const enabledManaged = managedEffectiveSkills.filter((skill) => skill.enabled);
  const setFingerprint = hashFingerprintEntries(
    enabledManaged.map((skill) => [skill.skillId, skill.invocationName, skill.deliveryMode]),
  );
  const contentFingerprint = hashFingerprintEntries(
    enabledManaged.map((skill) => [
      skill.skillId,
      skill.digest,
      skill.invocationName,
      skill.deliveryMode,
    ]),
  );

  return {
    skills: [
      ...projectEffectiveSkills,
      ...managedEffectiveSkills,
      ...providerNativeEffectiveSkills,
    ],
    enabledManaged,
    setFingerprint,
    contentFingerprint,
  };
}
