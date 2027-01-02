import {
  type EnvironmentId,
  repositoryGroupingKeyOf,
  resolveRepositoryKey,
  type TagEntity,
  type TagId,
} from "@t3tools/contracts";
import type { SidebarGroupBy, SidebarTagMembershipMode } from "@t3tools/contracts/settings";
import { mSource, msg, type M } from "gt-i18n";

import { scopedThreadKey, scopeThreadRef } from "../environment/scoped.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { resolveRepositoryDisplayName } from "./projectGrouping.ts";
import { normalizeProjectPathForComparison } from "./projects.ts";
import { compareTags, type MergedTagRegistry, resolveActiveCanonicalTagIds } from "./tags.ts";
import { resolveThreadActivityTimestamp, toSortableTimestamp } from "./threadSort.ts";
import {
  hasUnseenCompletion,
  resolveThreadListRowStatus,
  type ThreadListRowStatusInput,
} from "./threadStatus.ts";

export const TAG_GROUP_PREVIEW_COUNT = 20;
export const SCRATCH_GROUP_KEY = "scratch";

export type SidebarOccurrenceKey = string;
export type SidebarGroupKind = "tag" | "repository" | "untagged_repository" | "scratch" | "flat";
export type SidebarGroupDot = "attention" | "failed" | "working" | "unread";
export type SidebarTagGroupSortOrder = "sort_order" | "recent_activity";

export type ProjectionProject = Pick<
  EnvironmentProject,
  "environmentId" | "id" | "title" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
> &
  Partial<
    Pick<EnvironmentProject, "hasCustomTitle" | "archivedAt" | "workspaceConfig" | "trackedFolders">
  >;

export type ProjectionThread = Pick<
  EnvironmentThreadShell,
  | "environmentId"
  | "id"
  | "projectId"
  | "updatedAt"
  | "latestUserMessageAt"
  | "latestRun"
  | "runtime"
  | "hasPendingApprovals"
  | "hasPendingUserInput"
  | "pendingSubagentRequest"
  | "pendingGuestMessageCount"
  | "blockedOnThreadWait"
  | "connectionPhase"
  | "remoteWorking"
  | "pendingBackgroundTasks"
> &
  Partial<
    Pick<
      EnvironmentThreadShell,
      "lastVisitedAt" | "workspace" | "workspaceConfiguration" | "scratchTags" | "source"
    >
  >;

export interface SidebarGroupEntry<TThread extends ProjectionThread> {
  readonly occurrenceKey: SidebarOccurrenceKey;
  readonly threadKey: string;
  readonly thread: TThread;
  readonly sourceTagId: TagId | null;
  readonly primaryTagId: TagId | null;
  readonly secondaryTagIds: ReadonlyArray<TagId>;
  readonly repositoryKeys: ReadonlyArray<string>;
  readonly secondaryRepositoryKeys: ReadonlyArray<string>;
}

export interface SidebarGroupSection<TThread extends ProjectionThread> {
  readonly key: string;
  readonly kind: SidebarGroupKind;
  readonly tagId: TagId | null;
  readonly tag: TagEntity | null;
  readonly repositoryKey: string | null;
  readonly label: string;
  readonly pinned: boolean;
  readonly collapsed: boolean;
  readonly totalCount: number;
  readonly entries: ReadonlyArray<SidebarGroupEntry<TThread>>;
  readonly visibleEntries: ReadonlyArray<SidebarGroupEntry<TThread>>;
  readonly hiddenCount: number;
  readonly canShowLess: boolean;
  readonly dot: SidebarGroupDot | null;
  readonly hiddenDot: SidebarGroupDot | null;
}

export interface SidebarGroupedProjection<TThread extends ProjectionThread> {
  readonly groupBy: SidebarGroupBy;
  readonly membershipMode: SidebarTagMembershipMode;
  readonly sections: ReadonlyArray<SidebarGroupSection<TThread>>;
  readonly visibleOccurrences: ReadonlyArray<SidebarGroupEntry<TThread>>;
  readonly dedupedUnreadCount: number;
  readonly dedupedAttentionCount: number;
  readonly occurrenceToThreadKey: ReadonlyMap<SidebarOccurrenceKey, string>;
}

