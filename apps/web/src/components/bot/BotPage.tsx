import { useAtomValue } from "@effect/atom-react";
import { BOT_SUPERVISION_VIEWS, type BotSupervisionView } from "@t3tools/client-runtime/bot-inbox";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  botLaneTargetThreadId,
  DEFAULT_BOT_ICON,
  effectiveBotName,
  type BotRouterOverviewSnapshot,
  type BotSupervisionLaneSummary,
  type BotWatchdogTargetSnapshot,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { ChevronDownIcon, ClipboardListIcon, MonitorIcon, ShieldAlertIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";

import { isElectron } from "../../env";
import { m } from "../../i18n/messages";
import {
  getBotHandoffVersion,
  mergeBotHandoffPrompt,
  subscribeBotHandoff,
  takeBotHandoff,
} from "../../lib/botHandoff";
import { prepareBotLedgerSearchPatch } from "../../lib/botLedgerRoute";
import { listBotTargets, resolveBotTarget } from "../../lib/bot";
import { useComposerDraftStore } from "../../composerDraftStore";
import { cn } from "../../lib/utils";
import type { BotSearchPatch } from "../../routes/_chat.bot";
import { useQuietThreadShell, useServerConfigs } from "../../state/entities";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadPopout } from "../../threadPopoutStore";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../../workspaceTitlebar";
import ChatView from "../ChatView";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { useOpenThreadFamily } from "../ThreadRouteView";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { Menu, MenuPopup, MenuRadioGroup, MenuRadioItem, MenuTrigger } from "../ui/menu";
import { SidebarInset } from "../ui/sidebar";
import { Spinner } from "../ui/spinner";
import { BotInboxStrip } from "./BotInboxStrip";
import { BotLaneView } from "./BotLaneView";
import { BotLedgerView } from "./BotLedgerView";
import { BotPetIcon } from "./BotPetIcon";
import { BotWatchdogPanel } from "./BotWatchdogPanel";
import {
  countOpenCircuits,
  countWatchdogAttention,
  rankInboxItems,
  watchdogTone,
  withBotTarget,
  type WatchdogTone,
} from "./botSuperAgent.logic";

const TONE_DOT: Readonly<Record<WatchdogTone, string>> = {
  healthy: "bg-muted-foreground/50",
  muted: "bg-muted-foreground/30",
  attention: "bg-warning-foreground",
  danger: "bg-destructive",
};

function laneTone(
  lane: BotSupervisionLaneSummary,
  watchdogByThread: ReadonlyMap<string, BotWatchdogTargetSnapshot>,
): WatchdogTone {
  const target =
    watchdogByThread.get(String(lane.targetThreadId)) ??
    watchdogByThread.get(String(lane.laneThreadId));
  if (target !== undefined) return watchdogTone(target.healthStatus);
  if (lane.laneStatus === "failed") return "danger";
  return "healthy";
}

