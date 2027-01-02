import {
  isSafeBotExternalUrl,
  resolveBotLaneAttention,
  resolveBotSupervisionLaneState,
} from "@t3tools/client-runtime/bot-inbox";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type {
  BotRouterInboxItem,
  EnvironmentId,
  EnvironmentMachineKind,
  ThreadId,
  ThreadPullRequestLink,
  WorkItemSummary,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT } from "gt-react";

import { selectBotSupervisedThreads } from "../../lib/bot";
import { cn } from "../../lib/utils";
import { serverEnvironment } from "../../state/server";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import type { BotEnvironmentOverviewEntry } from "./useAllEnvironmentsBotData";
import type { BotDecisionStreamEntry } from "./useMultiEnvBotInboxActions";

export const workItemsByEnvironmentIdsAtom = Atom.family((idsKey: string) => {
  const ids = idsKey === "" ? [] : (idsKey.split("\n") as EnvironmentId[]);
  return Atom.make((get): ReadonlyMap<EnvironmentId, readonly WorkItemSummary[]> => {
    const map = new Map<EnvironmentId, readonly WorkItemSummary[]>();
    for (const environmentId of ids) {
      const config = get(serverEnvironment.configValueAtom(environmentId));
      if (config?.workItems !== true) continue;
      const result = get(serverEnvironment.workItemsLive({ environmentId, input: { limit: 50 } }));
      const items = AsyncResult.getOrElse(result, () => null)?.items;
      if (items !== undefined) {
        map.set(environmentId, items);
      }
    }
    return map;
  }).pipe(Atom.withLabel(`web-bot:brief-work-items:${idsKey}`));
});

export function BotEnvironmentTag({
  label,
  machineKind = "server",
  size = "sm",
  className,
}: {
  readonly label: string;
  readonly machineKind?: EnvironmentMachineKind | undefined;
  readonly size?: "xs" | "sm" | undefined;
  readonly className?: string | undefined;
}) {
  return (
    <span
      data-bot-environment-tag=""
      data-machine-kind={machineKind}
      className={cn(
        "inline-flex max-w-36 shrink-0 items-center rounded-md border border-border/70 bg-muted/45 font-medium text-foreground/85",
        size === "xs" ? "h-5 gap-1 px-1.5 text-2xs" : "h-6 gap-1.5 px-2 text-2xs",
        className,
      )}
    >
      <EnvironmentMachineIcon
        aria-hidden
        kind={machineKind}
        strokeWidth={1.5}
        className="size-3 shrink-0 text-muted-foreground"
      />
      <span data-privacy="project" className="truncate">
        {label}
      </span>
    </span>
  );
}

export interface BotSupervisedThreadRow {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly environmentMachineKind: EnvironmentMachineKind;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectTitle: string | null;
  readonly branch: string | null;
  readonly status: "attention" | "failed" | "running" | "idle";
  readonly updatedAt: string;
  readonly pullRequests: readonly ThreadPullRequestLink[];
  readonly laneThreadId: ThreadId | null;
  readonly laneExists: boolean;
}

const BOT_ACTIVE_ROW_STATUS_RANK: Readonly<Record<BotSupervisedThreadRow["status"], number>> = {
  attention: 0,
  failed: 1,
  running: 2,
  idle: 3,
};

export const BOT_ACTIVE_ROW_DOT_CLASS: Readonly<Record<BotSupervisedThreadRow["status"], string>> =
  {
    attention: "bg-warning",
    failed: "bg-destructive",
    running: "bg-info",
    idle: "bg-muted-foreground/45",
  };

export function collectExistingBotLaneKeys(
  targets: readonly BotEnvironmentOverviewEntry[],
): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const target of targets) {
    for (const lane of target.overview?.lanes ?? []) {
      if (lane.laneExists) {
        keys.add(`${target.environmentId}:${String(lane.laneThreadId)}`);
      }
    }
  }
  return keys;
}

