import { assert, describe, it } from "@effect/vitest";
import {
  GitRefName,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  type OrchestrationV2ThreadShell,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  derivePendingBackgroundWork,
  isPullRequestWatchTask,
} from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import {
  MAX_PERSISTED_FAILED_RUN_WAKE_KEYS,
  PR_FAULT_MAX_ESCALATIONS,
  decodeSupervisionReconcileState,
  encodeSupervisionReconcileState,
  evaluatePrFaultAction,
  extractOpenPullRequestFaults,
  hasOpenLinkedPullRequest,
  isAutoWatchableOpenPullRequest,
  isExplicitlyUnwatchedPullRequest,
  isPullRequestFaultResolved,
  isSettledThreadShell,
  isThreadActivelyRunning,
  mergeUnresolvedFaultDimensions,
  pullRequestFaultFingerprint,
  type PersistedPrFaultEntry,
} from "./botSupervisionReconcile.ts";
import { threadPullRequestKeyOf } from "../sourceControl/threadPullRequests.ts";

const NOW_ISO = IsoDateTime.make("2026-08-20T00:00:00.000Z");
const NOW_UTC = DateTime.makeUnsafe("2026-08-20T00:00:00.000Z");
const THREAD_ID = ThreadId.make("thread:reconcile-unit");

function makeLink(
  overrides: {
    readonly source?: ThreadPullRequestLink["source"];
    readonly state?: "open" | "closed" | "merged";
    readonly isDraft?: boolean;
    readonly checksState?: "failing" | "passing" | "pending" | "missing" | null;
    readonly mergeability?: "conflicting" | "mergeable" | "unknown" | "missing";
    readonly reviewDecision?: "changes-requested" | "approved" | "missing" | null;
    readonly watch?: boolean;
    readonly watchUntil?: "merged";
    readonly endedWatch?: boolean;
    readonly headSha?: string | null;
    readonly snapshotNull?: boolean;
    readonly number?: number;
  } = {},
): ThreadPullRequestLink {
  const watch = {
    startedAt: NOW_ISO,
    headSha: overrides.headSha ?? null,
    failedChecks: [],
    passed: false,
    passedChecks: [],
    remarksThrough: NOW_ISO,
    remarkIds: [],
    conflicting: false,
    wakes: NonNegativeInt.make(0),
    ...(overrides.watchUntil === undefined ? {} : { until: overrides.watchUntil }),
  };
  const number = overrides.number ?? 1;
  const checksState =
    overrides.checksState === undefined
      ? "passing"
      : overrides.checksState === "missing"
        ? undefined
        : overrides.checksState;
  const mergeability =
    overrides.mergeability === undefined
      ? "mergeable"
      : overrides.mergeability === "missing"
        ? undefined
        : overrides.mergeability;
  const reviewDecision =
    overrides.reviewDecision === undefined
      ? "approved"
      : overrides.reviewDecision === "missing"
        ? undefined
        : overrides.reviewDecision;
  return {
    host: TrimmedNonEmptyString.make("github.com"),
    repository: TrimmedNonEmptyString.make("acme/app"),
    number: PositiveInt.make(number),
    url: TrimmedNonEmptyString.make(`https://github.com/acme/app/pull/${number}`),
    source: overrides.source ?? "agent",
    linkedAt: NOW_ISO,
    snapshot: overrides.snapshotNull
      ? null
      : {
          state: overrides.state ?? "open",
          isDraft: overrides.isDraft ?? false,
          title: TrimmedNonEmptyString.make(`PR ${number}`),
          headBranch: GitRefName.make("feat/pr"),
          baseBranch: GitRefName.make("main"),
          updatedAt: NOW_ISO,
          mergedAt: (overrides.state ?? "open") === "merged" ? NOW_ISO : null,
          closedAt: (overrides.state ?? "open") === "closed" ? NOW_ISO : null,
          additions: NonNegativeInt.make(1),
          deletions: NonNegativeInt.make(0),
          changedFiles: NonNegativeInt.make(1),
          ...(checksState === undefined ? {} : { checksState }),
          ...(mergeability === undefined ? {} : { mergeability }),
          ...(reviewDecision === undefined ? {} : { reviewDecision }),
          syncedAt: NOW_ISO,
        },
    stack: null,
    ...(overrides.watch === true ? { watch } : {}),
    ...(overrides.endedWatch === true
      ? {
          endedWatch: {
            ...watch,
            headSha: overrides.headSha ?? null,
          },
        }
      : {}),
  };
}

