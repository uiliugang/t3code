import { msg } from "gt-react";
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
  running: msg("Working", { $context: "agent tab status" }),
  preparing: msg("Preparing", { $context: "agent tab status" }),
  starting: msg("Starting", { $context: "agent tab status" }),
  queued: msg("Queued", { $context: "agent tab status" }),
  pending: msg("Waiting to start", { $context: "agent tab status" }),
  waiting: msg("Waiting", { $context: "agent tab status" }),
  approval: msg("Approval", { $context: "agent tab status" }),
  input: msg("Input", { $context: "agent tab status" }),
  request: msg("Request", { $context: "agent tab status" }),
  limited: msg("Limited", { $context: "agent tab status" }),
  completed: msg("Done", { $context: "agent tab status" }),
  failed: msg("Failed", { $context: "agent tab status" }),
  cancelled: msg("Cancelled", { $context: "agent tab status" }),
  interrupted: msg("Interrupted", { $context: "agent tab status" }),
  idle: msg("Idle", { $context: "agent tab status" }),
  offline: msg("Offline", { $context: "agent tab status" }),
} as const satisfies Record<AgentStatus, string>;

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