export function deriveBotSupervisedThreadRows(input: {
  readonly targets: readonly BotEnvironmentOverviewEntry[];
  readonly visibleThreads: readonly EnvironmentThreadShell[];
  readonly projects: readonly EnvironmentProject[];
  readonly delegatedUnderParent: ReadonlySet<string>;
}): readonly BotSupervisedThreadRow[] {
  const rows: BotSupervisedThreadRow[] = [];
  for (const target of input.targets) {
    const { supervised } = selectBotSupervisedThreads({
      environmentId: target.environmentId,
      settings: target.settings,
      threads: input.visibleThreads,
      delegatedUnderParent: input.delegatedUnderParent,
    });
    const lanesByTargetId = new Map(
      (target.overview?.lanes ?? []).map((lane) => [String(lane.targetThreadId), lane]),
    );
    for (const thread of supervised) {
      const lane = lanesByTargetId.get(String(thread.id)) ?? null;
      const project = input.projects.find(
        (candidate) =>
          candidate.environmentId === target.environmentId &&
          candidate.id === thread.projectId &&
          !candidate.isScratch,
      );
      const laneState = lane !== null ? resolveBotSupervisionLaneState(lane) : null;
      const status: BotSupervisedThreadRow["status"] =
        thread.hasPendingApprovals || thread.hasPendingUserInput || laneState === "attention"
          ? "attention"
          : thread.source.status === "failed" || laneState === "failed"
            ? "failed"
            : isThreadWorking(thread) || laneState === "running"
              ? "running"
              : "idle";
      rows.push({
        key: `${target.environmentId}:${thread.id}`,
        environmentId: target.environmentId,
        environmentLabel: target.label,
        environmentMachineKind: target.machineKind,
        threadId: thread.id,
        title: thread.title,
        projectTitle: project?.title ?? null,
        branch: thread.branch?.trim() || null,
        status,
        updatedAt: thread.updatedAt,
        pullRequests: thread.pullRequests,
        laneThreadId: lane?.laneThreadId ?? null,
        laneExists: lane?.laneExists === true,
      });
    }
  }
  rows.sort(
    (left, right) =>
      BOT_ACTIVE_ROW_STATUS_RANK[left.status] - BOT_ACTIVE_ROW_STATUS_RANK[right.status] ||
      Date.parse(right.updatedAt) - Date.parse(left.updatedAt),
  );
  return rows;
}

export function resolveBotInboxItemMetadata(input: {
  readonly environmentId: EnvironmentId;
  readonly targetThreadId: ThreadId | null;
  readonly deliveryProjectId: string | undefined;
  readonly item?: BotRouterInboxItem | undefined;
  readonly visibleThreads: readonly EnvironmentThreadShell[];
  readonly projects: readonly EnvironmentProject[];
}): {
  readonly projectTitle: string | null;
  readonly branch: string | null;
  readonly pullRequestRef: string | null;
  readonly pullRequestUrl: string | null;
} {
  const shell =
    input.targetThreadId !== null
      ? (input.visibleThreads.find(
          (thread) =>
            thread.environmentId === input.environmentId && thread.id === input.targetThreadId,
        ) ?? null)
      : null;
  const projectId = shell?.projectId ?? input.deliveryProjectId ?? null;
  const project =
    projectId !== null
      ? (input.projects.find(
          (candidate) =>
            candidate.environmentId === input.environmentId &&
            candidate.id === projectId &&
            !candidate.isScratch,
        ) ?? null)
      : null;
  const laneAttention = input.item === undefined ? null : resolveBotLaneAttention(input.item);
  let pullRequestRef = laneAttention?.prRef ?? null;
  let pullRequestUrl = isSafeBotExternalUrl(laneAttention?.prUrl) ? laneAttention.prUrl : null;
  if (laneAttention !== null && (pullRequestUrl === null || pullRequestRef === null) && shell) {
    const matchedPr = shell.pullRequests.find((pr) => {
      if (laneAttention.prRef !== undefined) {
        if (`${pr.repository}#${pr.number}`.toLowerCase() === laneAttention.prRef.toLowerCase()) {
          return true;
        }
      }
      return laneAttention.prNumber !== undefined && pr.number === laneAttention.prNumber;
    });
    if (matchedPr !== undefined) {
      if (pullRequestRef === null) pullRequestRef = `${matchedPr.repository}#${matchedPr.number}`;
      if (pullRequestUrl === null && isSafeBotExternalUrl(matchedPr.url)) {
        pullRequestUrl = matchedPr.url;
      }
    }
  }
  return {
    projectTitle: project?.title ?? null,
    branch: shell?.branch?.trim() || null,
    pullRequestRef,
    pullRequestUrl,
  };
}

export function indexDecisionStreamEntries(decisionEntries: readonly BotDecisionStreamEntry[]): {
  readonly indexedEntries: ReadonlyArray<{
    readonly entry: BotDecisionStreamEntry;
    readonly displayIndex: number;
  }>;
  readonly pendingEntries: ReadonlyArray<Extract<BotDecisionStreamEntry, { kind: "pending" }>>;
  readonly pendingCount: number;
} {
  const indexedEntries: Array<{
    readonly entry: BotDecisionStreamEntry;
    readonly displayIndex: number;
  }> = [];
  const pendingEntries: Array<Extract<BotDecisionStreamEntry, { kind: "pending" }>> = [];
  let pendingCount = 0;
  for (const entry of decisionEntries) {
    if (entry.kind === "pending") {
      indexedEntries.push({ entry, displayIndex: pendingCount });
      pendingEntries.push(entry);
      pendingCount += 1;
    } else {
      indexedEntries.push({ entry, displayIndex: -1 });
    }
  }
  return { indexedEntries, pendingEntries, pendingCount };
}

export function formatBotSupervisedThreadStatusLabel(
  status: BotSupervisedThreadRow["status"],
  gt: ReturnType<typeof useGT>,
): string {
  switch (status) {
    case "attention":
      return gt`Needs input`;
    case "failed":
      return gt`Failed`;
    case "running":
      return gt`Running`;
    case "idle":
      return gt`Supervised`;
  }
}