export function BotPage() {
  const gt = useGT();
  const navigate = useNavigate();
  const routeEnvironmentId = useSearch({
    from: "/_chat/bot",
    select: (search) => search.env ?? null,
  });
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const { environments } = useEnvironments();
  const serverConfigs = useServerConfigs();

  const botTargets = listBotTargets({ connectedEnvironmentIds, serverConfigs });
  const resolvedTarget = resolveBotTarget({
    connectedEnvironmentIds,
    serverConfigs,
    preferredEnvironmentId: routeEnvironmentId ?? primaryEnvironmentId,
  });

  if (resolvedTarget === null) {
    return (
      <SidebarInset className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh">
        {isElectron ? <WorkspacePageHeader electron /> : null}
        <Empty className="flex-1">
          <EmptyHeader className="max-w-md">
            <div className="mb-2 flex justify-center text-muted-foreground">
              <BotPetIcon icon={DEFAULT_BOT_ICON} iconClassName="size-8" />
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

  const targetEnvironmentLabel =
    environments.find((env) => env.environmentId === resolvedTarget.environmentId)?.label ??
    resolvedTarget.environmentId;
  const environmentSelector =
    botTargets.length > 1 ? (
      <Menu>
        <MenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="shrink-0 [-webkit-app-region:no-drag]"
            />
          }
        >
          <MonitorIcon />
          <span className="max-w-32 truncate">{targetEnvironmentLabel}</span>
          <ChevronDownIcon className="text-muted-foreground" />
        </MenuTrigger>
        <MenuPopup align="start">
          <MenuRadioGroup value={resolvedTarget.environmentId}>
            {botTargets.map((candidate) => {
              const label =
                environments.find((env) => env.environmentId === candidate.environmentId)?.label ??
                candidate.environmentId;
              return (
                <MenuRadioItem
                  key={candidate.environmentId}
                  value={candidate.environmentId}
                  closeOnClick
                  onClick={() =>
                    void navigate({
                      to: "/bot",
                      search: { env: candidate.environmentId },
                      replace: true,
                    })
                  }
                >
                  {label}
                </MenuRadioItem>
              );
            })}
          </MenuRadioGroup>
        </MenuPopup>
      </Menu>
    ) : null;

  return (
    <BotEnvironmentSession
      key={resolvedTarget.environmentId}
      environmentId={resolvedTarget.environmentId}
      configuredThreadId={resolvedTarget.settings.botThreadId}
      botName={effectiveBotName(resolvedTarget.settings.botName)}
      botIcon={resolvedTarget.settings.botIcon}
      environmentSelector={environmentSelector}
    />
  );
}

function BotEnvironmentSession({
  environmentId,
  configuredThreadId,
  botName,
  botIcon,
  environmentSelector,
}: {
  readonly environmentId: EnvironmentId;
  readonly configuredThreadId: ThreadId | null;
  readonly botName: string;
  readonly botIcon: Parameters<typeof BotPetIcon>[0]["icon"];
  readonly environmentSelector: React.ReactNode;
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
  const watchdogQuery = useEnvironmentQuery(
    serverEnvironment.botWatchdogSnapshot({ environmentId, input: {} }),
  );
  const overview = overviewQuery.data;
  const watchdog = watchdogQuery.data;
  const watchdogTargets = watchdog?.targets ?? [];
  const botTarget = watchdog?.botTarget ?? null;
  const watchdogByThread = new Map(
    watchdogTargets.map((target) => [String(target.threadId), target]),
  );
  const lanes = overview?.lanes ?? [];
  const attentionCount = countWatchdogAttention(withBotTarget(botTarget, watchdogTargets));
  const openCircuits = countOpenCircuits(withBotTarget(botTarget, watchdogTargets));
  const inboxCount = overview === null ? 0 : rankInboxItems(overview.inboxItems).length;
  // `lane` may arrive already scoped (`bot:lane:<id>`) from a deep link; normalize before matching.
  const normalizedLane = lane !== null ? (botLaneTargetThreadId(lane) ?? lane) : null;

  const go = (next: { view: BotSupervisionView; lane?: ThreadId | null }) => {
    void navigate({
      to: "/bot",
      search: {
        env: environmentId,
        view: next.view,
        ...(next.lane !== null && next.lane !== undefined ? { lane: next.lane } : {}),
      },
    });
  };

  const laneInList =
    normalizedLane !== null &&
    lanes.some((candidate) => String(candidate.targetThreadId) === String(normalizedLane));
  // Keep a requested lane while the overview is still loading; afterward drop a lane that no longer
  // exists (unsupervised or deleted) instead of rendering a lane that can only fail to start.
  const routeLaneTarget =
    overview === null
      ? normalizedLane
      : laneInList
        ? normalizedLane
        : (lanes[0]?.targetThreadId ?? null);

  if (view === "ledger") {
    return (
      <BotWorkspaceShell
        environmentId={environmentId}
        botName={botName}
        botIcon={botIcon}
        environmentSelector={environmentSelector}
        view={view}
        lane={normalizedLane}
        lanes={lanes}
        watchdogByThread={watchdogByThread}
        attentionCount={attentionCount}
        openCircuits={openCircuits}
        inboxCount={inboxCount}
        onGo={go}
      >
        <BotLedgerView
          environmentId={environmentId}
          search={search}
          updateSearch={updateLedgerSearch}
          onBack={() => go({ view: "router" })}
        />
      </BotWorkspaceShell>
    );
  }

  if (view === "watchdog") {
    return (
      <BotWorkspaceShell
        environmentId={environmentId}
        botName={botName}
        botIcon={botIcon}
        environmentSelector={environmentSelector}
        view={view}
        lane={normalizedLane}
        lanes={lanes}
        watchdogByThread={watchdogByThread}
        attentionCount={attentionCount}
        openCircuits={openCircuits}
        inboxCount={inboxCount}
        onGo={go}
      >
        <BotWatchdogPanel
          environmentId={environmentId}
          onBack={() => go({ view: "router" })}
          onMutated={() => {
            overviewQuery.refresh();
            watchdogQuery.refresh();
          }}
        />
      </BotWorkspaceShell>
    );
  }

  if (view === "lanes" && routeLaneTarget !== null) {
    return (
      <BotWorkspaceShell
        environmentId={environmentId}
        botName={botName}
        botIcon={botIcon}
        environmentSelector={environmentSelector}
        view={view}
        lane={routeLaneTarget}
        lanes={lanes}
        watchdogByThread={watchdogByThread}
        attentionCount={attentionCount}
        openCircuits={openCircuits}
        inboxCount={inboxCount}
        onGo={go}
      >
        <BotLaneView
          key={`${environmentId}:${routeLaneTarget}`}
          environmentId={environmentId}
          targetThreadId={routeLaneTarget}
          laneExists={
            lanes.find((candidate) => candidate.targetThreadId === routeLaneTarget)?.laneExists ===
            true
          }
          onBack={() => go({ view: "router" })}
          onOverviewChanged={() => overviewQuery.refresh()}
        />
      </BotWorkspaceShell>
    );
  }

  if (view === "lanes") {
    return (
      <BotWorkspaceShell
        environmentId={environmentId}
        botName={botName}
        botIcon={botIcon}
        environmentSelector={environmentSelector}
        view={view}
        lane={normalizedLane}
        lanes={lanes}
        watchdogByThread={watchdogByThread}
        attentionCount={attentionCount}
        openCircuits={openCircuits}
        inboxCount={inboxCount}
        onGo={go}
      >
        <BotLanesEmpty onGoRouter={() => go({ view: "router" })} />
      </BotWorkspaceShell>
    );
  }

  return (
    <BotWorkspaceShell
      environmentId={environmentId}
      botName={botName}
      botIcon={botIcon}
      environmentSelector={environmentSelector}
      view="router"
      lane={null}
      lanes={lanes}
      watchdogByThread={watchdogByThread}
      attentionCount={attentionCount}
      openCircuits={openCircuits}
      inboxCount={inboxCount}
      onGo={go}
    >
      <BotRouterView
        environmentId={environmentId}
        configuredThreadId={configuredThreadId}
        botName={botName}
        overview={overview}
        onRefreshOverview={() => {
          overviewQuery.refresh();
          watchdogQuery.refresh();
        }}
        onOpenLane={(laneThreadId) => {
          const matched = lanes.find(
            (candidate) => String(candidate.laneThreadId) === String(laneThreadId),
          );
          go({
            view: "lanes",
            lane: matched?.targetThreadId ?? botLaneTargetThreadId(laneThreadId) ?? laneThreadId,
          });
        }}
        onOpenWatchdog={() => go({ view: "watchdog" })}
        onOpenLedger={() => go({ view: "ledger" })}
      />
    </BotWorkspaceShell>
  );
}

function BotWorkspaceShell(props: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly botIcon: Parameters<typeof BotPetIcon>[0]["icon"];
  readonly environmentSelector: React.ReactNode;
  readonly view: BotSupervisionView;
  readonly lane: ThreadId | null;
  readonly lanes: ReadonlyArray<BotSupervisionLaneSummary>;
  readonly watchdogByThread: ReadonlyMap<string, BotWatchdogTargetSnapshot>;
  readonly attentionCount: number;
  readonly openCircuits: number;
  readonly inboxCount: number;
  readonly onGo: (next: { view: BotSupervisionView; lane?: ThreadId | null }) => void;
  readonly children: React.ReactNode;
}) {
  const gt = useGT();
  const { view, lane, lanes, attentionCount, openCircuits, inboxCount } = props;

  const laneButton = (candidate: BotSupervisionLaneSummary) => {
    const selected =
      view === "lanes" && lane !== null && String(lane) === String(candidate.targetThreadId);
    const tone = laneTone(candidate, props.watchdogByThread);
    return (
      <button
        key={String(candidate.targetThreadId)}
        type="button"
        onClick={() => props.onGo({ view: "lanes", lane: candidate.targetThreadId })}
        aria-current={selected ? "page" : undefined}
        className={cn(
          "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs transition-colors",
          selected
            ? "bg-black/[0.06] text-foreground dark:bg-white/[0.08]"
            : "text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.055]",
        )}
      >
        <span aria-hidden className={cn("size-1.5 shrink-0 rounded-full", TONE_DOT[tone])} />
        <span data-privacy="title" className="min-w-0 flex-1 truncate">
          {candidate.targetTitle}
        </span>
        <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
          {candidate.bypassedEventCount}
        </span>
      </button>
    );
  };

  const rail = (
    <div className="hidden w-60 shrink-0 flex-col border-r border-border/60 md:flex lg:w-64">
      <div
        className={cn(
          "flex h-[var(--workspace-topbar-height)] items-center gap-2 px-3",
          !isElectron && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
        )}
      >
        <BotPetIcon icon={props.botIcon} iconClassName="size-4" />
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">{props.botName}</span>
      </div>
      {props.environmentSelector !== null ? (
        <div className="px-2 pb-1">{props.environmentSelector}</div>
      ) : null}
      <nav className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 py-2">
        <button
          type="button"
          onClick={() => props.onGo({ view: "router" })}
          aria-current={view === "router" ? "page" : undefined}
          className={cn(
            "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs transition-colors",
            view === "router"
              ? "bg-black/[0.06] text-foreground dark:bg-white/[0.08]"
              : "text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.055]",
          )}
        >
          <span
            aria-hidden
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              inboxCount > 0 ? TONE_DOT.attention : TONE_DOT.healthy,
            )}
          />
          <span className="min-w-0 flex-1 truncate font-medium">{gt`Router`}</span>
          {inboxCount > 0 ? (
            <span className="shrink-0 text-2xs tabular-nums text-warning-foreground">
              {inboxCount}
            </span>
          ) : null}
        </button>

        <div className="mt-3 px-2 pb-1 text-2xs font-medium text-muted-foreground">
          {gt`Supervision lanes`}
        </div>
        {lanes.length === 0 ? (
          <p className="px-2 py-1 text-2xs text-muted-foreground">{gt`No active lanes.`}</p>
        ) : (
          lanes.map(laneButton)
        )}

        <div className="mt-auto flex flex-col gap-0.5 pt-3">
          <button
            type="button"
            onClick={() => props.onGo({ view: "ledger" })}
            aria-current={view === "ledger" ? "page" : undefined}
            className={cn(
              "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs transition-colors",
              view === "ledger"
                ? "bg-black/[0.06] text-foreground dark:bg-white/[0.08]"
                : "text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.055]",
            )}
          >
            <ClipboardListIcon aria-hidden strokeWidth={1.5} className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate font-medium">{gt`Delivery ledger`}</span>
          </button>
          <button
            type="button"
            onClick={() => props.onGo({ view: "watchdog" })}
            aria-current={view === "watchdog" ? "page" : undefined}
            className={cn(
              "flex h-8 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs transition-colors",
              view === "watchdog"
                ? "bg-black/[0.06] text-foreground dark:bg-white/[0.08]"
                : "text-muted-foreground hover:bg-black/[0.04] hover:text-foreground dark:hover:bg-white/[0.055]",
            )}
          >
            <ShieldAlertIcon aria-hidden strokeWidth={1.5} className="size-3.5 shrink-0" />
            <span className="min-w-0 flex-1 truncate font-medium">{gt`Watchdog`}</span>
            {openCircuits > 0 ? (
              <span className="shrink-0 rounded-sm bg-destructive/10 px-1 text-2xs font-medium tabular-nums text-destructive-foreground">
                {openCircuits}
              </span>
            ) : attentionCount > 0 ? (
              <span className="shrink-0 text-2xs tabular-nums text-warning-foreground">
                {attentionCount}
              </span>
            ) : null}
          </button>
        </div>
      </nav>
    </div>
  );

  const narrowRail = (
    <div
      className={cn(
        "flex min-h-[var(--workspace-topbar-height)] min-w-0 shrink-0 items-center border-b border-border/60 px-2 py-1.5 md:hidden",
        !isElectron && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
      )}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto">
        <Button
          size="xs"
          variant={view === "router" ? "secondary" : "ghost"}
          onClick={() => props.onGo({ view: "router" })}
        >
          {gt`Router`}
        </Button>
        {lanes.map((candidate) => (
          <Button
            key={String(candidate.targetThreadId)}
            size="xs"
            variant={
              view === "lanes" && lane !== null && String(lane) === String(candidate.targetThreadId)
                ? "secondary"
                : "ghost"
            }
            onClick={() => props.onGo({ view: "lanes", lane: candidate.targetThreadId })}
          >
            <span data-privacy="title" className="max-w-40 truncate">
              {candidate.targetTitle}
            </span>
          </Button>
        ))}
        <Button
          size="xs"
          variant={view === "watchdog" ? "secondary" : "ghost"}
          onClick={() => props.onGo({ view: "watchdog" })}
        >
          <ShieldAlertIcon aria-hidden strokeWidth={1.5} />
          {gt`Watchdog`}
        </Button>
        <Button
          size="xs"
          variant={view === "ledger" ? "secondary" : "ghost"}
          onClick={() => props.onGo({ view: "ledger" })}
        >
          <ClipboardListIcon aria-hidden strokeWidth={1.5} />
          {gt`Ledger`}
        </Button>
        {props.environmentSelector}
      </div>
    </div>
  );

  return (
    <SidebarInset className="h-svh min-h-0 overflow-hidden overscroll-y-none md:h-dvh">
      {isElectron ? <WorkspacePageHeader electron /> : null}
      <div className="flex min-h-0 min-w-0 flex-1">
        {rail}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {narrowRail}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
            {props.children}
          </div>
        </div>
      </div>
    </SidebarInset>
  );
}

