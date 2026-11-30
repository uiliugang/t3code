import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { deriveThreadAgentTabs } from "@t3tools/client-runtime/state/thread-subagents";
import {
  isOrchestrationV2WorkActive,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useId, useRef, useState, type ReactNode } from "react";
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
import {
  MAIN_AGENT_TAB,
  MAX_VISIBLE_CHILD_AGENTS,
  ThreadAgentTabsContext,
} from "./threadAgentTabsContext";
import type { AgentStatus } from "./agentStatusColors";
import { useQuietThreadShell } from "../../state/entities";

function agentTabKey(agent: OrchestrationV2Subagent): string {
  if (agent.childThreadId) return `child:${agent.childThreadId}`;
  if (agent.remoteChild) {
    return `remote:${agent.remoteChild.environmentId}:${agent.remoteChild.threadId}`;
  }
  return agent.id;
}

export function ThreadAgentWorkspace(props: {
  readonly parent: SideChatParentPanel;
  readonly projection: Pick<OrchestrationV2ThreadProjection, "runs" | "subagents"> | null;
  readonly status: AgentStatus;
  readonly children: ReactNode;
}) {
  const gt = useGT();
  const [chosen, setChosen] = useState(MAIN_AGENT_TAB);
  const [order, setOrder] = useState<readonly string[]>([]);
  const [recent, setRecent] = useState<readonly string[]>([]);
  const panelId = useId();
  const root = useRef<HTMLDivElement>(null);
  const turn = props.projection ? deriveThreadAgentTabs(props.projection) : null;
  const members = new Map(turn?.subagents.map((agent) => [agentTabKey(agent), agent]));
  const retained = order.filter((id) => members.has(id));
  const retainedIds = new Set(retained);
  const nextOrder = [
    ...retained,
    ...Array.from(members.keys()).filter((id) => !retainedIds.has(id)),
  ];
  if (nextOrder.length !== order.length || nextOrder.some((id, index) => id !== order[index])) {
    setOrder(nextOrder);
  }
  const visibleChildIds = Array.from(
    new Set([...recent.filter((id) => members.has(id)), ...nextOrder]),
  ).slice(0, MAX_VISIBLE_CHILD_AGENTS);
  const selected = members.get(chosen);
  if (chosen !== MAIN_AGENT_TAB && selected === undefined) setChosen(MAIN_AGENT_TAB);
  const select = useStableCallback((id: string, { focus = true } = {}) => {
    setChosen(id);
    if (id !== MAIN_AGENT_TAB) {
      setRecent(Array.from(new Set([id, ...visibleChildIds])).slice(0, MAX_VISIBLE_CHILD_AGENTS));
    }
    if (!focus) return;
    requestAnimationFrame(() => {
      const tab = Array.from(
        root.current?.querySelectorAll<HTMLButtonElement>("[data-agent-tab]") ?? [],
      ).find((element) => element.dataset.agentTab === id && !element.closest("[inert]"));
      tab?.focus({ preventScroll: true });
      tab?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
  });
  const mainName = gt("Main agent");
  const workspace = turn && {
    tabs: [
      { id: MAIN_AGENT_TAB, name: mainName, status: props.status },
      ...nextOrder
        .map((id) => members.get(id)!)
        .map((agent) => ({
          id: agentTabKey(agent),
          name: formatSubagentDisplayTitle(agent.title ?? "").trim() || gt("Subagent"),
          status: agent.status,
          threadRef: agent.childThreadId
            ? scopeThreadRef(props.parent.hostRef.environmentId, agent.childThreadId)
            : agent.remoteChild
              ? scopeThreadRef(agent.remoteChild.environmentId, agent.remoteChild.threadId)
              : undefined,
        })),
    ],
    visibleAgentIds: new Set([MAIN_AGENT_TAB, ...visibleChildIds]),
    members: new Set(
      (props.projection?.subagents ?? [])
        .filter(
          (agent) =>
            agent.origin === "app_owned" &&
            agent.createdBy === "user" &&
            !agent.workflow &&
            members.has(agentTabKey(agent)) &&
            (agent.runId === turn.runId || isOrchestrationV2WorkActive(agent.status)),
        )
        .map((agent) => agent.id),
    ),
    runId: turn.runId,
    selected: selected ? agentTabKey(selected) : MAIN_AGENT_TAB,
    select,
    panelId,
    detail: selected ? (
      <section
        id={panelId}
        role="tabpanel"
        aria-label={formatSubagentDisplayTitle(selected.title ?? "").trim() || gt("Subagent")}
        className="relative flex min-w-0 flex-col pt-3"
      >
        <ThreadAgentTabsContext value={null}>
          <AgentWorkspaceDetail
            key={agentTabKey(selected)}
            agent={selected}
            parent={props.parent}
            returnToMain={() => select(MAIN_AGENT_TAB)}
          />
        </ThreadAgentTabsContext>
      </section>
    ) : null,
  };
  return (
    <ThreadAgentTabsContext value={workspace}>
      <div
        ref={root}
        id={selected || !workspace ? undefined : panelId}
        role={!selected && workspace ? "tabpanel" : undefined}
        aria-label={!selected && workspace ? mainName : undefined}
        className="relative flex min-h-0 min-w-0 flex-1"
        data-thread-agent-workspace
      >
        {props.children}
      </div>
    </ThreadAgentTabsContext>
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
  const threadEnvironmentId = localThreadId
    ? parent.hostRef.environmentId
    : (remoteThread?.environmentId ?? null);
  const threadId = localThreadId ?? remoteThread?.threadId ?? null;
  const threadShell = useQuietThreadShell(
    threadEnvironmentId && threadId ? scopeThreadRef(threadEnvironmentId, threadId) : null,
  );
  if (remote && !remoteThread && !localThreadId && agent.status !== "pending") {
    return (
      <div className="h-[min(28rem,55dvh)] min-h-64">
        <LinkedThread
          panelRef={null}
          visible
          surface={linkedThreadSurface({
            ...remote,
            viaEnvironmentId: parent.hostRef.environmentId,
            title: agent.title,
          })}
        />
      </div>
    );
  }
  if (
    threadEnvironmentId &&
    threadId &&
    agent.status !== "pending" &&
    threadShell?.source.status !== "queued"
  ) {
    return (
      <div className="h-[min(28rem,55dvh)] min-h-64">
        <SideThreadPane
          parentRef={parent.hostRef}
          threadEnvironmentId={threadEnvironmentId}
          surface={{ id: `thread:${threadId}`, kind: "thread", threadId }}
          parentPanel={parent}
          inlineAgent
          onClose={returnToMain}
        />
      </div>
    );
  }

  return (
    <AgentWorkspaceSummary
      agent={agent}
      parent={parent.hostRef}
      queued={threadShell?.source.status === "queued"}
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
    <div className="min-w-0 px-1 py-4 text-sm leading-relaxed">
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
