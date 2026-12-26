import type {
  OrchestrationV2Notification,
  OrchestrationV2ThreadProjection,
  PullRequestAutoMergeStopReason,
  PullRequestCheck,
  PullRequestComment,
  PullRequestDetail,
  PullRequestMergeMethod,
  ThreadPullRequestLink,
  ThreadPullRequestWatch,
} from "@t3tools/contracts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto digest is effectful; a sync hash keeps evaluatePullRequestWatch pure.
import * as NodeCrypto from "node:crypto";
import {
  threadPullRequestKeysEqual,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
import * as DateTime from "effect/DateTime";

/** Bounds consecutive comment-only wakes to stop bot reply loops; check, conflict, or push news resets it. */
export const PULL_REQUEST_WATCH_WAKE_LIMIT = 10;
/** How long a head may go without any check before the agent is told none reported. */
export const PULL_REQUEST_WATCH_NO_CHECKS_MS = 15 * 60_000;
const LISTED_ITEMS = 10;
const SNIPPET_LENGTH = 200;

export type PullRequestWatchChange =
  | { readonly kind: "checks-failed"; readonly failed: ReadonlyArray<PullRequestCheck> }
  | { readonly kind: "checks-passed"; readonly count: number; readonly required: boolean }
  | {
      readonly kind: "checks-finished";
      readonly passed: number;
      readonly failing: ReadonlyArray<PullRequestCheck>;
    }
  | { readonly kind: "checks-awaiting-approval"; readonly checks: ReadonlyArray<PullRequestCheck> }
  | { readonly kind: "remarks"; readonly remarks: ReadonlyArray<PullRequestComment> }
  | { readonly kind: "no-checks"; readonly minutes: number }
  | { readonly kind: "conflicting" }
  | { readonly kind: "needs-rebase" }
  | { readonly kind: "merge-queue-removed"; readonly reason: string | null };

export interface PullRequestWatchReport {
  readonly changes: ReadonlyArray<PullRequestWatchChange>;
  readonly next: ThreadPullRequestWatch;
  readonly exhausted: boolean;
}

const isFailedCheck = (check: PullRequestCheck) =>
  check.status === "failure" || check.status === "cancelled";

// A GitHub Actions job's URL extends its workflow run's URL; their names need not match.
const workflowRunOf = (url: string | null) => url?.match(/^.*\/actions\/runs\/\d+/)?.[0] ?? null;
const approvalKey = (check: PullRequestCheck) => workflowRunOf(check.url) ?? check.name;

const botLogin = (remark: PullRequestComment) =>
  remark.author?.login.toLowerCase().replace(/\[bot\]$/, "");

/** Identifies the failed pre-merge checks in a CodeRabbit summary; null when it lists none. */
function preMergeFailuresDigest(body: string): string | null {
  const start = body.indexOf("Failed checks");
  if (start === -1) return null;
  const end = body.indexOf("<!-- pre_merge_checks_walkthrough_end -->", start);
  return NodeCrypto.createHash("sha256")
    .update(body.slice(start, end === -1 ? undefined : end))
    .digest("base64url");
}

function isReviewAcknowledgement(
  remark: PullRequestComment,
  reported: ThreadPullRequestWatch["reportedPreMergeFailures"],
): boolean {
  if (botLogin(remark) !== "coderabbitai") return false;
  if (
    /<!-- This is an auto-generated reply by CodeRabbit -->[\s\S]*?<summary>[^\p{L}<]*Actions? performed<\/summary>\s*(?:<dl>\s*<dd>\s*<br>\s*)?(?:Full review|Review) triggered\./u.test(
      remark.body.slice(0, 1_000),
    )
  ) {
    return true;
  }
  // Other notices share this marker, such as "Too many files!", which the agent can act on.
  if (
    !/<!-- This is an auto-generated comment: rate limited by coderabbit\.ai -->\s*> \[!WARNING\]\s*> ## Review limit reached\s/.test(
      remark.body.slice(0, 2_000),
    )
  ) {
    return false;
  }
  // The notice sits above the last walkthrough, whose failed checks may not have been reported.
  const failures = preMergeFailuresDigest(remark.body);
  return failures === null || (reported?.remarkId === remark.id && reported.digest === failures);
}

/** The host has shown checks running, not just none yet. */
export const pullRequestWatchChecksRunning = (watch: ThreadPullRequestWatch) =>
  watch.checksPending === true && watch.checksAwaitedSince == null;