function BotLanesEmpty({ onGoRouter }: { readonly onGoRouter: () => void }) {
  const gt = useGT();
  return (
    <div className="flex h-full items-center justify-center px-6">
      <Empty className="max-w-md">
        <EmptyHeader>
          <EmptyTitle>{gt`No supervision lanes`}</EmptyTitle>
          <EmptyDescription>
            {gt`Lanes appear here once Bot supervises an active thread.`}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button size="sm" variant="ghost" onClick={onGoRouter}>
            {gt`Back to Router`}
          </Button>
        </EmptyContent>
      </Empty>
    </div>
  );
}

function BotRouterView({
  environmentId,
  configuredThreadId,
  botName,
  overview,
  onRefreshOverview,
  onOpenLane,
  onOpenWatchdog,
  onOpenLedger,
}: {
  readonly environmentId: EnvironmentId;
  readonly configuredThreadId: ThreadId | null;
  readonly botName: string;
  readonly overview: BotRouterOverviewSnapshot | null;
  readonly onRefreshOverview: () => void;
  readonly onOpenLane: (laneThreadId: ThreadId) => void;
  readonly onOpenWatchdog: () => void;
  readonly onOpenLedger: () => void;
}) {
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
    // Never clobber something the reader was already composing: append the hand-off instead.
    store.setPrompt(target, mergeBotHandoffPrompt(store.getComposerDraft(target)?.prompt, pending));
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
          message: thrownErrorMessage(error, m) ?? gt`Could not open Bot.`,
        });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [attemptKey, canEnsureBot, configuredThreadId, ensureBot, environmentId, gt, needsEnsure]);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <BotInboxStrip
        environmentId={environmentId}
        overview={overview}
        onRefresh={onRefreshOverview}
        onOpenLane={onOpenLane}
        onOpenWatchdog={onOpenWatchdog}
        onOpenLedger={onOpenLedger}
      />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {readyThreadId !== null && poppedOut && activeThreadRef !== null ? (
          <PoppedOutThreadState threadRef={activeThreadRef} />
        ) : readyThreadId !== null ? (
          <ChatView
            key={`bot:${environmentId}:${readyThreadId}`}
            environmentId={environmentId}
            threadId={readyThreadId}
            routeKind="server"
            botPage
          />
        ) : (
          <Empty className="h-full">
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
                    {gt`This connection does not have permission to start Bot on this environment.`}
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
        )}
      </div>
    </div>
  );
}
