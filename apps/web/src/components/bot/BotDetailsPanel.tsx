import { DEFAULT_BOT_ACTIVITY_WINDOW, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { SlidersHorizontalIcon } from "lucide-react";
import { useState, type ComponentProps, type ReactNode } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import type { TaskListPlan } from "../../session-logic";
import { useServerConfigs } from "../../state/entities";
import { ThreadDetailsBlocks } from "../chat/ThreadDetailsBlocks";
import { ThreadDetailsCard } from "../chat/ThreadDetailsCard";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsMachineLoad } from "../chat/ThreadDetailsMachineLoad";
import { ThreadDetailsTasks } from "../chat/ThreadDetailsTasks";
import { ThreadRelationshipsPanel } from "../chat/ThreadRelationshipsControl";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { Menu, MenuPopup } from "../ui/menu";
import { BotDetailsItemsMenuItems } from "./BotDetailsItemsMenu";
import { BotSupervisedThreadsPanel } from "./BotSupervisedThreadsPanel";
import { BotWatchdogSummary } from "./BotWatchdogSummary";
import {
  BOT_DETAILS_BLOCKS,
  BOT_DETAILS_ITEMS,
  moveBotDetailsBlock,
  resolveBotDetailsOrder,
  resolveBotDetailsVisibility,
  type BotDetailsItemId,
} from "./botDetailsItems";

interface BotDetailsPanelProps extends Pick<
  ComponentProps<typeof ThreadDetailsCard>,
  "anchor" | "handle"
> {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly taskList: TaskListPlan | null;
}

export function BotDetailsPanel(props: BotDetailsPanelProps) {
  const gt = useGT();
  const visible = useClientSettings(resolveBotDetailsVisibility);
  const order = useClientSettings(resolveBotDetailsOrder);
  const serverConfig = useServerConfigs().get(props.environmentId);
  const [menuPosition, setMenuPosition] = useState<{ x: number; y: number } | null>(null);

  return (
    <ThreadDetailsCard
      threadRef={{ environmentId: props.environmentId, threadId: props.threadId }}
      anchor={props.anchor}
      handle={props.handle}
      contentKey={`bot:${order.join()}:${BOT_DETAILS_ITEMS.filter((item) => visible[item.id])
        .map((item) => item.id)
        .join()}`}
      onContextMenu={(event) => {
        const target = event.target;
        const selection = window.getSelection();
        if (
          !(target instanceof Element) ||
          !event.currentTarget.contains(target) ||
          target.closest("input, textarea, [contenteditable], a[href]") ||
          (selection &&
            !selection.isCollapsed &&
            (event.currentTarget.contains(selection.anchorNode) ||
              event.currentTarget.contains(selection.focusNode)))
        ) {
          return;
        }
        event.preventDefault();
        setMenuPosition({ x: event.clientX, y: event.clientY });
      }}
    >
      {(density) => {
        const blocks: Record<BotDetailsItemId, ReactNode> = {
          lineage: visible.lineage ? (
            <ThreadRelationshipsPanel
              environmentId={props.environmentId}
              threadId={props.threadId}
              showLineage
              showSideChats={false}
              isBotThread
              botActivityWindow={
                serverConfig?.settings.botActivityWindow ?? DEFAULT_BOT_ACTIVITY_WINDOW
              }
            />
          ) : null,
          supervisedThreads: visible.supervisedThreads ? (
            <BotSupervisedThreadsPanel environmentId={props.environmentId} />
          ) : null,
          watchdog: visible.watchdog ? (
            <BotWatchdogSummary environmentId={props.environmentId} />
          ) : null,
          tasks:
            visible.tasks && props.taskList ? (
              <ThreadDetailsTasks plan={props.taskList} compact={density !== "full"} />
            ) : null,
          machineLoad: visible.machineLoad ? (
            <ThreadDetailsMachineLoad environmentId={props.environmentId} />
          ) : null,
        };
        return (
          <>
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
              <div className="p-2 group-has-[[data-thread-details-block]:not(:empty)]/details-items:hidden">
                <ThreadDetailsControl
                  size="xs"
                  variant="ghost"
                  part="row"
                  panel
                  onClick={(event) => {
                    const rect = event.currentTarget.getBoundingClientRect();
                    setMenuPosition({ x: rect.left, y: rect.bottom });
                  }}
                >
                  <SlidersHorizontalIcon className={THREAD_DETAILS_PANEL_ICON_CLASS} aria-hidden />
                  <span className={cn("ml-0.5", THREAD_DETAILS_PANEL_LABEL_CLASS)}>
                    {gt`Choose what to show`}
                  </span>
                </ThreadDetailsControl>
              </div>
            </div>

            <Menu
              open={menuPosition !== null}
              onOpenChange={(open) => !open && setMenuPosition(null)}
            >
              <MenuPopup
                anchor={
                  menuPosition
                    ? {
                        getBoundingClientRect: () =>
                          new DOMRect(menuPosition.x, menuPosition.y, 0, 0),
                      }
                    : undefined
                }
                align="start"
                side="bottom"
              >
                <BotDetailsItemsMenuItems />
              </MenuPopup>
            </Menu>
          </>
        );
      }}
    </ThreadDetailsCard>
  );
}
