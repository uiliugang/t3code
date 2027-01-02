import type { ContextWindowSnapshot } from "@t3tools/client-runtime/state/context-window";
import { reconcileBotRouterOverviewWithShells } from "@t3tools/client-runtime/bot-inbox";
import { DEFAULT_BOT_ACTIVITY_WINDOW, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { SlidersHorizontalIcon } from "lucide-react";
import { useState, type ComponentProps, type MouseEventHandler, type ReactNode } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { localizedBotName } from "../../lib/bot";
import { cn } from "../../lib/utils";
import type { TaskListPlan } from "../../session-logic";
import { useQuietThreadShells, useServerConfigs } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ThreadAutomationsPanel } from "../chat/ThreadAutomationsPanel";
import { ThreadDetailsBlocks } from "../chat/ThreadDetailsBlocks";
import { ThreadDetailsCard } from "../chat/ThreadDetailsCard";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsMachineLoad } from "../chat/ThreadDetailsMachineLoad";
import { ThreadDetailsTasks } from "../chat/ThreadDetailsTasks";
import { ThreadDetailsContext } from "../chat/ThreadDetailsUsage";
import { ThreadRelationshipsPanel } from "../chat/ThreadRelationshipsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { Menu, MenuPopup } from "../ui/menu";
import { BotDetailsItemsMenuItems } from "./BotDetailsItemsMenu";
import { BotBackgroundWorkCard, type BotPanelBackgroundWork } from "./BotSupervisedThreadsPanel";
import {
  BotSupervisedThreadsBlock,
  BotTodosDeliveriesBlock,
  BotWatchingProvider,
  type BotWatchingRuntime,
} from "./BotWatchingPanel";
import {
  BOT_DETAILS_BLOCKS,
  BOT_DETAILS_ITEMS,
  moveBotDetailsBlock,
  resolveBotDetailsOrder,
  resolveBotDetailsVisibility,
  type BotDetailsItemId,
} from "./botDetailsItems";
import { useBotInboxActions } from "./useBotInboxActions";

export interface BotDetailsPanelBodyProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly density: "full" | "compact" | "essential";
  readonly taskList?: TaskListPlan | null | undefined;
  readonly backgroundWork?: BotPanelBackgroundWork | null | undefined;
  readonly contextWindow?: ContextWindowSnapshot | null | undefined;
  readonly runtime?: BotWatchingRuntime | null | undefined;
  readonly onOpenWatchdog?: (() => void) | undefined;
  readonly onHandoffStarted?: (() => void) | undefined;
  readonly onOpenCustomizeMenu: (position: { x: number; y: number }) => void;
}

export function shouldOpenBotDetailsContextMenu(event: React.MouseEvent<HTMLDivElement>): boolean {
  const target = event.target;
  const selection = event.currentTarget.ownerDocument.getSelection();
  if (
    !(target instanceof Element) ||
    !event.currentTarget.contains(target) ||
    target.closest("input, textarea, [contenteditable], a[href]") ||
    (selection &&
      !selection.isCollapsed &&
      (event.currentTarget.contains(selection.anchorNode) ||
        event.currentTarget.contains(selection.focusNode)))
  ) {
    return false;
  }
  return true;
}

