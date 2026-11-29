import type { OrchestrationV2Subagent, RunId, ScopedThreadRef } from "@t3tools/contracts";
import { createContext, type ReactNode } from "react";
import type { AgentStatus } from "./agentStatusColors";

export type AgentTab = {
  readonly id: string;
  readonly name: string;
  readonly status: AgentStatus;
  readonly threadRef?: ScopedThreadRef | undefined;
};

export const ThreadAgentTabsContext = createContext<{
  readonly tabs: readonly AgentTab[];
  readonly visibleAgentIds: ReadonlySet<string>;
  readonly members: ReadonlySet<OrchestrationV2Subagent["id"]>;
  readonly runId: RunId | null;
  readonly selected: string;
  readonly select: (id: string, options?: { readonly focus?: boolean }) => void;
  readonly panelId: string;
  readonly detail: ReactNode;
} | null>(null);

export const MAIN_AGENT_TAB = "main";
export const MAX_VISIBLE_CHILD_AGENTS = 3;
