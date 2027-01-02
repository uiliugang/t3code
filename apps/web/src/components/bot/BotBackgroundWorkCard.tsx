import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import type { ThreadStructure } from "@t3tools/client-runtime/state/shell";
import { presentPendingBackgroundWork } from "@t3tools/client-runtime/state/thread-execution";
import type {
  EnvironmentId,
  OrchestrationV2PendingBackgroundTask,
  ThreadId,
} from "@t3tools/contracts";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import * as DateTime from "effect/DateTime";
import { useGT, useMessages } from "gt-react";
import { CircleDashedIcon, TerminalIcon } from "lucide-react";

import { useUiTranslation } from "../../hooks/useUiTranslation";
import { tickTextContent } from "../../lib/tickTextContent";
import {
  BackgroundWorkDetailsPanel,
  BackgroundWorkDetailsTrigger,
} from "../chat/BackgroundWorkDetails";
import { ThreadNowDisclosureProvider } from "../chat/ThreadNow";
import { InlineButton } from "../ui/button";

export interface BotPanelBackgroundWork {
  readonly threadId: ThreadId;
  readonly tasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly turnItems: ThreadStructure["turnItems"];
  readonly stopDisabled: boolean;
  readonly stopping: boolean;
  readonly onStop: () => Promise<void>;
  readonly onOpenThread: (
    threadId: ThreadId,
    environmentId?: EnvironmentId,
    intent?: SideThreadOpenIntent,
  ) => void;
}

export function BotBackgroundWorkCard({
  environmentId,
  work,
}: {
  readonly environmentId: EnvironmentId;
  readonly work: BotPanelBackgroundWork;
}) {
  const gt = useGT();
  const m = useMessages();
  const t = useUiTranslation();
  const presentation = presentPendingBackgroundWork(work.tasks, t);
  if (presentation === null) return null;

  const rows = presentation.items.map((task) => {
    const itemKey =
      work.tasks.find((pending) => pending.taskId === task.taskId)?.nativeItemId ?? task.taskId;
    const item = work.turnItems.findLast(
      (candidate) => (candidate.nativeItemRef?.nativeId || candidate.id) === itemKey,
    );
    return {
      task,
      startedAtMs: item?.startedAt ? DateTime.toEpochMillis(item.startedAt) : null,
    };
  });
  const [only] = rows.length === 1 ? rows : [];
  const allCommands = rows.every((row) => row.task.kind !== "subagent");
  const startedAtMs = only?.startedAtMs ?? null;
  const heading = only?.task.label ?? presentation.title;

  return (
    <ThreadNowDisclosureProvider>
      <div
        data-bot-background-work-card
        className="mx-2 mt-2 mb-1.5 flex flex-col gap-1.5 rounded-lg border border-info/25 bg-info/8 px-2.5 py-2"
      >
        <div className="flex items-start gap-2">
          <span
            aria-hidden
            className="mt-0.5 flex size-3.5 shrink-0 items-center justify-center text-info-foreground"
          >
            {allCommands ? (
              <TerminalIcon className="size-3.5" />
            ) : (
              <CircleDashedIcon className="size-3.5" />
            )}
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <span
              data-privacy="title"
              className="min-w-0 truncate text-xs font-medium text-foreground"
            >
              {heading}
            </span>
            <div className="flex min-w-0 items-center justify-between gap-2 text-2xs text-muted-foreground">
              <span className="flex min-w-0 items-center gap-1 truncate tabular-nums">
                <span>{presentation.waiting ? gt`Waiting` : gt`Running`}</span>
                {startedAtMs !== null ? (
                  <>
                    <span aria-hidden>·</span>
                    <span
                      ref={tickTextContent(
                        (nowMs) => formatDuration(Math.max(1_000, nowMs - startedAtMs), m),
                        true,
                      )}
                    />
                  </>
                ) : null}
              </span>
              <span className="flex shrink-0 items-center gap-2">
                <BackgroundWorkDetailsTrigger
                  environmentId={environmentId}
                  threadId={work.threadId}
                  tasks={work.tasks}
                  turnItems={work.turnItems}
                  lineLabel={only?.task.label}
                />
                <InlineButton disabled={work.stopDisabled} onClick={() => void work.onStop()}>
                  {work.stopping ? gt`Stopping...` : gt`Stop`}
                </InlineButton>
              </span>
            </div>
          </div>
        </div>
        <BackgroundWorkDetailsPanel
          environmentId={environmentId}
          threadId={work.threadId}
          tasks={work.tasks}
          turnItems={work.turnItems}
          onOpenThread={work.onOpenThread}
          lineLabel={only?.task.label}
        />
      </div>
    </ThreadNowDisclosureProvider>
  );
}
