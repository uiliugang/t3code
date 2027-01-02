import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { resolveBotEnvironmentSwitcherStatus } from "@t3tools/client-runtime/bot";
import {
  BOT_SUPERVISION_VIEWS,
  reconcileBotRouterOverviewWithShells,
  summarizeBotSupervisionLanes,
  type BotSupervisionView,
} from "@t3tools/client-runtime/bot-inbox";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { isThreadWorking } from "@t3tools/client-runtime/state/thread-inbox";
import { threadFamilyRead } from "@t3tools/client-runtime/state/threads";
import {
  botLaneTargetThreadId,
  botLaneThreadIdFor,
  resolveEnvironmentMachineKind,
  type BotSupervisionLaneSummary,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type OrchestrationV2ThreadFamily,
  type ServerSettings,
  type ThreadId,
} from "@t3tools/contracts";
import { Link, useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { isElectron } from "../../env";
import { selectAssistantCitationHref } from "../../lib/assistantCitationNavigation";
import {
  getBotHandoffVersion,
  mergeBotHandoffPrompt,
  subscribeBotHandoff,
  takeBotHandoff,
} from "../../lib/botHandoff";
import { prepareBotLedgerSearchPatch } from "../../lib/botLedgerRoute";
import { resolveBotRouteLaneTarget } from "../../lib/botThreadRoute";
import { listBotTargets, localizedBotName, resolveBotTarget } from "../../lib/bot";
import {
  filterVisibleEnvironmentIds,
  useGlobalEnvironmentFilter,
} from "../../lib/globalEnvironmentFilter";
import { useComposerDraftStore } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import type { BotSearchPatch } from "../../routes/_chat.bot";
import { useQuietThreadShell, useQuietThreadShells, useServerConfigs } from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { threadFamilies } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadPopout } from "../../threadPopoutStore";
import ChatView, { type BotDetailsPanelControls } from "../ChatView";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { BotBriefView } from "./BotBriefView";
import { BotEnvironmentSwitcher, type BotEnvironmentSwitcherItem } from "./BotEnvironmentSwitcher";
import { BotLaneView } from "./BotLaneView";
import { BotLedgerView } from "./BotLedgerView";
import type { BotMemoryTab } from "./BotMemoryInstructionsPanel";
import {
  BotMissionFallbackPopover,
  type BotMissionDetailsState,
  type BotMissionDetailsView,
} from "./BotMissionDetailsCard";
import type { BotWatchingRuntime } from "./BotWatchingPanel";
import { TaskBudgetControl } from "../chat/TaskBudgetControl";
import { BotPendingSummaryBar } from "./BotPendingSummaryBar";
import { BotPetIcon } from "./BotPetIcon";
import { deriveBotPetVisualState } from "./botPetState";
import { BotReviewView } from "./BotReviewView";
import {
  BotRouterFallbackHeader,
  BotRouterHeaderTrailing,
  BotRouterOverflowMenu,
  BotViewModeToggle,
} from "./BotRouterHeader";
import { BotWatchdogPanel } from "./BotWatchdogPanel";
import { BOT_TOPBAR_ROW_CLASS } from "./botTopbar";
import { useBotInboxActions, type BotInboxActions } from "./useBotInboxActions";

const SETTLED_LANE_FAMILY_ATOM = Atom.make<AsyncResult.AsyncResult<OrchestrationV2ThreadFamily>>(
  AsyncResult.success({ snapshotSequence: 0, threads: [] }),
).pipe(Atom.withLabel("web-bot-lane-family:settled"));
const UNMOUNTED_LANE_FAMILY_ATOM = Atom.make(false).pipe(
  Atom.withLabel("web-bot-lane-family:unmounted"),
);

