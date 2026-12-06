import { effectiveBotName, type EnvironmentId } from "@t3tools/contracts";
import { useLocation, useNavigate } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { memo } from "react";

import { resolveBotIndicatorState, resolveBotTarget, summarizeBotStatus } from "../../lib/bot";
import { useServerConfigs, useVisibleThreadShells } from "../../state/entities";
import { useConnectedEnvironmentIds, usePrimaryEnvironmentId } from "../../state/environments";
import { useNavigateToMainApp } from "../sidebar/mainAppLocation";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { BotPetIcon } from "./BotPetIcon";

export const BotTopbarButton = memo(function BotTopbarButton({
  preferredEnvironmentId,
}: {
  readonly preferredEnvironmentId?: EnvironmentId | null | undefined;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const navigateToMainApp = useNavigateToMainApp();
  const pathname = useLocation({ select: (location) => location.pathname });
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const serverConfigs = useServerConfigs();
  const visibleThreads = useVisibleThreadShells();

  const target = resolveBotTarget({
    connectedEnvironmentIds,
    serverConfigs,
    preferredEnvironmentId: preferredEnvironmentId ?? primaryEnvironmentId,
  });
  if (target === null) return null;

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
    <SharedTooltipTrigger
      render={<span className="flex shrink-0" />}
      label={tooltipLabel}
      side="bottom"
    >
      <Button
        type="button"
        variant={isOnBotPage ? "secondary" : "ghost"}
        size="icon-sm"
        className="shrink-0 [-webkit-app-region:no-drag]"
        aria-label={tooltipLabel}
        aria-pressed={isOnBotPage}
        data-testid="bot-topbar-button"
        onClick={() => {
          if (isOnBotPage) {
            void navigateToMainApp();
          } else {
            void navigate({ to: "/bot" });
          }
        }}
      >
        <BotPetIcon icon={target.settings.botIcon} status={indicator} />
      </Button>
    </SharedTooltipTrigger>
  );
});
