import {
  buildBotMissionFleet,
  buildBotSupervisionPatch,
  filterNonBotProjects,
  isBotSupervisionEligible,
  isBotThread,
  isThreadSupervisedByBot,
  type BotMissionFleetModel,
  type BotMissionFleetRow,
  type BotMissionFleetRowStatus,
} from "@t3tools/client-runtime/bot";
import {
  aggregateMultiEnvBotInbox,
  rankBotRouterInboxItems,
  reconcileBotRouterOverviewWithShells,
  resolveBotSupervisionLaneState,
  type BotSupervisionLiveShell,
  type MultiEnvBotInboxAggregation,
  type MultiEnvBotInboxSource,
  type ScopedBotRouterInboxItem,
  type ScopedBotRouterUpdateGroup,
} from "@t3tools/client-runtime/bot-inbox";
import type {
  EnvironmentProject,
  EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import {
  DEFAULT_BOT_ICON,
  effectiveBotName,
  resolveEffectiveBotPetStyle as resolveEffectiveBotPetStyleFromContracts,
  type BotIconId,
  type BotPetStyle,
  type BotRouterInboxItem,
  type BotRouterOverviewSnapshot,
  type BotSupervisionLaneSummary,
  type BotWatchdogTargetSnapshot,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ServerSettings,
  type ThreadId,
  type ThreadPullRequestLink,
  type WorkItemSummary,
} from "@t3tools/contracts";
import { msg } from "gt-react-native";

import type { MessageResolver } from "../../i18n/messages";

export const DEFAULT_BOT_NAME_MSG = msg({ context: "default bot name" })`Bot`;

export function localizedBotName(
  name: string | null | undefined,
  resolve: MessageResolver,
): string {
  return effectiveBotName(name, resolve(DEFAULT_BOT_NAME_MSG));
}

/** A connected environment with Bot enabled, as the Bot page and bottom tab render it. */
export interface ActiveBotTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machineKind?: EnvironmentMachineKind | undefined;
  readonly settings: ServerSettings;
}

export interface BotEnvironmentSnapshot {
  readonly present: boolean;
  readonly connectionState: string | null;
  readonly config:
    | {
        readonly environment: { readonly label: string };
        readonly settings: ServerSettings;
      }
    | undefined;
}

/**
 * Keeps an open Bot screen anchored to its displayed environment across reconnects, transient
 * config reloads, or another host coming online. Switches only on explicit selection changes or
 * when the pinned environment is removed or disables Bot while connected.
 */
export function reconcilePinnedBotTarget(input: {
  readonly pinned: ActiveBotTarget | null;
  readonly pinnedEnvironment: BotEnvironmentSnapshot | null;
  readonly activeTarget: ActiveBotTarget | null;
  readonly explicitTarget: ActiveBotTarget | null;
  readonly selectionChanged: boolean;
}): ActiveBotTarget | null {
  if (input.selectionChanged) {
    return input.explicitTarget ?? input.activeTarget;
  }
  if (input.pinned === null) {
    return input.activeTarget;
  }
  const snapshot = input.pinnedEnvironment;
  if (snapshot !== null) {
    if (!snapshot.present) {
      return input.activeTarget;
    }
    if (
      snapshot.connectionState === "connected" &&
      snapshot.config !== undefined &&
      snapshot.config.settings.botEnabled !== true
    ) {
      return input.activeTarget;
    }
    if (snapshot.config !== undefined && snapshot.config.settings.botEnabled === true) {
      if (
        snapshot.config.environment.label === input.pinned.label &&
        snapshot.config.settings === input.pinned.settings
      ) {
        return input.pinned;
      }
      return {
        environmentId: input.pinned.environmentId,
        label: snapshot.config.environment.label,
        settings: snapshot.config.settings,
      };
    }
  }
  return input.pinned;
}

export type BotSymbolName =
  | "cat"
  | "dog"
  | "hare"
  | "bird"
  | "pawprint"
  | "tortoise"
  | "fish"
  | "robot";