function asShell(input: Partial<OrchestrationV2ThreadShell>): OrchestrationV2ThreadShell {
  return input as OrchestrationV2ThreadShell;
}

describe("extractOpenPullRequestFaults", () => {
  it("returns sorted single and combined open PR faults", () => {
    assert.deepEqual(extractOpenPullRequestFaults(makeLink({ checksState: "failing" })), [
      "failing",
    ]);
    assert.deepEqual(extractOpenPullRequestFaults(makeLink({ mergeability: "conflicting" })), [
      "conflicting",
    ]);
    assert.deepEqual(
      extractOpenPullRequestFaults(makeLink({ reviewDecision: "changes-requested" })),
      ["changes-requested"],
    );
    assert.deepEqual(
      extractOpenPullRequestFaults(
        makeLink({
          checksState: "failing",
          mergeability: "conflicting",
          reviewDecision: "changes-requested",
        }),
      ),
      ["changes-requested", "conflicting", "failing"],
    );
    assert.deepEqual(
      extractOpenPullRequestFaults(
        makeLink({ mergeability: "conflicting", checksState: "failing" }),
      ),
      ["conflicting", "failing"],
    );
  });

  it("ignores draft, closed, merged, stack-dismissed, and unsynced links", () => {
    assert.deepEqual(
      extractOpenPullRequestFaults(makeLink({ isDraft: true, checksState: "failing" })),
      [],
    );
    assert.deepEqual(
      extractOpenPullRequestFaults(makeLink({ state: "closed", checksState: "failing" })),
      [],
    );
    assert.deepEqual(
      extractOpenPullRequestFaults(makeLink({ state: "merged", checksState: "failing" })),
      [],
    );
    assert.deepEqual(
      extractOpenPullRequestFaults(makeLink({ source: "stack-dismissed", checksState: "failing" })),
      [],
    );
    assert.deepEqual(extractOpenPullRequestFaults(makeLink({ snapshotNull: true })), []);
    assert.deepEqual(
      extractOpenPullRequestFaults(makeLink({ endedWatch: true, checksState: "failing" })),
      [],
    );
  });
});

describe("isExplicitlyUnwatchedPullRequest", () => {
  it("requires an ended watch with no active watch", () => {
    assert.isTrue(isExplicitlyUnwatchedPullRequest(makeLink({ endedWatch: true })));
    assert.isFalse(isExplicitlyUnwatchedPullRequest(makeLink({ watch: true })));
    assert.isFalse(isExplicitlyUnwatchedPullRequest(makeLink({ watch: true, endedWatch: true })));
    assert.isFalse(isExplicitlyUnwatchedPullRequest(makeLink()));
  });
});

