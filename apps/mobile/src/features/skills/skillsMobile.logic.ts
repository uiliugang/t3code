import {
  normalizeCanonicalTagIds,
  type LocalOnlySkillEntry,
  type MergedSkillsRegistry,
} from "@t3tools/client-runtime/state/skills";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  resolveCanonicalTagId,
  type EnvironmentId,
  type MarketplaceSkillSummary,
  type MarketplaceSourceKind,
  type SkillDefinition,
  type SkillDigest,
  type SkillId,
  type SkillInstallation,
  type SkillPropagationPolicy,
  type SkillRelease,
  type SkillScope,
  type SkillSourceKind,
  type TagId,
} from "@t3tools/contracts";
import { msg, part, plural } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export const SKILL_COPY_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export type MobileSkillItem =
  | {
      readonly kind: "shared";
      readonly key: string;
      readonly skillId: SkillId;
      readonly originEnvironmentId: null;
      readonly definition: SkillDefinition;
      readonly definitionEnvironmentIds: ReadonlySet<EnvironmentId>;
      readonly installations: ReadonlyMap<EnvironmentId, SkillInstallation>;
      readonly latestRelease: SkillRelease | null;
    }
  | {
      readonly kind: "local-only";
      readonly key: string;
      readonly skillId: SkillId;
      readonly originEnvironmentId: EnvironmentId;
      readonly definition: SkillDefinition;
      readonly definitionEnvironmentIds: ReadonlySet<EnvironmentId>;
      readonly installations: ReadonlyMap<EnvironmentId, SkillInstallation>;
      readonly latestRelease: SkillRelease | null;
    };

export type MobileSkillBadgeKind =
  | "version-conflict"
  | "local-modified"
  | "failed"
  | "pending-tags"
  | "waiting-transfer"
  | "downloading"
  | "update-available"
  | "local-only"
  | null;

export interface MobileSkillStatusSummary {
  /** Null when every in-scope installation is healthy and the skill is shared (silent healthy state). */
  readonly badge: MobileSkillBadgeKind;
  readonly needsAttention: boolean;
  readonly conflictCount: number;
  readonly localModifiedCount: number;
  readonly failedCount: number;
  readonly pendingTagsCount: number;
  readonly waitingTransferCount: number;
  readonly updateAvailableCount: number;
  readonly hasCliExport: boolean;
}

export interface MobileSkillFilters {
  readonly search: string;
  readonly environmentId: EnvironmentId | null;
  readonly tagId: TagId | null;
  readonly onlyAttention: boolean;
}

export interface MobileSkillEnvironmentSummary {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
}

export interface MobileEnvironmentChipOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly offline: boolean;
}

export type CliExportBlockReason = "tag-scoped" | "not-in-scope" | "metadata-only" | null;

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export function shortSkillDigest(digest: string | null | undefined): string {
  if (!digest) return "-";
  return digest.slice(0, 8);
}

export function buildDefaultCopySkillName(rawName: string): string {
  const sanitized = rawName
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "")
    .replace(/-+$/, "");
  const base = sanitized.length > 0 ? sanitized.slice(0, 121) : "skill";
  return `${base}-local`;
}

export function validateCopySkillName(rawName: string): "empty" | "invalid" | null {
  const trimmed = rawName.trim();
  if (trimmed.length === 0) return "empty";
  return SKILL_COPY_NAME_PATTERN.test(trimmed) ? null : "invalid";
}

function toLocalOnlyMobileItem(entry: LocalOnlySkillEntry): MobileSkillItem {
  const installations = new Map<EnvironmentId, SkillInstallation>();
  if (entry.installation !== null) {
    installations.set(entry.originEnvironmentId, entry.installation);
  }
  return {
    kind: "local-only",
    key: `local:${entry.originEnvironmentId}:${entry.skillId}`,
    skillId: entry.skillId,
    originEnvironmentId: entry.originEnvironmentId,
    definition: entry.definition,
    definitionEnvironmentIds: new Set([entry.originEnvironmentId]),
    installations,
    latestRelease: entry.latestRelease,
  };
}

