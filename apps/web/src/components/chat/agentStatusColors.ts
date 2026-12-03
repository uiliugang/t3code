import { msg, type Msg } from "gt-react";
import type { OrchestrationV2ThreadShell, OrchestrationV2Subagent } from "@t3tools/contracts";

export const AGENT_STATUS_STYLES = {
  running: "text-info-foreground",
  preparing: "text-info-foreground",
  starting: "text-info-foreground",
  queued: "text-muted-foreground",
  pending: "text-muted-foreground",
  waiting: "text-muted-foreground",
  approval: "text-warning-foreground",
  input: "text-indigo-600 dark:text-indigo-300",
  request: "text-guest-foreground",
  limited: "text-warning-foreground",
  completed: "text-success-foreground",
  failed: "text-error-foreground",
  cancelled: "text-muted-foreground",
  interrupted: "text-muted-foreground",
  idle: "text-muted-foreground",
  offline: "text-muted-foreground",
} satisfies Record<OrchestrationV2Subagent["status"], string> & Record<string, string>;

export type AgentStatus = keyof typeof AGENT_STATUS_STYLES;

export const AGENT_STATUS_LABELS = {
  running: msg({ context: "agent tab status" })`Working`,
  preparing: msg({ context: "agent tab status" })`Preparing`,
  starting: msg({ context: "agent tab status" })`Starting`,
  queued: msg({ context: "agent tab status" })`Queued`,
  pending: msg({ context: "agent tab status" })`Waiting to start`,
  waiting: msg({ context: "agent tab status" })`Waiting`,
  approval: msg({ context: "agent tab status" })`Approval`,
  input: msg({ context: "agent tab status" })`Input`,
  request: msg({ context: "agent tab status" })`Request`,
  limited: msg({ context: "agent tab status" })`Limited`,
  completed: msg({ context: "agent tab status" })`Done`,
  failed: msg({ context: "agent tab status" })`Failed`,
  cancelled: msg({ context: "agent tab status" })`Cancelled`,
  interrupted: msg({ context: "agent tab status" })`Interrupted`,
  idle: msg({ context: "agent tab status" })`Idle`,
  offline: msg({ context: "agent tab status" })`Offline`,
} as const satisfies Record<AgentStatus, string | Msg>;

export function agentTabStatus(
  shell: OrchestrationV2ThreadShell | undefined,
  fallback: AgentStatus,
): AgentStatus {
  if (!shell) return fallback;
  const request = shell.pendingRuntimeRequest?.kind;
  if (request === "user_input") return "input";
  if (request && request !== "auth_refresh") return "approval";
  if ((shell.pendingGuestMessageCount ?? 0) > 0) return "request";
  if (shell.status === "failed" && shell.lastErrorClass === "usage_limit") return "limited";
  if (shell.activityRunStatus === "running" && shell.blockedOnThreadWait) return "waiting";
  const status = shell.activityRunStatus ?? shell.status;
  if (
    fallback !== "idle" &&
    (status === "idle" ||
      fallback === "completed" ||
      fallback === "cancelled" ||
      fallback === "interrupted")
  )
    return fallback;
  if (Object.hasOwn(AGENT_STATUS_STYLES, status)) return status as AgentStatus;
  return fallback;
}
