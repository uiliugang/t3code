import {
  partitionBotRouterInboxItems,
  rankBotRouterInboxItems,
  reconcileBotRouterOverviewWithShells,
} from "@t3tools/client-runtime/bot-inbox";
import { effectiveBotName, type EnvironmentId } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";

import { useHiddenNavigationEntries } from "../../hooks/useHiddenNavigationEntries";
import { listBotTargets, resolveBotTarget, summarizeBotStatus } from "../../lib/bot";
import { cn } from "../../lib/utils";
import { useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useSidebarPreferences } from "../sidebar/sidebarPreferences";
import { useSidebarMobile } from "../ui/sidebar";
import { BotPetIcon } from "./BotPetIcon";
import { deriveBotPetVisualState } from "./botPetState";

export function SidebarBotTopEntry({
  isDragging = false,
  preferredEnvironmentId,
  visibleEnvironmentIds,
}: {
  readonly isDragging?: boolean | undefined;
  readonly preferredEnvironmentId?: EnvironmentId | null | undefined;
  readonly visibleEnvironmentIds?: readonly EnvironmentId[] | null | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const { pathname, searchStr } = useLocation({
    select: (location) => ({ pathname: location.pathname, searchStr: location.searchStr }),
  });
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const [hiddenEntries] = useHiddenNavigationEntries();
  const [preferences] = useSidebarPreferences();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const serverConfigs = useServerConfigs();
  const visibleThreads = useQuietThreadShells();

  const visibleConnectedEnvironmentIds =
    visibleEnvironmentIds != null
      ? connectedEnvironmentIds.filter((id) => visibleEnvironmentIds.includes(id))
      : connectedEnvironmentIds;
  const effectivePreferredEnvironmentId =
    preferredEnvironmentId ?? preferences.environmentId ?? primaryEnvironmentId;
  const botTarget =
    resolveBotTarget({
      connectedEnvironmentIds: visibleConnectedEnvironmentIds,
      serverConfigs,
      preferredEnvironmentId: effectivePreferredEnvironmentId,
    }) ??
    (visibleEnvironmentIds != null
      ? resolveBotTarget({
          connectedEnvironmentIds,
          serverConfigs,
          preferredEnvironmentId: effectivePreferredEnvironmentId,
        })
      : null);

  const visible = botTarget !== null && !hiddenEntries.includes("bot");

  const overviewQuery = useEnvironmentQuery(
    visible
      ? serverEnvironment.botRouterOverview({ environmentId: botTarget.environmentId, input: {} })
      : null,
  );

  if (!visible) return null;

  const reconciledOverview = reconcileBotRouterOverviewWithShells(
    overviewQuery.data,
    botTarget.environmentId,
    visibleThreads,
  );
  const status = summarizeBotStatus({
    environmentId: botTarget.environmentId,
    settings: botTarget.settings,
    threads: visibleThreads,
  });
  const rankedItems = Array.isArray(reconciledOverview?.inboxItems)
    ? rankBotRouterInboxItems(reconciledOverview.inboxItems)
    : [];
  const { needsYou } = partitionBotRouterInboxItems(rankedItems);
  const overviewLoaded = reconciledOverview !== null;
  const pendingCount = overviewLoaded
    ? needsYou.length
    : status.pendingSupervisedCount + (status.botNeedsInput ? 1 : 0);
  const hasStuck = needsYou.some(
    (item) => item.kind === "watchdog_circuit_open" || item.kind === "watchdog_confirmation",
  );
  const workingCount = status.workingSupervisedCount;
  const visualState = deriveBotPetVisualState({
    online: connectedEnvironmentIds.includes(botTarget.environmentId),
    stuck: hasStuck,
    pendingCount,
    working: status.botWorking || workingCount > 0,
  });

  const otherEnvHasPending = listBotTargets({ connectedEnvironmentIds, serverConfigs }).some(
    (candidate) => {
      if (candidate.environmentId === botTarget.environmentId) return false;
      const otherStatus = summarizeBotStatus({
        environmentId: candidate.environmentId,
        settings: candidate.settings,
        threads: visibleThreads,
      });
      return otherStatus.botNeedsInput || otherStatus.pendingSupervisedCount > 0;
    },
  );

  const botName = effectiveBotName(botTarget.settings.botName);
  const isOnBotRoute =
    pathname === "/bot" && new URLSearchParams(searchStr).get("view") !== "ledger";
  const topPendingItem = !isOnBotRoute && !isDragging ? (needsYou[0] ?? null) : null;

  const closeMobileSidebar = () => {
    if (isMobile) setOpenMobile(false);
  };

  const handleOpenBot = () => {
    closeMobileSidebar();
    void navigate({
      to: "/bot",
      search: { env: botTarget.environmentId },
    });
  };

  const handleOpenTopPending = () => {
    if (topPendingItem === null) return;
    closeMobileSidebar();
    void navigate({
      to: "/bot",
      search: {
        env: botTarget.environmentId,
        view: "review",
        item: topPendingItem.id,
      },
    });
  };

  const subStatus =
    pendingCount > 0
      ? gt`${plural(
          { count: pendingCount },
          {
            one: part`${{ count: pendingCount }} pending`,
            other: part`${{ count: pendingCount }} pending`,
          },
        )}`
      : workingCount > 0
        ? gt`Watching ${plural(
            { count: workingCount },
            {
              one: part`${{ count: workingCount }} task`,
              other: part`${{ count: workingCount }} tasks`,
            },
          )}`
        : otherEnvHasPending
          ? gt`Other environment pending`
          : gt`Standing by`;

  return (
    <div
      data-sidebar-bot-top-entry
      className="mb-1.5 flex flex-col gap-0.5 border-b border-sidebar-border/60 pb-2"
    >
      <button
        type="button"
        onClick={handleOpenBot}
        aria-current={isOnBotRoute ? "page" : undefined}
        className={cn(
          "flex w-full min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
          isOnBotRoute
            ? "bg-sidebar-row-active text-sidebar-foreground"
            : "text-sidebar-foreground hover:bg-sidebar-row-hover",
        )}
      >
        <BotPetIcon
          icon={botTarget.settings.botIcon}
          visualState={visualState}
          usePreferredAppearance
          iconClassName="size-5"
        />
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-xs font-semibold leading-tight text-sidebar-foreground">
            {botName}
          </span>{" "}
          <span
            className={cn(
              "truncate text-2xs leading-tight",
              hasStuck
                ? "text-destructive-foreground"
                : pendingCount > 0
                  ? "text-warning-foreground"
                  : "text-sidebar-muted-foreground",
            )}
          >
            {subStatus}
          </span>
        </span>
        {pendingCount > 0 ? (
          <>
            {" "}
            <span
              className={cn(
                "flex h-4.5 min-w-4.5 shrink-0 items-center justify-center rounded-full px-1.5 text-2xs leading-none font-semibold tabular-nums",
                hasStuck
                  ? "bg-destructive text-destructive-foreground"
                  : "bg-warning text-background",
              )}
            >
              {pendingCount > 99 ? "99+" : pendingCount}
            </span>
          </>
        ) : otherEnvHasPending ? (
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-warning" />
        ) : null}
      </button>

      {topPendingItem !== null ? (
        <button
          type="button"
          data-sidebar-bot-penetration-row
          onClick={handleOpenTopPending}
          className="flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs text-sidebar-foreground/90 outline-none transition-colors hover:bg-sidebar-row-hover focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span
            aria-hidden
            className={cn(
              "ms-1 size-1.5 shrink-0 rounded-full",
              topPendingItem.kind === "watchdog_circuit_open" ||
                topPendingItem.kind === "watchdog_confirmation"
                ? "bg-destructive"
                : "bg-warning",
            )}
          />
          <span data-privacy="title" className="min-w-0 flex-1 truncate text-2xs font-medium">
            {topPendingItem.targetTitle}
          </span>
          <ChevronRightIcon
            aria-hidden
            strokeWidth={1.5}
            className="size-3.5 shrink-0 text-sidebar-muted-foreground"
          />
        </button>
      ) : null}
    </div>
  );
}