export interface BuildSidebarGroupedSectionsInput<TThread extends ProjectionThread> {
  readonly threads: ReadonlyArray<TThread>;
  readonly projects: ReadonlyArray<ProjectionProject>;
  readonly tagRegistry: Pick<
    MergedTagRegistry,
    "tags" | "tagsById" | "activeTagsById" | "tagIdsByRepositoryKey"
  >;
  readonly groupBy: SidebarGroupBy;
  readonly membershipMode: SidebarTagMembershipMode;
  readonly tagGroupSortOrder?: SidebarTagGroupSortOrder;
  readonly repositoryKeysByPath?: ReadonlyMap<string, string>;
  readonly collapsedKeys?: ReadonlySet<string>;
  readonly showAllKeys?: ReadonlySet<string>;
  readonly selectedThreadKey?: string | null;
  readonly previousThreadKey?: string | null;
  readonly hideEmptyPinnedTags?: boolean;
  /** Keep incoming thread order inside each section instead of re-sorting by recency. */
  readonly preserveThreadOrder?: boolean;
  readonly isUnread?: (thread: TThread) => boolean;
  readonly scratchLabel?: string;
  readonly previewCount?: number;
  readonly resolveMessage?: M;
}

interface ResolvedRepositoryRef {
  readonly repositoryKey: string;
  readonly displayName: string;
}

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function pathBasename(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, "");
  const index = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  return index >= 0 ? trimmed.slice(index + 1) || value : value;
}

function makeFolderRepositoryKey(environmentId: EnvironmentId, path: string): string {
  return resolveRepositoryKey({ environmentId, workspaceRoot: path });
}

function makeProjectKey(environmentId: EnvironmentId, projectId: string): string {
  return `${environmentId}:${projectId}`;
}

function makeEnvPathKey(environmentId: EnvironmentId, path: string): string {
  return `${environmentId}:${normalizeProjectPathForComparison(path)}`;
}

function resolveProjectRepositoryKeyForProjection(
  project: ProjectionProject,
  repositoryKeysByPath: ReadonlyMap<string, string> | undefined,
): string {
  const normalizedPath = normalizeProjectPathForComparison(project.workspaceRoot);
  const envPathKey = `${project.environmentId}:${normalizedPath}`;
  return (
    repositoryKeysByPath?.get(envPathKey) ??
    repositoryKeysByPath?.get(project.workspaceRoot) ??
    repositoryKeysByPath?.get(normalizedPath) ??
    (project.repositoryIdentity
      ? repositoryGroupingKeyOf(project.repositoryIdentity)
      : makeFolderRepositoryKey(project.environmentId, project.workspaceRoot))
  );
}

function lookupRepositoryKeyByPath(
  environmentId: EnvironmentId,
  path: string,
  repositoryKeysByPath: ReadonlyMap<string, string> | undefined,
  projectsByEnvPath: ReadonlyMap<string, ProjectionProject>,
  displayNameByRepositoryKey: ReadonlyMap<string, string>,
): ResolvedRepositoryRef | null {
  const normalizedPath = normalizeProjectPathForComparison(path);
  const envPathKey = `${environmentId}:${normalizedPath}`;
  const explicitKey =
    repositoryKeysByPath?.get(envPathKey) ??
    repositoryKeysByPath?.get(path) ??
    repositoryKeysByPath?.get(normalizedPath);
  const matchedProject = projectsByEnvPath.get(envPathKey);
  if (explicitKey !== undefined) {
    return {
      repositoryKey: explicitKey,
      displayName:
        displayNameByRepositoryKey.get(explicitKey) ?? matchedProject?.title ?? pathBasename(path),
    };
  }
  if (matchedProject?.repositoryIdentity) {
    const repositoryKey = repositoryGroupingKeyOf(matchedProject.repositoryIdentity);
    return {
      repositoryKey,
      displayName: displayNameByRepositoryKey.get(repositoryKey) ?? matchedProject.title,
    };
  }
  if (matchedProject && !matchedProject.isScratch) {
    const repositoryKey = makeFolderRepositoryKey(environmentId, matchedProject.workspaceRoot);
    return {
      repositoryKey,
      displayName: displayNameByRepositoryKey.get(repositoryKey) ?? matchedProject.title,
    };
  }
  return null;
}