export function BotPage() {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const routeEnvironmentId = useSearch({
    from: "/_chat/bot",
    select: (search) => search.env ?? null,
  });
  const routeView = useSearch({
    from: "/_chat/bot",
    select: (search) => search.view,
  });
  const hasAssistantCitation = useLocation({
    select: (location) => selectAssistantCitationHref(location) !== null,
  });
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const serverConfigs = useServerConfigs();
  const knownEnvironmentIds = [
    ...new Set([
      ...environments.map((environment) => environment.environmentId),
      ...connectedEnvironmentIds,
    ]),
  ];
  const { excludedEnvironmentIds, clearEnvironmentFilter } =
    useGlobalEnvironmentFilter(knownEnvironmentIds);
  const visibleConnectedEnvironmentIds = filterVisibleEnvironmentIds(
    connectedEnvironmentIds,
    excludedEnvironmentIds,
  );

  const allBotTargets = listBotTargets({ connectedEnvironmentIds, serverConfigs });
  const botTargets = listBotTargets({
    connectedEnvironmentIds: visibleConnectedEnvironmentIds,
    serverConfigs,
  });
  const resolvedTarget = resolveBotTarget({
    connectedEnvironmentIds: visibleConnectedEnvironmentIds,
    serverConfigs,
    preferredEnvironmentId: routeEnvironmentId ?? primaryEnvironmentId,
  });

  if (resolvedTarget === null) {
    if (allBotTargets.length > 0) {
      return (
        <SidebarInset className="h-[min(100svh,var(--app-viewport-height))] min-h-0 overflow-hidden overscroll-y-none md:h-(--app-viewport-height)">
          {isElectron ? <WorkspacePageHeader electron /> : null}
          <Empty className="flex-1">
            <EmptyHeader className="max-w-md">
              <div className="mb-2 flex justify-center text-muted-foreground">
                <BotPetIcon iconClassName="size-8" />
              </div>
              <EmptyTitle>{gt`No Bot-enabled environments selected`}</EmptyTitle>
              <EmptyDescription>
                {gt`Clear the environment filter to view Bot across all connected environments.`}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button size="sm" variant="outline" onClick={clearEnvironmentFilter}>
                {gt`Show all environments`}
              </Button>
            </EmptyContent>
          </Empty>
        </SidebarInset>
      );
    }
    return (
      <SidebarInset className="h-[min(100svh,var(--app-viewport-height))] min-h-0 overflow-hidden overscroll-y-none md:h-(--app-viewport-height)">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <Empty className="flex-1">
          <EmptyHeader className="max-w-md">
            <div className="mb-2 flex justify-center text-muted-foreground">
              <BotPetIcon iconClassName="size-8" />
            </div>
            <EmptyTitle>{gt`Bot is turned off`}</EmptyTitle>
            <EmptyDescription>
              <T>
                Enable Bot in Labs settings to coordinate threads, pull requests, and custom
                workflows from one persistent assistant.
              </T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button render={<Link to="/settings/labs" hash="bot-beta" />} size="sm">
              {gt`Open Labs settings`}
            </Button>
          </EmptyContent>
        </Empty>
      </SidebarInset>
    );
  }

  const switcherTargets: ReadonlyArray<BotPageEnvironmentTarget> = botTargets.map((candidate) => ({
    environmentId: candidate.environmentId,
    label:
      environments.find((env) => env.environmentId === candidate.environmentId)?.label ??
      candidate.environmentId,
    machineKind: resolveEnvironmentMachineKind(serverConfigs.get(candidate.environmentId) ?? null),
    settings: candidate.settings,
  }));

  const resolvedEnvironmentLabel =
    environments.find((env) => env.environmentId === resolvedTarget.environmentId)?.label ??
    String(resolvedTarget.environmentId);

  if (routeView === undefined && !hasAssistantCitation) {
    return (
      <BotWorkspaceShell>
        {botTargets.map(({ environmentId }) => (
          <TaskBudgetControl key={environmentId} environmentId={environmentId} notice />
        ))}
        <BotBriefView
          preferredEnvironmentId={routeEnvironmentId ?? resolvedTarget.environmentId}
          onOpenRouter={(envId) =>
            void navigate({ to: "/bot", search: { env: envId, view: "router" } })
          }
          onOpenReview={(envId, itemId) =>
            void navigate({
              to: "/bot",
              search: { env: envId, view: "review", ...(itemId ? { item: itemId } : {}) },
            })
          }
          onOpenWatchdog={(envId) =>
            void navigate({ to: "/bot", search: { env: envId, view: "watchdog" } })
          }
          onOpenLedger={(envId) =>
            void navigate({ to: "/bot", search: { env: envId, view: "ledger" } })
          }
          onOpenLane={(envId, laneThreadId) =>
            void navigate({
              to: "/bot",
              search: {
                env: envId,
                view: "lanes",
                lane: botLaneTargetThreadId(laneThreadId) ?? laneThreadId,
              },
            })
          }
        />
      </BotWorkspaceShell>
    );
  }

  return (
    <BotEnvironmentSession
      key={resolvedTarget.environmentId}
      environmentId={resolvedTarget.environmentId}
      environmentLabel={resolvedEnvironmentLabel}
      configuredThreadId={resolvedTarget.settings.botThreadId}
      botName={localizedBotName(resolvedTarget.settings.botName, m)}
      switcherTargets={switcherTargets}
      onSelectEnvironment={(nextEnvironmentId) => {
        void navigate({
          to: "/bot",
          search: { env: nextEnvironmentId, view: routeView },
          replace: true,
        });
      }}
    />
  );
}

