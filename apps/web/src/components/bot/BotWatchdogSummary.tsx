import type { BotWatchdogHealthStatus, EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { ShieldAlertIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { ThreadDetailsControl } from "../chat/ThreadDetailsControl";
import { ThreadDetailsSection } from "../chat/ThreadDetailsSection";
import {
  THREAD_DETAILS_PANEL_ICON_CLASS,
  THREAD_DETAILS_PANEL_LABEL_CLASS,
} from "../chat/threadDetailsPanelStyles";
import { Spinner } from "../ui/spinner";
import {
  countOpenCircuits,
  countWatchdogAttention,
  formatRecoveryCount,
  rankWatchdogTargets,
  watchdogTone,
  withBotTarget,
} from "./botSuperAgent.logic";

const HEALTH_LABELS: Readonly<Record<BotWatchdogHealthStatus, string | Msg>> = {
  healthy: msg`Healthy`,
  awaiting_input: msg`Awaiting input`,
  degraded: msg`Degraded`,
  stalled: msg`Stalled`,
  awaiting_confirmation: msg`Needs confirmation`,
  circuit_open: msg`Circuit open`,
  muted: msg({ context: "watchdog target muted state" })`Muted`,
};

const TONE_DOT: Readonly<Record<ReturnType<typeof watchdogTone>, string>> = {
  healthy: "bg-muted-foreground/50",
  muted: "bg-muted-foreground/30",
  attention: "bg-warning-foreground",
  danger: "bg-destructive",
};

export function BotWatchdogSummary({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    serverEnvironment.botWatchdogSnapshot({ environmentId, input: {} }),
  );
  const snapshot = query.data;
  const targets = snapshot === null ? [] : rankWatchdogTargets(snapshot.targets);
  const botTarget = snapshot?.botTarget ?? null;
  const allTargets = withBotTarget(botTarget, targets);
  const attentionCount = countWatchdogAttention(allTargets);
  const openCircuits = countOpenCircuits(allTargets);

  return (
    <ThreadDetailsSection
      headingId="bot-details-watchdog-heading"
      title={gt`Watchdog`}
      data-bot-watchdog-summary
      actions={
        query.isPending ? (
          <Spinner size="xs" />
        ) : openCircuits > 0 ? (
          <span className="text-2xs font-medium tabular-nums text-destructive-foreground">
            {gt`${{ count: openCircuits }} open`}
          </span>
        ) : attentionCount > 0 ? (
          <span className="text-2xs font-medium tabular-nums text-warning-foreground">
            {attentionCount === 1 ? gt`1 alert` : gt`${{ count: attentionCount }} alerts`}
          </span>
        ) : (
          <span className="text-2xs font-medium tabular-nums text-muted-foreground">
            {gt`All clear`}
          </span>
        )
      }
    >
      <div className="px-2.5 pb-1">
        {botTarget !== null ? (
          <div className="flex items-center gap-2 py-0.5 text-xs">
            <span
              aria-hidden
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                TONE_DOT[watchdogTone(botTarget.healthStatus)],
              )}
            />
            <span className="min-w-0 flex-1 truncate text-muted-foreground">
              {gt`Bot self-check`}
            </span>
            <span className="shrink-0 text-2xs text-muted-foreground">
              {m(HEALTH_LABELS[botTarget.healthStatus])}
            </span>
            <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">
              {formatRecoveryCount(botTarget.recoveryCount, botTarget.maxRecoveryAttempts)}
            </span>
          </div>
        ) : null}
        <div className="flex items-center gap-3 py-0.5 text-2xs text-muted-foreground">
          <span className="tabular-nums">{gt`${{ count: targets.length }} supervised`}</span>
          <span className="tabular-nums">
            {attentionCount === 1
              ? gt`1 needs attention`
              : gt`${{ count: attentionCount }} need attention`}
          </span>
        </div>
      </div>
      <ThreadDetailsControl
        size="sm"
        variant="ghost"
        part="row"
        render={<Link to="/bot" search={{ env: environmentId, view: "watchdog" }} />}
      >
        <ShieldAlertIcon
          aria-hidden
          className={THREAD_DETAILS_PANEL_ICON_CLASS}
          strokeWidth={1.5}
        />
        <span className={cn(THREAD_DETAILS_PANEL_LABEL_CLASS, "min-w-0 flex-1 truncate")}>
          {gt`Open watchdog`}
        </span>
      </ThreadDetailsControl>
    </ThreadDetailsSection>
  );
}