export function evaluatePullRequestWatch(
  watch: ThreadPullRequestWatch,
  detail: Pick<
    PullRequestDetail,
    | "capabilities"
    | "headSha"
    | "checks"
    | "mergeability"
    | "viewer"
    | "author"
    | "rebaseRequired"
    | "mergeQueueRemoval"
  >,
  remarks: ReadonlyArray<PullRequestComment> | null,
  now: number,
): PullRequestWatchReport {
  const changes: Array<PullRequestWatchChange> = [];
  // A read without a head says nothing about pushes, so it keeps the last known one.
  const headSha = detail.headSha ?? watch.headSha;
  const headMoved = watch.headSha !== null && headSha !== watch.headSha;
  const checksBaseline = watch.awaitingBaseline !== undefined && !headMoved;

  // Hosts can return no checks on read failure; preserve prior state.
  let failedChecks = headMoved ? [] : watch.failedChecks;
  let passed = headMoved ? false : watch.passed;
  let passedChecks = headMoved ? [] : watch.passedChecks;
  let owedChecks = headMoved ? [] : (watch.owedChecks ?? []);
  const owedBefore = owedChecks;
  let awaitingApproval = headMoved ? [] : (watch.awaitingApproval ?? []);
  // A watch with no answer (saved before the field, or since a push) waits only while the clock
  // below runs.
  let checksPending = headMoved ? false : (watch.checksPending ?? watch.checksAwaitedSince != null);
  // An unavailable approval read cannot establish success or that no checks exist.
  const unread = detail.checks.some((check) => check.placeholder === true);
  const checks = detail.checks.filter((check) => check.placeholder !== true);
  const failed = checks.filter(isFailedCheck);
  const failedBefore = failedChecks;
  const newlyFailed = failed.filter((check) => !failedBefore.includes(check.name));
  let toldFailed = false;
  if (checks.length > 0) {
    // A run awaiting approval waits on a person, like a review, so only running checks count.
    // An unfinished baseline read keeps the seed below for the next one.
    checksPending =
      checks.some((check) => check.status === "pending") ||
      (checksBaseline && unread && watch.checksPending === true);
    // The baseline hides failures from before the watch, but CI running at the start can fail
    // before the first read.
    toldFailed = newlyFailed.length > 0 && (!checksBaseline || watch.checksPending === true);
    if (toldFailed) {
      changes.push({ kind: "checks-failed", failed: newlyFailed });
    }
    failedChecks = failed.map((check) => check.name);

    // Even the first read can find blocked CI. Runs on one head can appear in separate reads.
    const awaitingNow = new Set<string>();
    const newlyAwaiting: PullRequestCheck[] = [];
    for (const check of checks) {
      if (check.status !== "action-required") continue;
      const key = approvalKey(check);
      if (awaitingNow.has(key)) continue;
      awaitingNow.add(key);
      if (!awaitingApproval.includes(key)) newlyAwaiting.push(check);
    }
    if (newlyAwaiting.length > 0) {
      changes.push({ kind: "checks-awaiting-approval", checks: newlyAwaiting });
    }

    // Approval reads can omit gated runs. Keep each hold until its jobs finish.
    const nameUnfinished = (name: string) => {
      const matching = checks.filter((check) => check.name === name);
      return (
        matching.length === 0 ||
        matching.some((check) => check.status === "pending" || check.status === "action-required")
      );
    };
    // GitHub deduplicates jobs across runs, so a visible pending job may hide one in an awaited run.
    // A pending check without a URL could be such a job; one with another host's URL cannot.
    const jobsPending = checks.some(
      (check) =>
        check.status === "pending" && (check.url === null || workflowRunOf(check.url) !== null),
    );
    const finished = new Set(
      jobsPending
        ? []
        : checks
            .filter((check) => check.status !== "action-required" && check.status !== "pending")
            .map((check) => workflowRunOf(check.url)),
    );
    awaitingApproval = [
      ...awaitingNow,
      ...awaitingApproval.filter(
        (key) =>
          !awaitingNow.has(key) &&
          (workflowRunOf(key) === key ? !finished.has(key) : nameUnfinished(key)),
      ),
    ];
  }
  const required = checks.filter((check) => check.required === true);
  const gate = required.length > 0 ? required : checks;
  const passedNow =
    awaitingApproval.length === 0 &&
    gate.every((check) => check.status !== "pending" && !isFailedCheck(check));
  if (checks.length > 0 && !(unread && passedNow)) {
    const gateNames = gate.map((check) => check.name);
    // A pass told on this head stays told through reruns until a gate check fails.
    const told = passed && passedChecks.length === 0 ? gateNames : passedChecks;
    const gateFailed = gate.some(isFailedCheck);
    // Checks can start and finish between sweeps; a new name in the gate is news.
    const gateGrew = gateNames.some((name) => !told.includes(name));
    // Other checks still pending when required ones passed are owed one wake when all settle.
    // Only those are owed, so later advisory churn never wakes. One turned required is gate news.
    const owed =
      !gateFailed && told.length > 0
        ? checks
            .filter((check) => check.required !== true && owedChecks.includes(check.name))
            .map((check) => check.name)
        : [];
    const settled =
      failed.length === 0 &&
      awaitingApproval.length === 0 &&
      checks.every((check) => check.status !== "pending");
    owedChecks = owed;
    if (passedNow && (told.length === 0 || gateGrew)) {
      // CI running at the start that has since settled green is news. The start rollup can be
      // pending only on optional checks, so a passed gate alone is not.
      if (!checksBaseline || (watch.checksPending === true && settled)) {
        changes.push({ kind: "checks-passed", count: gate.length, required: required.length > 0 });
      }
      owedChecks =
        required.length > 0
          ? checks
              .filter((check) => check.required !== true && check.status === "pending")
              .map((check) => check.name)
          : [];
    } else if (settled && owed.length > 0) {
      changes.push({ kind: "checks-passed", count: checks.length, required: false });
      owedChecks = [];
    } else if (gateFailed) {
      // A failed gate never sends the passed wake. A failure seen while other checks run, or a
      // rerun, owes one wake once all have finished; one first told after the others finished gets
      // it now. When every check failed, the failed wake lists all of CI. Only emptiness of the
      // owed list matters, and the failed checks are never empty.
      const rerun = failedBefore.some((name) => !failedChecks.includes(name));
      const running =
        unread ||
        awaitingApproval.length > 0 ||
        checks.some((check) => check.status === "pending" || check.status === "action-required");
      if (running) {
        if (owedBefore.length > 0 || rerun || newlyFailed.length > 0) owedChecks = failedChecks;
      } else if (owedBefore.length > 0 || rerun || (toldFailed && failed.length < checks.length)) {
        changes.push({
          kind: "checks-finished",
          passed: checks.filter((check) => check.status === "success").length,
          failing: failed,
        });
      }
    }
    passed = passedNow;
    // Without required checks, told names add up, so a varying check list cannot wake twice.
    passedChecks = gateFailed
      ? []
      : !passedNow
        ? told
        : required.length > 0
          ? gateNames
          : [...new Set([...told, ...gateNames])];
  }

  // Only a head never read with checks waits for them; a legacy watch's clock starts at its next
  // push. CI can register late on any host, so every host waits, but running out of time is news
  // only where a host always reports checks, or checks ran before the push: elsewhere an empty
  // list can mean there are none.
  const awaitedBefore =
    headMoved || watch.awaitingBaseline === "all"
      ? DateTime.formatIso(DateTime.makeUnsafe(now))
      : (watch.checksAwaitedSince ??
        (watch.checksExpected ? DateTime.formatIso(DateTime.makeUnsafe(now)) : null));
  let checksAwaitedSince = checks.length > 0 ? null : awaitedBefore;
  let checksExpected =
    checksAwaitedSince !== null &&
    (watch.checksExpected === true || pullRequestWatchChecksRunning(watch));
  const awaitedMs = checksAwaitedSince === null ? 0 : now - Date.parse(checksAwaitedSince);
  if (!unread && awaitedMs >= PULL_REQUEST_WATCH_NO_CHECKS_MS) {
    if (detail.capabilities.checksAlwaysReport === true || checksExpected) {
      changes.push({ kind: "no-checks", minutes: Math.round(awaitedMs / 60_000) });
    }
    checksAwaitedSince = null;
    checksExpected = false;
    checksPending = false;
  } else if (checksAwaitedSince !== null) {
    checksPending = true;
  }

  const own = (detail.viewer ?? detail.author?.login)?.toLowerCase();
  const through = Date.parse(watch.remarksThrough);
  const activeAt = (remark: PullRequestComment) => remark.editedAt ?? remark.createdAt;
  // Hosts can stamp remarks to the second, so remarks at the boundary time are told apart by ID.
  const fresh = (remarks ?? []).filter((remark) => {
    const at = Date.parse(activeAt(remark));
    return (
      (at > through || (at === through && !watch.remarkIds.includes(remark.id))) &&
      remark.author?.login.toLowerCase() !== own
    );
  });
  let reportedPreMergeFailures = watch.reportedPreMergeFailures;
  const actionable = fresh.filter(
    (remark) => !isReviewAcknowledgement(remark, watch.reportedPreMergeFailures),
  );
  for (const remark of actionable) {
    if (remark.kind !== "issue-comment" || botLogin(remark) !== "coderabbitai") continue;
    const digest = preMergeFailuresDigest(remark.body);
    if (digest !== null) reportedPreMergeFailures = { remarkId: remark.id, digest };
    else if (reportedPreMergeFailures?.remarkId === remark.id) reportedPreMergeFailures = undefined;
  }
  if (actionable.length > 0) changes.push({ kind: "remarks", remarks: actionable });
  const latest = Math.max(through, ...fresh.map((remark) => Date.parse(activeAt(remark))));
  const atLatest = fresh.filter((remark) => Date.parse(activeAt(remark)) === latest);
  const remarksThrough = latest === through ? watch.remarksThrough : activeAt(atLatest[0]!);
  const remarkIds = [
    ...(latest === through ? watch.remarkIds : []),
    ...atLatest.map((remark) => remark.id),
  ];

  // Like a failed check, a conflict or rebase a push did not resolve is news for the new head.
  const toldConflict = !headMoved && watch.conflicting;
  if (watch.awaitingBaseline !== "all" && detail.mergeability === "conflicting" && !toldConflict) {
    changes.push({ kind: "conflicting" });
  }
  const toldRebase = !headMoved && watch.rebaseRequired === true;
  if (watch.awaitingBaseline !== "all" && detail.rebaseRequired === true && !toldRebase) {
    changes.push({ kind: "needs-rebase" });
  }
  const rebaseRequired = detail.rebaseRequired ?? watch.rebaseRequired;
  // "unknown" is a host still computing after a push; only a clean answer clears a conflict.
  const conflicting =
    detail.mergeability === "unknown" ? toldConflict : detail.mergeability === "conflicting";

  // The queue's checks run on a commit of its own, so its head can stay green after the queue
  // drops it. After the first read, IDs avoid comparing the server clock with the host clock.
  // The initial read uses whole seconds to exclude historical removals.
  const removal = detail.mergeQueueRemoval;
  if (
    removal !== undefined &&
    // Merging also records a removal, up to a second before the pull request reads as merged.
    removal.reason !== "merged" &&
    removal.id !== watch.mergeQueueRemovalId &&
    (watch.mergeQueueRemovalId !== undefined ||
      Date.parse(removal.removedAt) >= Math.floor(Date.parse(watch.startedAt) / 1000) * 1000)
  ) {
    changes.push({ kind: "merge-queue-removed", reason: removal.reason });
  }
  // Null records an empty baseline; historical IDs are saved without waking the watch.
  const mergeQueueRemovalId = removal?.id ?? watch.mergeQueueRemovalId ?? null;

  const commentsOnly = changes.length > 0 && changes.every((change) => change.kind === "remarks");
  const progress = headMoved || (changes.length > 0 && !commentsOnly);
  const wakes = (progress ? 0 : watch.wakes) + (commentsOnly ? 1 : 0);
  return {
    changes,
    next: {
      startedAt: watch.startedAt,
      headSha,
      failedChecks,
      passed,
      passedChecks,
      owedChecks,
      awaitingApproval,
      remarksThrough,
      remarkIds,
      ...(reportedPreMergeFailures !== undefined && { reportedPreMergeFailures }),
      conflicting,
      rebaseRequired,
      mergeQueueRemovalId,
      wakes,
      // Only a read that cannot be trusted to show the checks leaves the baseline to the next one.
      ...(checksBaseline &&
        (unread || (detail.headSha === undefined && checks.length === 0)) && {
          awaitingBaseline: "checks" as const,
        }),
      checksAwaitedSince,
      checksPending,
      ...(checksExpected && { checksExpected }),
      ...(watch.until !== undefined && { until: watch.until }),
      ...(watch.autoMerge !== undefined && { autoMerge: watch.autoMerge }),
    },
    exhausted: commentsOnly && wakes >= PULL_REQUEST_WATCH_WAKE_LIMIT,
  };
}