interface BotPageEnvironmentTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly machineKind: EnvironmentMachineKind;
  readonly settings: ServerSettings;
}

function BotEnvironmentSession({
  environmentId,
  environmentLabel,
  configuredThreadId,
  botName,
  switcherTargets,
  onSelectEnvironment,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly configuredThreadId: ThreadId | null;
  readonly botName: string;
  readonly switcherTargets: ReadonlyArray<BotPageEnvironmentTarget>;
  readonly onSelectEnvironment: (environmentId: EnvironmentId) => void;
}) {
  const navigate = useNavigate();
  const navigateBot = useNavigate({ from: "/bot" });
  const search = useSearch({ from: "/_chat/bot" });
  const view = (search.view ?? "router") as BotSupervisionView;
  const updateSearch = (patch: BotSearchPatch) => {
    void navigateBot({
      search: (previous) => {
        const view =
          patch.view !== undefined &&
          (BOT_SUPERVISION_VIEWS as readonly string[]).includes(patch.view)
            ? (patch.view as BotSupervisionView)
            : previous.view;
        return Object.fromEntries(
          Object.entries({ ...previous, ...patch, view }).filter(
            ([, value]) => value !== undefined,
          ),
        ) as typeof previous;
      },
    });
  };
  // The ledger subtabs live in `ledgerTab`; the requirements board's `mode` must not leak into the
  // `/bot` URL and bounce the ledger back to the issues list.
  const updateLedgerSearch = (patch: BotSearchPatch) =>
    updateSearch(prepareBotLedgerSearchPatch(patch));
  const lane = useSearch({
    from: "/_chat/bot",
    select: (search) => search.lane ?? null,
  });
  const overviewQuery = useEnvironmentQuery(
    serverEnvironment.botRouterOverview({ environmentId, input: {} }),
  );
  const threadShells = useQuietThreadShells();
  const reconciledOverview = reconcileBotRouterOverviewWithShells(
    overviewQuery.data,
    environmentId,
    threadShells,
  );
  const lanes = Array.isArray(reconciledOverview?.lanes) ? reconciledOverview.lanes : [];
  const inbox = useBotInboxActions({
    environmentId,
    overview: reconciledOverview,
    onRefresh: () => overviewQuery.refresh(),
  });
  const pendingCount = inbox.buckets.needsYou.length;
  const [celebrateState, setCelebrateState] = useState<{
    readonly prevCount: number;
    readonly token: number;
  }>({ prevCount: pendingCount, token: 0 });
  const [clearedCelebrateToken, setClearedCelebrateToken] = useState(0);
  if (pendingCount !== celebrateState.prevCount) {
    setCelebrateState({
      prevCount: pendingCount,
      token:
        celebrateState.prevCount > 0 && pendingCount === 0
          ? celebrateState.token + 1
          : celebrateState.token,
    });
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expires the 2s post-clear celebratory pet timer
  useEffect(() => {
    if (celebrateState.token === 0) return;
    const activeToken = celebrateState.token;
    const timer = window.setTimeout(() => {
      setClearedCelebrateToken(activeToken);
    }, 2000);
    return () => window.clearTimeout(timer);
  }, [celebrateState.token]);
  const celebrating =
    pendingCount === 0 &&
    celebrateState.token > 0 &&
    clearedCelebrateToken !== celebrateState.token;
  // `lane` may arrive already scoped (`bot:lane:<id>`) from a deep link; normalize before matching.
  const normalizedLane = lane !== null ? (botLaneTargetThreadId(lane) ?? lane) : null;
  const requestedLaneThreadRef =
    view === "lanes" && normalizedLane !== null
      ? scopeThreadRef(environmentId, botLaneThreadIdFor(normalizedLane))
      : null;
  const requestedLaneShell = useQuietThreadShell(requestedLaneThreadRef);
  const requestedLanePoppedOut = useThreadPopout(requestedLaneThreadRef) !== undefined;
  const matchedLane =
    normalizedLane !== null
      ? lanes.find((candidate) => String(candidate.targetThreadId) === String(normalizedLane))
      : undefined;
  const laneInList = matchedLane !== undefined;
  // Hold an off-shell supervision lane in the thread family registry while this view stays on it,
  // matching BotRouterView for the main Bot thread. Read mount state even while `requestedLaneShell`
  // is populated by a departing `ThreadRouteView` so handoff keeps the family continuously mounted.
  const trackLaneFamilyMount =
    requestedLaneThreadRef !== null && !requestedLanePoppedOut && matchedLane?.laneExists !== false;
  const needsLaneFamilyLoad = trackLaneFamilyMount && requestedLaneShell === null;
  const requestedLaneFamilyMounted = useAtomValue(
    trackLaneFamilyMount
      ? threadFamilies.isMountedAtom(
          requestedLaneThreadRef.environmentId,
          requestedLaneThreadRef.threadId,
        )
      : UNMOUNTED_LANE_FAMILY_ATOM,
  );
  useOpenThreadFamily(
    requestedLaneThreadRef,
    needsLaneFamilyLoad || (trackLaneFamilyMount && requestedLaneFamilyMounted),
  );
  const requestedLaneFamilyStatus = useAtomValue(
    needsLaneFamilyLoad && !laneInList
      ? threadFamilies.familyAtom(
          requestedLaneThreadRef.environmentId,
          requestedLaneThreadRef.threadId,
        )
      : SETTLED_LANE_FAMILY_ATOM,
    threadFamilyRead,
  );
  const requestedLaneExists =
    requestedLanePoppedOut ||
    (requestedLaneShell !== null &&
      requestedLaneShell.deletedAt == null &&
      requestedLaneShell.archivedAt === null);
  const requestedLanePending =
    needsLaneFamilyLoad &&
    !laneInList &&
    (!requestedLaneFamilyMounted || requestedLaneFamilyStatus === "pending");

  const goBrief = () => {
    void navigate({
      to: "/bot",
      search: { env: environmentId },
    });
  };
  const go = (next: { view: BotSupervisionView; lane?: ThreadId | null; item?: string | null }) => {
    void navigate({
      to: "/bot",
      search: {
        env: environmentId,
        view: next.view,
        ...(next.lane !== null && next.lane !== undefined ? { lane: next.lane } : {}),
        ...(next.item !== null && next.item !== undefined ? { item: next.item } : {}),
      },
    });
  };
  const openLaneByThreadId = (laneThreadId: ThreadId) => {
    const matched = lanes.find(
      (candidate) => String(candidate.laneThreadId) === String(laneThreadId),
    );
    go({
      view: "lanes",
      lane: matched?.targetThreadId ?? botLaneTargetThreadId(laneThreadId) ?? laneThreadId,
    });
  };

  const routeLaneTarget = resolveBotRouteLaneTarget({
    normalizedLane,
    overviewLoaded: reconciledOverview !== null,
    lanes,
    requestedLaneExists,
    requestedLanePending,
  });

  if (view === "ledger") {
    return (
      <BotWorkspaceShell>
        <BotLedgerView
          environmentId={environmentId}
          search={search}
          updateSearch={updateLedgerSearch}
          onBack={goBrief}
        />
      </BotWorkspaceShell>
    );
  }

  if (view === "watchdog") {
    return (
      <BotWorkspaceShell>
        <BotWatchdogPanel
          environmentId={environmentId}
          onBack={goBrief}
          onMutated={() => overviewQuery.refresh()}
        />
      </BotWorkspaceShell>
    );
  }

  if (view === "lanes" && routeLaneTarget !== null) {
    if (requestedLanePending && routeLaneTarget === normalizedLane) {
      return (
        <BotWorkspaceShell>
          <div className="flex flex-1 items-center justify-center">
            <Spinner />
          </div>
        </BotWorkspaceShell>
      );
    }
    return (
      <BotWorkspaceShell>
        <BotLaneView
          key={`${environmentId}:${routeLaneTarget}`}
          environmentId={environmentId}
          targetThreadId={routeLaneTarget}
          laneExists={
            lanes.find((candidate) => candidate.targetThreadId === routeLaneTarget)?.laneExists ===
            true
          }
          lanes={lanes}
          onSwitchLane={(targetThreadId) => go({ view: "lanes", lane: targetThreadId })}
          onBack={() => go({ view: "router" })}
          onOverviewChanged={() => overviewQuery.refresh()}
        />
      </BotWorkspaceShell>
    );
  }

  if (view === "lanes") {
    return (
      <BotWorkspaceShell>
        <BotLanesEmpty botName={botName} onGoRouter={() => go({ view: "router" })} />
      </BotWorkspaceShell>
    );
  }

  const laneSummary = summarizeBotSupervisionLanes(lanes);
  const switcherItems: BotEnvironmentSwitcherItem[] =
    switcherTargets.length > 1
      ? switcherTargets.map((candidate) => {
          const isCurrent = candidate.environmentId === environmentId;
          return {
            environmentId: candidate.environmentId,
            label: candidate.label,
            machineKind: candidate.machineKind,
            status: resolveBotEnvironmentSwitcherStatus({
              environmentId: candidate.environmentId,
              settings: candidate.settings,
              threads: threadShells,
              ...(isCurrent
                ? {
                    overviewPendingCount: pendingCount,
                    overviewHasDanger: inbox.badge.danger || laneSummary.failedCount > 0,
                  }
                : {}),
            }),
          };
        })
      : [];
  const environmentSelector =
    switcherItems.length > 1 ? (
      <BotEnvironmentSwitcher
        items={switcherItems}
        activeEnvironmentId={environmentId}
        onSelectEnvironment={onSelectEnvironment}
      />
    ) : null;

  if (view === "review") {
    return (
      <BotWorkspaceShell>
        <BotReviewView
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          botName={botName}
          environmentSelector={environmentSelector}
          inbox={inbox}
          selectedItemId={search.item ?? null}
          celebrating={celebrating}
          onSelectItem={(itemId) => updateSearch({ view: "review", item: itemId ?? undefined })}
          onBack={() => go({ view: "router" })}
          onOpenLane={openLaneByThreadId}
          onRefreshOverview={() => overviewQuery.refresh()}
        />
      </BotWorkspaceShell>
    );
  }

  return (
    <BotWorkspaceShell>
      <BotRouterView
        environmentId={environmentId}
        configuredThreadId={configuredThreadId}
        botName={botName}
        environmentSelector={environmentSelector}
        onRetryOverview={() => overviewQuery.refresh()}
        inbox={inbox}
        lanes={lanes}
        celebrating={celebrating}
        onOpenBrief={() =>
          void navigate({
            to: "/bot",
            search: { env: environmentId },
          })
        }
        onOpenReview={(itemId) => go({ view: "review", item: itemId ?? null })}
        onOpenLane={openLaneByThreadId}
        onOpenWatchdog={() => go({ view: "watchdog" })}
      />
    </BotWorkspaceShell>
  );
}

function BotWorkspaceShell({ children }: { readonly children: React.ReactNode }) {
  return (
    <SidebarInset className="h-[min(100svh,var(--app-viewport-height))] min-h-0 overflow-hidden overscroll-y-none md:h-(--app-viewport-height)">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{children}</div>
    </SidebarInset>
  );
}

function BotLanesEmpty({
  botName,
  onGoRouter,
}: {
  readonly botName: string;
  readonly onGoRouter: () => void;
}) {
  const gt = useGT();
  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className={cn(BOT_TOPBAR_ROW_CLASS, "border-b border-border/60")}>
        <Button size="xs" variant="ghost" onClick={onGoRouter}>
          <ArrowLeftIcon aria-hidden strokeWidth={1.5} />
          {gt`Back`}
        </Button>
      </header>
      <div className="flex flex-1 items-center justify-center px-6">
        <Empty className="max-w-md">
          <EmptyHeader>
            <EmptyTitle>{gt`No active supervision sessions`}</EmptyTitle>
            <EmptyDescription>
              {gt`Supervision sessions appear here once ${{ name: botName }} supervises an active thread.`}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button size="sm" variant="ghost" onClick={onGoRouter}>
              {gt`Back to ${{ name: botName }}`}
            </Button>
          </EmptyContent>
        </Empty>
      </div>
    </div>
  );
}

