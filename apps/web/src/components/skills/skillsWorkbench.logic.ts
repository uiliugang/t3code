import {
  normalizeCanonicalTagIds,
  type LocalOnlySkillEntry,
  type MergedSkillsRegistry,
} from "@t3tools/client-runtime/state/skills";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  resolveCanonicalTagId,
  type EnvironmentId,
  type SkillDefinition,
  type SkillId,
  type SkillInstallation,
  type SkillRelease,
  type TagId,
} from "@t3tools/contracts";
import { msg, part, plural } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

export type WorkbenchSkillItem =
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

export type WorkbenchSkillBadgeKind =
  | "version-conflict"
  | "local-modified"
  | "failed"
  | "pending-tags"
  | "waiting-transfer"
  | "downloading"
  | "update-available"
  | "local-only"
  | null;

export interface WorkbenchSkillStatusSummary {
  /** Null when every in-scope installation is healthy and the skill is shared (silent healthy state). */
  readonly badge: WorkbenchSkillBadgeKind;
  readonly needsAttention: boolean;
  readonly conflictCount: number;
  readonly localModifiedCount: number;
  readonly failedCount: number;
  readonly pendingTagsCount: number;
  readonly waitingTransferCount: number;
  readonly updateAvailableCount: number;
  readonly hasCliExport: boolean;
}

export interface WorkbenchSkillFilters {
  readonly search: string;
  readonly environmentId: EnvironmentId | null;
  readonly allowedEnvironmentIds?: ReadonlySet<EnvironmentId> | null | undefined;
  readonly tagId: TagId | null;
  readonly onlyAttention: boolean;
}

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function toLocalOnlyWorkbenchItem(entry: LocalOnlySkillEntry): WorkbenchSkillItem {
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

export function buildWorkbenchSkillItems(
  registry: MergedSkillsRegistry,
): ReadonlyArray<WorkbenchSkillItem> {
  const items: Array<WorkbenchSkillItem> = [];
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
    items.push(toLocalOnlyWorkbenchItem(localEntry));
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

export function classifyWorkbenchSkillStatus(
  item: WorkbenchSkillItem,
): WorkbenchSkillStatusSummary {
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

  let badge: WorkbenchSkillBadgeKind = null;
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

export function filterWorkbenchSkillItems(
  items: ReadonlyArray<WorkbenchSkillItem>,
  filters: WorkbenchSkillFilters,
  tagRegistry: Pick<MergedTagRegistry, "tagsById">,
): ReadonlyArray<WorkbenchSkillItem> {
  const query = filters.search.trim().toLowerCase();
  const targetCanonicalTagId =
    filters.tagId === null
      ? null
      : (resolveCanonicalTagId(filters.tagId, tagRegistry.tagsById) ?? filters.tagId);

  return items.filter((item) => {
    if (filters.onlyAttention && !classifyWorkbenchSkillStatus(item).needsAttention) {
      return false;
    }
    if (filters.allowedEnvironmentIds != null) {
      if (item.kind === "local-only") {
        if (!filters.allowedEnvironmentIds.has(item.originEnvironmentId)) return false;
      } else {
        const envScope = item.definition.scope.value.environments;
        const matchesAnyAllowed =
          envScope.mode === "all"
            ? filters.allowedEnvironmentIds.size > 0
            : envScope.ids.some((id) => filters.allowedEnvironmentIds!.has(id));
        const installedOnAllowed = [...item.installations.keys()].some((id) =>
          filters.allowedEnvironmentIds!.has(id),
        );
        if (!matchesAnyAllowed && !installedOnAllowed) {
          return false;
        }
      }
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

export function formatWorkbenchScopeSummary(
  item: WorkbenchSkillItem,
  options: {
    readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
    readonly tagRegistry: Pick<MergedTagRegistry, "tagsById" | "activeTagsById">;
    readonly resolve: MessageResolver;
    readonly omitLocalOnlyPrefix?: boolean | undefined;
  },
): string {
  const { environmentLabels, tagRegistry, resolve, omitLocalOnlyPrefix = false } = options;
  const { environments, tags } = item.definition.scope.value;

  let envPart: string;
  if (item.kind === "local-only") {
    const envName = environmentLabels.get(item.originEnvironmentId) ?? item.originEnvironmentId;
    envPart = omitLocalOnlyPrefix
      ? envName
      : resolve(msg`Local only · ${{ environment: envName }}`);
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
  item: WorkbenchSkillItem,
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