function resolveThreadRepositoryRefs(
  thread: ProjectionThread,
  project: ProjectionProject | undefined,
  tagRegistry: BuildSidebarGroupedSectionsInput<ProjectionThread>["tagRegistry"],
  repositoryKeysByPath: ReadonlyMap<string, string> | undefined,
  projectsByEnvPath: ReadonlyMap<string, ProjectionProject>,
  displayNameByRepositoryKey: ReadonlyMap<string, string>,
): ResolvedRepositoryRef[] {
  const refsByKey = new Map<string, ResolvedRepositoryRef>();
  const addRef = (ref: ResolvedRepositoryRef) => {
    if (!refsByKey.has(ref.repositoryKey)) {
      refsByKey.set(ref.repositoryKey, ref);
    }
  };

  const singleRepoIdentityKey =
    project?.repositoryIdentity && (project.workspaceConfig?.roots.length ?? 0) <= 1
      ? repositoryGroupingKeyOf(project.repositoryIdentity)
      : null;

  const resolveRootPath = (sourcePath: string, alias?: string): ResolvedRepositoryRef => {
    const resolved = lookupRepositoryKeyByPath(
      thread.environmentId,
      sourcePath,
      repositoryKeysByPath,
      projectsByEnvPath,
      displayNameByRepositoryKey,
    );
    if (resolved !== null) return resolved;
    if (
      singleRepoIdentityKey !== null &&
      project !== undefined &&
      normalizeProjectPathForComparison(sourcePath) ===
        normalizeProjectPathForComparison(project.workspaceRoot)
    ) {
      return {
        repositoryKey: singleRepoIdentityKey,
        displayName: displayNameByRepositoryKey.get(singleRepoIdentityKey) ?? project.title,
      };
    }
    return {
      repositoryKey: makeFolderRepositoryKey(thread.environmentId, sourcePath),
      displayName: alias?.trim() || pathBasename(sourcePath),
    };
  };

  const bindings = thread.workspace?.bindings;
  if (bindings !== undefined && bindings.length > 0) {
    for (const binding of bindings) {
      addRef(resolveRootPath(binding.sourcePathAtBind, binding.alias));
    }
  } else {
    const roots = thread.workspaceConfiguration?.roots ?? project?.workspaceConfig?.roots;
    if (roots !== undefined && roots.length > 0) {
      for (const root of roots) {
        addRef(resolveRootPath(root.sourcePath, root.alias));
      }
    } else if (project !== undefined && !project.isScratch) {
      const repositoryKey = resolveProjectRepositoryKeyForProjection(project, repositoryKeysByPath);
      addRef({
        repositoryKey,
        displayName: displayNameByRepositoryKey.get(repositoryKey) ?? project.title,
      });
    }
  }

  // Tracked folders contribute tags when they resolve to a known repository or carry tags directly.
  if (project !== undefined && !project.isScratch && project.trackedFolders !== undefined) {
    for (const folder of project.trackedFolders) {
      const resolved = lookupRepositoryKeyByPath(
        thread.environmentId,
        folder.path,
        repositoryKeysByPath,
        projectsByEnvPath,
        displayNameByRepositoryKey,
      );
      if (resolved !== null) {
        addRef(resolved);
        continue;
      }
      const fallbackKey = makeFolderRepositoryKey(thread.environmentId, folder.path);
      if ((tagRegistry.tagIdsByRepositoryKey.get(fallbackKey)?.length ?? 0) > 0) {
        addRef({
          repositoryKey: fallbackKey,
          displayName: displayNameByRepositoryKey.get(fallbackKey) ?? folder.name,
        });
      }
    }
  }

  return Array.from(refsByKey.values());
}

function isAttentionStatus(status: ReturnType<typeof resolveThreadListRowStatus>): boolean {
  return (
    status === "input" ||
    status === "action" ||
    status === "approval" ||
    status === "request" ||
    status === "limited"
  );
}

function threadDotPriority(dot: SidebarGroupDot | null): number {
  switch (dot) {
    case "attention":
      return 4;
    case "failed":
      return 3;
    case "working":
      return 2;
    case "unread":
      return 1;
    case null:
      return 0;
  }
}

function resolveSidebarGroupDot<TThread extends ThreadListRowStatusInput>(
  threads: ReadonlyArray<TThread>,
  isUnread?: (thread: TThread) => boolean,
): SidebarGroupDot | null {
  let best: SidebarGroupDot | null = null;
  let bestPriority = 0;
  for (const thread of threads) {
    const status = resolveThreadListRowStatus(thread);
    let candidate: SidebarGroupDot | null = null;
    if (isAttentionStatus(status)) {
      return "attention";
    }
    if (status === "failed") {
      candidate = "failed";
    } else if (status === "working" || status === "preparing" || status === "waiting") {
      candidate = "working";
    } else if (isUnread ? isUnread(thread) : status === "ready" && hasUnseenCompletion(thread)) {
      candidate = "unread";
    }
    const priority = threadDotPriority(candidate);
    if (priority > bestPriority) {
      best = candidate;
      bestPriority = priority;
    }
  }
  return best;
}

function threadActivityMs(thread: ProjectionThread): number {
  const activity = resolveThreadActivityTimestamp(thread);
  return toSortableTimestamp(activity ?? undefined) ?? 0;
}

function compareEntriesByRecency<TThread extends ProjectionThread>(
  left: SidebarGroupEntry<TThread>,
  right: SidebarGroupEntry<TThread>,
): number {
  const delta = threadActivityMs(right.thread) - threadActivityMs(left.thread);
  return delta !== 0 ? delta : compareStrings(left.threadKey, right.threadKey);
}