export type PullRequestAutoMergeDecision =
  | { readonly kind: "already-merged" }
  | { readonly kind: "ready-to-merge" }
  | { readonly kind: "wait" }
  | {
      readonly kind: "blocked";
      readonly reason: PullRequestAutoMergeStopReason;
      readonly detail?: string;
    };

export function resolveAutoMergeMethod(
  detail: {
    readonly capabilities: Pick<PullRequestDetail["capabilities"], "mergeMethods">;
    readonly mergeCapabilities: PullRequestDetail["mergeCapabilities"];
  },
  preferred?: PullRequestMergeMethod | null,
  projectDefault?: PullRequestMergeMethod | null,
): PullRequestMergeMethod | undefined {
  const allowed = detail.capabilities.mergeMethods.filter(
    (method) => detail.mergeCapabilities[method],
  );
  if (preferred && allowed.includes(preferred)) return preferred;
  if (projectDefault && allowed.includes(projectDefault)) return projectDefault;
  return allowed[0];
}

function summarizeCheckNames(checks: ReadonlyArray<PullRequestCheck>): string | undefined {
  const names = [...new Set(checks.map((check) => check.name.trim()).filter(Boolean))];
  if (names.length === 0) return undefined;
  return names.length <= 3
    ? names.join(", ")
    : `${names.slice(0, 3).join(", ")} (+${names.length - 3})`;
}

