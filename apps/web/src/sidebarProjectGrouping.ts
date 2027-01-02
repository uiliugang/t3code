import type {
  EnvironmentId,
  ScopedProjectRef,
  SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import {
  buildProjectGroups,
  derivePhysicalProjectKey,
  isPickableProjectMember,
  pickableProjectGroups,
  resolveScratchProjectScopeKey,
  selectGroupDefaultProject,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  createThreadProjectScopeMatcher,
  expandScopedProjectRefsWithMultiRootContainers,
  type ThreadRepositoryPathInput,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import { selectProjectWithProvider } from "@t3tools/client-runtime/state/new-thread-project";
import { msg, mSource, type Msg } from "gt-react";

import type { MessageResolver } from "./i18n/messages";
import type { Project } from "./types";

export const PROJECT_GROUPING_MODE_LABELS: Record<SidebarProjectGroupingMode, string | Msg> = {
  repository: msg({ context: "sidebar project grouping mode" })`Group by repository`,
  repository_path: msg({ context: "sidebar project grouping mode" })`Group by repository path`,
  separate: msg({ context: "sidebar project grouping mode" })`Keep separate`,
};

export function withProjectGroupingOverride(
  overrides: Readonly<Record<string, SidebarProjectGroupingMode>> | undefined,
  overrideKey: string,
  selection: SidebarProjectGroupingMode | "inherit",
): Record<string, SidebarProjectGroupingMode> {
  const next = { ...overrides };
  if (selection === "inherit") delete next[overrideKey];
  else next[overrideKey] = selection;
  return next;
}

export type EnvironmentPresence = "local-only" | "remote-only" | "mixed";

export interface SidebarProjectGroupMember extends Project {
  physicalProjectKey: string;
  environmentLabel: string | null;
}

export interface SidebarProjectSnapshot extends Project {
  projectKey: string;
  displayName: string;
  groupedProjectCount: number;
  environmentPresence: EnvironmentPresence;
  allRemoteMembersAreDesktopLocal: boolean;
  memberProjects: readonly SidebarProjectGroupMember[];
  memberProjectRefs: readonly ScopedProjectRef[];
  remoteEnvironmentLabels: readonly string[];
  pinned: boolean;
  archived: boolean;
}

export function projectGroupsSpanEnvironments(
  groups: ReadonlyArray<Pick<SidebarProjectSnapshot, "memberProjects">>,
): boolean {
  const environmentIds = new Set<EnvironmentId>();
  for (const group of groups) {
    for (const member of group.memberProjects) {
      environmentIds.add(member.environmentId);
      if (environmentIds.size > 1) return true;
    }
  }
  return false;
}

export interface SidebarProjectPickerEntry {
  group: SidebarProjectSnapshot;
  targetProject: SidebarProjectGroupMember;
  isPreferred: boolean;
}

export function getSidebarProjectSettingsKey(
  group: SidebarProjectSnapshot,
  settings: ProjectGroupingSettings,
  projects: ReadonlyArray<Project>,
  projectRef?: ScopedProjectRef,
): string {
  if (!group.isScratch) return group.projectKey;
  const project =
    group.memberProjects.find(
      (member) =>
        member.environmentId === projectRef?.environmentId && member.id === projectRef.projectId,
    ) ??
    group.memberProjects.find((member) => member.environmentId === projectRef?.environmentId) ??
    group;
  return (
    buildPhysicalToLogicalProjectKeyMap({ projects, settings, primaryEnvironmentId: null }).get(
      derivePhysicalProjectKey(project),
    ) ?? group.projectKey
  );
}

interface SidebarProjectScopeInput {
  readonly groups: ReadonlyArray<SidebarProjectSnapshot>;
  readonly keys: ReadonlyArray<string>;
  readonly settings?: ProjectGroupingSettings;
  readonly canClearMissingScope?: boolean;
}

/** Resolves each of `keys` to its current group key without rescanning every group per key. */
export function createSidebarProjectScopeKeyResolver(
  input: SidebarProjectScopeInput,
): (key: string) => string | null {
  // The sidebar resolves on every render, so the usual zero or one key skips the index.
  const known =
    input.keys.length > 1 ? new Set(input.groups.map((group) => group.projectKey)) : null;
  const scratchGroups = known ? input.groups.filter((group) => group.isScratch) : input.groups;
  return (key) => {
    if (known ? known.has(key) : input.groups.some((group) => group.projectKey === key)) return key;
    const scratch = scratchGroups.find(
      (group) =>
        group.isScratch &&
        resolveScratchProjectScopeKey(key, group.memberProjects, input.settings) ===
          group.projectKey,
    );
    return scratch?.projectKey ?? (input.canClearMissingScope ? null : key);
  };
}

function resolveProjectScopeKeySet(input: SidebarProjectScopeInput): Set<string> {
  const resolveKey = createSidebarProjectScopeKeyResolver(input);
  return new Set(input.keys.flatMap((key) => resolveKey(key) ?? []));
}

export function resolveSidebarProjectScopeKeys(input: SidebarProjectScopeInput): string[] {
  return [...resolveProjectScopeKeySet(input)];
}

export function filterSidebarProjectScopeKeysByEnvironment(input: {
  readonly groups: readonly SidebarProjectSnapshot[];
  readonly environmentIds: readonly EnvironmentId[];
  readonly keys: readonly string[];
  readonly settings: ProjectGroupingSettings;
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
}): readonly string[] {
  if (input.environmentIds.every((id) => input.excludedEnvironmentIds.has(id))) return input.keys;
  // Only an explicit deselection drops a project. Already hidden and unloaded groups keep their keys.
  const hidden = new Set(
    input.groups
      .filter((group) =>
        group.memberProjectRefs.every((ref) => input.excludedEnvironmentIds.has(ref.environmentId)),
      )
      .map((group) => group.projectKey),
  );
  const resolveKey = createSidebarProjectScopeKeyResolver(input);
  return input.keys.filter((key) => !hidden.has(resolveKey(key) ?? key));
}

export function resolveSidebarProjectScope(
  input: SidebarProjectScopeInput & {
    readonly allProjects: ReadonlyArray<Project>;
    readonly loadedThreads?: ReadonlyArray<ThreadRepositoryPathInput>;
  },
) {
  const selected = resolveProjectScopeKeySet(input);
  if (selected.size > 0) {
    for (const group of input.groups) {
      if (group.archived) selected.delete(group.projectKey);
    }
  }
  const projectScopeKeys = [...selected];
  const projectGroups =
    selected.size === 0
      ? []
      : pickableProjectGroups(input.groups.filter((group) => selected.has(group.projectKey)));
  const selectedMembers = projectGroups.flatMap((group) => group.memberProjects);
  const scopedProjectRefs =
    projectGroups.length === 0
      ? []
      : expandScopedProjectRefsWithMultiRootContainers(
          selectedMembers,
          input.allProjects,
          input.loadedThreads,
        );
  const scopedProjectKeys =
    projectGroups.length === 0
      ? null
      : new Set(scopedProjectRefs.map((ref) => `${ref.environmentId}:${ref.projectId}`));
  const matchesThread =
    projectGroups.length === 0
      ? null
      : createThreadProjectScopeMatcher(selectedMembers, input.allProjects);
  return { projectScopeKeys, projectGroups, scopedProjectRefs, scopedProjectKeys, matchesThread };
}

export function buildPhysicalToLogicalProjectKeyMap(input: {
  projects: ReadonlyArray<Project>;
  settings: ProjectGroupingSettings;
  primaryEnvironmentId: EnvironmentId | null;
}): Map<string, string> {
  const mapping = new Map<string, string>();
  const groups = buildProjectGroups({
    projects: input.projects,
    settings: input.settings,
    preferredEnvironmentId: input.primaryEnvironmentId,
  });
  for (const group of groups) {
    for (const member of group.members) {
      mapping.set(member.physicalProjectKey, group.key);
    }
  }
  return mapping;
}

export function buildSidebarProjectSnapshots(
  input: {
    projects: ReadonlyArray<Project>;
    settings: ProjectGroupingSettings;
    excludedEnvironmentIds?: ReadonlySet<EnvironmentId> | undefined;
    groupScratchProjects?: boolean;
    primaryEnvironmentId: EnvironmentId | null;
    resolveEnvironmentLabel: (environmentId: EnvironmentId) => string | null;
    isDesktopLocalEnvironment?: (environmentId: EnvironmentId) => boolean;
  },
  resolve: MessageResolver = mSource,
): SidebarProjectSnapshot[] {
  const excluded = input.excludedEnvironmentIds;
  return buildProjectGroups(
    {
      projects: excluded?.size
        ? input.projects.filter((project) => !excluded.has(project.environmentId))
        : input.projects,
      groupScratchProjects: input.groupScratchProjects ?? false,
      settings: input.settings,
      preferredEnvironmentId: input.primaryEnvironmentId,
    },
    resolve,
  ).map((group): SidebarProjectSnapshot => {
    const members = group.members.map(
      ({ physicalProjectKey, project }): SidebarProjectGroupMember => ({
        ...project,
        physicalProjectKey,
        environmentLabel: input.resolveEnvironmentLabel(project.environmentId),
      }),
    );
    const representative =
      members.find(
        (member) =>
          member.environmentId === group.representative.environmentId &&
          member.id === group.representative.id,
      ) ?? members[0]!;

    const hasLocal =
      input.primaryEnvironmentId !== null &&
      members.some((member) => member.environmentId === input.primaryEnvironmentId);
    const hasRemote =
      input.primaryEnvironmentId !== null
        ? members.some((member) => member.environmentId !== input.primaryEnvironmentId)
        : false;
    const remoteMembers = members.filter(
      (member) =>
        input.primaryEnvironmentId !== null && member.environmentId !== input.primaryEnvironmentId,
    );
    const remoteEnvironmentLabels = remoteMembers
      .flatMap((member) => (member.environmentLabel ? [member.environmentLabel] : []))
      .filter((label, index, labels) => labels.indexOf(label) === index);
    const isDesktopLocal = input.isDesktopLocalEnvironment ?? (() => false);
    const allRemoteMembersAreDesktopLocal =
      remoteMembers.length > 0 &&
      remoteMembers.every((member) => isDesktopLocal(member.environmentId));
    return {
      ...representative,
      projectKey: group.key,
      displayName: group.label,
      groupedProjectCount: members.length,
      environmentPresence:
        hasLocal && hasRemote ? "mixed" : hasRemote ? "remote-only" : "local-only",
      allRemoteMembersAreDesktopLocal,
      memberProjects: members,
      memberProjectRefs: group.memberProjectRefs,
      remoteEnvironmentLabels,
      pinned: group.pinned,
      archived: group.archived,
    };
  });
}

export function buildSidebarProjectPickerEntries(input: {
  groups: ReadonlyArray<SidebarProjectSnapshot>;
  preferredProjectRef: ScopedProjectRef | null;
  selectionEnvironmentId?: EnvironmentId;
  /** Moves an entry off a machine that has no provider when another of its machines has one. */
  hasReadyProvider?: (project: SidebarProjectGroupMember) => boolean | null;
}) {
  const preferredProjectRef = input.preferredProjectRef;
  const entries = input.groups.flatMap((group): SidebarProjectPickerEntry[] => {
    const members = group.memberProjects.filter(isPickableProjectMember);
    const isPreferred = preferredProjectRef
      ? group.memberProjectRefs.some(
          (projectRef) =>
            projectRef.environmentId === preferredProjectRef.environmentId &&
            projectRef.projectId === preferredProjectRef.projectId,
        )
      : false;
    const preferredProject = preferredProjectRef
      ? (members.find(
          (project) =>
            project.environmentId === preferredProjectRef.environmentId &&
            project.id === preferredProjectRef.projectId,
        ) ??
        selectGroupDefaultProject(
          members.filter((project) => project.environmentId === preferredProjectRef.environmentId),
        ))
      : null;
    const defaultTarget =
      preferredProject ??
      members.find(
        (project) => project.environmentId === group.environmentId && project.id === group.id,
      ) ??
      members[0];
    if (!defaultTarget) return [];
    const targetProject =
      input.selectionEnvironmentId && input.selectionEnvironmentId !== defaultTarget.environmentId
        ? (selectGroupDefaultProject(
            members.filter((project) => project.environmentId === input.selectionEnvironmentId),
          ) ?? defaultTarget)
        : input.hasReadyProvider
          ? selectProjectWithProvider(defaultTarget, members, input.hasReadyProvider)
          : defaultTarget;

    return [{ group, targetProject, isPreferred }];
  });
  // The current project leads, even ahead of pinned projects.
  const preferred = entries.find((entry) => entry.isPreferred);
  if (!preferred) return entries;
  return [preferred, ...entries.filter((entry) => entry !== preferred)];
}

/**
 * Resolves the checkout a draft picker row represents for tag derivation and single-project
 * selection, honoring pending multi-repo locks, active non-ad-hoc rows, sidebar machine
 * filters/exclusions, and provider-ready fallback.
 */
export function resolveDraftPickerCheckout(input: {
  readonly entry: SidebarProjectPickerEntry;
  readonly selectedMember?: SidebarProjectGroupMember | undefined;
  readonly lockToTarget: boolean;
  readonly activeSidebarEnvironmentId: EnvironmentId | null;
  readonly excludedSidebarEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly hasReadyProvider: (project: SidebarProjectGroupMember) => boolean | null;
}): SidebarProjectGroupMember {
  const {
    entry,
    selectedMember,
    lockToTarget,
    activeSidebarEnvironmentId,
    excludedSidebarEnvironmentIds,
    hasReadyProvider,
  } = input;
  if (selectedMember !== undefined) {
    return selectedMember;
  }
  const baseTarget = entry.targetProject;
  if (lockToTarget) {
    return baseTarget;
  }
  if (
    activeSidebarEnvironmentId !== null &&
    baseTarget.environmentId === activeSidebarEnvironmentId
  ) {
    return baseTarget;
  }
  const allowedMembers = entry.group.memberProjects.filter((candidate) => {
    if (!isPickableProjectMember(candidate)) return false;
    if (activeSidebarEnvironmentId !== null) {
      return (
        candidate.environmentId === baseTarget.environmentId ||
        candidate.environmentId === activeSidebarEnvironmentId
      );
    }
    if (excludedSidebarEnvironmentIds.size > 0) {
      return (
        candidate.environmentId === baseTarget.environmentId ||
        !excludedSidebarEnvironmentIds.has(candidate.environmentId)
      );
    }
    return true;
  });
  return selectProjectWithProvider(baseTarget, allowedMembers, hasReadyProvider);
}

/**
 * Returns the row's displayed checkout when it is eligible for multi-repo workspace combination,
 * disabling combination whenever the displayed checkout belongs to a different machine.
 */
export function selectCombinableGroupMember(input: {
  readonly resolvedCheckout: SidebarProjectGroupMember;
  readonly selectedEnvironmentId: EnvironmentId | null;
  readonly multiRepoEnvironmentIds: ReadonlySet<EnvironmentId>;
}): SidebarProjectGroupMember | undefined {
  const { resolvedCheckout, selectedEnvironmentId, multiRepoEnvironmentIds } = input;
  if (!isPickableProjectMember(resolvedCheckout)) return undefined;
  if (!multiRepoEnvironmentIds.has(resolvedCheckout.environmentId)) return undefined;
  if (selectedEnvironmentId !== null && resolvedCheckout.environmentId !== selectedEnvironmentId) {
    return undefined;
  }
  return resolvedCheckout;
}

function parentPathHint(cwd: string): string | null {
  const segments = cwd.replaceAll("\\", "/").split("/").filter(Boolean);
  if (segments.length < 2) return null;
  return segments[segments.length - 2] ?? null;
}

/**
 * Computes short disambiguation suffixes (machine label or parent folder) for project
 * groups that share the exact same display name so duplicate headers and filter chips
 * remain distinguishable.
 */
export function buildProjectDisambiguatorMap(
  groups: readonly SidebarProjectSnapshot[],
): ReadonlyMap<string, string> {
  const byName = new Map<string, SidebarProjectSnapshot[]>();
  for (const group of groups) {
    const key = group.displayName.trim().toLowerCase();
    const bucket = byName.get(key);
    if (bucket) bucket.push(group);
    else byName.set(key, [group]);
  }
  const suffixes = new Map<string, string>();
  for (const bucket of byName.values()) {
    if (bucket.length < 2) continue;
    const envHints = bucket.map((group) => {
      const labels = [
        ...new Set(
          group.memberProjects
            .map((member) => member.environmentLabel?.trim())
            .filter((label): label is string => Boolean(label)),
        ),
      ];
      return labels.length > 0 ? labels.join(", ") : null;
    });
    const distinctEnvHints = new Set(envHints.filter(Boolean));
    for (let index = 0; index < bucket.length; index += 1) {
      const group = bucket[index]!;
      const envHint = envHints[index];
      const pathHint = parentPathHint(group.workspaceRoot);
      const suffix =
        distinctEnvHints.size > 1 && envHint
          ? envHint
          : pathHint && pathHint.toLowerCase() !== group.displayName.trim().toLowerCase()
            ? pathHint
            : envHint;
      if (suffix) suffixes.set(group.projectKey, suffix);
    }
  }
  return suffixes;
}

export function formatDisambiguatedProjectName(
  group: Pick<SidebarProjectSnapshot, "projectKey" | "displayName">,
  disambiguators: ReadonlyMap<string, string>,
): string {
  const suffix = disambiguators.get(group.projectKey);
  return suffix ? `${group.displayName} · ${suffix}` : group.displayName;
}
