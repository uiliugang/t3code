import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId, ServerSettings, ThreadId } from "@t3tools/contracts";

export interface FirstMateEnvironmentTarget {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
}

export interface FirstMateStatusSummary {
  readonly firstMateThread: EnvironmentThreadShell | null;
  readonly firstMateNeedsInput: boolean;
  readonly firstMateWorking: boolean;
  readonly pendingSupervisedCount: number;
  readonly workingSupervisedCount: number;
}

const FIRST_MATE_PROJECT_TITLE = "First Mate";
const FIRST_MATE_WORKSPACE_ROOT_PATTERN = /(?:^|[/\\])first-mate[/\\]?$/i;

export function resolveFirstMateTarget(input: {
  readonly connectedEnvironmentIds: readonly EnvironmentId[];
  readonly serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>;
  readonly preferredEnvironmentId: EnvironmentId | null;
  readonly strictPreferred?: boolean;
}): FirstMateEnvironmentTarget | null {
  const { connectedEnvironmentIds, serverConfigs, preferredEnvironmentId, strictPreferred } = input;
  const resolveEnvironment = (environmentId: EnvironmentId): FirstMateEnvironmentTarget | null => {
    if (!connectedEnvironmentIds.includes(environmentId)) return null;
    const settings = serverConfigs.get(environmentId)?.settings;
    if (settings?.firstMateEnabled !== true) return null;
    return { environmentId, settings };
  };

  if (strictPreferred && preferredEnvironmentId !== null) {
    return resolveEnvironment(preferredEnvironmentId);
  }
  if (preferredEnvironmentId !== null) {
    const preferred = resolveEnvironment(preferredEnvironmentId);
    if (preferred !== null) return preferred;
  }
  for (const environmentId of connectedEnvironmentIds) {
    const candidate = resolveEnvironment(environmentId);
    if (candidate !== null) return candidate;
  }
  return null;
}

export function isFirstMateThread(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "archivedAt">,
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): boolean {
  if (thread.archivedAt !== null) return false;
  const settings = serverConfigs.get(thread.environmentId)?.settings;
  return settings?.firstMateEnabled === true && settings.firstMateThreadId === thread.id;
}

export function collectFirstMateProjectKeys(
  threads: readonly Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "projectId" | "archivedAt"
  >[],
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const thread of threads) {
    if (isFirstMateThread(thread, serverConfigs)) {
      keys.add(
        scopedProjectKey({ environmentId: thread.environmentId, projectId: thread.projectId }),
      );
    }
  }
  return keys;
}

export function isFirstMateStandaloneProject(
  project: Pick<EnvironmentProject, "environmentId" | "id" | "title" | "workspaceRoot">,
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
  firstMateProjectKeys: ReadonlySet<string>,
): boolean {
  const settings = serverConfigs.get(project.environmentId)?.settings;
  if (settings?.firstMateEnabled !== true) return false;
  if (
    firstMateProjectKeys.has(
      scopedProjectKey({ environmentId: project.environmentId, projectId: project.id }),
    )
  ) {
    return true;
  }
  return (
    project.title === FIRST_MATE_PROJECT_TITLE &&
    FIRST_MATE_WORKSPACE_ROOT_PATTERN.test(project.workspaceRoot)
  );
}

export function filterNonFirstMateProjects<
  P extends Pick<EnvironmentProject, "environmentId" | "id" | "title" | "workspaceRoot">,
>(
  projects: readonly P[],
  threads: readonly Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "projectId" | "archivedAt"
  >[],
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): P[] {
  const firstMateProjectKeys = collectFirstMateProjectKeys(threads, serverConfigs);
  const nonFirstMateProjectKeys = new Set<string>();
  for (const thread of threads) {
    if (thread.archivedAt === null && !isFirstMateThread(thread, serverConfigs)) {
      nonFirstMateProjectKeys.add(
        scopedProjectKey({ environmentId: thread.environmentId, projectId: thread.projectId }),
      );
    }
  }
  return projects.filter((project) => {
    const key = scopedProjectKey({ environmentId: project.environmentId, projectId: project.id });
    if (nonFirstMateProjectKeys.has(key)) return true;
    return !isFirstMateStandaloneProject(project, serverConfigs, firstMateProjectKeys);
  });
}