function summarizeRemarkAuthors(remarks: ReadonlyArray<PullRequestComment>): string | undefined {
  const authors = [
    ...new Set(remarks.map((remark) => remark.author?.login?.trim()).filter(Boolean)),
  ] as Array<string>;
  if (authors.length === 0) return undefined;
  return authors.length <= 3
    ? authors.map((a) => `@${a}`).join(", ")
    : `${authors.length} reviewers`;
}

export function describeAutoMergeBlock(
  reason: PullRequestAutoMergeStopReason,
  detail?: string,
): string {
  switch (reason) {
    case "checks-failed":
      return detail ? `Checks failed: ${detail}.` : "Checks failed.";
    case "checks-awaiting-approval":
      return detail
        ? `Checks are awaiting maintainer approval: ${detail}.`
        : "Checks are awaiting maintainer approval.";
    case "no-checks":
      return "No CI checks reported after waiting.";
    case "conflicting":
      return "The branch has merge conflicts.";
    case "needs-rebase":
      return "The branch requires a rebase before merging.";
    case "changes-requested":
      return "Changes were requested on this pull request.";
    case "new-comments":
      return detail ? `New review comments from ${detail}.` : "New review comments arrived.";
    case "head-changed":
      return "New commits were pushed after auto-merge was enabled.";
    case "draft":
      return "Pull request is a draft. Mark it ready for review first.";
    case "merge-queue-removed":
      return detail
        ? `Removed from merge queue: ${detail}.`
        : "Pull request was removed from the merge queue.";
    case "closed":
      return "Pull request is closed.";
    case "merge-failed":
      return detail ?? "Pull request could not be merged.";
    case "unreadable":
      return detail ?? "Pull request could not be read from the host.";
  }
}