describe("isPullRequestFaultResolved", () => {
  it("requires explicit recovery evidence for each previously recorded fault dimension", () => {
    assert.isTrue(isPullRequestFaultResolved(makeLink(), "failing,conflicting,changes-requested"));
    assert.isTrue(isPullRequestFaultResolved(makeLink({ mergeability: "unknown" }), "failing"));
    assert.isTrue(
      isPullRequestFaultResolved(makeLink({ reviewDecision: "missing" }), "failing,conflicting"),
    );

    assert.isFalse(isPullRequestFaultResolved(makeLink({ checksState: "pending" }), "failing"));
    assert.isFalse(isPullRequestFaultResolved(makeLink({ checksState: "failing" }), "failing"));
    assert.isFalse(isPullRequestFaultResolved(makeLink({ checksState: "missing" }), "failing"));
    assert.isFalse(isPullRequestFaultResolved(makeLink({ checksState: null }), "failing"));

    assert.isFalse(
      isPullRequestFaultResolved(makeLink({ mergeability: "conflicting" }), "conflicting"),
    );
    assert.isFalse(
      isPullRequestFaultResolved(makeLink({ mergeability: "unknown" }), "conflicting"),
    );
    assert.isFalse(
      isPullRequestFaultResolved(makeLink({ mergeability: "missing" }), "conflicting"),
    );

    assert.isFalse(
      isPullRequestFaultResolved(
        makeLink({ reviewDecision: "changes-requested" }),
        "changes-requested",
      ),
    );
    assert.isFalse(
      isPullRequestFaultResolved(makeLink({ reviewDecision: "missing" }), "changes-requested"),
    );
    assert.isFalse(
      isPullRequestFaultResolved(makeLink({ reviewDecision: null }), "changes-requested"),
    );

    assert.isFalse(isPullRequestFaultResolved(makeLink({ isDraft: true }), "failing,conflicting"));
    assert.isFalse(isPullRequestFaultResolved(makeLink({ state: "merged" }), "failing"));
    assert.isFalse(isPullRequestFaultResolved(makeLink({ snapshotNull: true }), "failing"));
    assert.isFalse(isPullRequestFaultResolved(makeLink({ source: "stack-dismissed" }), "failing"));
    assert.isFalse(isPullRequestFaultResolved(makeLink({ endedWatch: true }), "failing"));
  });

  it("keeps fault counts and blockers across failing -> checks missing/null -> failing and conflicting -> mergeability missing -> conflicting transitions", () => {
    const existing: PersistedPrFaultEntry = {
      threadId: THREAD_ID,
      prKey: threadPullRequestKeyOf(makeLink()),
      prUrl: "https://github.com/acme/app/pull/1",
      headSha: "sha-1",
      faultSignature: "failing",
      fingerprint: "https://github.com/acme/app/pull/1\0sha-1\0failing",
      lastRunId: "run:1",
      lastAction: "blocker",
      escalatedCount: PR_FAULT_MAX_ESCALATIONS,
      lastEscalatedAtMs: 1_000,
      blockerEscalated: true,
    };
    for (const link of [
      makeLink({ checksState: "failing", headSha: "sha-1" }),
      makeLink({ checksState: "missing", headSha: "sha-1" }),
      makeLink({ checksState: null, headSha: "sha-1" }),
      makeLink({ checksState: "failing", headSha: "sha-1" }),
    ]) {
      if (extractOpenPullRequestFaults(link).length === 0) {
        assert.isFalse(isPullRequestFaultResolved(link, existing.faultSignature));
      }
      const action = evaluatePrFaultAction({
        existing,
        current: { headSha: "sha-1", faultSignature: "failing" },
        currentRunId: "run:2",
        nowMs: 100_000,
        autoRemediate: true,
        allowRetryAfterRun: true,
      });
      assert.equal(action, "skip");
      assert.equal(existing.escalatedCount, PR_FAULT_MAX_ESCALATIONS);
      assert.isTrue(existing.blockerEscalated);
    }

    const conflictingExisting: PersistedPrFaultEntry = {
      ...existing,
      prKey: threadPullRequestKeyOf(makeLink({ number: 2 })),
      faultSignature: "conflicting",
      fingerprint: "https://github.com/acme/app/pull/2\0sha-1\0conflicting",
    };
    for (const link of [
      makeLink({ number: 2, mergeability: "conflicting", headSha: "sha-1" }),
      makeLink({ number: 2, mergeability: "missing", headSha: "sha-1" }),
      makeLink({ number: 2, mergeability: "unknown", headSha: "sha-1" }),
      makeLink({ number: 2, mergeability: "conflicting", headSha: "sha-1" }),
    ]) {
      if (extractOpenPullRequestFaults(link).length === 0) {
        assert.isFalse(isPullRequestFaultResolved(link, conflictingExisting.faultSignature));
      }
      const action = evaluatePrFaultAction({
        existing: conflictingExisting,
        current: { headSha: "sha-1", faultSignature: "conflicting" },
        currentRunId: "run:2",
        nowMs: 100_000,
        autoRemediate: true,
        allowRetryAfterRun: true,
      });
      assert.equal(action, "skip");
      assert.equal(conflictingExisting.escalatedCount, PR_FAULT_MAX_ESCALATIONS);
      assert.isTrue(conflictingExisting.blockerEscalated);
    }
  });
});