/** Mounted only when a Bot thread opens outside `/bot`, so `/bot` never duplicates its overview query. */
function StandaloneBotWatchingProvider({
  environmentId,
  threadId,
  onOpenWatchdog,
  onHandoffStarted,
  loadWatchdog,
  loadWorkItems,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly onOpenWatchdog: () => void;
  readonly onHandoffStarted?: (() => void) | undefined;
  readonly loadWatchdog: boolean;
  readonly loadWorkItems: boolean;
  readonly children: ReactNode;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const serverConfig = useServerConfigs().get(environmentId);
  const overviewQuery = useEnvironmentQuery(
    loadWatchdog || loadWorkItems
      ? serverEnvironment.botRouterOverview({ environmentId, input: {} })
      : null,
  );
  const threadShells = useQuietThreadShells();
  const reconciledOverview = reconcileBotRouterOverviewWithShells(
    overviewQuery.data,
    environmentId,
    threadShells,
  );
  const inbox = useBotInboxActions({
    environmentId,
    overview: reconciledOverview,
    onRefresh: () => overviewQuery.refresh(),
  });
  const lanes = Array.isArray(reconciledOverview?.lanes) ? reconciledOverview.lanes : [];
  const botName = localizedBotName(serverConfig?.settings.botName, m);

  return (
    <BotWatchingProvider
      environmentId={environmentId}
      threadId={threadId}
      botName={botName}
      inbox={inbox}
      lanes={lanes}
      onRetryOverview={() => overviewQuery.refresh()}
      onOpenLane={(laneThreadId) =>
        void navigate({
          to: "/bot",
          search: { env: environmentId, view: "lanes", lane: laneThreadId },
        })
      }
      onOpenWatchdog={onOpenWatchdog}
      onHandoffStarted={onHandoffStarted}
      loadWatchdog={loadWatchdog}
      loadWorkItems={loadWorkItems}
    >
      {children}
    </BotWatchingProvider>
  );
}

export function BotDetailsPanelBody({
  environmentId,
  threadId,
  density,
  taskList = null,
  backgroundWork = null,
  contextWindow = null,
  runtime = null,
  onOpenWatchdog,
  onHandoffStarted,
  onOpenCustomizeMenu,
}: BotDetailsPanelBodyProps) {
  const gt = useGT();
  const navigate = useNavigate();
  const visible = useClientSettings(resolveBotDetailsVisibility);
  const order = useClientSettings(resolveBotDetailsOrder);
  const serverConfig = useServerConfigs().get(environmentId);

  const openWatchdog =
    onOpenWatchdog ??
    (() => {
      void navigate({ to: "/bot", search: { env: environmentId, view: "watchdog" } });
    });

  const blocks: Record<BotDetailsItemId, ReactNode> = {
    supervisedThreads: visible.supervisedThreads ? <BotSupervisedThreadsBlock /> : null,
    inbox: visible.inbox ? <BotTodosDeliveriesBlock /> : null,
    lineage:
      visible.lineage && (backgroundWork !== null || threadId !== null) ? (
        <>
          {backgroundWork !== null ? (
            <div className="px-0.5 pt-2">
              <BotBackgroundWorkCard environmentId={environmentId} work={backgroundWork} />
            </div>
          ) : null}
          {threadId !== null ? (
            <ThreadRelationshipsPanel
              environmentId={environmentId}
              threadId={threadId}
              showLineage
              showSideChats
              isBotThread
              botActivityWindow={
                serverConfig?.settings.botActivityWindow ?? DEFAULT_BOT_ACTIVITY_WINDOW
              }
            />
          ) : null}
        </>
      ) : null,
    automations:
      visible.automations && threadId !== null && density === "full" ? (
        <ThreadAutomationsPanel environmentId={environmentId} threadId={threadId} />
      ) : null,
    tasks:
      visible.tasks && taskList !== null ? (
        <ThreadDetailsTasks plan={taskList} compact={density !== "full"} />
      ) : null,
    machineLoad: visible.machineLoad ? (
      <>
        {contextWindow !== null ? <ThreadDetailsContext usage={contextWindow} /> : null}
        <ThreadDetailsMachineLoad environmentId={environmentId} />
      </>
    ) : null,
  };

  const content = (
    <div className="group/details-items">
      <ThreadDetailsBlocks
        order={order}
        blocks={blocks}
        density={density}
        definitions={BOT_DETAILS_BLOCKS}
        onMoveBlock={(activeId, overId) =>
          updateClientSettings({
            botDetailsOrder: moveBotDetailsBlock(order, activeId, overId),
          })
        }
      />

      {/* Shown only when no section above has content, so an emptied card can be refilled. */}
      <div className="p-2 group-has-[[data-thread-details-block]>*]/details-items:hidden">
        <ThreadDetailsControl
          size="xs"
          variant="ghost"
          part="row"
          panel
          onClick={(event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            onOpenCustomizeMenu({ x: rect.left, y: rect.bottom });
          }}
        >
          <SlidersHorizontalIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
          <span className={cn("ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
            {gt`Choose what to show`}
          </span>
        </ThreadDetailsControl>
      </div>
    </div>
  );

  if (runtime !== null) {
    return (
      <BotWatchingProvider
        environmentId={environmentId}
        threadId={threadId}
        {...runtime}
        onOpenWatchdog={openWatchdog}
        onHandoffStarted={onHandoffStarted}
        loadWatchdog={visible.supervisedThreads}
        loadWorkItems={visible.supervisedThreads || visible.inbox}
      >
        {content}
      </BotWatchingProvider>
    );
  }

  return (
    <StandaloneBotWatchingProvider
      environmentId={environmentId}
      threadId={threadId}
      onOpenWatchdog={openWatchdog}
      onHandoffStarted={onHandoffStarted}
      loadWatchdog={visible.supervisedThreads}
      loadWorkItems={visible.supervisedThreads || visible.inbox}
    >
      {content}
    </StandaloneBotWatchingProvider>
  );
}

export function BotDetailsContextMenu({
  menuPosition,
  onClose,
}: {
  readonly menuPosition: { x: number; y: number } | null;
  readonly onClose: () => void;
}) {
  return (
    <Menu open={menuPosition !== null} onOpenChange={(open) => !open && onClose()}>
      <MenuPopup
        anchor={
          menuPosition
            ? {
                getBoundingClientRect: () => new DOMRect(menuPosition.x, menuPosition.y, 0, 0),
              }
            : undefined
        }
        align="start"
        side="bottom"
      >
        <BotDetailsItemsMenuItems />
      </MenuPopup>
    </Menu>
  );
}

interface BotDetailsPanelProps extends Pick<
  ComponentProps<typeof ThreadDetailsCard>,
  "anchor" | "handle"
> {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly taskList: TaskListPlan | null;
  readonly backgroundWork?: BotPanelBackgroundWork | null | undefined;
  readonly contextWindow?: ContextWindowSnapshot | null | undefined;
  readonly runtime?: BotWatchingRuntime | null | undefined;
  readonly onOpenWatchdog?: (() => void) | undefined;
  readonly onHandoffStarted?: (() => void) | undefined;
}

export function BotDetailsPanel(props: BotDetailsPanelProps) {
  const visible = useClientSettings(resolveBotDetailsVisibility);
  const order = useClientSettings(resolveBotDetailsOrder);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);

  const handleContextMenu: MouseEventHandler<HTMLDivElement> = (event) => {
    if (!shouldOpenBotDetailsContextMenu(event)) return;
    event.preventDefault();
    setMenuPosition({ x: event.clientX, y: event.clientY });
  };

  return (
    <ThreadDetailsCard
      threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
      anchor={props.anchor}
      handle={props.handle}
      contentKey={`bot:${order.join()}:${BOT_DETAILS_ITEMS.filter((item) => visible[item.id])
        .map((item) => item.id)
        .join()}`}
      onContextMenu={handleContextMenu}
    >
      {(density) => (
        <>
          <BotDetailsPanelBody
            environmentId={props.environmentId}
            threadId={props.threadId}
            density={density}
            taskList={props.taskList}
            backgroundWork={props.backgroundWork}
            contextWindow={props.contextWindow}
            runtime={props.runtime}
            onOpenWatchdog={props.onOpenWatchdog}
            onHandoffStarted={props.onHandoffStarted}
            onOpenCustomizeMenu={setMenuPosition}
          />
          <BotDetailsContextMenu
            menuPosition={menuPosition}
            onClose={() => setMenuPosition(null)}
          />
        </>
      )}
    </ThreadDetailsCard>
  );
}