function BotRouterView({
  environmentId,
  configuredThreadId,
  botName,
  environmentSelector,
  onRetryOverview,
  inbox,
  lanes,
  celebrating,
  onOpenBrief,
  onOpenReview,
  onOpenLane,
  onOpenWatchdog,
}: {
  readonly environmentId: EnvironmentId;
  readonly configuredThreadId: ThreadId | null;
  readonly botName: string;
  readonly environmentSelector: React.ReactNode;
  readonly onRetryOverview: () => void;
  readonly inbox: BotInboxActions;
  readonly lanes: ReadonlyArray<BotSupervisionLaneSummary>;
  readonly celebrating: boolean;
  readonly onOpenBrief: () => void;
  readonly onOpenReview: (itemId?: string) => void;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
  readonly onOpenWatchdog: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const canEnsureBot = useAtomValue(serverEnvironment.ensureBot.permissionAtom(environmentId));
  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });
  const [ensuredState, setEnsuredState] = useState<{
    readonly forConfiguredId: ThreadId | null;
    readonly threadId: ThreadId;
  } | null>(null);
  const [failedAttempt, setFailedAttempt] = useState<{
    readonly key: string;
    readonly message: string;
  } | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const [detailsView, setDetailsView] = useState<BotMissionDetailsView>("mission");
  const [memoryTab, setMemoryTab] = useState<BotMemoryTab>("memory");
  const [fallbackDetailsOpen, setFallbackDetailsOpen] = useState(false);
  const fallbackHeaderRef = useRef<HTMLElement | null>(null);
  const ensuredAttemptKeyRef = useRef<string | null>(null);

  // A just-ensured thread must win over the configured id until the settings stream catches up,
  // but only for the configured id it was ensured against.
  const effectiveEnsuredId =
    ensuredState !== null && ensuredState.forConfiguredId === configuredThreadId
      ? ensuredState.threadId
      : null;
  const activeThreadId = effectiveEnsuredId ?? configuredThreadId;
  const activeThreadRef =
    activeThreadId !== null ? scopeThreadRef(environmentId, activeThreadId) : null;
  const activeThreadShell = useQuietThreadShell(activeThreadRef);
  const poppedOut = useThreadPopout(activeThreadRef) !== undefined;
  // A missing shell covers deleted threads, cold starts and a bounded shell window; once ensureBot
  // confirms the thread for this configured id, ChatView can hydrate from projection without a shell.
  const shellBlocked =
    activeThreadShell !== null &&
    (activeThreadShell.archivedAt !== null || activeThreadShell.settledOverride === "settled");
  const needsEnsure =
    activeThreadId === null ||
    shellBlocked ||
    (activeThreadShell === null && effectiveEnsuredId === null);
  const attemptKey = `${environmentId}:${configuredThreadId ?? "none"}:${retryCount}`;
  const errorMessage = failedAttempt?.key === attemptKey ? failedAttempt.message : null;

  useOpenThreadFamily(activeThreadRef, activeThreadRef !== null && activeThreadShell === null);

  // A hand-off clicked before the Bot thread existed waits here until the thread is ready. The
  // version subscription also drains one queued while this page stays mounted on `view=router`.
  const readyThreadId = !needsEnsure ? activeThreadId : null;
  const handoffVersion = useSyncExternalStore(
    subscribeBotHandoff,
    getBotHandoffVersion,
    getBotHandoffVersion,
  );
  const drainedHandoffVersionRef = useRef(0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drains a one-shot hand-off into the composer once the Bot thread exists
  useEffect(() => {
    if (readyThreadId === null || handoffVersion === drainedHandoffVersionRef.current) return;
    drainedHandoffVersionRef.current = handoffVersion;
    const pending = takeBotHandoff(environmentId);
    if (pending === null) return;
    const store = useComposerDraftStore.getState();
    const target = scopeThreadRef(environmentId, readyThreadId);
    if (pending.prompt.trim() !== "") {
      // Never clobber something the reader was already composing: append the hand-off instead.
      store.setPrompt(
        target,
        mergeBotHandoffPrompt(store.getComposerDraft(target)?.prompt, pending.prompt),
      );
    }
    if (pending.images.length > 0) {
      store.addImages(target, [...pending.images]);
    }
  }, [environmentId, handoffVersion, readyThreadId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ensures the environment's Bot thread exists on mount or retry when none is active
  useEffect(() => {
    if (!needsEnsure || !canEnsureBot) return;
    if (ensuredAttemptKeyRef.current === attemptKey) return;
    ensuredAttemptKeyRef.current = attemptKey;
    let cancelled = false;
    void ensureBot({ environmentId, input: {} }).then((result) => {
      if (cancelled) return;
      if (result._tag === "Success") {
        setEnsuredState({ forConfiguredId: configuredThreadId, threadId: result.value.threadId });
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        setFailedAttempt({
          key: attemptKey,
          message: thrownErrorMessage(error, m) ?? gt`Could not open ${{ name: botName }}.`,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    attemptKey,
    botName,
    canEnsureBot,
    configuredThreadId,
    ensureBot,
    environmentId,
    gt,
    m,
    needsEnsure,
  ]);

  const laneSummary = summarizeBotSupervisionLanes(lanes);
  const pendingCount = inbox.buckets.needsYou.length;
  const hasDanger = inbox.badge.danger || laneSummary.failedCount > 0;
  const botThreadWorking = activeThreadShell !== null && isThreadWorking(activeThreadShell);
  const petVisualState = deriveBotPetVisualState({
    online: true,
    stuck: hasDanger,
    pendingCount,
    working: botThreadWorking || laneSummary.runningCount > 0,
    celebrating,
  });
  const openMemoryPanel = (controls: BotDetailsPanelControls) => {
    setDetailsView("memory");
    controls.setOpen(true);
  };
  const renderHeaderTrailing = (controls: BotDetailsPanelControls) => (
    <BotRouterOverflowMenu
      environmentId={environmentId}
      onOpenMemory={() => openMemoryPanel(controls)}
      onOpenWatchdog={onOpenWatchdog}
    />
  );
  const fallbackControls: BotDetailsPanelControls = {
    open: fallbackDetailsOpen,
    presentation: "popover",
    setOpen: setFallbackDetailsOpen,
  };
  const fallbackTrailing = (
    <div className="flex shrink-0 items-center gap-1 [-webkit-app-region:no-drag]">
      <BotRouterOverflowMenu
        environmentId={environmentId}
        onOpenMemory={() => openMemoryPanel(fallbackControls)}
        onOpenWatchdog={onOpenWatchdog}
      />
      <BotRouterHeaderTrailing
        missionPanelOpen={fallbackDetailsOpen}
        pendingCount={pendingCount}
        hasDanger={hasDanger}
        onToggleMissionPanel={() => {
          setDetailsView("mission");
          setFallbackDetailsOpen((open) => !open);
        }}
      />
    </div>
  );
  const watchingRuntime: BotWatchingRuntime = {
    botName,
    onRetryOverview,
    inbox,
    lanes,
    onOpenLane,
  };
  const missionDetails: BotMissionDetailsState = {
    runtime: watchingRuntime,
    view: detailsView,
    memoryTab,
    onViewChange: setDetailsView,
    onMemoryTabChange: setMemoryTab,
    onOpenWatchdog,
  };
  const showingFallback = readyThreadId === null || (poppedOut && activeThreadRef !== null);

  const routerHeaderAddon = (
    <span className="flex min-w-0 items-center gap-2 [-webkit-app-region:no-drag]">
      <BotViewModeToggle activeView="chat" onOpenBrief={onOpenBrief} />
      {environmentSelector}
    </span>
  );

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {readyThreadId !== null && poppedOut && activeThreadRef !== null ? (
          <>
            <BotRouterFallbackHeader
              headerRef={fallbackHeaderRef}
              environmentId={environmentId}
              botName={botName}
              visualState={petVisualState}
              addon={routerHeaderAddon}
              trailing={fallbackTrailing}
            />
            <PoppedOutThreadState threadRef={activeThreadRef} />
          </>
        ) : readyThreadId !== null ? (
          <ChatView
            key={`bot:${environmentId}:${readyThreadId}`}
            environmentId={environmentId}
            threadId={readyThreadId}
            routeKind="server"
            botPage
            hideLegacyBotDetails
            botPetVisualState={petVisualState}
            botActiveTaskCount={laneSummary.runningCount}
            botHeaderAddon={routerHeaderAddon}
            botHeaderTrailing={renderHeaderTrailing}
            botSubHeader={
              <>
                <TaskBudgetControl environmentId={environmentId} notice />
                <BotPendingSummaryBar
                  environmentId={environmentId}
                  inbox={inbox}
                  onOpenReview={onOpenReview}
                  onOpenLane={onOpenLane}
                />
              </>
            }
            botMissionDetails={missionDetails}
          />
        ) : (
          <>
            <BotRouterFallbackHeader
              headerRef={fallbackHeaderRef}
              environmentId={environmentId}
              botName={botName}
              visualState={petVisualState}
              addon={routerHeaderAddon}
              trailing={fallbackTrailing}
            />
            <Empty className="flex-1">
              <EmptyHeader className="max-w-md">
                {errorMessage !== null ? (
                  <>
                    <EmptyTitle>{gt`Could not open ${{ name: botName }}`}</EmptyTitle>
                    <EmptyDescription>{errorMessage}</EmptyDescription>
                  </>
                ) : !canEnsureBot ? (
                  <>
                    <EmptyTitle>{gt`${{ name: botName }} is unavailable`}</EmptyTitle>
                    <EmptyDescription>
                      {gt`This connection does not have permission to start ${{ name: botName }} on this environment.`}
                    </EmptyDescription>
                  </>
                ) : (
                  <>
                    <div className="mb-2 flex justify-center">
                      <Spinner />
                    </div>
                    <EmptyTitle>{gt`Starting ${{ name: botName }}…`}</EmptyTitle>
                    <EmptyDescription>
                      {gt`Preparing your assistant workspace and thread.`}
                    </EmptyDescription>
                  </>
                )}
              </EmptyHeader>
              {errorMessage !== null ? (
                <EmptyContent>
                  <Button size="sm" onClick={() => setRetryCount((count) => count + 1)}>
                    {gt`Try again`}
                  </Button>
                </EmptyContent>
              ) : null}
            </Empty>
          </>
        )}
        {showingFallback ? (
          <BotMissionFallbackPopover
            environmentId={environmentId}
            anchor={fallbackHeaderRef}
            open={fallbackDetailsOpen}
            onOpenChange={setFallbackDetailsOpen}
            details={missionDetails}
            onHandoffStarted={() => setFallbackDetailsOpen(false)}
          />
        ) : null}
      </div>
    </div>
  );
}