function makeOccurrenceKey(
  prefix: "tag" | "repo" | "untagged" | "scratch",
  groupId: string | null,
  threadKey: string,
): SidebarOccurrenceKey {
  if (prefix === "scratch") return `scratch:${threadKey}`;
  return `${prefix}:${groupId}:${threadKey}`;
}

function rankTagsByRepoVotes(
  repoRefs: ReadonlyArray<ResolvedRepositoryRef>,
  tagRegistry: BuildSidebarGroupedSectionsInput<ProjectionThread>["tagRegistry"],
): { readonly primaryTagId: TagId | null; readonly sortedTagIds: TagId[] } {
  const votesByTagId = new Map<TagId, number>();
  for (const ref of repoRefs) {
    const rawIds = tagRegistry.tagIdsByRepositoryKey.get(ref.repositoryKey);
    if (rawIds === undefined || rawIds.length === 0) continue;
    const canonicalIds = resolveActiveCanonicalTagIds(rawIds, tagRegistry);
    for (const tagId of canonicalIds) {
      votesByTagId.set(tagId, (votesByTagId.get(tagId) ?? 0) + 1);
    }
  }
  if (votesByTagId.size === 0) {
    return { primaryTagId: null, sortedTagIds: [] };
  }
  // Multi-repo single-home winner: most hitting sub-repos, then Tag.sortOrder -> normalizedName -> id.
  const sortedTagIds = Array.from(votesByTagId.keys()).sort((leftId, rightId) => {
    const voteDelta = (votesByTagId.get(rightId) ?? 0) - (votesByTagId.get(leftId) ?? 0);
    if (voteDelta !== 0) return voteDelta;
    const leftTag = tagRegistry.activeTagsById.get(leftId)!;
    const rightTag = tagRegistry.activeTagsById.get(rightId)!;
    return compareTags(leftTag, rightTag);
  });
  return {
    primaryTagId: sortedTagIds[0] ?? null,
    sortedTagIds,
  };
}

function sectionLatestActivityMs<TThread extends ProjectionThread>(
  entries: ReadonlyArray<SidebarGroupEntry<TThread>>,
  preserveThreadOrder: boolean,
): number {
  if (!preserveThreadOrder) {
    return entries[0] ? threadActivityMs(entries[0].thread) : 0;
  }
  let latest = 0;
  for (const entry of entries) {
    const ms = threadActivityMs(entry.thread);
    if (ms > latest) latest = ms;
  }
  return latest;
}

function finalizeSection<TThread extends ProjectionThread>(input: {
  readonly key: string;
  readonly kind: SidebarGroupKind;
  readonly tagId: TagId | null;
  readonly tag: TagEntity | null;
  readonly repositoryKey: string | null;
  readonly label: string;
  readonly pinned: boolean;
  readonly entries: Array<SidebarGroupEntry<TThread>>;
  readonly collapsedKeys: ReadonlySet<string>;
  readonly showAllKeys: ReadonlySet<string>;
  readonly selectedThreadKey: string | null;
  readonly previousThreadKey?: string | null;
  readonly previewCount: number;
  readonly preserveThreadOrder?: boolean;
  readonly isUnread?: ((thread: TThread) => boolean) | undefined;
}): SidebarGroupSection<TThread> {
  if (input.preserveThreadOrder !== true) {
    input.entries.sort(compareEntriesByRecency);
  }
  const collapsed = input.collapsedKeys.has(input.key);
  const showAll = !collapsed && input.showAllKeys.has(input.key);
  const sliceCount = collapsed ? 0 : input.previewCount;
  const tail = input.entries.slice(sliceCount);
  const isPinnedVisible = (entry: SidebarGroupEntry<TThread>) =>
    (input.selectedThreadKey !== null && entry.threadKey === input.selectedThreadKey) ||
    (input.previousThreadKey != null && entry.threadKey === input.previousThreadKey);
  const hidden = tail.filter((entry) => !isPinnedVisible(entry));
  const listsAll = showAll || hidden.length === 0;
  const visibleEntries = collapsed
    ? []
    : listsAll
      ? input.entries
      : [...input.entries.slice(0, sliceCount), ...tail.filter(isPinnedVisible)];
  const hiddenEntries = collapsed ? input.entries : listsAll ? [] : hidden;
  const isUnread = input.isUnread;
  return {
    key: input.key,
    kind: input.kind,
    tagId: input.tagId,
    tag: input.tag,
    repositoryKey: input.repositoryKey,
    label: input.label,
    pinned: input.pinned,
    collapsed,
    totalCount: input.entries.length,
    entries: input.entries,
    visibleEntries,
    hiddenCount: hiddenEntries.length,
    canShowLess: showAll && hidden.length > 0,
    dot: resolveSidebarGroupDot(
      input.entries.map((entry) => entry.thread),
      isUnread,
    ),
    hiddenDot: resolveSidebarGroupDot(
      hiddenEntries.map((entry) => entry.thread),
      isUnread,
    ),
  };
}

