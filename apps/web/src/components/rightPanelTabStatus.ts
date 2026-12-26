import {
  threadRuntimeIsActive,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { PullRequestSummary, TerminalSummary } from "@t3tools/contracts";
import { msg, type Msg } from "gt-react";

import type { RightPanelSurface } from "~/rightPanelStore";

export type RightPanelTabStatusKind = "approval" | "user_input" | "error" | "running";

export interface RightPanelTabStatus {
  readonly kind: RightPanelTabStatusKind;
  readonly attention: boolean;
  readonly label: string | Msg;
}

export type SubagentsTabStatusInput = "approval" | "user_input" | "error" | "running" | null;

export type ThreadTabStatusInput = Pick<EnvironmentThreadShell, "runtime"> &
  Partial<
    Pick<
      EnvironmentThreadShell,
      "hasPendingApprovals" | "hasPendingUserInput" | "pendingSubagentRequest" | "latestRun"
    >
  >;

export type PullRequestTabStatusInput = Pick<
  PullRequestSummary,
  "checksState" | "reviewDecision"
> & {
  readonly state?: PullRequestSummary["state"] | undefined;
};

export type TerminalTabSessionStatus = Pick<
  TerminalSummary,
  "status" | "exitCode" | "hasRunningSubprocess"
>;

export type TerminalTabSessionSummary = TerminalTabSessionStatus &
  Pick<TerminalSummary, "terminalId">;

export type TerminalTabStatusSessions =
  | ReadonlyMap<string, TerminalTabSessionStatus>
  | ReadonlyArray<TerminalTabSessionSummary>;

const APPROVAL_STATUS: RightPanelTabStatus = {
  kind: "approval",
  attention: true,
  label: msg("needs approval"),
};

const USER_INPUT_STATUS: RightPanelTabStatus = {
  kind: "user_input",
  attention: true,
  label: msg("needs input"),
};

const FAILED_STATUS: RightPanelTabStatus = {
  kind: "error",
  attention: true,
  label: msg({ context: "panel tab status" })`failed`,
};

const RUNNING_STATUS: RightPanelTabStatus = {
  kind: "running",
  attention: false,
  label: msg({ context: "panel tab status" })`running`,
};

const PR_CHECKS_FAILING_STATUS: RightPanelTabStatus = {
  kind: "error",
  attention: true,
  label: msg("checks failing"),
};

const PR_CHANGES_REQUESTED_STATUS: RightPanelTabStatus = {
  kind: "error",
  attention: true,
  label: msg("changes requested"),
};

const PR_CHECKS_RUNNING_STATUS: RightPanelTabStatus = {
  kind: "running",
  attention: false,
  label: msg("checks running"),
};

const TERMINAL_COMMAND_FAILED_STATUS: RightPanelTabStatus = {
  kind: "error",
  attention: true,
  label: msg("command failed"),
};

export function resolveThreadTabStatus(
  shell: ThreadTabStatusInput | null | undefined,
): RightPanelTabStatus | null {
  if (shell == null) return null;
  if (shell.hasPendingApprovals || shell.pendingSubagentRequest === "approval") {
    return APPROVAL_STATUS;
  }
  if (shell.hasPendingUserInput || shell.pendingSubagentRequest === "user_input") {
    return USER_INPUT_STATUS;
  }
  const active = threadRuntimeIsActive(shell.runtime);
  if (
    !active &&
    (shell.runtime?.status === "failed" ||
      (shell.latestRun?.status === "failed" &&
        (shell.runtime === null || shell.runtime.status === "idle")))
  ) {
    return FAILED_STATUS;
  }
  return active ? RUNNING_STATUS : null;
}

export function resolveSubagentsTabStatus(
  status: SubagentsTabStatusInput | undefined,
): RightPanelTabStatus | null {
  switch (status) {
    case "approval":
      return APPROVAL_STATUS;
    case "user_input":
      return USER_INPUT_STATUS;
    case "error":
      return FAILED_STATUS;
    case "running":
      return RUNNING_STATUS;
    default:
      return null;
  }
}

export function resolvePullRequestTabStatus(
  summary: PullRequestTabStatusInput | null | undefined,
): RightPanelTabStatus | null {
  if (summary == null) return null;
  if (summary.state !== undefined && summary.state !== "open") return null;
  if (summary.checksState === "failing") {
    return PR_CHECKS_FAILING_STATUS;
  }
  if (summary.reviewDecision === "changes-requested") {
    return PR_CHANGES_REQUESTED_STATUS;
  }
  if (summary.checksState === "pending") {
    return PR_CHECKS_RUNNING_STATUS;
  }
  return null;
}

function findTerminalSession(
  sessions: TerminalTabStatusSessions,
  terminalId: string,
): TerminalTabSessionStatus | undefined {
  if (Array.isArray(sessions)) {
    return sessions.find((entry) => entry.terminalId === terminalId);
  }
  return (sessions as ReadonlyMap<string, TerminalTabSessionStatus>).get(terminalId);
}

export function resolveTerminalTabStatus(
  surface: Pick<Extract<RightPanelSurface, { kind: "terminal" }>, "terminalIds">,
  sessions: TerminalTabStatusSessions | null | undefined,
): RightPanelTabStatus | null {
  if (sessions == null || surface.terminalIds.length === 0) return null;
  let hasRunning = false;
  for (const terminalId of surface.terminalIds) {
    const session = findTerminalSession(sessions, terminalId);
    if (!session) continue;
    if (
      session.status === "error" ||
      (session.status === "exited" && session.exitCode !== null && session.exitCode !== 0)
    ) {
      return TERMINAL_COMMAND_FAILED_STATUS;
    }
    if (session.hasRunningSubprocess) {
      hasRunning = true;
    }
  }
  return hasRunning ? RUNNING_STATUS : null;
}

export function findNextAttentionSurfaceId(
  surfaces: ReadonlyArray<{ readonly id: string }>,
  activeSurfaceId: string | null,
  attentionSurfaceIds: ReadonlySet<string>,
): string | null {
  if (surfaces.length === 0 || attentionSurfaceIds.size === 0) return null;
  const activeIndex =
    activeSurfaceId === null ? -1 : surfaces.findIndex((surface) => surface.id === activeSurfaceId);
  if (activeIndex < 0) {
    return surfaces.find((surface) => attentionSurfaceIds.has(surface.id))?.id ?? null;
  }
  for (let offset = 1; offset < surfaces.length; offset += 1) {
    const candidate = surfaces[(activeIndex + offset) % surfaces.length]!;
    if (attentionSurfaceIds.has(candidate.id)) {
      return candidate.id;
    }
  }
  return null;
}