export function isFirstMateSupervisionEligible(
  thread: Pick<EnvironmentThreadShell, "id" | "archivedAt" | "lineage">,
  settings: Pick<ServerSettings, "firstMateEnabled" | "firstMateThreadId">,
): boolean {
  return (
    settings.firstMateEnabled === true &&
    settings.firstMateThreadId !== thread.id &&
    thread.archivedAt === null &&
    thread.lineage.relationshipToParent !== "subagent" &&
    thread.lineage.sideChat !== true
  );
}

export function isThreadSupervisedByFirstMate(
  threadId: ThreadId,
  settings: Pick<
    ServerSettings,
    "firstMateGlobalSupervision" | "firstMateExcludedThreadIds" | "firstMateWatchedThreadIds"
  >,
): boolean {
  if (settings.firstMateExcludedThreadIds.includes(threadId)) return false;
  return (
    settings.firstMateGlobalSupervision || settings.firstMateWatchedThreadIds.includes(threadId)
  );
}

export function buildFirstMateSupervisionPatch(
  settings: Pick<
    ServerSettings,
    "firstMateGlobalSupervision" | "firstMateExcludedThreadIds" | "firstMateWatchedThreadIds"
  >,
  threadId: ThreadId,
  action: "pause" | "resume",
): Pick<ServerSettings, "firstMateExcludedThreadIds" | "firstMateWatchedThreadIds"> {
  if (action === "pause") {
    const firstMateWatchedThreadIds = settings.firstMateWatchedThreadIds.filter(
      (id) => id !== threadId,
    );
    const firstMateExcludedThreadIds = settings.firstMateGlobalSupervision
      ? settings.firstMateExcludedThreadIds.includes(threadId)
        ? [...settings.firstMateExcludedThreadIds]
        : [...settings.firstMateExcludedThreadIds, threadId]
      : [...settings.firstMateExcludedThreadIds];
    return { firstMateExcludedThreadIds, firstMateWatchedThreadIds };
  }
  const firstMateExcludedThreadIds = settings.firstMateExcludedThreadIds.filter(
    (id) => id !== threadId,
  );
  const firstMateWatchedThreadIds = settings.firstMateWatchedThreadIds.includes(threadId)
    ? [...settings.firstMateWatchedThreadIds]
    : [...settings.firstMateWatchedThreadIds, threadId];
  return { firstMateExcludedThreadIds, firstMateWatchedThreadIds };
}

export function summarizeFirstMateStatus(input: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly threads: readonly EnvironmentThreadShell[];
}): FirstMateStatusSummary {
  const { environmentId, settings, threads } = input;
  let firstMateThread: EnvironmentThreadShell | null = null;
  let pendingSupervisedCount = 0;
  let workingSupervisedCount = 0;

  for (const thread of threads) {
    if (thread.environmentId !== environmentId || thread.archivedAt !== null) continue;
    if (settings.firstMateThreadId !== null && thread.id === settings.firstMateThreadId) {
      firstMateThread = thread;
      continue;
    }
    if (
      !isFirstMateSupervisionEligible(thread, settings) ||
      !isThreadSupervisedByFirstMate(thread.id, settings)
    ) {
      continue;
    }
    if (thread.hasPendingApprovals || thread.hasPendingUserInput) {
      pendingSupervisedCount += 1;
    } else if (isThreadWorking(thread)) {
      workingSupervisedCount += 1;
    }
  }

  return {
    firstMateThread,
    firstMateNeedsInput: Boolean(
      firstMateThread &&
      (firstMateThread.hasPendingApprovals || firstMateThread.hasPendingUserInput),
    ),
    firstMateWorking: Boolean(firstMateThread && isThreadWorking(firstMateThread)),
    pendingSupervisedCount,
    workingSupervisedCount,
  };
}