export function buildMobileSkillItems(
  registry: MergedSkillsRegistry,
): ReadonlyArray<MobileSkillItem> {
  const items: Array<MobileSkillItem> = [];
  for (const definition of registry.definitions) {
    items.push({
      kind: "shared",
      key: `shared:${definition.id}`,
      skillId: definition.id,
      originEnvironmentId: null,
      definition,
      definitionEnvironmentIds:
        registry.definitionEnvironmentIdsBySkillId.get(definition.id) ?? new Set(),
      installations: registry.installationsBySkillId.get(definition.id) ?? new Map(),
      latestRelease: registry.latestReleaseBySkillId.get(definition.id) ?? null,
    });
  }
  for (const localEntry of registry.localOnlySkills) {
    items.push(toLocalOnlyMobileItem(localEntry));
  }
  items.sort((left, right) => {
    const byName = compareStrings(
      left.definition.meta.value.name.toLowerCase(),
      right.definition.meta.value.name.toLowerCase(),
    );
    return byName !== 0 ? byName : compareStrings(left.key, right.key);
  });
  return items;
}

export function isCliExportBlockedByTagScope(definition: SkillDefinition): boolean {
  return definition.scope.value.tags.mode === "selected";
}

export function getCliExportBlockReason(
  definition: SkillDefinition,
  installation: SkillInstallation | undefined,
): CliExportBlockReason {
  if (isCliExportBlockedByTagScope(definition)) return "tag-scoped";
  if (installation?.status === "not-in-scope") return "not-in-scope";
  if (installation?.status === "metadata-only") return "metadata-only";
  return null;
}

export function classifyMobileSkillStatus(item: MobileSkillItem): MobileSkillStatusSummary {
  let conflictCount = 0;
  let localModifiedCount = 0;
  let failedCount = 0;
  let pendingTagsCount = 0;
  let waitingTransferCount = 0;
  let downloadingCount = 0;
  let updateAvailableCount = 0;
  let hasCliExport = false;

  for (const installation of item.installations.values()) {
    switch (installation.status) {
      case "version-conflict":
        conflictCount += 1;
        break;
      case "local-modified":
        localModifiedCount += 1;
        break;
      case "failed":
      case "source-unreachable":
        failedCount += 1;
        break;
      case "pending-tags":
        pendingTagsCount += 1;
        break;
      case "waiting-transfer":
        waitingTransferCount += 1;
        break;
      case "downloading":
        downloadingCount += 1;
        break;
      default:
        break;
    }
    if (
      installation.status === "installed" &&
      installation.availableUpstreamDigest !== null &&
      installation.availableUpstreamDigest !== installation.installedDigest
    ) {
      updateAvailableCount += 1;
    }
    if (installation.cliExports.some((entry) => entry.status === "exported")) {
      hasCliExport = true;
    }
  }

  let badge: MobileSkillBadgeKind = null;
  if (conflictCount > 0) badge = "version-conflict";
  else if (localModifiedCount > 0) badge = "local-modified";
  else if (failedCount > 0) badge = "failed";
  else if (pendingTagsCount > 0) badge = "pending-tags";
  else if (waitingTransferCount > 0) badge = "waiting-transfer";
  else if (downloadingCount > 0) badge = "downloading";
  else if (updateAvailableCount > 0) badge = "update-available";
  else if (item.kind === "local-only") badge = "local-only";

  const needsAttention =
    conflictCount > 0 ||
    localModifiedCount > 0 ||
    failedCount > 0 ||
    pendingTagsCount > 0 ||
    waitingTransferCount > 0 ||
    updateAvailableCount > 0;

  return {
    badge,
    needsAttention,
    conflictCount,
    localModifiedCount,
    failedCount,
    pendingTagsCount,
    waitingTransferCount,
    updateAvailableCount,
    hasCliExport,
  };
}

