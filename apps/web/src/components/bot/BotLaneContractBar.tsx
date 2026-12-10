import { type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronDownIcon, ExternalLinkIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { contractLinePreview, parseLaneContract } from "./botSuperAgent.logic";

export function BotLaneContractBar({
  environmentId,
  targetThreadId,
  onOpenTargetThread,
}: {
  readonly environmentId: EnvironmentId;
  readonly targetThreadId: ThreadId;
  readonly onOpenTargetThread: () => void;
}) {
  const gt = useGT();
  const laneQuery = useEnvironmentQuery(
    serverEnvironment.botLaneRead({ environmentId, input: { threadId: targetThreadId } }),
  );
  const [expanded, setExpanded] = useState(false);
  const contract = parseLaneContract(laneQuery.data?.content ?? null);
  const exists = laneQuery.data?.exists === true;
  const goalSummary = contractLinePreview(contract.goal);
  const watchdogSummary = contractLinePreview(contract.watchdogState);

  return (
    <div className="shrink-0 border-b border-border/60 bg-background/60">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 px-4 py-2 md:px-6">
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3 gap-y-0.5">
          <span data-privacy="title" className="min-w-0 truncate text-xs font-medium">
            {contract.title ?? targetThreadId}
          </span>
          {contract.branch !== null ? (
            <span className="shrink-0 font-mono text-2xs text-muted-foreground">
              {contract.branch}
            </span>
          ) : null}
          {goalSummary !== null ? (
            <span data-privacy="title" className="min-w-0 truncate text-2xs text-muted-foreground">
              {gt`Goal`}: {goalSummary}
            </span>
          ) : null}
          {watchdogSummary !== null ? (
            <span className="shrink-0 text-2xs text-muted-foreground">{watchdogSummary}</span>
          ) : null}
          {!exists && !laneQuery.isPending ? (
            <span className="shrink-0 text-2xs text-muted-foreground">
              {gt`Contract not written yet`}
            </span>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <Button size="xs" variant="ghost" onClick={onOpenTargetThread}>
            <ExternalLinkIcon aria-hidden strokeWidth={1.5} />
            {gt`Open thread`}
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Refresh contract`}
            disabled={laneQuery.isPending}
            onClick={() => laneQuery.refresh()}
          >
            {laneQuery.isPending ? (
              <Spinner size="xs" />
            ) : (
              <RefreshCwIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
            )}
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label={expanded ? gt`Collapse contract` : gt`Expand contract`}
            aria-expanded={expanded}
            disabled={!exists}
            onClick={() => setExpanded((value) => !value)}
          >
            <ChevronDownIcon
              aria-hidden
              strokeWidth={1.5}
              className={cn(
                "size-3.5 transition-transform",
                !expanded && "-rotate-90",
                !exists && "opacity-40",
              )}
            />
          </Button>
        </div>
      </div>
      {expanded && exists ? (
        <pre
          data-privacy="title"
          className="max-h-64 overflow-auto border-t border-border/60 px-4 py-2 text-2xs leading-relaxed break-words whitespace-pre-wrap text-muted-foreground md:px-6"
        >
          {laneQuery.data?.content}
        </pre>
      ) : null}
    </div>
  );
}