export const BOT_SYMBOL_BY_ICON: Readonly<Record<BotIconId, BotSymbolName>> = {
  cat: "cat",
  paw: "pawprint",
  dog: "dog",
  rabbit: "hare",
  bird: "bird",
  squirrel: "pawprint",
  turtle: "tortoise",
  fish: "fish",
  bot: "robot",
};

export function botSymbolName(icon: BotIconId | null | undefined): BotSymbolName {
  if (!icon) return BOT_SYMBOL_BY_ICON[DEFAULT_BOT_ICON];
  return BOT_SYMBOL_BY_ICON[icon] ?? BOT_SYMBOL_BY_ICON[DEFAULT_BOT_ICON];
}

/** Native iOS UITabBarItem requires a built-in SF Symbol name (custom Tabler "robot" has no SF Symbol). */
export function botNativeIosSfSymbol(icon: BotIconId | null | undefined): string {
  const symbol = botSymbolName(icon);
  return symbol === "robot" ? "cpu" : symbol;
}

export function resolveEffectiveBotPetStyle(
  clientOverride: BotPetStyle | null | undefined,
  envPetStyle: BotPetStyle | null | undefined,
  envClientOverrides?: Readonly<Record<string, BotPetStyle>> | null | undefined,
  environmentId?: EnvironmentId | null | undefined,
): BotPetStyle {
  return resolveEffectiveBotPetStyleFromContracts({
    environmentId,
    envOverrides: envClientOverrides,
    globalOverride: clientOverride,
    envDefault: envPetStyle,
  });
}

/** Formats the unread/pending badge text for the Bot navigation tab (capped at 99+). */
export function formatBotTabBadgeCount(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  const whole = Math.floor(count);
  if (whole <= 0) return null;
  return whole > 99 ? "99+" : String(whole);
}

export interface CrossMachinePendingTarget {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly pendingCount: number;
  readonly firstTitle: string | null;
  readonly hasDanger: boolean;
}

export interface CrossMachinePendingSummary {
  readonly totalPendingCount: number;
  readonly localPendingCount: number;
  readonly localFirstTitle: string | null;
  readonly localHasDanger: boolean;
  readonly otherPendingCount: number;
  readonly otherMachineCount: number;
  readonly otherHasDanger: boolean;
  readonly primaryOtherTarget: CrossMachinePendingTarget | null;
  readonly hasAnyOverview: boolean;
  readonly aggregation: MultiEnvBotInboxAggregation;
}

/**
 * Reconciles overviews for every connected Bot environment against live thread shells and
 * aggregates them with `aggregateMultiEnvBotInbox`, splitting out the active machine vs sibling
 * machines so mobile surfaces share one cross-machine count and switch target.
 */