export function countAttentionSkills(items: ReadonlyArray<MobileSkillItem>): number {
  let total = 0;
  for (const item of items) {
    if (classifyMobileSkillStatus(item).needsAttention) total += 1;
  }
  return total;
}

export function filterMobileSkillItems(
  items: ReadonlyArray<MobileSkillItem>,
  filters: MobileSkillFilters,
  tagRegistry: Pick<MergedTagRegistry, "tagsById">,
): ReadonlyArray<MobileSkillItem> {
  const query = filters.search.trim().toLowerCase();
  const targetCanonicalTagId =
    filters.tagId === null
      ? null
      : (resolveCanonicalTagId(filters.tagId, tagRegistry.tagsById) ?? filters.tagId);

  return items.filter((item) => {
    if (filters.onlyAttention && !classifyMobileSkillStatus(item).needsAttention) {
      return false;
    }
    if (filters.environmentId !== null) {
      if (item.kind === "local-only") {
        if (item.originEnvironmentId !== filters.environmentId) return false;
      } else {
        const envScope = item.definition.scope.value.environments;
        const inScope = envScope.mode === "all" || envScope.ids.includes(filters.environmentId);
        if (!inScope && !item.installations.has(filters.environmentId)) {
          return false;
        }
      }
    }
    if (targetCanonicalTagId !== null) {
      const tagScope = item.definition.scope.value.tags;
      if (tagScope.mode !== "selected") return false;
      const matchesTag = tagScope.ids.some((rawId) => {
        const canonical = resolveCanonicalTagId(rawId, tagRegistry.tagsById) ?? rawId;
        return canonical === targetCanonicalTagId;
      });
      if (!matchesTag) return false;
    }
    if (query.length > 0) {
      const name = item.definition.meta.value.name.toLowerCase();
      const desc = item.definition.meta.value.description.toLowerCase();
      const locator = item.definition.meta.value.source.locator.toLowerCase();
      if (!name.includes(query) && !desc.includes(query) && !locator.includes(query)) {
        return false;
      }
    }
    return true;
  });
}

export function formatMobileScopeSummary(
  item: MobileSkillItem,
  options: {
    readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
    readonly tagRegistry: Pick<MergedTagRegistry, "tagsById" | "activeTagsById">;
    readonly resolve: MessageResolver;
  },
): string {
  const { environmentLabels, tagRegistry, resolve } = options;
  const { environments, tags } = item.definition.scope.value;

  let envPart: string;
  if (item.kind === "local-only") {
    const envName = environmentLabels.get(item.originEnvironmentId) ?? item.originEnvironmentId;
    envPart = resolve(msg`Local only · ${{ environment: envName }}`);
  } else if (environments.mode === "all") {
    envPart = resolve(msg("All environments"));
  } else if (environments.ids.length === 0) {
    envPart = resolve(msg("No environments"));
  } else if (environments.ids.length === 1) {
    const onlyId = environments.ids[0]!;
    envPart = environmentLabels.get(onlyId) ?? onlyId;
  } else {
    const count = environments.ids.length;
    envPart = resolve(
      msg`${plural({ count }, { one: part`${{ count }} environment`, other: part`${{ count }} environments` })}`,
    );
  }

  if (tags.mode === "all") {
    return envPart;
  }
  if (tags.ids.length === 0) {
    return `${envPart} · ${resolve(msg("No tags"))}`;
  }

  const normalizedTagIds = normalizeCanonicalTagIds(tags.ids, tagRegistry);
  const tagLabels: Array<string> = [];
  for (const tagId of normalizedTagIds) {
    const entity = tagRegistry.activeTagsById.get(tagId);
    tagLabels.push(`#${entity?.name ?? tagId}`);
  }
  const visibleTags =
    tagLabels.length <= 2
      ? tagLabels.join(" ")
      : `${tagLabels.slice(0, 2).join(" ")} +${tagLabels.length - 2}`;
  return `${envPart} · ${visibleTags}`;
}

