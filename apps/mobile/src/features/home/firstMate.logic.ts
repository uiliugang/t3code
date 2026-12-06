import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type { EnvironmentId, ServerSettings, ThreadId } from "@t3tools/contracts";

import { scopedProjectKey } from "../../lib/scopedEntities";

const FIRST_MATE_PROJECT_TITLE = "First Mate";
const FIRST_MATE_WORKSPACE_ROOT_PATTERN = /(?:^|[/\\])first-mate[/\\]?$/i;

export interface HomeFirstMateStatus {
  readonly firstMateThread: EnvironmentThreadShell | null;
  readonly firstMateNeedsInput: boolean;
  readonly firstMateWorking: boolean;
  readonly pendingSupervisedCount: number;
  readonly workingSupervisedCount: number;
}

export function isMobileFirstMateThread(
  thread: Pick<EnvironmentThreadShell, "environmentId" | "id" | "archivedAt">,
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): boolean {
  if (thread.archivedAt !== null) return false;
  const settings = serverConfigs.get(thread.environmentId)?.settings;
  return settings?.firstMateEnabled === true && settings.firstMateThreadId === thread.id;
}

export function isMobileFirstMateSupervisionEligible(
  thread: {
    readonly id: ThreadId;
    readonly archivedAt: string | null;
    readonly lineage: Pick<EnvironmentThreadShell["lineage"], "relationshipToParent" | "sideChat">;
  },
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

export function isMobileThreadSupervisedByFirstMate(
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

export function buildMobileFirstMateSupervisionPatch(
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

export function filterMobileNonFirstMateProjects<
  P extends Pick<EnvironmentProject, "environmentId" | "id" | "title" | "workspaceRoot">,
>(
  projects: readonly P[],
  threads: readonly Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "projectId" | "archivedAt"
  >[],
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): P[] {
  const firstMateProjectKeys = new Set<string>();
  const nonFirstMateProjectKeys = new Set<string>();
  for (const thread of threads) {
    if (isMobileFirstMateThread(thread, serverConfigs)) {
      firstMateProjectKeys.add(scopedProjectKey(thread.environmentId, thread.projectId));
    } else if (thread.archivedAt === null) {
      nonFirstMateProjectKeys.add(scopedProjectKey(thread.environmentId, thread.projectId));
    }
  }
  return projects.filter((project) => {
    const key = scopedProjectKey(project.environmentId, project.id);
    if (nonFirstMateProjectKeys.has(key)) return true;
    const settings = serverConfigs.get(project.environmentId)?.settings;
    if (settings?.firstMateEnabled !== true) return true;
    if (firstMateProjectKeys.has(key)) return false;
    return !(
      project.title === FIRST_MATE_PROJECT_TITLE &&
      FIRST_MATE_WORKSPACE_ROOT_PATTERN.test(project.workspaceRoot)
    );
  });
}

export function summarizeMobileFirstMateStatus(input: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
  readonly threads: readonly EnvironmentThreadShell[];
}): HomeFirstMateStatus {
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
      thread.lineage.relationshipToParent === "subagent" ||
      thread.lineage.sideChat === true ||
      settings.firstMateExcludedThreadIds.includes(thread.id)
    ) {
      continue;
    }
    const supervised =
      settings.firstMateGlobalSupervision || settings.firstMateWatchedThreadIds.includes(thread.id);
    if (!supervised) continue;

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
