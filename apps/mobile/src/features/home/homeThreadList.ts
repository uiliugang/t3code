import * as HomeProjectScopes from "@t3tools/client-runtime/state/home-project-scopes";
import {
  isSubfolderOfRepositoryGroup,
  pickableProjectGroups,
  resolveScratchProjectScopeKey,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  createThreadProjectScopeMatcher,
  expandScopedProjectRefsWithMultiRootContainers,
  isMultiRootProject,
  type ThreadRepositoryPathInput,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ThreadSearchScope } from "@t3tools/client-runtime/state/thread-search";
import {
  buildSidebarGroupedSections,
  type SidebarGroupedProjection,
  type SidebarTagGroupSortOrder,
} from "@t3tools/client-runtime/state/sidebar-tag-projection";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type {
  EnvironmentId,
  ProjectId,
  ScopedProjectRef,
  SidebarGroupBy,
  SidebarProjectGroupingMode,
  SidebarTagMembershipMode,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import {
  isThreadActionable,
  isThreadPendingAttention,
} from "@t3tools/client-runtime/state/thread-status";

import type { MessageResolver } from "../../i18n/messages";
import { mSource } from "gt-react-native";

export {
  homeProjectIconFallbacksByKey,
  resolveHomeProjectFilterScope,
  sortHomeProjectScopes,
  type HomeProjectScope,
  type HomeProjectSortOrder,
} from "@t3tools/client-runtime/state/home-project-scopes";

export function homeProjectDisplayNamesByKey(
  projects: ReadonlyArray<EnvironmentProject>,
  scopes: ReadonlyArray<HomeProjectScopes.HomeProjectScope>,
): ReadonlyMap<string, string> {
  const projectByKey = new Map<string, EnvironmentProject>(
    projects.map((project) => [`${project.environmentId}:${project.id}`, project]),
  );
  return new Map([
    ...projects
      .filter((project) => isMultiRootProject(project))
      .map((project) => [`${project.environmentId}:${project.id}`, project.title] as const),
    ...scopes.flatMap((scope) =>
      scope.projectRefs.map((ref) => {
        const key = `${ref.environmentId}:${ref.projectId}`;
        const project = projectByKey.get(key);
        return [
          key,
          project && isSubfolderOfRepositoryGroup(scope.key, project) ? project.title : scope.title,
        ] as const;
      }),
    ),
  ]);
}

export function expandHomeProjectFilterRefs(
  selectedScopes: ReadonlyArray<HomeProjectScopes.HomeProjectScope>,
  allProjects: ReadonlyArray<EnvironmentProject>,
  loadedThreads?: ReadonlyArray<ThreadRepositoryPathInput>,
): ReadonlyArray<ScopedProjectRef> | null {
  if (selectedScopes.length === 0) return null;
  return expandScopedProjectRefsWithMultiRootContainers(
    selectedScopes.flatMap((scope) => scope.projects),
    allProjects,
    loadedThreads,
  );
}

export function createHomeProjectFilterMatcher(
  selectedScopes: ReadonlyArray<HomeProjectScopes.HomeProjectScope>,
  allProjects: ReadonlyArray<EnvironmentProject>,
): ((thread: ThreadRepositoryPathInput) => boolean) | null {
  if (selectedScopes.length === 0) return null;
  return createThreadProjectScopeMatcher(
    selectedScopes.flatMap((scope) => scope.projects),
    allProjects,
  );
}

export function buildHomeProjectScopes(
  input: {
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly environmentId: EnvironmentId | null;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
  },
  resolve: MessageResolver = mSource,
): ReadonlyArray<HomeProjectScopes.HomeProjectScope> {
  return HomeProjectScopes.buildHomeProjectScopes(input, resolve);
}

export function shouldBatchThreadUpdates(
  scopes: ReadonlyArray<HomeProjectScopes.HomeProjectScope>,
) {
  const environments = new Set<EnvironmentId>();
  for (const scope of scopes) {
    for (const project of scope.projectRefs) {
      environments.add(project.environmentId);
      if (environments.size > 2) return true;
    }
  }
  return false;
}

export function resolveHomeProjectFilterSelection(
  scopes: ReadonlyArray<HomeProjectScopes.HomeProjectScope>,
  projects: ReadonlyArray<EnvironmentProject>,
  options: {
    readonly selectedProjectKeys: ReadonlyArray<string>;
    readonly projectGroupingMode: SidebarProjectGroupingMode;
  },
): {
  readonly selectedProjectScopes: ReadonlyArray<HomeProjectScopes.HomeProjectScope>;
  readonly hiddenProjectKeys: ReadonlyArray<string>;
} {
  if (options.selectedProjectKeys.length === 0) {
    return { selectedProjectScopes: [], hiddenProjectKeys: [] };
  }
  const byKey = new Map(pickableProjectGroups(scopes).map((scope) => [scope.key, scope]));
  const resolved = new Set<HomeProjectScopes.HomeProjectScope>();
  const hiddenProjectKeys: string[] = [];
  // A legacy per-environment scratch key resolves here; the stored value is only
  // rewritten when the user picks a filter.
  for (const key of options.selectedProjectKeys) {
    const migrated =
      byKey.get(key) ??
      byKey.get(
        resolveScratchProjectScopeKey(key, projects, {
          sidebarProjectGroupingMode: options.projectGroupingMode,
          sidebarProjectGroupingOverrides: {},
        }) ?? key,
      );
    if (migrated) resolved.add(migrated);
    else hiddenProjectKeys.push(key);
  }
  return { selectedProjectScopes: Array.from(resolved), hiddenProjectKeys };
}

export function resolveMobileGroupedThreadProjection<TThread extends EnvironmentThreadShell>(
  input: {
    readonly threads: ReadonlyArray<TThread>;
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly tagRegistry: Pick<
      MergedTagRegistry,
      "tags" | "tagsById" | "activeTagsById" | "tagIdsByRepositoryKey"
    >;
    readonly groupBy: SidebarGroupBy;
    readonly membershipMode: SidebarTagMembershipMode;
    readonly tagGroupSortOrder?: SidebarTagGroupSortOrder;
    readonly collapsedKeys?: ReadonlySet<string>;
    readonly showAllKeys?: ReadonlySet<string>;
    readonly selectedThreadKey?: string | null;
    readonly scratchLabel?: string;
    readonly isUnread?: (thread: TThread) => boolean;
  },
  resolve: MessageResolver = mSource,
): SidebarGroupedProjection<TThread> {
  return buildSidebarGroupedSections({
    ...input,
    resolveMessage: resolve,
  });
}

export function homeProjectSearchScope(
  projectRefs: ReadonlyArray<ScopedProjectRef> | null,
): ThreadSearchScope {
  if (projectRefs === null) return {};
  const projectIdsByEnvironment = new Map<EnvironmentId, ProjectId[]>();
  for (const { environmentId, projectId } of projectRefs) {
    let ids = projectIdsByEnvironment.get(environmentId);
    if (ids === undefined) {
      ids = [];
      projectIdsByEnvironment.set(environmentId, ids);
    }
    ids.push(projectId);
  }
  return { projectIdsByEnvironment: Object.fromEntries(projectIdsByEnvironment) };
}

export function countActionableThreads(input: {
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly environmentId: EnvironmentId | null;
  readonly matchesProjectScope: ((thread: ThreadRepositoryPathInput) => boolean) | null;
  readonly now: string;
  readonly queuedThreadKeys?: ReadonlySet<string>;
}): { readonly count: number; readonly hasPendingAttention: boolean } {
  const scoped = filterVisibleThreadListThreads(input.threads, {
    environmentId: input.environmentId,
    matchesProjectScope: input.matchesProjectScope,
  });
  let count = 0;
  let hasPendingAttention = false;
  for (const thread of scoped) {
    const queued = input.queuedThreadKeys?.has(`${thread.environmentId}:${thread.id}`) === true;
    if (isThreadActionable(thread, { now: input.now, queued })) {
      count += 1;
      if (isThreadPendingAttention(thread)) hasPendingAttention = true;
    }
  }
  return { count, hasPendingAttention };
}