export function pickPreferredSkillEnvironmentId(
  item: MobileSkillItem,
  connectedSkillSyncEnvironmentIds: ReadonlyArray<EnvironmentId>,
  options?: {
    readonly writableEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
    readonly definitionEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
    readonly requireMaterializedPackage?: boolean | undefined;
  },
): EnvironmentId | null {
  const hasInstalled = (envId: EnvironmentId) => {
    const inst = item.installations.get(envId);
    return inst !== undefined && inst.installedDigest !== null;
  };
  const hasMaterializedPackage = (envId: EnvironmentId) => {
    const inst = item.installations.get(envId);
    return inst !== undefined && (inst.installedDigest !== null || inst.localVersions.length > 0);
  };
  if (item.kind === "local-only") {
    if (!connectedSkillSyncEnvironmentIds.includes(item.originEnvironmentId)) {
      return null;
    }
    if (options?.requireMaterializedPackage === true) {
      return hasMaterializedPackage(item.originEnvironmentId) ? item.originEnvironmentId : null;
    }
    return item.originEnvironmentId;
  }

  const writable = options?.writableEnvironmentIds;
  const definitionHolders = options?.definitionEnvironmentIds ?? item.definitionEnvironmentIds;
  const isWritable = (envId: EnvironmentId) => writable === undefined || writable.has(envId);
  const holdsSkill = (envId: EnvironmentId) =>
    definitionHolders.has(envId) || item.installations.has(envId);

  if (options?.requireMaterializedPackage === true) {
    if (writable !== undefined) {
      for (const envId of connectedSkillSyncEnvironmentIds) {
        if (isWritable(envId) && hasInstalled(envId)) {
          return envId;
        }
      }
      for (const envId of connectedSkillSyncEnvironmentIds) {
        if (isWritable(envId) && hasMaterializedPackage(envId)) {
          return envId;
        }
      }
    }
    for (const envId of connectedSkillSyncEnvironmentIds) {
      if (hasInstalled(envId)) {
        return envId;
      }
    }
    for (const envId of connectedSkillSyncEnvironmentIds) {
      if (hasMaterializedPackage(envId)) {
        return envId;
      }
    }
    return null;
  }

  if (writable !== undefined) {
    for (const envId of connectedSkillSyncEnvironmentIds) {
      if (isWritable(envId) && hasInstalled(envId)) {
        return envId;
      }
    }
    for (const envId of connectedSkillSyncEnvironmentIds) {
      if (isWritable(envId) && holdsSkill(envId)) {
        return envId;
      }
    }
  }
  for (const envId of connectedSkillSyncEnvironmentIds) {
    if (hasInstalled(envId)) {
      return envId;
    }
  }
  for (const envId of connectedSkillSyncEnvironmentIds) {
    if (holdsSkill(envId)) {
      return envId;
    }
  }
  return null;
}

export function mergeEnvironmentChipOptions(
  connectedEnvironments: ReadonlyArray<MobileSkillEnvironmentSummary>,
  extraIds: ReadonlyArray<EnvironmentId>,
  environmentLabels: ReadonlyMap<EnvironmentId, string> | undefined,
): ReadonlyArray<MobileEnvironmentChipOption> {
  const options: Array<MobileEnvironmentChipOption> = [];
  const seen = new Set<EnvironmentId>();
  for (const env of connectedEnvironments) {
    seen.add(env.environmentId);
    options.push({ environmentId: env.environmentId, label: env.label, offline: false });
  }
  for (const envId of extraIds) {
    if (seen.has(envId)) continue;
    seen.add(envId);
    options.push({
      environmentId: envId,
      label: environmentLabels?.get(envId) ?? envId,
      offline: true,
    });
  }
  return options;
}

