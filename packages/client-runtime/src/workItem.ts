import {
  DEFAULT_BASELINE_TEST_PRESET_VERSION,
  DEFAULT_VERIFICATION_BUDGET,
  DEFAULT_VERIFICATION_PROTECTED_PATHS,
  VerificationSpec,
  type EnvironmentId,
  type VerificationThreadOrigin,
  type VerificationInspectProjectResult,
  type VerificationRepoTarget,
  type VerificationRun,
  type VerificationRunStatus,
  type VerificationReasonCode,
  type VerificationAttempt,
  type VerificationCheckResult,
  type VerificationBudget,
  type VerificationSuggestedDraft,
  type WorkItemVerificationSummary,
  type VerificationRunActionInput,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import type {
  CommandId,
  WorkItem,
  WorkItemCommandInput,
  WorkItemExecution,
  WorkItemExecutionId,
  DeliveryScope,
  DeliveryReleaseEvidence,
  DeliveryStalePlan,
  DeliverySummary,
  WorkItemDelivery,
  IssueActor,
  IssueLabel,
  IssueListSort,
  IssueListState,
  IssueProvider,
  IssueListResult,
  IssueScopeRef,
  IssueState,
  Issue,
  RequirementIssueListResult,
  ProjectId,
  WorkItemDraft,
  WorkItemSummary,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { translateUi, type UiTranslator } from "@t3tools/shared/uiLocale";

export type DeliveryStageKey = "development" | "testing" | "merge" | "release" | "complete";
export type DeliveryStageState = "complete" | "active" | "pending" | "unknown" | "skipped";
export interface DeliveryStage {
  readonly key: DeliveryStageKey;
  readonly label: string;
  readonly state: DeliveryStageState;
  readonly detailLabel?: string | undefined;
}

const MCM_PLAN_ID_PATTERN = /^[1-9]\d*$/u;
const MCM_PLAN_INPUT_PATTERN = /^(?:MCM\s*)?#?\s*(\d+)$/iu;
const MCM_PLAN_URL_PATTERNS: ReadonlyArray<RegExp> = [
  /\/plan\/detail\/(\d+)(?:[/?#]|$)/iu,
  /\/plan\/(\d+)(?:[/?#]|$)/iu,
  /[?&](?:planId|id)=(\d+)(?:[&#]|$)/iu,
];

/** Accepts a bare numeric id (`1139671`, `#1139671`, `MCM #1139671`) or an MCM plan URL. */
export function parseMcmPlanIdInput(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const direct = trimmed.match(MCM_PLAN_INPUT_PATTERN);
  if (direct !== null) {
    const id = direct[1]!;
    return MCM_PLAN_ID_PATTERN.test(id) ? id : null;
  }
  for (const pattern of MCM_PLAN_URL_PATTERNS) {
    const match = trimmed.match(pattern);
    if (match === null) continue;
    const id = match[1]!;
    return MCM_PLAN_ID_PATTERN.test(id) ? id : null;
  }
  return null;
}

export function shortCommitSha(sha: string | null | undefined): string | null {
  const trimmed = sha?.trim() ?? "";
  return trimmed.length === 0 ? null : trimmed.slice(0, 7);
}

export function formatStalePlanLabel(
  stale: DeliveryStalePlan,
  t: UiTranslator = translateUi.bind(null, "en"),
): string {
  const supersededBy = stale.supersededByPlanId?.trim();
  if (stale.reason === "not_found") {
    return supersededBy
      ? t("Deleted · released via MCM #{id}", { id: supersededBy })
      : t("Deleted or not found");
  }
  if (stale.reason === "cancelled") {
    return supersededBy
      ? t("Cancelled · released via MCM #{id}", { id: supersededBy })
      : t("Cancelled");
  }
  if (stale.reason === "superseded") {
    if (supersededBy) return t("Superseded by MCM #{id}", { id: supersededBy });
    const sha = shortCommitSha(stale.verifiedCommitSha);
    if (sha !== null) return t("Superseded by live commit {sha}", { sha });
    return t("Superseded by another release");
  }
  return t("Unbound");
}

export function formatServiceReleaseStatus(
  input: {
    readonly service: DeliveryScope["changedServices"][number];
    readonly delivery: WorkItemDelivery;
    readonly releaseSkipped: boolean;
  },
  t: UiTranslator = translateUi.bind(null, "en"),
): {
  readonly release: DeliveryReleaseEvidence | undefined;
  readonly label: string;
  readonly provenance: string;
} {
  const { service, delivery, releaseSkipped } = input;
  const release = delivery.evidence.releases.find(
    (entry) =>
      entry.completed &&
      entry.appkey === service.appkey &&
      entry.target === service.target &&
      entry.revision === service.revision,
  );
  const usesExternalRelease =
    release?.verificationSource === "superseded_mcm" ||
    release?.verificationSource === "plus_live_commit";
  const commitSha = usesExternalRelease ? shortCommitSha(release?.verifiedCommitSha) : null;
  const pipelineId = usesExternalRelease ? release?.pipelineId?.trim() : undefined;
  const provenance = [commitSha, pipelineId ? t("Plus #{id}", { id: pipelineId }) : null]
    .filter((part): part is string => part !== null && part !== "")
    .join(" · ");
  const label =
    release?.verificationSource === "superseded_mcm"
      ? t("Released via MCM #{id}", { id: release.planId })
      : release?.verificationSource === "plus_live_commit"
        ? t("Verified live on Plus")
        : release !== undefined
          ? t("Released")
          : releaseSkipped
            ? t("Release skipped (not required)")
            : t("Awaiting release");
  return { release, label, provenance };
}

export function deliveryStages(
  provider: IssueProvider,
  summary?: DeliverySummary,
  t: UiTranslator = translateUi.bind(null, "en"),
): ReadonlyArray<DeliveryStage> {
  const confirmed = summary !== undefined && summary.progress !== "needs_confirmation";
  const merged =
    confirmed &&
    summary.requiredPullRequests > 0 &&
    summary.mergedPullRequests === summary.requiredPullRequests;
  const released =
    merged && summary.changedServices > 0 && summary.releasedServices === summary.changedServices;
  const complete = summary?.progress === "delivery_complete" && summary.synced && !summary.error;
  const releaseSkipped =
    provider === "github" ||
    summary?.releaseSkipped === true ||
    (confirmed && summary !== undefined && summary.changedServices === 0);
  const releaseVerificationSource = summary?.releaseVerificationSource;
  const releaseViaOther =
    !releaseSkipped &&
    released &&
    (releaseVerificationSource === "superseded_mcm" ||
      releaseVerificationSource === "plus_live_commit");
  return [
    {
      key: "development",
      label: t("Development stage"),
      state: merged ? "complete" : "active",
    },
    // Merge evidence does not establish that tests passed.
    { key: "testing", label: t("Testing"), state: "unknown" },
    {
      key: "merge",
      label: t("Merge"),
      state: merged ? "complete" : confirmed ? "active" : "pending",
    },
    {
      key: "release",
      label: t("Release"),
      state: releaseSkipped
        ? "skipped"
        : released
          ? "complete"
          : complete
            ? "unknown"
            : merged
              ? "active"
              : "pending",
      ...(releaseViaOther ? { detailLabel: t("Via other release") } : {}),
    },
    { key: "complete", label: t("Complete"), state: complete ? "complete" : "pending" },
  ];
}

export function canManageMeituanRelease(
  provider: IssueProvider,
  summary?: Pick<DeliverySummary, "progress" | "releaseSkipped"> &
    Partial<Pick<DeliverySummary, "synced">>,
): boolean {
  return (
    provider === "meituan" &&
    summary !== undefined &&
    summary.releaseSkipped !== true &&
    summary.synced !== true &&
    (summary.progress === "awaiting_plan" ||
      summary.progress === "awaiting_release" ||
      summary.progress === "partially_released")
  );
}

export function requirementGroups(t: UiTranslator) {
  return [
    { key: "todo", label: t("To do") },
    { key: "attention", label: t("Needs attention") },
    { key: "active", label: t("In progress") },
    { key: "release", label: t("Awaiting release") },
    { key: "done", label: t("Completed") },
  ] as const;
}
export type RequirementGroup = ReturnType<typeof requirementGroups>[number]["key"];
export const DEFAULT_COLLAPSED_REQUIREMENT_GROUPS = [
  "done",
] as const satisfies ReadonlyArray<RequirementGroup>;

export function requirementGroup(status: string, summary?: DeliverySummary): RequirementGroup {
  if (
    summary?.error ||
    summary?.progress === "delivery_exception" ||
    summary?.progress === "needs_confirmation"
  )
    return "attention";
  if (summary) {
    if (summary.progress === "delivery_complete") return summary.synced ? "done" : "release";
    if (["awaiting_plan", "awaiting_release", "partially_released"].includes(summary.progress))
      return "release";
    return "active";
  }
  if (status === "done") return "done";
  if (status === "todo") return "todo";
  return "active";
}

export type RequirementTracker = IssueProvider | "gitlab" | "linear";
export type TrackerCreateTarget = IssueScopeRef & { provider: "gitlab" | "linear" };
export function trackerCreateTargets(
  result: IssueListResult | null | undefined,
): TrackerCreateTarget[] {
  return (result?.scopes ?? []).flatMap((scope) => {
    const provider = String(scope.tracker);
    return (provider === "gitlab" || provider === "linear") &&
      result?.trackers.some(
        (tracker) =>
          tracker.tracker === scope.tracker &&
          tracker.host === scope.host &&
          tracker.configured &&
          tracker.capabilities?.create,
      )
      ? [{ ...scope, provider }]
      : [];
  });
}

export function trackerCreateTargetKey(target: TrackerCreateTarget): string {
  return `${target.projectId}/${target.host ?? ""}/${target.scope}`;
}

export function trackerCreateTargetLabel(
  target: TrackerCreateTarget,
  targets: ReadonlyArray<TrackerCreateTarget>,
  projects: ReadonlyArray<{
    readonly id: ProjectId;
    readonly title: string;
    readonly cwd?: string | undefined;
    readonly workspaceRoot?: string | undefined;
  }>,
): string {
  const base = `${requirementTrackerLabel[target.provider]} · ${target.scope}`;
  const matchingScope = targets.filter(
    (other) =>
      other.provider === target.provider &&
      other.scope.toLowerCase() === target.scope.toLowerCase(),
  );
  if (matchingScope.length <= 1) return base;
  const project = projects.find((entry) => entry.id === target.projectId);
  if (!project) return `${base} (${target.projectId})`;
  const titleShared = matchingScope.some((other) => {
    if (other === target) return false;
    const otherProject = projects.find((entry) => entry.id === other.projectId);
    return otherProject?.title === project.title;
  });
  const location = project.cwd ?? project.workspaceRoot;
  if (titleShared && location) return `${base} (${project.title} · ${location})`;
  return `${base} (${project.title})`;
}
export type RequirementSource = "all" | RequirementTracker | "local";
type LegacyPage = typeof RequirementIssueListResult.Type;
type LegacyGroup = LegacyPage["groups"][number];
export type RequirementBoardIssue = Issue & {
  readonly displayKey?: string | undefined;
  readonly stateInfo?: IssueState | undefined;
  readonly author?: IssueActor | null | undefined;
  readonly assigneeActors?: ReadonlyArray<IssueActor> | undefined;
  readonly labels?: ReadonlyArray<IssueLabel> | undefined;
  readonly commentCount?: number | undefined;
};
export type RequirementBoardPage = Omit<LegacyPage, "groups"> & {
  groups: ReadonlyArray<
    Omit<LegacyGroup, "source" | "issues"> & {
      source: Omit<LegacyGroup["source"], "provider"> & { provider: RequirementTracker };
      issues: ReadonlyArray<RequirementBoardIssue>;
    }
  >;
};
export const requirementTrackerLabel = {
  github: "GitHub",
  gitlab: "GitLab",
  linear: "Linear",
  meituan: "ONES",
} as const;

type RequirementEntryBase = {
  key: string;
  title: string;
  projectId: ProjectId;
  priority: string;
  state: string;
  group: RequirementGroup;
  createdAt?: string | undefined;
  updatedAt: string;
  summary: DeliverySummary | undefined;
};
export type RequirementEntry = RequirementEntryBase &
  (
    | {
        kind: "issue";
        issue: RequirementBoardIssue;
        provider: RequirementTracker;
        scope: string;
        host: string;
      }
    | { kind: "local"; item: WorkItemSummary }
  );

export function compareRequirementEntries(
  left: Pick<RequirementEntryBase, "key" | "createdAt" | "updatedAt">,
  right: Pick<RequirementEntryBase, "key" | "createdAt" | "updatedAt">,
  sort: IssueListSort = "updated",
): number {
  const leftTime = sort === "created" ? (left.createdAt ?? left.updatedAt) : left.updatedAt;
  const rightTime = sort === "created" ? (right.createdAt ?? right.updatedAt) : right.updatedAt;
  return rightTime.localeCompare(leftTime) || left.key.localeCompare(right.key);
}

function matchesIssueStateFilter(closed: boolean, issueState: IssueListState | undefined): boolean {
  if (!issueState || issueState === "all") return true;
  return issueState === "closed" ? closed : !closed;
}

export function mergeRequirementEntries(
  issuePages: ReadonlyArray<RequirementBoardPage>,
  items: ReadonlyArray<WorkItemSummary>,
  tracked: ReadonlyMap<string, WorkItemSummary>,
  options: {
    source?: RequirementSource;
    query?: string;
    archived?: boolean;
    issueState?: IssueListState | undefined;
    sort?: IssueListSort | undefined;
  } = {},
): ReadonlyArray<RequirementEntry> {
  const entries = new Map<string, RequirementEntry>();
  if (!options.archived && options.source !== "local") {
    for (const page of issuePages)
      for (const group of page.groups) {
        if (options.source && options.source !== "all" && options.source !== group.source.provider)
          continue;
        const projectId = group.projectIds[0];
        if (!projectId) continue;
        for (const issue of group.issues) {
          const isClosed = issue.stateInfo
            ? issue.stateInfo.category === "closed"
            : issue.stateCategory === "done";
          if (!matchesIssueStateFilter(isClosed, options.issueState)) continue;
          const item = tracked.get(issue.url);
          const summary = item?.deliverySummary;
          entries.set(issue.url, {
            key: issue.url,
            kind: "issue",
            title: issue.title,
            projectId,
            priority: issue.priority,
            state: issue.state,
            createdAt: issue.createdAt,
            updatedAt: issue.updatedAt,
            group:
              item && workItemNeedsDeliveryAcceptance(item)
                ? "active"
                : requirementGroup(issue.stateCategory, summary),
            summary,
            issue,
            provider: group.source.provider,
            scope: group.source.scope,
            host: group.source.host,
          });
        }
      }
  }
  const query = options.query?.trim().toLowerCase() ?? "";
  for (const item of items) {
    const group =
      item.deliverySummary && workItemNeedsDeliveryAcceptance(item)
        ? "active"
        : requirementGroup(item.status, item.deliverySummary);
    if (
      (item.issue && entries.has(item.issue.url)) ||
      (options.source &&
        options.source !== "all" &&
        options.source !== (item.issue?.provider ?? "local")) ||
      item.archived !== Boolean(options.archived) ||
      !matchesIssueStateFilter(item.status === "done", options.issueState) ||
      !`${item.title}\n${item.description}`.toLowerCase().includes(query)
    )
      continue;
    entries.set(`local:${item.id}`, {
      key: `local:${item.id}`,
      kind: "local",
      item,
      title: item.title,
      projectId: item.projectId,
      priority: item.priority,
      state: WORK_ITEM_STATUS_LABELS[item.status],
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      group,
      summary: item.deliverySummary,
    });
  }
  return [...entries.values()].sort((a, b) => compareRequirementEntries(a, b, options.sort));
}

export function pullRequestLabel(url: string): string {
  try {
    const path = new URL(url).pathname.split("/").filter(Boolean);
    const marker = path.findIndex(
      (part) =>
        part === "pull" ||
        part === "pulls" ||
        part === "pr" ||
        part === "pull-requests" ||
        part === "merge_requests",
    );
    if (marker > 0 && path[marker + 1] !== undefined) {
      // GitLab puts a `-` segment before `merge_requests`; the repository is before it.
      const previous = path[marker - 1];
      const repository = previous === "-" ? path[marker - 2] : previous;
      if (repository !== undefined) return `${repository} #${path[marker + 1]}`;
    }
    return new URL(url).pathname;
  } catch {
    return url;
  }
}

export const DELIVERY_PROGRESS_LABELS = {
  needs_confirmation: "Needs confirmation",
  awaiting_merge: "Awaiting merge",
  awaiting_plan: "Awaiting release plan",
  awaiting_release: "Awaiting release",
  partially_released: "Partially released",
  delivery_complete: "Delivery complete",
  delivery_exception: "Delivery exception",
} satisfies Record<DeliverySummary["progress"], string>;

export const WORK_ITEM_STATUS_LABELS = {
  todo: "To do",
  in_progress: "In progress",
  in_review: "In review",
  done: "Done",
} satisfies Record<WorkItem["status"], string>;

export function workItemExecutionIsActive(execution: WorkItemExecution): boolean {
  return (
    execution.status !== "completed" &&
    execution.status !== "failed" &&
    execution.status !== "cancelled"
  );
}

export function selectWorkItemResultIds(
  item: Pick<WorkItem, "specRevision"> & {
    readonly executions: ReadonlyArray<Pick<WorkItemExecution, "id" | "status" | "specRevision">>;
  },
  selectedIds: ReadonlyArray<WorkItemExecutionId>,
) {
  return selectedIds.filter((id) =>
    item.executions.some(
      (execution) =>
        execution.id === id &&
        execution.specRevision === item.specRevision &&
        execution.status === "completed",
    ),
  );
}

export function buildWorkItemContinuePrompt(item: WorkItem): string {
  const lines = [
    `Continue task: ${item.title}`,
    `Task ID: ${item.id}`,
    `Specification revision: ${item.specRevision}`,
    "",
    "Goal",
    item.description,
  ];
  if (item.constraints.length > 0)
    lines.push("", "Constraints", ...item.constraints.map((line) => `- ${line}`));
  if (item.acceptanceCriteria.length > 0)
    lines.push("", "Acceptance criteria", ...item.acceptanceCriteria.map((line) => `- ${line}`));
  if (item.reviewFeedback) lines.push("", "Previous review feedback", item.reviewFeedback);
  for (const execution of item.executions) {
    if (!execution.summary) continue;
    lines.push(
      "",
      `Previous execution (${execution.status}, revision ${execution.specRevision})`,
      execution.assignment,
      execution.summary,
    );
    lines.push(...execution.artifacts.map((artifact) => `- ${artifact}`));
  }
  if (item.sources.length > 0)
    lines.push(
      "",
      "Sources",
      ...item.sources.map((source) => `- ${source.title} (thread ${source.threadId})`),
    );
  lines.push(
    "",
    "Work against the current specification. Preserve the constraints. Report deliverables and verification, then submit for user acceptance.",
  );
  return lines.join("\n");
}

export function mergeWorkItemPages<Item extends Pick<WorkItem, "id" | "version" | "updatedAt">>(
  pages: ReadonlyArray<{ readonly items: ReadonlyArray<Item> }>,
): ReadonlyArray<Item> {
  const items = new Map<WorkItem["id"], Item>();
  for (const page of pages) {
    for (const item of page.items) {
      const current = items.get(item.id);
      if (
        !current ||
        item.version > current.version ||
        (item.version === current.version && item.updatedAt >= current.updatedAt)
      )
        items.set(item.id, item);
    }
  }
  return [...items.values()];
}

export const MEITUAN_DEV_END_DATE_FIELD = "customField13642";
const mepTimeZone = DateTime.zoneMakeNamedUnsafe("Asia/Shanghai");

/** Returns this Friday (YYYY-MM-DD in Asia/Shanghai) on Mon–Fri, or null on weekends to avoid past dates. */
export function defaultMeituanDevEndDate(now: DateTime.Utc = DateTime.nowUnsafe()): string | null {
  const today = DateTime.setZone(now, mepTimeZone);
  const weekday = DateTime.toParts(today).weekDay || 7;
  if (weekday > 5) return null;
  return DateTime.formatIsoDate(DateTime.add(today, { days: 5 - weekday }));
}

export function formatWorkItemDraftBody(
  draft: Pick<WorkItemDraft, "description" | "constraints" | "acceptanceCriteria">,
  t: UiTranslator = translateUi.bind(null, "en"),
): string {
  return [
    draft.description,
    draft.constraints.length
      ? `${t("Constraints")}\n${draft.constraints.map((line) => `- ${line}`).join("\n")}`
      : "",
    draft.acceptanceCriteria.length
      ? `${t("Acceptance criteria")}\n${draft.acceptanceCriteria.map((line) => `- ${line}`).join("\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export function prepareWorkItemCommandRetry(
  input: WorkItemCommandInput,
  retryCommands: Map<string, CommandId>,
  intent?: string,
) {
  const { commandId: proposedId, ...payload } = input;
  const key = JSON.stringify({ intent: intent ?? null, payload });
  const commandId = retryCommands.get(key) ?? proposedId;
  retryCommands.set(key, commandId);
  return { key, input: { ...input, commandId } };
}

export function prepareVerificationCommandRetry(
  retryCommands: Map<string, CommandId>,
  key: string,
  proposedId: CommandId,
) {
  const commandId = retryCommands.get(key) ?? proposedId;
  retryCommands.set(key, commandId);
  return { key, commandId };
}

export function supportsVerifiedRuns(capabilities?: { readonly verifiedRuns?: boolean }) {
  return capabilities?.verifiedRuns === true;
}

export function verificationTaskLink(
  thread:
    | {
        readonly environmentId: EnvironmentId;
        readonly verificationRun?: VerificationThreadOrigin | undefined;
      }
    | null
    | undefined,
  capabilities: { readonly verifiedRuns?: boolean } | undefined,
) {
  return thread?.verificationRun && supportsVerifiedRuns(capabilities)
    ? { detailEnvironmentId: thread.environmentId, workItemId: thread.verificationRun.workItemId }
    : null;
}

export function matchingApprovedVerificationSpecs(inspection: VerificationInspectProjectResult) {
  const { repository, approvedSpecs } = inspection;
  if (!inspection.eligible || !repository || !approvedSpecs) return [];
  return approvedSpecs
    .filter(({ spec }) => {
      const [target] = spec.repositories;
      return (
        spec.repositories.length === 1 &&
        target?.repoKey === repository.repoKey &&
        target.repoIdentity.kind === repository.repoIdentity.kind &&
        target.repoIdentity.canonicalId === repository.repoIdentity.canonicalId
      );
    })
    .sort((a, b) => Date.parse(b.approvedAt) - Date.parse(a.approvedAt));
}

export const verificationStatus = {
  queued: msg("Queued"),
  preparing: msg("Preparing worktree"),
  agent_running: msg("Agent running"),
  checkpoint_wait: msg("Waiting for checkpoint"),
  checking: msg("Verifying"),
  reviewing: msg("Blind review in progress"),
  finalizing: msg("Finalizing"),
  paused: msg("Paused"),
  stopping: msg("Stopping"),
  passed: msg("Passed"),
  failed: msg("Failed"),
  cancelled: msg("Stopped"),
} satisfies Record<VerificationRunStatus, string>;

export const verificationReason = {
  check_failed: msg("Check failed"),
  review_rejected: msg("Blind review rejected the changes"),
  review_unavailable: msg("Blind review unavailable"),
  check_timed_out: msg("Check timed out"),
  output_guard_failed: msg("Output guard failed"),
  no_changes: msg("No changes"),
  protected_path_changed: msg("Protected path changed"),
  workspace_changed: msg("The workspace changed. Rerun verification before accepting."),
  candidate_incomplete: msg("Incomplete candidate"),
  environment_blocked: msg("Execution environment blocked"),
  checkpoint_unavailable: msg("Checkpoint unavailable"),
  executor_interfered: msg("Execution session changed"),
  crash_during_check: msg("Verification interrupted by a crash"),
  infrastructure_error: msg("Infrastructure error"),
  approval_revoked: msg("Approval revoked"),
  spec_changed: msg("The task changed. Start a new verified run."),
  budget_exhausted: msg("Run budget exhausted"),
  cancelled: msg("Stopped"),
} satisfies Record<VerificationReasonCode, string>;

const verificationDiagnosticMessages = new Map<string, string>([
  [
    "Model output reached the token limit (max_output_tokens). Check the model or gateway output limit.",
    msg(
      "Model output reached the token limit (max_output_tokens). Check the model or gateway output limit.",
    ),
  ],
  [
    "This execution session belongs to a different Codex connection. Switch back to the original connection or start a new verified run.",
    msg(
      "This execution session belongs to a different Codex connection. Switch back to the original connection or start a new verified run.",
    ),
  ],
  [
    "The provider reached its usage limit. Check your quota and resume when available.",
    msg("The provider reached its usage limit. Check your quota and resume when available."),
  ],
  [
    "Could not reach the model provider. Check your network or provider service and try again.",
    msg(
      "Could not reach the model provider. Check your network or provider service and try again.",
    ),
  ],
  [
    "The selected provider instance is disabled. Enable it in Settings or start a new verified run.",
    msg(
      "The selected provider instance is disabled. Enable it in Settings or start a new verified run.",
    ),
  ],
  [
    "The provider refused this request due to authentication or permissions. Check provider settings and try again.",
    msg(
      "The provider refused this request due to authentication or permissions. Check provider settings and try again.",
    ),
  ],
  [
    "The provider rejected the request parameters. Open the execution chat for details.",
    msg("The provider rejected the request parameters. Open the execution chat for details."),
  ],
  [
    "The provider rejected the request parameters.",
    msg("The provider rejected the request parameters."),
  ],
  [
    "Verification executor encountered an infrastructure error. Open the execution chat for details.",
    msg(
      "Verification executor encountered an infrastructure error. Open the execution chat for details.",
    ),
  ],
  [
    "Verification executor encountered an infrastructure error.",
    msg("Verification executor encountered an infrastructure error."),
  ],
  [
    "Verification project could not be resolved.",
    msg("Verification project could not be resolved."),
  ],
  [
    "Verification worktree could not be prepared.",
    msg("Verification worktree could not be prepared."),
  ],
  [
    "Project setup script failed while preparing the verification worktree.",
    msg("Project setup script failed while preparing the verification worktree."),
  ],
  [
    "Verification execution session could not be created.",
    msg("Verification execution session could not be created."),
  ],
  [
    "Verification task could not be sent to the execution session.",
    msg("Verification task could not be sent to the execution session."),
  ],
  ["Paused by user.", msg("Paused by user.")],
]);

export function verificationDiagnosticLabel(
  message: string,
  translate: (key: string) => string,
): string {
  const known = verificationDiagnosticMessages.get(message);
  return known !== undefined ? translate(known) : message;
}

export function verificationLogTarget(
  environmentId: EnvironmentId,
  attempt: Pick<VerificationAttempt, "id" | "startedAt">,
  check: Pick<VerificationCheckResult, "checkId" | "logId">,
) {
  // Resume reuses the attempt id. Older hosts reset startedAt but have no per-file id.
  const input = {
    attemptId: attempt.id,
    checkId: check.checkId,
    logId: check.logId ?? attempt.startedAt,
  };
  return { environmentId, input, key: JSON.stringify([environmentId, input]) };
}

export function verificationCheckStatus(check: VerificationCheckResult) {
  if (check.skipped) return msg("Skipped");
  if (check.timedOut) return msg("Timed out");
  if (check.outputGuardFailed) return verificationReason.output_guard_failed;
  return check.passed ? verificationStatus.passed : verificationStatus.failed;
}

export function verificationBadge(summary: WorkItemVerificationSummary) {
  if (summary.stale) return { variant: "warning", label: msg("Outdated") } as const;
  const { status } = summary;
  return {
    variant:
      status === "passed"
        ? "success"
        : status === "failed"
          ? "error"
          : status === "paused"
            ? "warning"
            : "info",
    label: verificationStatus[status],
  } as const;
}

function verificationActive(status: VerificationRunStatus | undefined) {
  return (
    status !== undefined && status !== "passed" && status !== "failed" && status !== "cancelled"
  );
}

export function workItemVerificationActive(item: {
  readonly verification?: WorkItemVerificationSummary | undefined;
}) {
  return verificationActive(item.verification?.status);
}

export function workItemBlockedByVerification(item: {
  readonly status: WorkItem["status"];
  readonly verification?: WorkItemVerificationSummary | undefined;
  readonly hasVerificationEvidence?: boolean | undefined;
  readonly submission?: WorkItem["submission"] | undefined;
}) {
  const verifiedSubmission =
    item.hasVerificationEvidence === true || item.submission?.verificationEvidence != null;
  return (
    verificationActive(item.verification?.status) ||
    (item.status === "in_review" && verifiedSubmission)
  );
}

export function workItemNeedsDeliveryAcceptance(item: WorkItem | WorkItemSummary) {
  return item.deliveryAcceptanceRequired === true || workItemBlockedByVerification(item);
}

export function verificationReview(item: WorkItem, selectedTrackId?: string) {
  const summary = item.verification;
  const evidence = item.submission?.verificationEvidence;
  const active = verificationActive(summary?.status);
  const available = !item.archived && !active && !item.executions.some(workItemExecutionIsActive);
  const review =
    available && item.status === "in_review" && item.submission?.specRevision === item.specRevision;
  const current = summary?.specRevision === item.specRevision;
  return {
    active,
    canStart: available && item.status !== "done" && !(item.status === "in_review" && evidence),
    canAccept:
      review &&
      (!evidence?.requiresTrackSelection || !!selectedTrackId) &&
      (!evidence ||
        (current &&
          summary.status === "passed" &&
          !summary.stale &&
          !summary.staleReason &&
          summary.runId === evidence.runId)),
    reverifyParent:
      review &&
      current &&
      evidence &&
      summary.staleReason !== "spec_changed" &&
      (summary.staleReason === "workspace_changed" ||
        (summary.runId !== evidence.runId && summary.status !== "passed"))
        ? evidence.runId
        : undefined,
  };
}

export function verificationTrackDetails(
  run: VerificationRun | undefined,
  attempts: ReadonlyArray<VerificationAttempt> | undefined,
) {
  return run?.tracks?.map((track) => {
    const attempt = attempts?.find((a) => a.id === track.latestAttemptId);
    return {
      track,
      attempt,
      seconds: track.endedAt
        ? Math.max(0, Math.round((Date.parse(track.endedAt) - Date.parse(track.startedAt)) / 1000))
        : null,
      selectable:
        run.parallelStrategy === "all_complete" &&
        run.status === "passed" &&
        track.status === "passed" &&
        !!attempt?.passed,
    };
  });
}
export function verificationProgress(
  summary: WorkItemVerificationSummary,
  run: VerificationRun | undefined,
) {
  const current = run ?? summary;
  const attemptCount = Math.min(
    summary.maxAttempts,
    current.status === "paused"
      ? Math.max(current.attemptCount, current.latestReasonCode ? 1 : current.attemptCount)
      : current.attemptCount +
          (!run?.parallelStrategy &&
          verificationActive(current.status) &&
          current.status !== "queued" &&
          current.status !== "stopping"
            ? 1
            : 0),
  );
  return {
    status: current.status,
    attemptCount,
    threadId: current.threadId,
    reason: current.latestReasonCode,
    stale: summary.staleReason ?? run?.staleReason,
  };
}

export const verificationActionLabels = {
  pause: msg("Pause"),
  resume: msg("Resume"),
  stop: msg("Stop"),
};
export function verificationActions(run: VerificationRun): VerificationRunActionInput[] {
  if (!verificationActive(run.status) || run.status === "stopping") return [];
  const target = { runId: run.id, expectedVersion: run.version };
  const actions: VerificationRunActionInput[] = [];
  if (run.status === "paused") {
    if (!run.staleReason) actions.push({ ...target, action: "resume" });
  } else if (!run.parallelStrategy || run.status === "agent_running")
    actions.push({ ...target, action: "pause" });
  actions.push({ ...target, action: "stop" });
  return actions;
}

export interface VerificationCheckDraft {
  readonly id: string;
  readonly name: string;
  readonly command: string;
  readonly repoKey?: string | null | undefined;
  readonly cwd: string;
  readonly timeoutSeconds: number;
  readonly mustContain: string;
  readonly mustNotContain: string;
}

export function newVerificationCheck(
  existing: readonly { id: string }[],
  name: string,
): VerificationCheckDraft {
  let index = 1;
  while (existing.some((check) => check.id === "check-" + index)) index++;

  return {
    id: "check-" + index,
    name,
    command: "",
    cwd: "",
    timeoutSeconds: 300,
    mustContain: "",
    mustNotContain: "",
  };
}
export function verificationDefaults(name: string) {
  return {
    optimization: undefined as VerificationSpec["optimization"],
    checks: [newVerificationCheck([], name)],
    services: [] as ReadonlyArray<
      NonNullable<VerificationSpec["services"]>[number] & { rowKey: string }
    >,
    repositoryPatterns: new Map<string, string>(),
    protectedPaths: DEFAULT_VERIFICATION_PROTECTED_PATHS.join("\n"),
    protectBaselineTests: true,
    requireChanges: true,
    budget: { ...DEFAULT_VERIFICATION_BUDGET } as VerificationBudget,
  };
}

export function verificationDraftFromSpec(
  spec: VerificationSpec | VerificationSuggestedDraft,
): VerificationDraft {
  const approved = "repositories" in spec ? spec : undefined;
  const multiRepo = approved && approved.repositories.length > 1 ? approved : undefined;
  return {
    optimization: approved?.optimization,
    checks: spec.checks.map((check) => ({
      id: check.id,
      name: check.name,
      command: check.command,
      repoKey: check.repoKey,
      cwd: check.cwd ?? "",
      timeoutSeconds: check.timeoutSeconds,
      mustContain: (check.outputGuards?.mustContain ?? []).join("\n"),
      mustNotContain: (check.outputGuards?.mustNotContain ?? []).join("\n"),
    })),
    services: (approved?.services ?? []).map((service) => ({ ...service, rowKey: service.id })),
    protectedPaths: multiRepo
      ? ""
      : spec.protectedPaths
          .map((entry) => (typeof entry === "string" ? entry : entry.pattern))
          .join("\n"),
    repositoryPatterns: new Map(
      multiRepo?.repositories.map(({ repoKey }) => [
        repoKey,
        multiRepo.protectedPaths
          .filter((rule) => rule.repoKey === repoKey)
          .map((rule) => rule.pattern)
          .join("\n"),
      ]),
    ),
    protectBaselineTests: spec.protectBaselineTests,
    requireChanges: spec.requireChanges,
    budget: { ...spec.budget },
  };
}
export type VerificationDraft = ReturnType<typeof verificationDefaults>;
const literalLines = (text: string) => text.split(/\r?\n/).filter(Boolean);
const validSpec = Schema.is(VerificationSpec);

export function buildVerificationSpec(
  repository: VerificationRepoTarget | ReadonlyArray<VerificationRepoTarget>,
  draft: VerificationDraft,
): VerificationSpec | null {
  const repositories = "repoKey" in repository ? [repository] : repository;
  const keys = new Set(repositories.map((repo) => repo.repoKey));
  if (keys.size !== repositories.length || !repositories.some((repo) => !repo.readOnly))
    return null;
  const repoKey = repositories[0]!.repoKey;
  const checks = draft.checks.map(
    ({
      id,
      name,
      command,
      repoKey: checkRepoKey,
      cwd,
      timeoutSeconds,
      mustContain,
      mustNotContain,
    }) => ({
      id,
      name: name.trim(),
      command,
      repoKey: checkRepoKey === undefined ? repoKey : checkRepoKey,
      timeoutSeconds,
      ...(cwd ? { cwd } : {}),
      outputGuards: {
        mustContain: literalLines(mustContain),
        mustNotContain: literalLines(mustNotContain),
      },
    }),
  );
  const services = draft.services.map(({ rowKey: _rowKey, ...service }) => service);
  if (
    (draft.optimization &&
      !checks.some((check) => check.id === draft.optimization?.metricCheckId)) ||
    checks.some((check) => check.repoKey !== null && !keys.has(check.repoKey)) ||
    (services.length > 0 && !checks.some((check) => check.repoKey === null)) ||
    services.some((service) => !keys.has(service.repoKey) || service.id.toUpperCase() === "BASE") ||
    new Set(services.map((service) => service.id.toUpperCase())).size !== services.length ||
    new Set(services.map((service) => service.readiness.portOffset)).size !== services.length ||
    new Set(checks.map((check) => check.id)).size !== checks.length ||
    [...checks, ...services].some(
      ({ id, cwd }) =>
        !/^[-\w.]+$/.test(id) ||
        (cwd && (/^(?:\/|[a-z]:)|[\\\0]/i.test(cwd) || cwd.split("/").includes(".."))),
    )
  )
    return null;
  const spec = {
    digestVersion: 1,
    baselineTestPresetVersion: DEFAULT_BASELINE_TEST_PRESET_VERSION,
    repositories,
    checks,
    ...(services.length ? { services } : {}),
    protectedPaths: repositories.flatMap(({ repoKey, readOnly }) =>
      [
        ...(readOnly ? [] : literalLines(draft.protectedPaths)),
        ...literalLines(draft.repositoryPatterns.get(repoKey) ?? ""),
      ].map((pattern) => ({ repoKey, pattern })),
    ),
    protectBaselineTests: draft.protectBaselineTests,
    requireChanges: draft.requireChanges,
    budget: draft.budget,
    ...(draft.optimization ? { optimization: draft.optimization } : {}),
  };
  return validSpec(spec) ? spec : null;
}

export function verificationRepositoryGroups(
  attempt: VerificationAttempt,
  spec: VerificationSpec | undefined,
) {
  type Group = {
    repoKey: string | null;
    snapshot: NonNullable<VerificationAttempt["manifest"]>["repoSnapshots"][number] | undefined;
    changedPaths: string[];
    violatedPaths: string[];
    checks: VerificationCheckResult[];
  };
  const groups = new Map<string | null, Group>();
  const groupFor = (repoKey: string | null) => {
    const current = groups.get(repoKey);
    if (current) return current;
    const group: Group = {
      repoKey,
      snapshot: undefined,
      changedPaths: [],
      violatedPaths: [],
      checks: [],
    };
    groups.set(repoKey, group);
    return group;
  };
  for (const snapshot of attempt.manifest?.repoSnapshots ?? [])
    groupFor(snapshot.repoKey).snapshot = snapshot;
  for (const entry of attempt.changedPaths) groupFor(entry.repoKey).changedPaths.push(entry.path);
  for (const entry of attempt.violatedPaths) groupFor(entry.repoKey).violatedPaths.push(entry.path);
  for (const check of attempt.checks) {
    const key =
      check.repoKey === undefined
        ? (spec?.checks.find((c) => c.id === check.checkId)?.repoKey ?? null)
        : check.repoKey;
    groupFor(key).checks.push(check);
  }
  return [...groups.values()];
}