export function buildMobileCrossMachinePendingSummary(input: {
  readonly targets: ReadonlyArray<Pick<ActiveBotTarget, "environmentId" | "label">>;
  readonly activeEnvironmentId: EnvironmentId | null;
  readonly activeTargetLabel?: string | null | undefined;
  readonly overviewsByEnv: ReadonlyMap<EnvironmentId, BotRouterOverviewSnapshot | null>;
  readonly activeOverviewOverride?: BotRouterOverviewSnapshot | null | undefined;
  readonly threadShells: ReadonlyArray<BotSupervisionLiveShell>;
}): CrossMachinePendingSummary {
  const sources: MultiEnvBotInboxSource[] = [];
  const includedIds = new Set<EnvironmentId>();
  let hasAnyOverview = false;

  for (const target of input.targets) {
    includedIds.add(target.environmentId);
    const rawOverview =
      target.environmentId === input.activeEnvironmentId &&
      input.activeOverviewOverride !== undefined &&
      input.activeOverviewOverride !== null
        ? input.activeOverviewOverride
        : (input.overviewsByEnv.get(target.environmentId) ?? null);
    if (rawOverview !== null) hasAnyOverview = true;
    const overview = reconcileBotRouterOverviewWithShells(
      rawOverview,
      target.environmentId,
      input.threadShells,
    );
    sources.push({
      environmentId: target.environmentId,
      environmentLabel: target.label,
      overview,
    });
  }

  if (
    input.activeEnvironmentId !== null &&
    !includedIds.has(input.activeEnvironmentId) &&
    input.activeOverviewOverride !== undefined &&
    input.activeOverviewOverride !== null
  ) {
    hasAnyOverview = true;
    const overview = reconcileBotRouterOverviewWithShells(
      input.activeOverviewOverride,
      input.activeEnvironmentId,
      input.threadShells,
    );
    sources.push({
      environmentId: input.activeEnvironmentId,
      environmentLabel: input.activeTargetLabel ?? String(input.activeEnvironmentId),
      overview,
    });
  }

  const aggregation = aggregateMultiEnvBotInbox(sources);
  const localEntry =
    input.activeEnvironmentId !== null
      ? aggregation.byEnvironment.get(input.activeEnvironmentId)
      : undefined;
  const localNeedsYou =
    input.activeEnvironmentId !== null
      ? aggregation.needsYou.filter((entry) => entry.environmentId === input.activeEnvironmentId)
      : [];
  const otherNeedsYou = aggregation.needsYou.filter(
    (entry) => entry.environmentId !== input.activeEnvironmentId,
  );
  const otherEnvironmentsWithPending = [...aggregation.byEnvironment.values()].filter(
    (entry) => entry.environmentId !== input.activeEnvironmentId && entry.pendingCount > 0,
  );
  const primaryOtherItem = otherNeedsYou[0] ?? null;
  const primaryOtherSummary =
    primaryOtherItem !== null
      ? (aggregation.byEnvironment.get(primaryOtherItem.environmentId) ?? null)
      : null;

  return {
    totalPendingCount: aggregation.totalPendingCount,
    localPendingCount: localEntry?.pendingCount ?? 0,
    localFirstTitle: localNeedsYou[0]?.item.targetTitle ?? null,
    localHasDanger: localEntry?.hasDanger ?? false,
    otherPendingCount: otherNeedsYou.length,
    otherMachineCount: otherEnvironmentsWithPending.length,
    otherHasDanger: otherEnvironmentsWithPending.some((entry) => entry.hasDanger),
    primaryOtherTarget:
      primaryOtherItem !== null
        ? {
            environmentId: primaryOtherItem.environmentId,
            environmentLabel: primaryOtherItem.environmentLabel,
            pendingCount: primaryOtherSummary?.pendingCount ?? 1,
            firstTitle: primaryOtherItem.item.targetTitle.trim() || null,
            hasDanger: primaryOtherSummary?.hasDanger ?? false,
          }
        : null,
    hasAnyOverview,
    aggregation,
  };
}