describe("mergeUnresolvedFaultDimensions", () => {
  it("retains historical fault dimensions until each dimension has explicit recovery evidence", () => {
    assert.deepEqual(
      mergeUnresolvedFaultDimensions(
        makeLink({
          checksState: "missing",
          mergeability: "conflicting",
          reviewDecision: "missing",
        }),
        "conflicting,failing",
        ["conflicting"],
      ),
      ["conflicting", "failing"],
    );
    assert.deepEqual(
      mergeUnresolvedFaultDimensions(
        makeLink({
          checksState: "passing",
          mergeability: "mergeable",
          reviewDecision: "missing",
        }),
        "conflicting,failing",
        [],
      ),
      [],
    );
    assert.deepEqual(
      mergeUnresolvedFaultDimensions(
        makeLink({
          checksState: "failing",
          mergeability: "conflicting",
          reviewDecision: "missing",
        }),
        "conflicting,failing",
        ["conflicting"],
      ),
      ["conflicting", "failing"],
    );
    assert.deepEqual(mergeUnresolvedFaultDimensions(makeLink(), "conflicting,failing", []), []);
    assert.deepEqual(
      mergeUnresolvedFaultDimensions(makeLink(), undefined, ["failing", "conflicting"]),
      ["conflicting", "failing"],
    );
  });

  it("never fabricates faults from historical signatures when there are no current faults", () => {
    for (const link of [
      makeLink({ isDraft: true, checksState: "failing" }),
      makeLink({ checksState: "pending" }),
      makeLink({ state: "merged", checksState: "failing" }),
      makeLink({ state: "closed", checksState: "failing" }),
      makeLink({ endedWatch: true, checksState: "failing" }),
      makeLink({ snapshotNull: true }),
      makeLink({ source: "stack-dismissed", checksState: "failing" }),
    ]) {
      assert.deepEqual(mergeUnresolvedFaultDimensions(link, "conflicting,failing", []), []);
    }
  });

  it("drops historical failing dimensions once CI passes while conflicts remain", () => {
    assert.deepEqual(
      mergeUnresolvedFaultDimensions(
        makeLink({ checksState: "passing", mergeability: "conflicting" }),
        "conflicting,failing",
        ["conflicting"],
      ),
      ["conflicting"],
    );
  });
});

describe("isAutoWatchableOpenPullRequest", () => {
  it("is true only for a visible, open, non-draft, unwatched link", () => {
    assert.isTrue(isAutoWatchableOpenPullRequest(makeLink()));
    assert.isFalse(isAutoWatchableOpenPullRequest(makeLink({ watch: true })));
    assert.isFalse(isAutoWatchableOpenPullRequest(makeLink({ endedWatch: true })));
    assert.isFalse(isAutoWatchableOpenPullRequest(makeLink({ watch: true, endedWatch: true })));
    assert.isFalse(isAutoWatchableOpenPullRequest(makeLink({ isDraft: true })));
    assert.isFalse(isAutoWatchableOpenPullRequest(makeLink({ state: "closed" })));
    assert.isFalse(isAutoWatchableOpenPullRequest(makeLink({ state: "merged" })));
    assert.isFalse(isAutoWatchableOpenPullRequest(makeLink({ snapshotNull: true })));
    assert.isFalse(isAutoWatchableOpenPullRequest(makeLink({ source: "stack-dismissed" })));
  });
});