export function hasEmptySelectedPropagation(
  mode: SkillPropagationPolicy["mode"],
  selectedEnvIds: ReadonlyArray<EnvironmentId>,
): boolean {
  return mode === "selected-environments" && selectedEnvIds.length === 0;
}

export function toggleIdInList<T extends string>(list: ReadonlyArray<T>, value: T): T[] {
  return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
}

function sameStringSet(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length !== right.length) return false;
  const set = new Set(left);
  return right.every((value) => set.has(value));
}

export function propagationDraftEquals(
  saved: SkillPropagationPolicy,
  mode: SkillPropagationPolicy["mode"],
  selectedEnvIds: ReadonlyArray<EnvironmentId>,
  originEnvId: EnvironmentId | null,
): boolean {
  if (saved.mode !== mode) return false;
  if (saved.mode === "local-only") {
    return originEnvId === null || saved.originEnvironmentId === originEnvId;
  }
  if (saved.mode === "selected-environments") {
    return sameStringSet(saved.environmentIds, selectedEnvIds);
  }
  return true;
}

export function scopeDraftEquals(
  saved: SkillScope,
  envMode: "all" | "selected",
  envIds: ReadonlyArray<EnvironmentId>,
  tagMode: "all" | "selected",
  tagIds: ReadonlyArray<TagId>,
  tagRegistry?: Pick<MergedTagRegistry, "tagsById">,
): boolean {
  const envsEqual =
    saved.environments.mode === envMode &&
    (saved.environments.mode === "all" || sameStringSet(saved.environments.ids, envIds));
  const savedTagIds =
    saved.tags.mode === "selected"
      ? tagRegistry
        ? normalizeCanonicalTagIds(saved.tags.ids, tagRegistry)
        : saved.tags.ids
      : [];
  const draftTagIds =
    tagMode === "selected"
      ? tagRegistry
        ? normalizeCanonicalTagIds(tagIds, tagRegistry)
        : tagIds
      : [];
  const tagsEqual =
    saved.tags.mode === tagMode &&
    (saved.tags.mode === "all" || sameStringSet(savedTagIds, draftTagIds));
  return envsEqual && tagsEqual;
}

export function resolveLocalOnlyOriginOptions(
  item: MobileSkillItem,
  connectedEnvironments: ReadonlyArray<MobileSkillEnvironmentSummary>,
  selectedOriginEnvId: EnvironmentId | null,
  environmentLabels: ReadonlyMap<EnvironmentId, string> | undefined,
): ReadonlyArray<MobileEnvironmentChipOption> {
  const initialPropagation = item.definition.propagation.value;
  return mergeEnvironmentChipOptions(
    connectedEnvironments,
    [
      ...(selectedOriginEnvId !== null ? [selectedOriginEnvId] : []),
      ...(initialPropagation.mode === "selected-environments"
        ? initialPropagation.environmentIds
        : []),
      ...Array.from(item.definitionEnvironmentIds),
      ...Array.from(item.installations.keys()),
    ],
    environmentLabels,
  );
}

export function canSelectLocalOnlyOriginEnvironment(input: {
  readonly item: MobileSkillItem;
  readonly environmentId: EnvironmentId;
  readonly connectedEnvironments: ReadonlyArray<MobileSkillEnvironmentSummary>;
  readonly writablePolicyEnvIds: ReadonlySet<EnvironmentId>;
}): boolean {
  const { item, environmentId, connectedEnvironments, writablePolicyEnvIds } = input;
  const isOnline = connectedEnvironments.some(
    (env) => env.environmentId === environmentId && env.connected,
  );
  return (
    isOnline &&
    writablePolicyEnvIds.has(environmentId) &&
    (item.definitionEnvironmentIds.has(environmentId) || item.installations.has(environmentId))
  );
}