/** Compact age for cards and health checks: `45s`, `2m`, `3h`, `4d`. */
export function formatMobileCompactAge(
  iso: string | null | undefined,
  nowMs: number = Date.now(),
): string {
  if (iso === null || iso === undefined || iso === "") return "";
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "";
  const seconds = Math.max(0, Math.floor((nowMs - parsed) / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function rankMobileInboxItems(items: readonly BotRouterInboxItem[]): BotRouterInboxItem[] {
  return rankBotRouterInboxItems(items);
}

export const isMobileBotSupervisionEligible = isBotSupervisionEligible;
export const isMobileThreadSupervisedByBot = isThreadSupervisedByBot;
export const buildMobileBotSupervisionPatch = buildBotSupervisionPatch;
export const isMobileBotThread = isBotThread;

export function filterMobileNonBotProjects<
  P extends Pick<EnvironmentProject, "environmentId" | "id" | "title" | "workspaceRoot"> & {
    readonly isScratch?: boolean;
  },
>(
  projects: readonly P[],
  threads: readonly Pick<
    EnvironmentThreadShell,
    "environmentId" | "id" | "projectId" | "archivedAt"
  >[],
  serverConfigs: ReadonlyMap<EnvironmentId, { readonly settings: ServerSettings }>,
): P[] {
  return filterNonBotProjects(projects, threads, serverConfigs);
}

const FLEET_STATUS_RANK: Readonly<Record<BotMissionFleetRowStatus, number>> = {
  danger: 0,
  attention: 1,
  running: 2,
  ready: 3,
  muted: 4,
};

export interface MobileMultiEnvFleetSource {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly settings: Pick<
    ServerSettings,
    | "botEnabled"
    | "botThreadId"
    | "botGlobalSupervision"
    | "botExcludedThreadIds"
    | "botWatchedThreadIds"
  >;
  readonly lanes: readonly BotSupervisionLaneSummary[];
  readonly watchdogTargets: readonly BotWatchdogTargetSnapshot[];
  readonly workItems: readonly WorkItemSummary[];
}

export interface ScopedBotMissionFleetRow {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly row: BotMissionFleetRow;
}

export interface ScopedPausedSupervisionRow {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly row: BotMissionFleetModel["pausedRows"][number];
}

export interface ScopedWorkItemRow {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly item: WorkItemSummary;
}

export interface MobileMultiEnvMissionFleet {
  readonly activeRows: ReadonlyArray<ScopedBotMissionFleetRow>;
  readonly pausedRows: ReadonlyArray<ScopedPausedSupervisionRow>;
  readonly unlinkedDeliveries: ReadonlyArray<ScopedWorkItemRow>;
  readonly todos: ReadonlyArray<ScopedWorkItemRow>;
  readonly summary: BotMissionFleetModel["summary"];
}

/** Aggregates Bot Mission Fleet rows across one or more connected machines, preserving ownership. */
export function buildMobileMultiEnvMissionFleet(input: {
  readonly sources: readonly MobileMultiEnvFleetSource[];
  readonly threads: readonly EnvironmentThreadShell[];
  readonly projects: readonly (Pick<EnvironmentProject, "environmentId" | "id" | "title"> & {
    readonly isScratch?: boolean;
  })[];
  readonly nowMs: number;
}): MobileMultiEnvMissionFleet {
  const activeRows: ScopedBotMissionFleetRow[] = [];
  const pausedRows: ScopedPausedSupervisionRow[] = [];
  const unlinkedDeliveries: ScopedWorkItemRow[] = [];
  const todos: ScopedWorkItemRow[] = [];
  let running = 0;
  let attention = 0;
  let danger = 0;
  let muted = 0;

  for (const source of input.sources) {
    const fleet = buildBotMissionFleet({
      environmentId: source.environmentId,
      settings: source.settings,
      threads: input.threads,
      projects: input.projects,
      lanes: source.lanes,
      watchdogTargets: source.watchdogTargets,
      workItems: source.workItems,
      nowMs: input.nowMs,
    });
    running += fleet.summary.running;
    attention += fleet.summary.attention;
    danger += fleet.summary.danger;
    muted += fleet.summary.muted;

    for (const row of fleet.activeRows) {
      activeRows.push({
        key: `${source.environmentId}:${row.threadId}`,
        environmentId: source.environmentId,
        environmentLabel: source.environmentLabel,
        row,
      });
    }
    for (const row of fleet.pausedRows) {
      pausedRows.push({
        key: `${source.environmentId}:${row.id}`,
        environmentId: source.environmentId,
        environmentLabel: source.environmentLabel,
        row,
      });
    }
    for (const item of fleet.unlinkedDeliveries) {
      unlinkedDeliveries.push({
        key: `${source.environmentId}:${item.id}`,
        environmentId: source.environmentId,
        environmentLabel: source.environmentLabel,
        item,
      });
    }
    for (const item of fleet.todos) {
      todos.push({
        key: `${source.environmentId}:${item.id}`,
        environmentId: source.environmentId,
        environmentLabel: source.environmentLabel,
        item,
      });
    }
  }

  const sortedActiveRows = [...activeRows].sort(
    (left, right) =>
      FLEET_STATUS_RANK[left.row.status] - FLEET_STATUS_RANK[right.row.status] ||
      left.row.title.localeCompare(right.row.title),
  );

  return {
    activeRows: sortedActiveRows,
    pausedRows,
    unlinkedDeliveries,
    todos,
    summary: {
      total: sortedActiveRows.length,
      running,
      attention,
      danger,
      muted,
    },
  };
}

export type MobileBriefThreadStatus = "attention" | "failed" | "running" | "idle";

export interface MobileBriefActiveThreadRow {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly environmentMachineKind: EnvironmentMachineKind;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectTitle: string | null;
  readonly projectIsScratch: boolean;
  readonly branch: string | null;
  readonly status: MobileBriefThreadStatus;
  readonly updatedAt: string;
  readonly pullRequests: readonly ThreadPullRequestLink[];
}

const BRIEF_THREAD_STATUS_RANK: Readonly<Record<MobileBriefThreadStatus, number>> = {
  attention: 0,
  failed: 1,
  running: 2,
  idle: 3,
};

/** Collects active supervised threads across filtered machines for the Daily Brief sheet. */
export function buildMobileBriefActiveThreads(input: {
  readonly targets: ReadonlyArray<ActiveBotTarget>;
  readonly overviewsByEnv: ReadonlyMap<EnvironmentId, BotRouterOverviewSnapshot | null>;
  readonly threads: readonly EnvironmentThreadShell[];
  readonly projects: readonly (Pick<EnvironmentProject, "environmentId" | "id" | "title"> & {
    readonly isScratch?: boolean;
  })[];
}): ReadonlyArray<MobileBriefActiveThreadRow> {
  const rows: MobileBriefActiveThreadRow[] = [];
  for (const target of input.targets) {
    const overview = reconcileBotRouterOverviewWithShells(
      input.overviewsByEnv.get(target.environmentId) ?? null,
      target.environmentId,
      input.threads,
    );
    const lanesByTargetId = new Map(
      (overview?.lanes ?? []).map((lane) => [String(lane.targetThreadId), lane]),
    );
    for (const thread of input.threads) {
      if (thread.environmentId !== target.environmentId) continue;
      if (!isBotSupervisionEligible(thread, target.settings)) continue;
      if (!isThreadSupervisedByBot(thread.id, target.settings)) continue;
      const lane = lanesByTargetId.get(String(thread.id)) ?? null;
      const project = input.projects.find(
        (candidate) =>
          candidate.environmentId === target.environmentId && candidate.id === thread.projectId,
      );
      const laneState = lane !== null ? resolveBotSupervisionLaneState(lane) : null;
      const status: MobileBriefThreadStatus =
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
        environmentMachineKind: target.machineKind ?? "server",
        threadId: thread.id,
        title: thread.title,
        projectTitle: project?.title ?? null,
        projectIsScratch: project?.isScratch === true,
        branch: thread.branch?.trim() || null,
        status,
        updatedAt: thread.updatedAt,
        pullRequests: thread.pullRequests,
      });
    }
  }
  return [...rows].sort(
    (left, right) =>
      BRIEF_THREAD_STATUS_RANK[left.status] - BRIEF_THREAD_STATUS_RANK[right.status] ||
      (Date.parse(right.updatedAt) || 0) - (Date.parse(left.updatedAt) || 0),
  );
}

export interface MobileMultiEnvFallbackEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly overview: BotRouterOverviewSnapshot | null | undefined;
}