export function evaluatePullRequestAutoMerge(input: {
  readonly watch?: Pick<ThreadPullRequestWatch, "autoMerge"> | undefined;
  readonly detail: Pick<
    PullRequestDetail,
    | "state"
    | "isDraft"
    | "headSha"
    | "checks"
    | "mergeability"
    | "mergeQueue"
    | "rebaseRequired"
    | "reviewDecision"
    | "capabilities"
    | "viewerPermissions"
  >;
  readonly report?: PullRequestWatchReport | undefined;
  readonly isArmTime?: boolean | undefined;
}): PullRequestAutoMergeDecision {
  const { detail, report, watch, isArmTime = false } = input;
  if (detail.state === "merged") return { kind: "already-merged" };
  if (detail.state === "closed") return { kind: "blocked", reason: "closed" };

  if (
    !detail.capabilities.actions.includes("merge") ||
    !detail.viewerPermissions.actions.includes("merge")
  ) {
    return {
      kind: "blocked",
      reason: "merge-failed",
      detail: "You do not have permission to merge this pull request.",
    };
  }

  const pinnedHeadSha = watch?.autoMerge?.pinnedHeadSha;
  if (pinnedHeadSha && detail.headSha != null && detail.headSha !== pinnedHeadSha) {
    return { kind: "blocked", reason: "head-changed" };
  }
  if (detail.isDraft) return { kind: "blocked", reason: "draft" };
  if (detail.mergeability === "conflicting") return { kind: "blocked", reason: "conflicting" };
  if (detail.rebaseRequired === true) return { kind: "blocked", reason: "needs-rebase" };
  if (detail.reviewDecision === "changes-requested") {
    return { kind: "blocked", reason: "changes-requested" };
  }

  if (report !== undefined) {
    const queueRemoval = report.changes.find((change) => change.kind === "merge-queue-removed");
    if (queueRemoval?.kind === "merge-queue-removed") {
      return {
        kind: "blocked",
        reason: "merge-queue-removed",
        ...(queueRemoval.reason ? { detail: queueRemoval.reason } : {}),
      };
    }
    const remarksChange = report.changes.find((change) => change.kind === "remarks");
    if (remarksChange?.kind === "remarks") {
      const authors = summarizeRemarkAuthors(remarksChange.remarks);
      return {
        kind: "blocked",
        reason: "new-comments",
        ...(authors ? { detail: authors } : {}),
      };
    }
  }

  if (detail.mergeQueue !== undefined) return { kind: "wait" };

  const unread = detail.checks.some((check) => check.placeholder === true);
  const checks = detail.checks.filter((check) => check.placeholder !== true);
  const required = checks.filter((check) => check.required === true);
  const gate = required.length > 0 ? required : checks;
  const failedGate = gate.filter(isFailedCheck);
  if (failedGate.length > 0) {
    const names = summarizeCheckNames(failedGate);
    return {
      kind: "blocked",
      reason: "checks-failed",
      ...(names ? { detail: names } : {}),
    };
  }
  const awaiting = checks.filter((check) => check.status === "action-required");
  if (awaiting.length > 0) {
    const names = summarizeCheckNames(awaiting);
    return {
      kind: "blocked",
      reason: "checks-awaiting-approval",
      ...(names ? { detail: names } : {}),
    };
  }
  if (unread) return { kind: "wait" };
  if (checks.length === 0) {
    if (!isArmTime && report !== undefined && report.next.checksAwaitedSince === null) {
      return { kind: "blocked", reason: "no-checks" };
    }
    return { kind: "wait" };
  }
  if (gate.some((check) => check.status === "pending")) return { kind: "wait" };
  return { kind: "ready-to-merge" };
}

/**
 * Whether the watch is sure to wake its thread: running checks whose end is news, or a merge the
 * agent waits for. Stricter than holding the thread, since a watch can stop holding silently, as
 * when no check ever shows up or a rerun passes again.
 */
export function pullRequestWatchWillWake(
  link: Pick<ThreadPullRequestLink, "source" | "snapshot" | "watch">,
): boolean {
  const { watch, snapshot } = link;
  if (watch === undefined || link.source === "stack-dismissed") return false;
  // The agent gets no wake for a merge or close it made itself. Until a read shows it here,
  // AgentPullRequestEnds has it.
  if (snapshot !== null && snapshot.state !== "open") return false;
  if (watch.until === "merged") return true;
  if (!pullRequestWatchChecksRunning(watch) || (watch.awaitingApproval ?? []).length > 0) {
    return false;
  }
  const owed = (watch.owedChecks ?? []).length > 0;
  const failed = watch.failedChecks.length > 0;
  return watch.passed || watch.passedChecks.length > 0 ? owed && !failed : owed || !failed;
}