describe("thread shell helpers", () => {
  it("detects open or watched linked PRs on live threads only", () => {
    assert.isTrue(
      hasOpenLinkedPullRequest(asShell({ deletedAt: null, pullRequests: [makeLink()] })),
    );
    assert.isTrue(
      hasOpenLinkedPullRequest(
        asShell({
          deletedAt: null,
          pullRequests: [makeLink({ state: "merged", watch: true })],
        }),
      ),
    );
    assert.isFalse(
      hasOpenLinkedPullRequest(
        asShell({ deletedAt: null, pullRequests: [makeLink({ state: "merged" })] }),
      ),
    );
    assert.isFalse(
      hasOpenLinkedPullRequest(
        asShell({ deletedAt: null, pullRequests: [makeLink({ state: "closed" })] }),
      ),
    );
    assert.isFalse(
      hasOpenLinkedPullRequest(
        asShell({
          deletedAt: null,
          pullRequests: [makeLink({ source: "stack-dismissed" })],
        }),
      ),
    );
    assert.isFalse(
      hasOpenLinkedPullRequest(asShell({ deletedAt: NOW_UTC, pullRequests: [makeLink()] })),
    );
    assert.isFalse(hasOpenLinkedPullRequest(null));
  });

  it("treats settled overrides and settledAt consistently", () => {
    assert.isTrue(isSettledThreadShell({ settledOverride: "settled", settledAt: null }));
    assert.isTrue(isSettledThreadShell({ settledOverride: null, settledAt: NOW_UTC }));
    assert.isFalse(isSettledThreadShell({ settledOverride: null, settledAt: null }));
    assert.isFalse(isSettledThreadShell({ settledOverride: "active", settledAt: NOW_UTC }));
  });

  it("classifies active run, background work, subagent, and wait hold states", () => {
    const idle = asShell({
      status: "idle",
      activeRunId: null,
      pendingBackgroundTasks: [],
      runningSubagentCount: 0,
      blockedOnThreadWait: false,
    });
    assert.isFalse(isThreadActivelyRunning(idle));
    assert.isTrue(isThreadActivelyRunning(asShell({ ...idle, activeRunId: RunId.make("run:1") })));
    assert.isTrue(isThreadActivelyRunning(asShell({ ...idle, status: "running" })));
    assert.isTrue(isThreadActivelyRunning(asShell({ ...idle, status: "preparing" })));
    assert.isTrue(isThreadActivelyRunning(asShell({ ...idle, status: "queued" })));
    assert.isTrue(isThreadActivelyRunning(asShell({ ...idle, status: "starting" })));
    assert.isTrue(isThreadActivelyRunning(asShell({ ...idle, activityRunStatus: "running" })));
    assert.isTrue(isThreadActivelyRunning(asShell({ ...idle, runningSubagentCount: 1 })));
    assert.isTrue(isThreadActivelyRunning(asShell({ ...idle, blockedOnThreadWait: true })));
    assert.isTrue(
      isThreadActivelyRunning(
        asShell({
          ...idle,
          pendingBackgroundTasks: [{ kind: "subagent", taskId: "task:1", description: "Work" }],
        }),
      ),
    );
  });

  it("ignores awaited PR watch monitors but still holds for other awaited background work", () => {
    const link = makeLink({ watch: true, watchUntil: "merged", checksState: "failing" });
    const [prMonitor] = derivePendingBackgroundWork({
      latestRun: { id: RunId.make("run:1"), ordinal: 1, status: "completed" },
      providerThreads: [],
      turnItems: [],
      pullRequests: [link],
    });
    assert.isDefined(prMonitor);
    assert.equal(prMonitor.kind, "monitor");
    assert.equal(prMonitor.awaited, true);
    assert.isTrue(isPullRequestWatchTask(prMonitor));
    const idle = asShell({
      status: "idle",
      activeRunId: null,
      pendingBackgroundTasks: [prMonitor],
      runningSubagentCount: 0,
      blockedOnThreadWait: false,
    });
    assert.isFalse(isThreadActivelyRunning(idle));
    assert.isTrue(
      isThreadActivelyRunning(
        asShell({
          ...idle,
          pendingBackgroundTasks: [
            { kind: "monitor", taskId: "task:monitor", description: "Watch", awaited: true },
          ],
        }),
      ),
    );
    assert.isFalse(
      isThreadActivelyRunning(
        asShell({
          ...idle,
          pendingBackgroundTasks: [
            { kind: "monitor", taskId: "task:monitor", description: "Watch" },
          ],
        }),
      ),
    );
    assert.isFalse(
      isThreadActivelyRunning(
        asShell({
          ...idle,
          pendingBackgroundTasks: [
            { kind: "command", taskId: "task:command", description: "Serve" },
          ],
        }),
      ),
    );
    assert.isTrue(
      isThreadActivelyRunning(
        asShell({
          ...idle,
          pendingBackgroundTasks: [
            prMonitor,
            { kind: "command", taskId: "task:awaited", description: "Build", awaited: true },
          ],
        }),
      ),
    );
  });
});

