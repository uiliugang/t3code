import { useAtomValue } from "@effect/atom-react";
import {
  isSafeBotExternalUrl,
  resolveBotLaneAttention,
  resolveBotSupervisionLaneState,
} from "@t3tools/client-runtime/bot-inbox";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import type {
  BotMemoryListResult,
  BotRouterInboxItem,
  EnvironmentId,
  EnvironmentMachineKind,
  ServerSettingsPatch,
  ThreadId,
  ThreadPullRequestLink,
  WorkItemSummary,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
import { useState } from "react";

import { selectBotSupervisedThreads } from "../../lib/bot";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { resolveProjectRepositoryKey, useMergedTagRegistry } from "../../state/tags";
import { useAtomCommand } from "../../state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { deriveBotMemoryPreviewEntries, type BotMemoryPreviewEntry } from "./botSuperAgent.logic";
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

export type { BotMemoryPreviewEntry };

function isStructuredMemoryList(value: unknown): value is BotMemoryListResult {
  return (
    typeof value === "object" &&
    value !== null &&
    "items" in value &&
    Array.isArray((value as { readonly items?: unknown }).items) &&
    "scopeCounts" in value
  );
}

export function useBotBrainMachineState(
  target: BotEnvironmentOverviewEntry,
  maxMemoryPreview: number,
) {
  const gt = useGT();
  const m = useMessages();
  const canUpdateSettings = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(target.environmentId),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    reportFailure: false,
  });
  const structuredMemoryQuery = useEnvironmentQuery(
    typeof serverEnvironment.botMemoryList === "function"
      ? serverEnvironment.botMemoryList({
          environmentId: target.environmentId,
          input: {
            includeInactive: false,
            limit: maxMemoryPreview,
          },
        })
      : null,
  );
  const memoryQuery = useEnvironmentQuery(
    serverEnvironment.botMemory({ environmentId: target.environmentId, input: {} }),
  );
  const scheduledTasksQuery = useEnvironmentQuery(
    serverEnvironment.scheduledTasksLive({ environmentId: target.environmentId, input: {} }),
  );
  const allProjects = useProjects();
  const tagRegistry = useMergedTagRegistry();
  const [savingField, setSavingField] = useState<string | null>(null);

  const structuredData = isStructuredMemoryList(structuredMemoryQuery.data)
    ? structuredMemoryQuery.data
    : null;

  const projectLabelByRepoKey = new Map<string, string>();
  if (structuredData !== null) {
    for (const project of Array.isArray(allProjects) ? allProjects : []) {
      if (project.environmentId !== target.environmentId || project.isScratch) continue;
      const repoKey = resolveProjectRepositoryKey(project);
      if (repoKey !== null && !projectLabelByRepoKey.has(repoKey)) {
        projectLabelByRepoKey.set(repoKey, project.title);
      }
    }
  }
  const tagLabelById = new Map<string, string>();
  if (structuredData !== null) {
    for (const tag of Array.isArray(tagRegistry?.tags) ? tagRegistry.tags : []) {
      tagLabelById.set(String(tag.id), tag.name);
    }
  }
  const previewEntries = deriveBotMemoryPreviewEntries({
    structuredItems: structuredData?.items ?? null,
    markdownContent: memoryQuery.data?.content ?? "",
    maxEntries: maxMemoryPreview,
    formatScopeLabel: (item) =>
      item.scopeKind === "global"
        ? gt({ context: "bot memory scope" })`Global`
        : item.scopeKind === "env"
          ? gt({ context: "bot memory scope" })`Local`
          : item.scopeKind === "repo"
            ? (projectLabelByRepoKey.get(item.scopeKey) ?? item.scopeKey)
            : (tagLabelById.get(item.scopeKey) ?? item.scopeKey),
  });
  const enabledTasksCount = (scheduledTasksQuery.data?.tasks ?? []).filter(
    (task) => task.enabled,
  ).length;

  const patchSetting = async (field: string, patch: ServerSettingsPatch) => {
    if (!canUpdateSettings || savingField !== null) return;
    setSavingField(field);
    const result = await updateSettings({
      environmentId: target.environmentId,
      input: { patch },
    });
    setSavingField(null);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update Bot settings`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  return {
    canUpdateSettings,
    saving: savingField !== null,
    memoryLoading:
      structuredData === null &&
      memoryQuery.data === null &&
      (structuredMemoryQuery.isPending || memoryQuery.isPending),
    previewEntries,
    enabledTasksCount,
    patchSetting,
  };
}

export function BotAutonomyBoundaryRows({
  target,
  canUpdateSettings,
  saving,
  onPatch,
  density,
}: {
  readonly target: BotEnvironmentOverviewEntry;
  readonly canUpdateSettings: boolean;
  readonly saving: boolean;
  readonly onPatch: (field: string, patch: ServerSettingsPatch) => Promise<void>;
  readonly density: "compact" | "editorial";
}) {
  const gt = useGT();
  const compact = density === "compact";
  const rowClass = compact
    ? "flex items-center justify-between gap-3 py-2.5"
    : "flex items-center justify-between gap-4 py-3";
  const titleClass = compact
    ? "text-xs font-medium text-foreground"
    : "text-sm font-medium text-foreground";
  const descClass = compact ? "text-2xs text-muted-foreground" : "text-xs text-muted-foreground";

  return (
    <>
      <div className={rowClass}>
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className={titleClass}>{gt`Supervise all active threads`}</span>
          <span className={descClass}>
            {target.settings.botGlobalSupervision
              ? compact
                ? gt`${{ name: target.botName }} watches all active threads automatically.`
                : gt`Currently watching all active threads for ${{ name: target.botName }} on this machine.`
              : compact
                ? gt`Currently supervising only threads you @-mention.`
                : gt`Currently supervising only threads you @-mention on this machine.`}
          </span>
        </div>
        <Switch
          size="sm"
          checked={target.settings.botGlobalSupervision}
          disabled={!canUpdateSettings || saving}
          aria-label={gt`Supervise all active threads`}
          onCheckedChange={(checked) =>
            void onPatch("botGlobalSupervision", {
              botGlobalSupervision: Boolean(checked),
            })
          }
        />
      </div>

      <div className={rowClass}>
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className={titleClass}>{gt`Auto-remediate`}</span>
          <span className={descClass}>
            {target.settings.botAutoRemediate
              ? gt`Automatically recovers stalled runs within safe retry limits.`
              : gt`Asks you before attempting recovery on stalled runs.`}
          </span>
        </div>
        <Switch
          size="sm"
          checked={target.settings.botAutoRemediate}
          disabled={!canUpdateSettings || saving}
          aria-label={gt`Auto-remediate`}
          onCheckedChange={(checked) =>
            void onPatch("botAutoRemediate", { botAutoRemediate: Boolean(checked) })
          }
        />
      </div>

      <div className={rowClass}>
        <div className="flex min-w-0 items-center gap-2">
          <ShieldCheckIcon
            aria-hidden
            strokeWidth={1.5}
            className="size-4 shrink-0 text-muted-foreground"
          />
          <span className={titleClass}>
            {compact ? gt`Command approvals` : gt`Command execution`}
          </span>
        </div>
        <span className={cn("shrink-0", descClass)}>{gt`Always requires your approval`}</span>
      </div>
    </>
  );
}

export function BotMemoryPreviewList({
  loading,
  entries,
  density,
}: {
  readonly loading: boolean;
  readonly entries: readonly BotMemoryPreviewEntry[];
  readonly density: "compact" | "editorial";
}) {
  const gt = useGT();
  const compact = density === "compact";

  if (loading) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Spinner size="xs" />
        {gt`Loading memory…`}
      </p>
    );
  }
  if (entries.length === 0) {
    return (
      <p className={cn("text-xs text-muted-foreground", !compact && "ps-6")}>
        {gt`No memory notes yet.`}
      </p>
    );
  }
  return (
    <ol
      className={cn(
        "m-0 flex list-none flex-col gap-1.5 p-0 text-xs leading-relaxed",
        compact ? "text-foreground/85" : "ps-6 text-muted-foreground",
      )}
    >
      {entries.map((entry) => (
        <li
          key={entry.key}
          className={cn("grid grid-cols-[1.25rem_minmax(0,1fr)]", compact ? "gap-1.5" : "gap-1")}
        >
          <span
            className={cn(
              "font-mono text-2xs tabular-nums",
              compact ? "text-muted-foreground/75" : "text-muted-foreground/70",
            )}
          >
            {String(entry.number).padStart(2, "0")}
          </span>
          <span
            data-privacy="message"
            className={cn("min-w-0 break-words", !compact && "text-foreground/85")}
          >
            {entry.scopeLabel !== undefined ? (
              <span
                data-privacy="project"
                className="mr-1.5 inline-block rounded bg-muted px-1.5 py-0.5 align-baseline text-2xs font-medium text-muted-foreground"
              >
                {entry.scopeLabel}
              </span>
            ) : null}
            {entry.text}
          </span>
        </li>
      ))}
    </ol>
  );
}