export function resolvePolicyUpdateEnvironmentId(input: {
  readonly item: MobileSkillItem;
  readonly propagationMode: SkillPropagationPolicy["mode"];
  readonly localOnlyOriginEnvId: EnvironmentId | null;
  readonly primaryActionEnvId: EnvironmentId | null;
  readonly connectedEnvironments: ReadonlyArray<MobileSkillEnvironmentSummary>;
  readonly writablePolicyEnvIds: ReadonlySet<EnvironmentId>;
}): EnvironmentId | null {
  const {
    item,
    propagationMode,
    localOnlyOriginEnvId,
    primaryActionEnvId,
    connectedEnvironments,
    writablePolicyEnvIds,
  } = input;
  if (propagationMode === "local-only") {
    if (
      localOnlyOriginEnvId !== null &&
      canSelectLocalOnlyOriginEnvironment({
        item,
        environmentId: localOnlyOriginEnvId,
        connectedEnvironments,
        writablePolicyEnvIds,
      })
    ) {
      return localOnlyOriginEnvId;
    }
    return null;
  }
  return primaryActionEnvId;
}

export function resolvePreviewPackageDigest(
  installation: SkillInstallation | undefined,
  desiredDigest: SkillDigest,
): SkillDigest {
  if (installation?.installedDigest != null) {
    return installation.installedDigest;
  }
  if (installation !== undefined && installation.localVersions.includes(desiredDigest)) {
    return desiredDigest;
  }
  return installation?.localVersions.at(-1) ?? desiredDigest;
}

export interface MobileSkillSelection {
  readonly key: string;
  readonly skillId: SkillId;
  readonly kind: MobileSkillItem["kind"];
  readonly originEnvironmentId: EnvironmentId | null;
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
}

export function createMobileSkillSelection(item: MobileSkillItem): MobileSkillSelection {
  const envIds = new Set<EnvironmentId>(item.definitionEnvironmentIds);
  for (const envId of item.installations.keys()) {
    envIds.add(envId);
  }
  if (item.originEnvironmentId !== null) {
    envIds.add(item.originEnvironmentId);
  }
  return {
    key: item.key,
    skillId: item.skillId,
    kind: item.kind,
    originEnvironmentId: item.originEnvironmentId,
    environmentIds: Array.from(envIds),
  };
}

export function resolveSelectedMobileSkillItem(
  items: ReadonlyArray<MobileSkillItem>,
  selection: MobileSkillSelection,
  preferredEnvironmentId?: EnvironmentId | null,
): MobileSkillItem | null {
  const exact = items.find((item) => item.key === selection.key);
  if (exact !== undefined) return exact;

  const sameSkillItems = items.filter((item) => item.skillId === selection.skillId);
  if (sameSkillItems.length === 0) return null;

  if (selection.kind === "local-only") {
    return sameSkillItems.find((item) => item.kind === "shared") ?? null;
  }

  const shared = sameSkillItems.find((item) => item.kind === "shared");
  if (shared !== undefined) return shared;

  const heldEnvIds = new Set<EnvironmentId>(selection.environmentIds);
  const matchingLocal = sameSkillItems.filter(
    (item): item is Extract<MobileSkillItem, { readonly kind: "local-only" }> =>
      item.kind === "local-only" &&
      (heldEnvIds.size === 0 || heldEnvIds.has(item.originEnvironmentId)),
  );
  if (matchingLocal.length === 0) return null;
  if (preferredEnvironmentId) {
    const preferred = matchingLocal.find(
      (item) => item.originEnvironmentId === preferredEnvironmentId,
    );
    if (preferred !== undefined) return preferred;
  }
  return matchingLocal[0] ?? null;
}

export interface MobileMarketplaceEnvironmentOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly canUseMarketplace: boolean;
}