export function buildSidebarGroupedSections<TThread extends ProjectionThread>(
  input: BuildSidebarGroupedSectionsInput<TThread>,
): SidebarGroupedProjection<TThread> {
  const collapsedKeys = input.collapsedKeys ?? new Set<string>();
  const showAllKeys = input.showAllKeys ?? new Set<string>();
  const selectedThreadKey = input.selectedThreadKey ?? null;
  const preserveThreadOrder = input.preserveThreadOrder === true;
  const previousThreadKey = input.previousThreadKey ?? null;
  const previewCount = input.previewCount ?? TAG_GROUP_PREVIEW_COUNT;
  const resolveMessage = input.resolveMessage ?? mSource;
  const scratchLabel = input.scratchLabel ?? resolveMessage(msg("No project"));

  const projectsByKey = new Map<string, ProjectionProject>();
  const projectsByEnvPath = new Map<string, ProjectionProject>();
  for (const project of input.projects) {
    projectsByKey.set(makeProjectKey(project.environmentId, project.id), project);
    if (!project.isScratch) {
      const envPathKey = makeEnvPathKey(project.environmentId, project.workspaceRoot);
      const isMultiRoot = (project.workspaceConfig?.roots.length ?? 0) >= 2;
      // Never let a legacy multi-root project sharing a root's path overwrite its single-repo entry.
      if (!isMultiRoot || !projectsByEnvPath.has(envPathKey)) {
        projectsByEnvPath.set(envPathKey, project);
      }
    }
  }
  const projectsByRepositoryKey = new Map<string, ProjectionProject[]>();
  for (const project of projectsByEnvPath.values()) {
    if ((project.workspaceConfig?.roots.length ?? 0) >= 2) continue;
    const repositoryKey = resolveProjectRepositoryKeyForProjection(
      project,
      input.repositoryKeysByPath,
    );
    const members = projectsByRepositoryKey.get(repositoryKey);
    if (members === undefined) {
      projectsByRepositoryKey.set(repositoryKey, [project]);
    } else {
      members.push(project);
    }
  }
  const displayNameByRepositoryKey = new Map<string, string>();
  for (const [repositoryKey, members] of projectsByRepositoryKey) {
    displayNameByRepositoryKey.set(
      repositoryKey,
      resolveRepositoryDisplayName(repositoryKey, members),
    );
  }

  const unreadThreadKeys = new Set<string>();
  const attentionThreadKeys = new Set<string>();
  const occurrenceToThreadKey = new Map<SidebarOccurrenceKey, string>();

  const recordCounts = (threadKey: string, thread: TThread) => {
    const status = resolveThreadListRowStatus(thread);
    if (isAttentionStatus(status)) {
      attentionThreadKeys.add(threadKey);
    }
    const unread = input.isUnread ? input.isUnread(thread) : hasUnseenCompletion(thread);
    if (unread) {
      unreadThreadKeys.add(threadKey);
    }
  };

  if (input.groupBy === "none") {
    const flatEntries: Array<SidebarGroupEntry<TThread>> = [];
    for (const thread of input.threads) {
      const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      recordCounts(threadKey, thread);
      const project = projectsByKey.get(makeProjectKey(thread.environmentId, thread.projectId));
      const repoRefs = resolveThreadRepositoryRefs(
        thread,
        project,
        input.tagRegistry,
        input.repositoryKeysByPath,
        projectsByEnvPath,
        displayNameByRepositoryKey,
      );
      const occurrenceKey = makeOccurrenceKey("scratch", null, threadKey);
      occurrenceToThreadKey.set(occurrenceKey, threadKey);
      flatEntries.push({
        occurrenceKey,
        threadKey,
        thread,
        sourceTagId: null,
        primaryTagId: null,
        secondaryTagIds: [],
        repositoryKeys: repoRefs.map((ref) => ref.repositoryKey),
        secondaryRepositoryKeys: [],
      });
    }
    if (!preserveThreadOrder) {
      flatEntries.sort(compareEntriesByRecency);
    }
    const section: SidebarGroupSection<TThread> = {
      key: "flat",
      kind: "flat",
      tagId: null,
      tag: null,
      repositoryKey: null,
      label: "",
      pinned: false,
      collapsed: false,
      totalCount: flatEntries.length,
      entries: flatEntries,
      visibleEntries: flatEntries,
      hiddenCount: 0,
      canShowLess: false,
      dot: resolveSidebarGroupDot(
        flatEntries.map((entry) => entry.thread),
        input.isUnread,
      ),
      hiddenDot: null,
    };
    return {
      groupBy: input.groupBy,
      membershipMode: input.membershipMode,
      sections: flatEntries.length === 0 ? [] : [section],
      visibleOccurrences: flatEntries,
      dedupedUnreadCount: unreadThreadKeys.size,
      dedupedAttentionCount: attentionThreadKeys.size,
      occurrenceToThreadKey,
    };
  }

  if (input.groupBy === "repository") {
    const repoBuckets = new Map<
      string,
      { label: string; entries: Array<SidebarGroupEntry<TThread>> }
    >();
    const scratchEntries: Array<SidebarGroupEntry<TThread>> = [];

    for (const thread of input.threads) {
      const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
      recordCounts(threadKey, thread);
      const project = projectsByKey.get(makeProjectKey(thread.environmentId, thread.projectId));
      const repoRefs = resolveThreadRepositoryRefs(
        thread,
        project,
        input.tagRegistry,
        input.repositoryKeysByPath,
        projectsByEnvPath,
        displayNameByRepositoryKey,
      );
      if (repoRefs.length === 0) {
        const occurrenceKey = makeOccurrenceKey("scratch", null, threadKey);
        occurrenceToThreadKey.set(occurrenceKey, threadKey);
        scratchEntries.push({
          occurrenceKey,
          threadKey,
          thread,
          sourceTagId: null,
          primaryTagId: null,
          secondaryTagIds: [],
          repositoryKeys: [],
          secondaryRepositoryKeys: [],
        });
        continue;
      }

      const sortedRefs = [...repoRefs].sort((left, right) =>
        compareStrings(left.repositoryKey, right.repositoryKey),
      );
      const allRepoKeys = sortedRefs.map((ref) => ref.repositoryKey);
      const targets = input.membershipMode === "single" ? [sortedRefs[0]!] : sortedRefs;
      const secondaryRepositoryKeys = input.membershipMode === "single" ? allRepoKeys.slice(1) : [];

      for (const ref of targets) {
        const occurrenceKey = makeOccurrenceKey("repo", ref.repositoryKey, threadKey);
        occurrenceToThreadKey.set(occurrenceKey, threadKey);
        let bucket = repoBuckets.get(ref.repositoryKey);
        if (bucket === undefined) {
          bucket = { label: ref.displayName, entries: [] };
          repoBuckets.set(ref.repositoryKey, bucket);
        }
        bucket.entries.push({
          occurrenceKey,
          threadKey,
          thread,
          sourceTagId: null,
          primaryTagId: null,
          secondaryTagIds: [],
          repositoryKeys: allRepoKeys,
          secondaryRepositoryKeys,
        });
      }
    }

    const repoSections = Array.from(repoBuckets.entries())
      .map(([repositoryKey, bucket]) =>
        finalizeSection({
          key: `repo:${repositoryKey}`,
          kind: "repository",
          tagId: null,
          tag: null,
          repositoryKey,
          label: bucket.label,
          pinned: false,
          entries: bucket.entries,
          collapsedKeys,
          showAllKeys,
          selectedThreadKey,
          previousThreadKey,
          previewCount,
          preserveThreadOrder,
          isUnread: input.isUnread,
        }),
      )
      .sort((left, right) => {
        const leftLatest = sectionLatestActivityMs(left.entries, preserveThreadOrder);
        const rightLatest = sectionLatestActivityMs(right.entries, preserveThreadOrder);
        const byRecency = rightLatest - leftLatest;
        if (byRecency !== 0) return byRecency;
        const byLabel = compareStrings(left.label, right.label);
        return byLabel !== 0 ? byLabel : compareStrings(left.key, right.key);
      });

    const sections =
      scratchEntries.length === 0
        ? repoSections
        : [
            ...repoSections,
            finalizeSection({
              key: SCRATCH_GROUP_KEY,
              kind: "scratch",
              tagId: null,
              tag: null,
              repositoryKey: null,
              label: scratchLabel,
              pinned: false,
              entries: scratchEntries,
              collapsedKeys,
              showAllKeys,
              selectedThreadKey,
              previousThreadKey,
              previewCount,
              preserveThreadOrder,
              isUnread: input.isUnread,
            }),
          ];

    return {
      groupBy: input.groupBy,
      membershipMode: input.membershipMode,
      sections,
      visibleOccurrences: sections.flatMap((section) => section.visibleEntries),
      dedupedUnreadCount: unreadThreadKeys.size,
      dedupedAttentionCount: attentionThreadKeys.size,
      occurrenceToThreadKey,
    };
  }

  // `groupBy === "tag"`
  const tagBuckets = new Map<TagId, Array<SidebarGroupEntry<TThread>>>();
  const untaggedBuckets = new Map<
    string,
    { label: string; entries: Array<SidebarGroupEntry<TThread>> }
  >();
  const scratchEntries: Array<SidebarGroupEntry<TThread>> = [];

  for (const thread of input.threads) {
    const threadKey = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
    recordCounts(threadKey, thread);
    const project = projectsByKey.get(makeProjectKey(thread.environmentId, thread.projectId));
    const repoRefs = resolveThreadRepositoryRefs(
      thread,
      project,
      input.tagRegistry,
      input.repositoryKeysByPath,
      projectsByEnvPath,
      displayNameByRepositoryKey,
    );

    if (repoRefs.length === 0) {
      // Scratch thread: read `scratchTags` resolved via `mergedIntoTagId`.
      const rawScratchTagIds =
        thread.scratchTags?.tagIds ?? thread.source?.scratchTags?.tagIds ?? [];
      const resolvedTagIds = resolveActiveCanonicalTagIds(rawScratchTagIds, input.tagRegistry).sort(
        (leftId, rightId) =>
          compareTags(
            input.tagRegistry.activeTagsById.get(leftId)!,
            input.tagRegistry.activeTagsById.get(rightId)!,
          ),
      );
      if (resolvedTagIds.length === 0) {
        const occurrenceKey = makeOccurrenceKey("scratch", null, threadKey);
        occurrenceToThreadKey.set(occurrenceKey, threadKey);
        scratchEntries.push({
          occurrenceKey,
          threadKey,
          thread,
          sourceTagId: null,
          primaryTagId: null,
          secondaryTagIds: [],
          repositoryKeys: [],
          secondaryRepositoryKeys: [],
        });
        continue;
      }

      const primaryTagId = resolvedTagIds[0]!;
      const targetTagIds = input.membershipMode === "single" ? [primaryTagId] : resolvedTagIds;
      const secondaryTagIds = input.membershipMode === "single" ? resolvedTagIds.slice(1) : [];

      for (const tagId of targetTagIds) {
        const occurrenceKey = makeOccurrenceKey("tag", tagId, threadKey);
        occurrenceToThreadKey.set(occurrenceKey, threadKey);
        let bucket = tagBuckets.get(tagId);
        if (bucket === undefined) {
          bucket = [];
          tagBuckets.set(tagId, bucket);
        }
        bucket.push({
          occurrenceKey,
          threadKey,
          thread,
          sourceTagId: tagId,
          primaryTagId,
          secondaryTagIds,
          repositoryKeys: [],
          secondaryRepositoryKeys: [],
        });
      }
      continue;
    }

    // Repository-bound thread: derive tags purely from bound repositories; never read `scratchTags`.
    const sortedRepoRefs = [...repoRefs].sort((left, right) =>
      compareStrings(left.repositoryKey, right.repositoryKey),
    );
    const allRepoKeys = sortedRepoRefs.map((ref) => ref.repositoryKey);
    const { primaryTagId, sortedTagIds } = rankTagsByRepoVotes(sortedRepoRefs, input.tagRegistry);

    if (sortedTagIds.length === 0) {
      const targetRepos = input.membershipMode === "single" ? [sortedRepoRefs[0]!] : sortedRepoRefs;
      const secondaryRepositoryKeys = input.membershipMode === "single" ? allRepoKeys.slice(1) : [];
      for (const ref of targetRepos) {
        const occurrenceKey = makeOccurrenceKey("untagged", ref.repositoryKey, threadKey);
        occurrenceToThreadKey.set(occurrenceKey, threadKey);
        let bucket = untaggedBuckets.get(ref.repositoryKey);
        if (bucket === undefined) {
          bucket = { label: ref.displayName, entries: [] };
          untaggedBuckets.set(ref.repositoryKey, bucket);
        }
        bucket.entries.push({
          occurrenceKey,
          threadKey,
          thread,
          sourceTagId: null,
          primaryTagId: null,
          secondaryTagIds: [],
          repositoryKeys: allRepoKeys,
          secondaryRepositoryKeys,
        });
      }
      continue;
    }

    const targetTagIds = input.membershipMode === "single" ? [primaryTagId!] : sortedTagIds;
    const secondaryTagIds = input.membershipMode === "single" ? sortedTagIds.slice(1) : [];
    for (const tagId of targetTagIds) {
      const occurrenceKey = makeOccurrenceKey("tag", tagId, threadKey);
      occurrenceToThreadKey.set(occurrenceKey, threadKey);
      let bucket = tagBuckets.get(tagId);
      if (bucket === undefined) {
        bucket = [];
        tagBuckets.set(tagId, bucket);
      }
      bucket.push({
        occurrenceKey,
        threadKey,
        thread,
        sourceTagId: tagId,
        primaryTagId,
        secondaryTagIds,
        repositoryKeys: allRepoKeys,
        secondaryRepositoryKeys: [],
      });
    }
  }

  const pinnedTagSections: Array<SidebarGroupSection<TThread>> = [];
  const activeTagSections: Array<SidebarGroupSection<TThread>> = [];

  for (const tag of input.tagRegistry.tags) {
    const entries = tagBuckets.get(tag.id) ?? [];
    const isPinned = tag.pinnedAt !== null;
    if (entries.length === 0 && (!isPinned || input.hideEmptyPinnedTags === true)) continue;
    const section = finalizeSection({
      key: `tag:${tag.id}`,
      kind: "tag",
      tagId: tag.id,
      tag,
      repositoryKey: null,
      label: tag.name,
      pinned: isPinned,
      entries,
      collapsedKeys,
      showAllKeys,
      selectedThreadKey,
      previousThreadKey,
      previewCount,
      preserveThreadOrder,
      isUnread: input.isUnread,
    });
    if (isPinned) {
      pinnedTagSections.push(section);
    } else {
      activeTagSections.push(section);
    }
  }

  pinnedTagSections.sort((left, right) => compareTags(left.tag!, right.tag!));
  if (input.tagGroupSortOrder === "recent_activity") {
    activeTagSections.sort((left, right) => {
      const leftLatest = sectionLatestActivityMs(left.entries, preserveThreadOrder);
      const rightLatest = sectionLatestActivityMs(right.entries, preserveThreadOrder);
      const byRecency = rightLatest - leftLatest;
      return byRecency !== 0 ? byRecency : compareTags(left.tag!, right.tag!);
    });
  } else {
    activeTagSections.sort((left, right) => compareTags(left.tag!, right.tag!));
  }

  const untaggedSections = Array.from(untaggedBuckets.entries())
    .map(([repositoryKey, bucket]) =>
      finalizeSection({
        key: `untagged:${repositoryKey}`,
        kind: "untagged_repository",
        tagId: null,
        tag: null,
        repositoryKey,
        label: bucket.label,
        pinned: false,
        entries: bucket.entries,
        collapsedKeys,
        showAllKeys,
        selectedThreadKey,
        previousThreadKey,
        previewCount,
        preserveThreadOrder,
        isUnread: input.isUnread,
      }),
    )
    .sort((left, right) => {
      const byLabel = compareStrings(left.label, right.label);
      return byLabel !== 0 ? byLabel : compareStrings(left.key, right.key);
    });

  const sections: Array<SidebarGroupSection<TThread>> = [
    ...pinnedTagSections,
    ...activeTagSections,
    ...untaggedSections,
  ];
  if (scratchEntries.length > 0) {
    sections.push(
      finalizeSection({
        key: SCRATCH_GROUP_KEY,
        kind: "scratch",
        tagId: null,
        tag: null,
        repositoryKey: null,
        label: scratchLabel,
        pinned: false,
        entries: scratchEntries,
        collapsedKeys,
        showAllKeys,
        selectedThreadKey,
        previousThreadKey,
        previewCount,
        preserveThreadOrder,
        isUnread: input.isUnread,
      }),
    );
  }

  return {
    groupBy: input.groupBy,
    membershipMode: input.membershipMode,
    sections,
    visibleOccurrences: sections.flatMap((section) => section.visibleEntries),
    dedupedUnreadCount: unreadThreadKeys.size,
    dedupedAttentionCount: attentionThreadKeys.size,
    occurrenceToThreadKey,
  };
}

/**
 * Replace-source drag semantics for scratch threads:
 * - `[A, B]` dragged from `A` to `C` -> `[C, B]`
 * - `[A, B]` dragged from `A` to `null` (No project) -> `[B]`
 * - `[]` dragged from `null` to `C` -> `[C]`
 */
export function computeScratchTagDropUpdate(
  currentTagIds: readonly TagId[],
  sourceTagId: TagId | null,
  targetTagId: TagId | null,
): TagId[] {
  let next: Array<TagId>;
  if (sourceTagId === null) {
    next = targetTagId === null ? [...currentTagIds] : [...currentTagIds, targetTagId];
  } else if (targetTagId === null) {
    next = currentTagIds.filter((tagId) => tagId !== sourceTagId);
  } else if (currentTagIds.includes(sourceTagId)) {
    next = currentTagIds.map((tagId) => (tagId === sourceTagId ? targetTagId : tagId));
  } else {
    next = [...currentTagIds, targetTagId];
  }

  const deduped: Array<TagId> = [];
  const seen = new Set<TagId>();
  for (const tagId of next) {
    if (seen.has(tagId)) continue;
    seen.add(tagId);
    deduped.push(tagId);
  }
  return deduped;
}