function makeEntry(overrides: Partial<PersistedPrFaultEntry> = {}): PersistedPrFaultEntry {
  return {
    threadId: THREAD_ID,
    prKey: "github.com/acme/app#1",
    prUrl: "https://github.com/acme/app/pull/1",
    headSha: "sha-1",
    faultSignature: "failing",
    fingerprint: "https://github.com/acme/app/pull/1\0sha-1\0failing",
    lastRunId: "run:1",
    lastAction: "lane_wake",
    escalatedCount: 1,
    lastEscalatedAtMs: 1_000,
    blockerEscalated: false,
    ...overrides,
  };
}

const currentFault = (headSha: string | null = "sha-1", faultSignature = "failing") => ({
  headSha,
  faultSignature,
});

describe("evaluatePrFaultAction", () => {
  it("wakes the lane on the first fault when auto-remediation is enabled", () => {
    assert.equal(
      evaluatePrFaultAction({
        existing: undefined,
        current: currentFault(),
        currentRunId: "run:1",
        nowMs: 1_000,
        autoRemediate: true,
        allowRetryAfterRun: false,
      }),
      "wake_lane",
    );
  });

  it("skips repeated syncs for the same head and fault signature", () => {
    assert.equal(
      evaluatePrFaultAction({
        existing: makeEntry(),
        current: currentFault(),
        currentRunId: "run:1",
        nowMs: 5_000,
        autoRemediate: true,
        allowRetryAfterRun: false,
      }),
      "skip",
    );
  });

  it("adopts a backfilled head SHA without a second wake", () => {
    const existing = makeEntry({ headSha: null, fingerprint: "u\0no-head\0failing" });
    assert.equal(
      evaluatePrFaultAction({
        existing,
        current: currentFault("sha-new"),
        currentRunId: "run:1",
        nowMs: 5_000,
        autoRemediate: true,
        allowRetryAfterRun: false,
      }),
      "adopt_head_only",
    );
    assert.equal(
      evaluatePrFaultAction({
        existing: makeEntry({
          headSha: null,
          lastAction: "attention_card",
          escalatedCount: 0,
        }),
        current: currentFault("sha-new"),
        currentRunId: "run:1",
        nowMs: 5_000,
        autoRemediate: false,
        allowRetryAfterRun: false,
      }),
      "adopt_head_only",
    );
  });

  it("retries after a new run until the escalation limit and then escalates a blocker", () => {
    const retryInput = {
      existing: makeEntry({ escalatedCount: 1, lastRunId: "run:1" }),
      current: currentFault(),
      currentRunId: "run:2",
      nowMs: 5_000,
      autoRemediate: true,
      allowRetryAfterRun: true,
    };
    assert.equal(evaluatePrFaultAction(retryInput), "wake_lane");
    assert.equal(
      evaluatePrFaultAction({
        ...retryInput,
        existing: makeEntry({ escalatedCount: PR_FAULT_MAX_ESCALATIONS, lastRunId: "run:1" }),
        currentRunId: "run:2",
      }),
      "escalate_blocker",
    );
    assert.equal(
      evaluatePrFaultAction({
        ...retryInput,
        existing: makeEntry({ escalatedCount: 1, lastRunId: "run:2" }),
        currentRunId: "run:2",
      }),
      "skip",
    );
  });

  it("skips once a blocker is escalated for the same head and signature", () => {
    assert.equal(
      evaluatePrFaultAction({
        existing: makeEntry({ blockerEscalated: true, lastAction: "blocker" }),
        current: currentFault(),
        currentRunId: "run:2",
        nowMs: 5_000,
        autoRemediate: true,
        allowRetryAfterRun: true,
      }),
      "skip",
    );
  });

  it("keeps a blocker skipped even after 30 minutes with a shifted signature or head", () => {
    const existing = makeEntry({
      blockerEscalated: true,
      lastAction: "blocker",
      headSha: "sha-1",
      faultSignature: "failing",
    });
    assert.equal(
      evaluatePrFaultAction({
        existing,
        current: currentFault("sha-2", "conflicting,failing"),
        currentRunId: "run:9",
        nowMs: 1_000 + 10 * 60_000 * 4,
        autoRemediate: true,
        allowRetryAfterRun: true,
      }),
      "skip",
    );
    assert.equal(
      evaluatePrFaultAction({
        existing,
        current: currentFault("sha-2", "conflicting,failing"),
        currentRunId: "run:9",
        nowMs: 1_000 + 10 * 60_000 * 4,
        autoRemediate: false,
        allowRetryAfterRun: true,
      }),
      "skip",
    );
  });

  it("never falls back to wake_lane past the escalation limit after a long cooldown", () => {
    const cooldownMs = 10 * 60_000;
    assert.equal(
      evaluatePrFaultAction({
        existing: makeEntry({
          escalatedCount: PR_FAULT_MAX_ESCALATIONS,
          lastEscalatedAtMs: 1_000,
        }),
        current: currentFault("sha-2", "conflicting,failing"),
        currentRunId: "run:2",
        nowMs: 1_000 + cooldownMs * 4,
        autoRemediate: true,
        allowRetryAfterRun: false,
        cooldownMs,
      }),
      "escalate_blocker",
    );
    assert.equal(
      evaluatePrFaultAction({
        existing: makeEntry({
          escalatedCount: PR_FAULT_MAX_ESCALATIONS,
          lastEscalatedAtMs: 1_000,
        }),
        current: currentFault(),
        currentRunId: "run:1",
        nowMs: 1_000 + cooldownMs * 4,
        autoRemediate: true,
        allowRetryAfterRun: false,
        cooldownMs,
      }),
      "escalate_blocker",
    );
  });

  it("re-records an attention card for a new run when auto-remediation is off", () => {
    const existing = makeEntry({
      lastAction: "attention_card",
      escalatedCount: 0,
      lastRunId: "run:1",
    });
    assert.equal(
      evaluatePrFaultAction({
        existing,
        current: currentFault(),
        currentRunId: "run:2",
        nowMs: 5_000,
        autoRemediate: false,
        allowRetryAfterRun: true,
      }),
      "record_attention_card",
    );
    assert.equal(
      evaluatePrFaultAction({
        existing,
        current: currentFault(),
        currentRunId: "run:1",
        nowMs: 5_000,
        autoRemediate: false,
        allowRetryAfterRun: true,
      }),
      "skip",
    );
  });

  it("records and dedupes attention cards with auto-remediation off, and wakes again once enabled", () => {
    const first = evaluatePrFaultAction({
      existing: undefined,
      current: currentFault(),
      currentRunId: "run:1",
      nowMs: 1_000,
      autoRemediate: false,
      allowRetryAfterRun: false,
    });
    assert.equal(first, "record_attention_card");

    const recorded = makeEntry({
      lastAction: "attention_card",
      escalatedCount: 0,
      lastEscalatedAtMs: 1_000,
    });
    assert.equal(
      evaluatePrFaultAction({
        existing: recorded,
        current: currentFault(),
        currentRunId: "run:1",
        nowMs: 5_000,
        autoRemediate: false,
        allowRetryAfterRun: false,
      }),
      "skip",
    );
    assert.equal(
      evaluatePrFaultAction({
        existing: recorded,
        current: currentFault(),
        currentRunId: "run:1",
        nowMs: 5_000,
        autoRemediate: true,
        allowRetryAfterRun: false,
      }),
      "wake_lane",
    );
  });

  it("wakes on a new head SHA only after cooldown or a new run, and escalates past the limit", () => {
    const cooldownMs = 10 * 60_000;
    const existing = makeEntry({
      headSha: "sha-1",
      lastEscalatedAtMs: 1_000,
      escalatedCount: 1,
      lastRunId: "run:1",
    });
    assert.equal(
      evaluatePrFaultAction({
        existing,
        current: currentFault("sha-2"),
        currentRunId: "run:1",
        nowMs: 1_000 + cooldownMs - 1,
        autoRemediate: true,
        allowRetryAfterRun: false,
        cooldownMs,
      }),
      "skip",
    );
    assert.equal(
      evaluatePrFaultAction({
        existing,
        current: currentFault("sha-2"),
        currentRunId: "run:1",
        nowMs: 1_000 + cooldownMs,
        autoRemediate: true,
        allowRetryAfterRun: false,
        cooldownMs,
      }),
      "wake_lane",
    );
    assert.equal(
      evaluatePrFaultAction({
        existing,
        current: currentFault("sha-2"),
        currentRunId: "run:2",
        nowMs: 1_500,
        autoRemediate: true,
        allowRetryAfterRun: false,
        cooldownMs,
      }),
      "wake_lane",
    );
    assert.equal(
      evaluatePrFaultAction({
        existing: { ...existing, escalatedCount: PR_FAULT_MAX_ESCALATIONS },
        current: currentFault("sha-2"),
        currentRunId: "run:2",
        nowMs: 1_500,
        autoRemediate: true,
        allowRetryAfterRun: false,
        cooldownMs,
      }),
      "escalate_blocker",
    );
  });
});