export function resolveMarketplaceTargetEnvironmentId(input: {
  readonly marketplaceEnvironments: ReadonlyArray<MobileMarketplaceEnvironmentOption>;
  readonly selectedEnvironmentId?: EnvironmentId | null;
  readonly preferredEnvironmentId?: EnvironmentId | null;
}): EnvironmentId | null {
  const { marketplaceEnvironments, selectedEnvironmentId, preferredEnvironmentId } = input;
  if (marketplaceEnvironments.length === 0) return null;

  if (selectedEnvironmentId != null) {
    const selected = marketplaceEnvironments.find(
      (env) => env.environmentId === selectedEnvironmentId,
    );
    if (selected !== undefined) return selected.environmentId;
  }

  if (preferredEnvironmentId != null) {
    const preferredPermitted = marketplaceEnvironments.find(
      (env) => env.environmentId === preferredEnvironmentId && env.canUseMarketplace,
    );
    if (preferredPermitted !== undefined) return preferredPermitted.environmentId;
  }

  const firstPermitted = marketplaceEnvironments.find((env) => env.canUseMarketplace);
  if (firstPermitted !== undefined) return firstPermitted.environmentId;

  if (preferredEnvironmentId != null) {
    const preferred = marketplaceEnvironments.find(
      (env) => env.environmentId === preferredEnvironmentId,
    );
    if (preferred !== undefined) return preferred.environmentId;
  }

  return marketplaceEnvironments[0]?.environmentId ?? null;
}

export function resolveInitialMarketplacePropagationEnvironmentIds(
  initialPropagation: SkillPropagationPolicy,
  environmentId: EnvironmentId,
  connectedEnvironments: ReadonlyArray<MobileSkillEnvironmentSummary>,
): ReadonlyArray<EnvironmentId> {
  if (initialPropagation.mode === "local-only") {
    return [environmentId];
  }
  if (initialPropagation.mode === "selected-environments") {
    return initialPropagation.environmentIds.length > 0
      ? [...new Set(initialPropagation.environmentIds)]
      : [environmentId];
  }
  const ids: Array<EnvironmentId> = [];
  const seen = new Set<EnvironmentId>();
  for (const env of connectedEnvironments) {
    if (seen.has(env.environmentId)) continue;
    seen.add(env.environmentId);
    ids.push(env.environmentId);
  }
  if (!seen.has(environmentId)) {
    ids.unshift(environmentId);
  }
  return ids;
}

export function selectLocalizedMarketplaceDescription(
  input: {
    readonly description?: string | undefined;
    readonly descriptionZh?: string | undefined;
  },
  locale: string,
): string {
  const preferZh = locale.trim().toLowerCase().startsWith("zh");
  const zh = input.descriptionZh?.trim() ?? "";
  const en = input.description?.trim() ?? "";
  if (preferZh) {
    return zh.length > 0 ? zh : en;
  }
  return en.length > 0 ? en : zh;
}

export function marketplaceItemKey(
  item: Pick<MarketplaceSkillSummary, "sourceId" | "slug" | "ref">,
): string {
  return `${item.sourceId}:${item.ref.kind}:${item.ref.locator}:${item.ref.requestedSkill ?? ""}:${item.slug}`;
}

export function mergeMarketplaceSearchPages(
  existing: ReadonlyArray<MarketplaceSkillSummary>,
  incoming: ReadonlyArray<MarketplaceSkillSummary>,
): ReadonlyArray<MarketplaceSkillSummary> {
  if (incoming.length === 0) return existing;
  const seen = new Set(existing.map(marketplaceItemKey));
  const appended: Array<MarketplaceSkillSummary> = [];
  for (const item of incoming) {
    const key = marketplaceItemKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    appended.push(item);
  }
  return appended.length > 0 ? [...existing, ...appended] : existing;
}

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export function toSafeMarketplaceExternalUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || CONTROL_CHAR_PATTERN.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return null;
  }
  return parsed.hostname.length > 0 ? parsed.toString() : null;
}

