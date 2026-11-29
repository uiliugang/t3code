import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { deriveThreadAgentTabs } from "@t3tools/client-runtime/state/thread-subagents";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import type {
  OrchestrationV2Subagent,
  OrchestrationV2ThreadProjection,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useId, useRef, useState, type ReactNode } from "react";
import * as DateTime from "effect/DateTime";
import { formatWorkingTimerNow } from "./TimelineWorkGroupRows.logic";
import { tickTextContent } from "../../lib/tickTextContent";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import { useEnvironmentScope } from "../../state/session";
import { toastManager } from "../ui/toast";
import type { SideChatParentPanel } from "../../lib/sideChatPane";
import { linkedThreadSurface } from "../../linkedThreadSurface";
import { useEnvironment } from "../../state/environments";
import { useStableCallback } from "../../hooks/useStableCallback";
import { Button } from "../ui/button";
import { LinkedThread } from "./LinkedThreadPane";
import SideThreadPane from "./SideThreadPane";
import { ThreadAgentTabs } from "./ThreadAgentTabs";
import { MAIN_AGENT_TAB, ThreadAgentTabsContext } from "./threadAgentTabsContext";
import type { AgentStatus } from "./agentStatusColors";
import { useQuietThreadShell } from "../../state/entities";

export function ThreadAgentWorkspace(props: {
  readonly parent: SideChatParentPanel;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents"> | null;
  readonly status: AgentStatus;
  readonly startedAt: string | null;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const m = useMessages();
  const [chosen, setChosen] = useState(MAIN_AGENT_TAB);
  const [order, setOrder] = useState<readonly string[]>([]);
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const turn = props.projection ? deriveThreadAgentTabs(props.projection) : null;
  const members = new Map(turn?.subagents.map((agent) => [agent.id as string, agent]));
  const retained = order.filter((id) => members.has(id));
  const retainedIds = new Set(retained);
  const nextOrder = [
    ...retained,
    ...Array.from(members.keys()).filter((id) => !retainedIds.has(id)),
  ];
  if (nextOrder.length !== order.length || nextOrder.some((id, index) => id !== order[index])) {
    setOrder(nextOrder);
  }
  const selected = members.get(chosen);
  if (chosen !== MAIN_AGENT_TAB && selected === undefined) setChosen(MAIN_AGENT_TAB);
  const select = useStableCallback((id: string) => {
    setChosen(id);
    requestAnimationFrame(() => {
      const tab = Array.from(
        root.current?.querySelectorAll<HTMLButtonElement>("[data-agent-tab]") ?? [],
      ).find((element) => element.dataset.agentTab === id && !element.closest("[inert]"));
      tab?.focus({ preventScroll: true });
      tab?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  });
  const run = props.projection?.runs.find((entry) => entry.id === turn?.runId);
  const elapsed =
    run?.startedAt && run.completedAt
      ? formatDuration(
          DateTime.toEpochMillis(run.completedAt) - DateTime.toEpochMillis(run.startedAt),
          m,
        )
      : null;
  const mainName = gt("Main agent");
  const workspace = turn && {
    tabs: [
      { id: MAIN_AGENT_TAB, name: mainName, status: props.status },
      ...nextOrder
        .map((id) => members.get(id)!)
        .map((agent) => ({
          id: agent.id,
          name: formatSubagentDisplayTitle(agent.title ?? "").trim() || gt("Subagent"),
          status: agent.status,
          threadRef: agent.childThreadId
            ? scopeThreadRef(props.parent.hostRef.environmentId, agent.childThreadId)
            : agent.remoteChild
              ? scopeThreadRef(agent.remoteChild.environmentId, agent.remoteChild.threadId)
              : undefined,
        })),
    ],
    members: new Set(turn.subagents.filter((agent) => !agent.workflow).map((agent) => agent.id)),
    runId: turn.runId,
    selected: selected?.id ?? MAIN_AGENT_TAB,
    select,
    panelId,
  };
  return (
    <div ref={root} className="relative flex min-h-0 min-w-0 flex-1" data-thread-agent-workspace>
      <ThreadAgentTabsContext value={workspace}>
        <div
          id={selected ? undefined : panelId}
          role={!selected && workspace ? "tabpanel" : undefined}
          aria-label={!selected && workspace ? mainName : undefined}
          inert={selected !== undefined}
          className="relative flex min-h-0 min-w-0 flex-1"
        >
          {props.children}
        </div>
        {selected ? (
          <div className="absolute inset-0 z-30 flex min-h-0 flex-col bg-background">
            <div className="mx-auto flex min-h-11 w-full max-w-(--chat-content-max-width) items-center gap-2 border-b border-border/60 px-4 sm:px-6">
              <span className="min-w-0 truncate text-sm text-muted-foreground tabular-nums">
                {elapsed ? (
                  <>
                    <span className="max-sm:sr-only">
                      {gt("Worked for {duration}", { duration: elapsed })}
                    </span>
                    <span aria-hidden className="sm:hidden">
                      {elapsed}
                    </span>
                  </>
                ) : props.startedAt ? (
                  <AgentWorkspaceTimer
                    startedAt={props.startedAt}
                    parentRef={props.parent.hostRef}
                  />
                ) : null}
              </span>
              <ThreadAgentTabs />
            </div>
            <section
              id={panelId}
              role="tabpanel"
              aria-label={workspace?.tabs.find(({ id }) => id === selected.id)?.name}
              className="relative flex min-h-0 flex-1 flex-col"
            >
              <ThreadAgentTabsContext value={null}>
                <AgentWorkspaceDetail
                  key={selected.id}
                  agent={selected}
                  parent={props.parent}
                  returnToMain={() => select(MAIN_AGENT_TAB)}
                />
              </ThreadAgentTabsContext>
            </section>
          </div>
        ) : null}
      </ThreadAgentTabsContext>
    </div>
  );
}

function AgentWorkspaceTimer({
  startedAt,
  parentRef,
}: {
  readonly startedAt: string;
  readonly parentRef: ScopedThreadRef;
}) {
  const gt = useGT();
  return (
    <>
      <span className="max-sm:sr-only">{gt("Working for")} </span>
      <span
        ref={tickTextContent(() => formatWorkingTimerNow(startedAt, parentRef.environmentId), true)}
      />
    </>
  );
}

function AgentWorkspaceDetail({
  agent,
  parent,
  returnToMain,
}: {
  readonly agent: OrchestrationV2Subagent;
  readonly parent: SideChatParentPanel;
  readonly returnToMain: () => void;
}) {
  const remote = agent.remoteChild;
  const environment = useEnvironment(remote?.environmentId ?? null);
  const remoteThread = remote && environment?.connection.phase === "connected" ? remote : null;
  const localThreadId = agent.childThreadId;
  const local = useQuietThreadShell(
    localThreadId ? scopeThreadRef(parent.hostRef.environmentId, localThreadId) : null,
  );
  if (remote && !remoteThread && !localThreadId && agent.status !== "pending") {
    return (
      <LinkedThread
        panelRef={null}
        visible
        surface={linkedThreadSurface({
          ...remote,
          viaEnvironmentId: parent.hostRef.environmentId,
          title: agent.title,
        })}
      />
    );
  }
  if (
    (localThreadId || remoteThread) &&
    agent.status !== "pending" &&
    local?.source.status !== "queued"
  ) {
    const threadId = localThreadId ?? remoteThread!.threadId;
    const ref = scopeThreadRef(
      localThreadId ? parent.hostRef.environmentId : remoteThread!.environmentId,
      parent.hostRef.threadId,
    );
    return (
      <SideThreadPane
        parentRef={ref}
        surface={{ id: `thread:${threadId}`, kind: "thread", threadId }}
        parentPanel={parent}
        inlineAgent
        onClose={returnToMain}
      />
    );
  }

  return (
    <AgentWorkspaceSummary
      agent={agent}
      parent={parent.hostRef}
      queued={local?.source.status === "queued"}
    />
  );
}

function AgentWorkspaceSummary({
  agent,
  parent,
  queued,
}: {
  readonly agent: OrchestrationV2Subagent;
  readonly parent: ScopedThreadRef;
  readonly queued: boolean;
}) {
  const gt = useGT();
  const canStop = useEnvironmentScope(parent.environmentId, AuthOrchestrationOperateScope);
  const stop = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const [stopping, setStopping] = useState(false);
  const pending = agent.status === "pending" || queued;
  const interrupt = async () => {
    setStopping(true);
    const result = await stop({
      environmentId: parent.environmentId,
      input: { threadId: parent.threadId, subagentId: agent.id },
    });
    setStopping(false);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: gt("Could not stop subagent") });
    }
  };
  return (
    <div className="mx-auto w-full max-w-(--chat-content-max-width) flex-1 overflow-y-auto px-4 py-8 text-sm leading-relaxed sm:px-6">
      {pending ? (
        <p className="mb-6 text-muted-foreground">
          {queued ? gt("Queued") : gt("Waiting to start")}
        </p>
      ) : null}
      {agent.prompt ? <p className="whitespace-pre-wrap wrap-break-word">{agent.prompt}</p> : null}
      {agent.progress && agent.progress !== agent.result ? (
        <p className="mt-6 whitespace-pre-wrap wrap-break-word text-muted-foreground">
          {agent.progress}
        </p>
      ) : null}
      {agent.result ? (
        <p className="mt-6 whitespace-pre-wrap wrap-break-word">{agent.result}</p>
      ) : null}
      {canStop &&
      !agent.workflow &&
      (pending || agent.status === "running" || agent.status === "waiting") ? (
        <div className="mt-6">
          <Button variant="outline" disabled={stopping} onClick={() => void interrupt()}>
            {pending ? gt("Cancel") : gt("Stop subagent")}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