describe("pullRequestFaultFingerprint", () => {
  it("prefers watched/ended watch head SHA and sorts the signature", () => {
    const link = makeLink({
      checksState: "failing",
      mergeability: "conflicting",
      watch: true,
      headSha: "sha-watch",
    });
    const fingerprint = pullRequestFaultFingerprint(link, ["failing", "conflicting"]);
    assert.equal(fingerprint.prKey, threadPullRequestKeyOf(link));
    assert.equal(fingerprint.headSha, "sha-watch");
    assert.equal(fingerprint.faultSignature, "conflicting,failing");
    assert.equal(fingerprint.fingerprint, `${link.url}\0sha-watch\0conflicting,failing`);

    const ended = makeLink({
      checksState: "failing",
      endedWatch: true,
      headSha: "sha-ended",
    });
    assert.equal(pullRequestFaultFingerprint(ended, ["failing"]).headSha, "sha-ended");
    const unwatched = makeLink({ checksState: "failing" });
    assert.isNull(pullRequestFaultFingerprint(unwatched, ["failing"]).headSha);
  });
});

describe("decodeSupervisionReconcileState", () => {
  it("decodes legacy state without deliveryExceptions", () => {
    const decoded = decodeSupervisionReconcileState(JSON.stringify({ version: 1, prFaults: [] }));
    assert.isTrue(decoded._tag === "Some");
    if (decoded._tag === "Some") {
      assert.deepEqual(decoded.value.deliveryExceptions, undefined);
    }
  });
});