// GitHub renders these, so in a remark's prose they are presentation, not what the reviewer said.
// Lowercase only: `Promise<T>` is a type argument.
const TAG_NAMES =
  "a|abbr|b|blockquote|br|caption|cite|code|dd|del|details|div|dl|dt|em|h[1-6]|hr|i|img|ins|kbd|li|mark|ol|p|picture|pre|q|s|samp|small|source|span|strike|strong|sub|summary|sup|table|tbody|td|tfoot|th|thead|tr|tt|ul|var";
// A code span comes first so its tags stay literal; it cannot cross a blank line. A tag stops at
// the next `<`, which keeps unclosed openers from rescanning the rest of the body.
const PROSE_MARKUP = new RegExp(
  "(?<!`)(?<ticks>`+)(?!`)(?:(?!\\n[ \\t\\r]*\\n)[\\s\\S])*?(?<!`)\\k<ticks>(?!`)" +
    `|<(?<closing>/?)(?<name>${TAG_NAMES})(?=[\\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>`,
  "g",
);

function withoutTags(prose: string): string {
  // An opener glued to an identifier is a type argument (`Vec<code>`); it and its closer stay.
  const kept = new Map<string, number>();
  let text = "";
  let from = 0;
  for (const match of prose.matchAll(PROSE_MARKUP)) {
    const name = match.groups?.name;
    if (name === undefined) continue;
    const held = kept.get(name) ?? 0;
    if (match.groups?.closing === "/") {
      if (held > 0) {
        kept.set(name, held - 1);
        continue;
      }
    } else if (/\w/.test(prose.charAt(match.index - 1))) {
      kept.set(name, held + 1);
      continue;
    }
    text += `${prose.slice(from, match.index)} `;
    from = match.index + match[0].length;
  }
  return text + prose.slice(from);
}