function hasCandidateChangedReason(value: unknown, depth: number, visited: Set<object>): boolean {
  if (depth > 4 || typeof value !== "object" || value === null) return false;
  if (visited.has(value)) return false;
  visited.add(value);
  if (
    "reason" in value &&
    (value as { readonly reason?: unknown }).reason === "candidate-changed"
  ) {
    return true;
  }
  if (
    "cause" in value &&
    hasCandidateChangedReason((value as { readonly cause?: unknown }).cause, depth + 1, visited)
  ) {
    return true;
  }
  if (
    "error" in value &&
    hasCandidateChangedReason((value as { readonly error?: unknown }).error, depth + 1, visited)
  ) {
    return true;
  }
  return false;
}

export function isMarketplaceCandidateChangedError(
  error: unknown,
  detail?: string | null,
): boolean {
  if (hasCandidateChangedReason(error, 0, new Set())) {
    return true;
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : typeof error === "object" &&
            error !== null &&
            "message" in error &&
            typeof (error as { readonly message?: unknown }).message === "string"
          ? (error as { readonly message: string }).message
          : "";
  const combined = `${message} ${detail ?? ""}`.toLowerCase();
  return (
    combined.includes("candidate-changed") ||
    combined.includes("reviewed content has changed") ||
    combined.includes("preview expired") ||
    combined.includes("expected skill digest does not match")
  );
}

export function formatSkillSourceKindLabel(
  kind: SkillSourceKind,
  resolve: MessageResolver,
): string {
  switch (kind) {
    case "local":
      return resolve(msg("Local directory"));
    case "skills":
      return resolve(msg("Vercel skills"));
    case "mtskills":
      return resolve(msg("Meituan mtskills"));
    case "skillhub":
      return resolve(msg("Tencent SkillHub"));
    case "clawhub":
      return "ClawHub";
    case "marketplace":
      return resolve(msg("Marketplace catalog"));
    case "git":
      return resolve(msg("Git repository"));
  }
}

export function formatMarketplaceSourceLabel(
  source: {
    readonly kind: MarketplaceSourceKind;
    readonly label: string;
    readonly builtIn?: boolean | undefined;
  },
  resolve: MessageResolver,
): string {
  if (source.kind === "skillhub") {
    if (
      source.builtIn !== false &&
      (source.label === "Tencent SkillHub" || source.label === "skillhub" || source.label === "")
    ) {
      return resolve(msg("Tencent SkillHub"));
    }
    return source.label;
  }
  if (source.kind === "mtskills") {
    if (
      source.builtIn !== false &&
      (source.label === "Meituan Skills" ||
        source.label === "Meituan mtskills" ||
        source.label === "mtskills" ||
        source.label === "")
    ) {
      return resolve(msg({ context: "marketplace source name" })`Meituan mtskills`);
    }
    return source.label;
  }
  if (source.kind === "skills") {
    if (
      source.builtIn !== false &&
      (source.label === "skills.sh" || source.label === "skills" || source.label === "")
    ) {
      return "skills.sh";
    }
    return source.label;
  }
  if (source.kind === "clawhub") {
    if (
      source.builtIn !== false &&
      (source.label === "ClawHub" || source.label === "clawhub" || source.label === "")
    ) {
      return "ClawHub";
    }
    return source.label;
  }
  return source.label;
}

export function shortMarketplaceDigest(digest: string | null | undefined): string {
  if (!digest) return "-";
  return digest.slice(0, 12);
}

export function formatMarketplaceByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.floor(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatMarketplaceVersionLabel(version: string | undefined): string | null {
  if (!version) return null;
  const trimmed = version.trim();
  if (trimmed.length === 0) return null;
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

export function formatMarketplaceEvaluationScore(score: number): string {
  const formatted = Number.isInteger(score) ? String(score) : String(Number(score.toFixed(2)));
  return score <= 5 ? `${formatted} / 5` : formatted;
}