describe("failedRunWakeKeys state persistence", () => {
  it("decodes legacy state without failedRunWakeKeys as an empty list", () => {
    const decoded = decodeSupervisionReconcileState(JSON.stringify({ version: 1, prFaults: [] }));
    assert.isTrue(decoded._tag === "Some");
    if (decoded._tag === "Some") {
      assert.deepEqual(decoded.value.failedRunWakeKeys, []);
    }
  });

  it("round-trips failedRunWakeKeys through encode and decode", () => {
    const keys = ["thread:1\0failed_run\0run:1", "thread:1\0failed_run\0run:2"];
    const encoded = encodeSupervisionReconcileState({
      version: 1,
      prFaults: [],
      failedRunWakeKeys: keys,
    });
    const decoded = decodeSupervisionReconcileState(encoded);
    assert.isTrue(decoded._tag === "Some");
    if (decoded._tag === "Some") {
      assert.deepEqual(decoded.value.failedRunWakeKeys, keys);
    }
  });

  it("trims persisted failedRunWakeKeys to the newest entries on encode and decode", () => {
    const keys = Array.from(
      { length: MAX_PERSISTED_FAILED_RUN_WAKE_KEYS + 25 },
      (_, index) => `thread:1\0failed_run\0run:${index + 1}`,
    );
    const expected = keys.slice(-MAX_PERSISTED_FAILED_RUN_WAKE_KEYS);
    const encoded = encodeSupervisionReconcileState({
      version: 1,
      prFaults: [],
      failedRunWakeKeys: keys,
    });
    const parsed = JSON.parse(encoded) as { readonly failedRunWakeKeys: ReadonlyArray<string> };
    assert.deepEqual(parsed.failedRunWakeKeys, expected);
    const decoded = decodeSupervisionReconcileState(
      JSON.stringify({ version: 1, prFaults: [], failedRunWakeKeys: keys }),
    );
    assert.isTrue(decoded._tag === "Some");
    if (decoded._tag === "Some") {
      assert.deepEqual(decoded.value.failedRunWakeKeys, expected);
    }
  });
});