// Drops HTML tags from Markdown prose. Fenced and indented code blocks pass through untouched.
function withoutMarkup(body: string): string {
  const parts: Array<string> = [];
  let prose: Array<string> = [];
  let fence: string | undefined;
  let afterText = false;
  const code = (line: string) => {
    if (prose.length > 0) parts.push(withoutTags(prose.join("\n")));
    prose = [];
    parts.push(line);
    afterText = false;
  };
  for (const line of body.split("\n")) {
    if (fence !== undefined) {
      const closer = /^ {0,3}(`{3,}|~{3,})[ \t]*\r?$/.exec(line)?.[1];
      if (
        closer !== undefined &&
        closer.charAt(0) === fence.charAt(0) &&
        closer.length >= fence.length
      ) {
        fence = undefined;
      }
      code(line);
      continue;
    }
    const opener = /^ {0,3}(`{3,}|~{3,})([\s\S]*)$/.exec(line);
    if (opener?.[1] !== undefined && !(opener[1].startsWith("`") && opener[2]?.includes("`"))) {
      fence = opener[1];
      code(line);
    } else if (!afterText && /^(?: {4}| {0,3}\t)\s*\S/.test(line)) {
      // Indented code needs a blank line before it; after text the indent is a continuation.
      code(line);
    } else {
      prose.push(line);
      afterText = line.trim() !== "";
    }
  }
  if (prose.length > 0) parts.push(withoutTags(prose.join("\n")));
  return parts.join("\n");
}

function snippet(body: string): string {
  const text = withoutMarkup(body.replaceAll(/<!--[\s\S]*?-->/g, " "))
    .replaceAll(/\s+/g, " ")
    .trim();
  if (text.length <= SNIPPET_LENGTH) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(SNIPPET_LENGTH - 4);
  const end = last >= 0xd800 && last <= 0xdbff ? SNIPPET_LENGTH - 4 : SNIPPET_LENGTH - 3;
  return `${text.slice(0, end)}...`;
}

function listed<T>(items: ReadonlyArray<T>, line: (item: T) => string): Array<string> {
  const lines = items.slice(0, LISTED_ITEMS).map(line);
  if (items.length > LISTED_ITEMS) lines.push(`  - and ${items.length - LISTED_ITEMS} more`);
  return lines;
}

const approvalBatch = (checks: ReadonlyArray<PullRequestCheck>) => ({
  total: checks.length,
  lines: checks
    .slice(0, LISTED_ITEMS)
    .map((check) => `  - ${check.name}${check.url ? ` ${check.url}` : ""}`),
});

const approvalLines = (
  batch: { readonly total: number; readonly lines: readonly string[] },
  commit: string,
) => [
  `- Checks are waiting for approval or action from a maintainer${commit}:`,
  ...batch.lines,
  ...(batch.total > batch.lines.length ? [`  - and ${batch.total - batch.lines.length} more`] : []),
];

const failedCheckLine = (check: PullRequestCheck) =>
  `  - ${check.name}${check.status === "failure" ? "" : ` (${check.status})`}${check.url ? ` ${check.url}` : ""}`;

function changeLines(
  change: PullRequestWatchChange,
  context: { readonly baseBranch: string; readonly commit: string },
): Array<string> {
  switch (change.kind) {
    case "checks-failed":
      return [`- Checks failed${context.commit}:`, ...listed(change.failed, failedCheckLine)];
    case "checks-finished":
      return [
        `- Every check has finished${context.commit}: ${change.passed} passed, ${change.failing.length} still failing:`,
        ...listed(change.failing, failedCheckLine),
      ];
    case "checks-awaiting-approval":
      return approvalLines(approvalBatch(change.checks), context.commit);
    case "checks-passed":
      return [
        `- All ${change.count} ${change.required ? "required " : ""}${change.count === 1 ? "check" : "checks"} passed${context.commit}.`,
      ];
    case "remarks":
      return [
        `- ${change.remarks.length} new ${change.remarks.length === 1 ? "comment" : "comments"}:`,
        ...listed(change.remarks, (remark) => {
          const where = remark.path === null ? "" : ` on ${remark.path}`;
          const body = snippet(remark.body);
          const verdict = remark.reviewState ?? "reviewed";
          const said =
            body.length > 0
              ? `"${body}"`
              : remark.approvalConfirmed === false
                ? `${verdict} (not confirmed as current)`
                : verdict;
          return `  - ${remark.author?.login ?? "someone"}${where}: ${said}${remark.url ? ` ${remark.url}` : ""}`;
        }),
      ];
    case "no-checks":
      return [
        `- No checks have reported${context.commit} after ${change.minutes} minutes. None may be configured to run on this change.`,
      ];
    case "needs-rebase":
      return [`- The branch requires a rebase onto ${context.baseBranch}.`];
    case "conflicting":
      return [`- The branch now conflicts with ${context.baseBranch}.`];
    case "merge-queue-removed":
      return [
        `- It was removed from the merge queue without merging${change.reason === null ? "" : `: ${change.reason}`}.`,
      ];
  }
}

const SUMMARY: Record<PullRequestWatchChange["kind"], string> = {
  "checks-failed": "checks failed",
  "checks-passed": "checks passed",
  "checks-finished": "checks finished",
  "checks-awaiting-approval": "checks await approval",
  remarks: "new comments",
  "no-checks": "no checks reported",
  conflicting: "merge conflict",
  "needs-rebase": "rebase required",
  "merge-queue-removed": "removed from merge queue",
};

const WATCHING_CLOSING =
  "Look into each item and act on it as your task requires. This PR stays linked and watched, so do not link, watch, or list it again. End your turn when you are done, and T3 Code wakes you on the next change. When you hand the work back to the user, call unwatch_pull_request first so the thread returns to their inbox.";
const WATCHING_CLOSING_PLURAL =
  "Look into each item and act on it as your task requires. Each PR T3 Code still watches stays linked and watched, so do not link, watch, or list them again. End your turn when you are done, and T3 Code wakes you on the next change. When you hand the work back to the user, call unwatch_pull_request for each first so the thread returns to their inbox.";

/** Only the agent knows whether its reply leaves something open once the thread can settle. */
export const PULL_REQUEST_ENDED_CLOSING =
  "A merged or closed PR can settle this thread when your turn ends. If you leave work unfinished or need the user's answer, first call t3_thread_organize with action unsettle to keep it open. A later wake clears that, so call it again if that turn also leaves something open.";

export interface PullRequestWatchWake {
  readonly text: string;
  readonly notification: OrchestrationV2Notification;
}

/** One wake for news on several pull requests, with the closing instructions said once. */
export function combinePullRequestWatchWakes(
  wakes: readonly [PullRequestWatchWake, ...ReadonlyArray<PullRequestWatchWake>],
): PullRequestWatchWake {
  if (wakes.length === 1) return wakes[0];
  const closings = [
    [`\n\n${PULL_REQUEST_ENDED_CLOSING}`, PULL_REQUEST_ENDED_CLOSING],
    [`\n\n${WATCHING_CLOSING}`, WATCHING_CLOSING_PLURAL],
  ] as const;
  const outcomes = wakes.map((wake) => wake.notification.outcome);
  return {
    text: [
      ...wakes.map(({ text }) => {
        const closing = closings.find(([single]) => text.endsWith(single));
        return closing ? text.slice(0, -closing[0].length) : text;
      }),
      ...closings.flatMap(([single, combined]) =>
        wakes.some(({ text }) => text.endsWith(single)) ? [combined] : [],
      ),
    ].join("\n\n"),
    notification: {
      source: { kind: "monitor" },
      outcome: outcomes.includes("failed")
        ? "failed"
        : outcomes.every((outcome) => outcome === "completed")
          ? "completed"
          : "updated",
      summary: wakes.map((wake) => wake.notification.summary).join("; "),
    },
  };
}

export function pullRequestWatchEndMessage(input: {
  readonly number: number;
  readonly url: string;
  readonly detail: Pick<PullRequestDetail, "state" | "baseBranch" | "mergeCommitSha" | "mergedBy">;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const { detail } = input;
  const merged = detail.state === "merged";
  const how = merged
    ? [
        `was merged into ${detail.baseBranch}`,
        detail.mergedBy ? ` by ${detail.mergedBy.login}` : "",
        detail.mergeCommitSha ? ` as ${detail.mergeCommitSha.slice(0, 7)}` : "",
      ].join("")
    : "was closed without merging";
  return {
    text: `${[
      `Pull request #${input.number} (${input.url}) ${how}, so T3 Code stopped watching it.`,
      ...(merged ? [] : ["If it is reopened, call watch_pull_request to watch it again."]),
    ].join(" ")}\n\n${PULL_REQUEST_ENDED_CLOSING}`,
    notification: {
      source: { kind: "monitor" },
      outcome: merged ? "completed" : "updated",
      summary: `#${input.number}: ${merged ? "merged" : "closed"}, stopped watching`,
    },
  };
}

