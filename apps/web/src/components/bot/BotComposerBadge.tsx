import { effectiveBotName, type EnvironmentId } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { memo, useEffect, useRef } from "react";

import { resolveBotIndicatorState, resolveBotTarget, summarizeBotStatus } from "../../lib/bot";
import { useServerConfigs, useVisibleThreadShells } from "../../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../../state/environments";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { cn } from "../../lib/utils";
import { ComposerBanner } from "../chat/ComposerBanner";
import { BotPetIcon } from "./BotPetIcon";
import {
  botSupervisionDragSourceProps,
  startBotSupervisionPointerDrag,
} from "./botSupervisionDrag";

export const BotComposerBadge = memo(function BotComposerBadge(props: {
  /** Whether the stash badge already claims the left side of the shoulder row. */
  readonly hasLeadingShoulder: boolean;
  /** The active thread's environment; scopes the badge to that environment's Bot. */
  readonly environmentId?: EnvironmentId | null;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const pathname = useLocation({ select: (location) => location.pathname });
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const serverConfigs = useServerConfigs();
  const visibleThreads = useVisibleThreadShells();
  const dragSensorRef = useRef<ReturnType<typeof startBotSupervisionPointerDrag> | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a Bot drag sensor survives a route change; cancel it so its Ghost cannot target the page that is gone
  useEffect(
    () => () => {
      dragSensorRef.current?.cancel();
      dragSensorRef.current = null;
    },
    [pathname],
  );

  const target = resolveBotTarget({
    connectedEnvironmentIds,
    serverConfigs,
    preferredEnvironmentId: props.environmentId ?? primaryEnvironmentId,
    strictPreferred: props.environmentId != null,
  });
  if (target === null || target.settings.botEntryPlacement !== "composer_top") return null;

  const status = summarizeBotStatus({
    environmentId: target.environmentId,
    settings: target.settings,
    threads: visibleThreads,
  });
  const indicator = resolveBotIndicatorState(status);
  const name = effectiveBotName(target.settings.botName);
  const isOnBotPage = pathname === "/bot";

  let statusText: string | null = null;
  if (status.botNeedsInput) {
    statusText = gt`Needs input`;
  } else if (status.botWorking) {
    statusText = gt`Working`;
  } else if (status.pendingSupervisedCount > 0) {
    const count = status.pendingSupervisedCount;
    statusText = gt`${plural({ count }, { one: part`${{ count }} pending`, other: part`${{ count }} pending` })}`;
  } else if (status.workingSupervisedCount > 0) {
    const count = status.workingSupervisedCount;
    statusText = gt`${plural({ count }, { one: part`${{ count }} active`, other: part`${{ count }} active` })}`;
  }

  const tooltipLabel = isOnBotPage
    ? gt`Return from ${{ name }}`
    : statusText !== null
      ? `${name} · ${statusText}`
      : name;

  return (
    <ComposerBanner.Root
      density="comfortable"
      width="content"
      data-composer-shoulder-tab
      {...botSupervisionDragSourceProps()}
      className={cn(!props.hasLeadingShoulder && "ml-auto")}
    >
      <ComposerBanner.Row
        render={<button type="button" />}
        data-testid="bot-composer-badge"
        aria-label={tooltipLabel}
        aria-pressed={isOnBotPage}
        className={cn(
          "transition-colors duration-200",
          isOnBotPage ? "text-foreground" : "text-muted-foreground hover:text-foreground",
        )}
        onPointerDown={(event) => {
          event.preventDefault();
          if (isOnBotPage) return;
          dragSensorRef.current =
            startBotSupervisionPointerDrag(event.nativeEvent, {
              environmentId: target.environmentId,
              botName: name,
              botIcon: target.settings.botIcon,
            }) ?? null;
        }}
        onClick={() => {
          if (isOnBotPage) {
            void navigateToMainApp();
          } else {
            void navigate({ to: "/bot", search: { env: target.environmentId } });
          }
        }}
      >
        <ComposerBanner.Icon>
          <BotPetIcon icon={target.settings.botIcon} status={indicator} />
        </ComposerBanner.Icon>
        <ComposerBanner.Content>
          {isOnBotPage ? gt`Return from ${{ name }}` : name}
        </ComposerBanner.Content>
        {!isOnBotPage && statusText !== null ? (
          <ComposerBanner.Actions>
            <span className="ps-1 pe-2 text-2xs text-muted-foreground">{statusText}</span>
          </ComposerBanner.Actions>
        ) : null}
      </ComposerBanner.Row>
    </ComposerBanner.Root>
  );
});