export interface DerivedMobileMultiEnvInbox {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly aggregation: MultiEnvBotInboxAggregation;
  readonly needsYou: ReadonlyArray<ScopedBotRouterInboxItem>;
  readonly updates: ReadonlyArray<ScopedBotRouterUpdateGroup>;
  readonly existingLaneIdsByEnv: ReadonlyMap<EnvironmentId, ReadonlySet<string>>;
  readonly botThreadIdByEnv: ReadonlyMap<EnvironmentId, ThreadId | null>;
  readonly hasHistoryByEnv: ReadonlyMap<EnvironmentId, boolean>;
}

/**
 * Reconciles connected Bot overviews against live shells, aggregates via
 * `aggregateMultiEnvBotInbox`, and applies an optional environment filter.
 */
export function deriveMobileMultiEnvInbox(input: {
  readonly targets: ReadonlyArray<Pick<ActiveBotTarget, "environmentId" | "label">>;
  readonly overviewsByEnv: ReadonlyMap<EnvironmentId, BotRouterOverviewSnapshot | null>;
  readonly overviewOverrides?: ReadonlyMap<
    EnvironmentId,
    BotRouterOverviewSnapshot | null | undefined
  >;
  readonly fallbackEnvironment?: MobileMultiEnvFallbackEnvironment | null;
  readonly threadShells: ReadonlyArray<BotSupervisionLiveShell>;
  readonly filterEnvironmentId?: EnvironmentId | null;
}): DerivedMobileMultiEnvInbox {
  const sources: MultiEnvBotInboxSource[] = [];
  const includedIds = new Set<EnvironmentId>();
  const existingLaneIdsByEnv = new Map<EnvironmentId, ReadonlySet<string>>();
  const botThreadIdByEnv = new Map<EnvironmentId, ThreadId | null>();
  const hasHistoryByEnv = new Map<EnvironmentId, boolean>();

  const registerSource = (
    environmentId: EnvironmentId,
    label: string,
    rawOverview: BotRouterOverviewSnapshot | null | undefined,
  ) => {
    includedIds.add(environmentId);
    const reconciled = reconcileBotRouterOverviewWithShells(
      rawOverview ?? null,
      environmentId,
      input.threadShells,
    );
    sources.push({
      environmentId,
      environmentLabel: label,
      overview: reconciled,
    });
    const lanes = Array.isArray(reconciled?.lanes) ? reconciled.lanes : [];
    existingLaneIdsByEnv.set(
      environmentId,
      new Set(lanes.filter((lane) => lane.laneExists).map((lane) => String(lane.laneThreadId))),
    );
    botThreadIdByEnv.set(environmentId, reconciled?.botThreadId ?? null);
    hasHistoryByEnv.set(
      environmentId,
      (reconciled?.totalBypassedEventCount ?? 0) > 0 ||
        (reconciled?.totalEscalatedEventCount ?? 0) > 0,
    );
  };

  for (const target of input.targets) {
    const override = input.overviewOverrides?.get(target.environmentId);
    const rawOverview =
      override !== undefined && override !== null
        ? override
        : (input.overviewsByEnv.get(target.environmentId) ?? null);
    registerSource(target.environmentId, target.label, rawOverview);
  }

  if (
    input.fallbackEnvironment !== undefined &&
    input.fallbackEnvironment !== null &&
    !includedIds.has(input.fallbackEnvironment.environmentId)
  ) {
    registerSource(
      input.fallbackEnvironment.environmentId,
      input.fallbackEnvironment.label,
      input.fallbackEnvironment.overview,
    );
  }

  const aggregation = aggregateMultiEnvBotInbox(sources);
  const filterEnvId = input.filterEnvironmentId ?? null;
  const needsYou =
    filterEnvId === null
      ? aggregation.needsYou
      : aggregation.needsYou.filter((entry) => entry.environmentId === filterEnvId);
  const updates =
    filterEnvId === null
      ? aggregation.updates
      : aggregation.updates.filter((entry) => entry.environmentId === filterEnvId);

  return {
    environmentIds: [...includedIds],
    aggregation,
    needsYou,
    updates,
    existingLaneIdsByEnv,
    botThreadIdByEnv,
    hasHistoryByEnv,
  };
}