function watchText(number: number, url: string, lines: readonly string[], exhausted = false) {
  return [
    `Update on pull request #${number} (${url}), which T3 Code is watching for you:`,
    ...lines,
    "",
    exhausted
      ? `T3 Code stopped watching after ${PULL_REQUEST_WATCH_WAKE_LIMIT} comment-only updates in a row. Call watch_pull_request to watch it again.`
      : WATCHING_CLOSING,
  ].join("\n");
}

export function extendQueuedApproval(
  projection: Pick<OrchestrationV2ThreadProjection, "thread" | "runs" | "messages">,
  source: Extract<OrchestrationV2Notification["source"], { kind: "monitor" }>,
) {
  const { pullRequest: stamp, approvalBatch: incoming } = source;
  if (!incoming || !stamp?.headSha || source.otherPullRequests) return;
  const link = threadPullRequestsOf(projection.thread).find((candidate) =>
    threadPullRequestKeysEqual(candidate, stamp),
  );
  if (!link) return;
  const queued = new Set(
    projection.runs.filter((run) => run.status === "queued").map((run) => run.userMessageId),
  );
  for (const message of projection.messages) {
    if (!queued.has(message.id) || !message.notification) continue;
    const previous = message.notification.source;
    if (
      previous.kind !== "monitor" ||
      previous.otherPullRequests ||
      !previous.approvalBatch ||
      !previous.pullRequest ||
      previous.pullRequest.watchStartedAt !== stamp.watchStartedAt ||
      previous.pullRequest.headSha !== stamp.headSha ||
      !threadPullRequestKeysEqual(previous.pullRequest, stamp)
    ) {
      continue;
    }

    const batch = {
      total: previous.approvalBatch.total + incoming.total,
      lines: [...previous.approvalBatch.lines, ...incoming.lines].slice(0, LISTED_ITEMS),
    };
    return {
      ...message,
      text: watchText(
        stamp.number,
        link.url,
        approvalLines(batch, ` on ${stamp.headSha.slice(0, 7)}`),
      ),
      notification: { ...message.notification, source: { ...previous, approvalBatch: batch } },
    };
  }
}

export function pullRequestWatchMessage(input: {
  readonly number: number;
  readonly url: string;
  readonly baseBranch: string;
  readonly headSha: string | null;
  readonly report: PullRequestWatchReport;
}): { readonly text: string; readonly notification: OrchestrationV2Notification } {
  const { changes, exhausted } = input.report;
  const context = {
    baseBranch: input.baseBranch,
    commit: input.headSha === null ? "" : ` on ${input.headSha.slice(0, 7)}`,
  };
  const only = changes.length === 1 ? changes[0] : undefined;
  const approvals =
    only?.kind === "checks-awaiting-approval" ? approvalBatch(only.checks) : undefined;
  const lines = approvals
    ? approvalLines(approvals, context.commit)
    : changes.flatMap((change) => changeLines(change, context));
  const failed = changes.some(
    (change) =>
      change.kind === "checks-failed" ||
      change.kind === "checks-finished" ||
      change.kind === "conflicting" ||
      change.kind === "needs-rebase" ||
      change.kind === "merge-queue-removed",
  );
  const summary = changes.map((change) => SUMMARY[change.kind]);
  if (exhausted) summary.push("stopped watching");
  return {
    text: watchText(input.number, input.url, lines, exhausted),
    notification: {
      source: { kind: "monitor", ...(approvals && { approvalBatch: approvals }) },
      outcome: failed
        ? "failed"
        : changes.every((change) => change.kind === "checks-passed")
          ? "completed"
          : "updated",
      summary: `#${input.number}: ${summary.join(", ")}`,
    },
  };
}

/**
 * A cheap superset of active threads whose payload may hold a pull request `watch` key: in
 * canonical JSON the key is the token `"watch"` or escapes one of its ASCII letters as `\u00XX`.
 * Partial indexes reject json_each, so readers recheck links exactly and must spell this the same.
 */
export const PULL_REQUEST_WATCH_CANDIDATE_CONDITION = `deleted_at IS NULL AND archived_at IS NULL
  AND (instr(payload_json, '"watch"') > 0 OR instr(payload_json, char(92) || 'u00') > 0)`;
