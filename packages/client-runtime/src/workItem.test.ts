import {
  EnvironmentId,
  VerificationAttemptId,
  VerificationRunId,
  CommandId,
  ProjectId,
  WorkItemExecutionId,
  WorkItemId,
  type WorkItem,
  type WorkItemCommandInput,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";
import {
  buildVerificationSpec,
  verificationDefaults,
  verificationDiagnosticLabel,
  verificationDraftFromSpec,
  verificationProgress,
  verificationTaskLink,
  verificationReview,
  workItemBlockedByVerification,
  workItemVerificationActive,
  buildWorkItemContinuePrompt,
  canManageMeituanRelease,
  defaultMeituanDevEndDate,
  formatWorkItemDraftBody,
  mergeWorkItemPages,
  parseMcmPlanIdInput,
  prepareVerificationCommandRetry,
  prepareWorkItemCommandRetry,
  selectWorkItemResultIds,
  deliveryStages,
  requirementGroup,
  mergeRequirementEntries,
  pullRequestLabel,
  shortCommitSha,
  trackerCreateTargetKey,
  trackerCreateTargetLabel,
  trackerCreateTargets,
} from "./workItem.ts";

it("keeps testing unverified after merge and only completes after a successful platform sync", () => {
  const summary = {
    revision: 1,
    progress: "delivery_complete" as const,
    mergedPullRequests: 2,
    requiredPullRequests: 2,
    releasedServices: 1,
    changedServices: 1,
    synced: false,
    error: null,
  };
  expect(deliveryStages("github", summary).map((stage) => stage.state)).toEqual([
    "complete",
    "unknown",
    "complete",
    "skipped",
    "pending",
  ]);
  expect(requirementGroup("done", summary)).toBe("release");
  expect(requirementGroup("done", { ...summary, synced: true })).toBe("done");
  expect(requirementGroup("done", { ...summary, synced: true, error: "Sync failed" })).toBe(
    "attention",
  );
  expect(
    deliveryStages("meituan", { ...summary, progress: "needs_confirmation" }).find(
      (stage) => stage.key === "merge",
    )?.state,
  ).toBe("pending");
  expect(
    requirementGroup("done", { ...summary, progress: "delivery_exception", synced: true }),
  ).toBe("attention");
  const meituanDone = {
    ...summary,
    synced: true,
    releasedServices: 0,
    changedServices: 1,
  };
  expect(deliveryStages("meituan", meituanDone).map((stage) => stage.state)).toEqual([
    "complete",
    "unknown",
    "complete",
    "unknown",
    "complete",
  ]);
  expect(requirementGroup("done", meituanDone)).toBe("done");
});

it("skips release for a confirmed PR-only Meituan delivery", () => {
  const summary = {
    revision: 1,
    progress: "awaiting_merge" as const,
    mergedPullRequests: 0,
    requiredPullRequests: 1,
    releasedServices: 0,
    changedServices: 0,
    synced: false,
    error: null,
  };
  expect(deliveryStages("meituan", summary).map((stage) => stage.state)).toEqual([
    "active",
    "unknown",
    "active",
    "skipped",
    "pending",
  ]);
  expect(
    deliveryStages("meituan", { ...summary, progress: "needs_confirmation" }).find(
      (stage) => stage.key === "release",
    )?.state,
  ).toBe("pending");
});

it("skips the release stage when release was skipped and gates ONES release actions", () => {
  const summary = {
    revision: 1,
    progress: "delivery_complete" as const,
    mergedPullRequests: 1,
    requiredPullRequests: 1,
    releasedServices: 0,
    changedServices: 1,
    synced: true,
    error: null,
    releaseSkipped: true,
  };
  const stages = deliveryStages("meituan", summary);
  expect(stages.map((stage) => stage.state)).toEqual([
    "complete",
    "unknown",
    "complete",
    "skipped",
    "complete",
  ]);
  expect(stages.find((stage) => stage.key === "release")?.detailLabel).toBeUndefined();
  expect(canManageMeituanRelease("meituan", { progress: "awaiting_plan" })).toBe(true);
  expect(canManageMeituanRelease("meituan", { progress: "awaiting_release" })).toBe(true);
  expect(canManageMeituanRelease("meituan", { progress: "partially_released" })).toBe(true);
  expect(
    canManageMeituanRelease("meituan", { progress: "awaiting_plan", releaseSkipped: true }),
  ).toBe(false);
  expect(canManageMeituanRelease("meituan", { progress: "awaiting_plan", synced: true })).toBe(
    false,
  );
  expect(canManageMeituanRelease("meituan", { progress: "needs_confirmation" })).toBe(false);
  expect(canManageMeituanRelease("meituan", { progress: "awaiting_merge" })).toBe(false);
  expect(canManageMeituanRelease("meituan", { progress: "delivery_complete" })).toBe(false);
  expect(canManageMeituanRelease("github", { progress: "awaiting_plan" })).toBe(false);
  expect(canManageMeituanRelease("meituan", undefined)).toBe(false);
});

it("distinguishes direct MCM, superseded MCM, Plus live commit, and skipped releases", () => {
  const releasedSummary = {
    revision: 1,
    progress: "partially_released" as const,
    mergedPullRequests: 1,
    requiredPullRequests: 1,
    releasedServices: 1,
    changedServices: 1,
    synced: false,
    error: null,
  };
  const releaseStage = (summary: Parameters<typeof deliveryStages>[1]) =>
    deliveryStages("meituan", summary).find((stage) => stage.key === "release");
  expect(releaseStage({ ...releasedSummary, releaseVerificationSource: "direct_mcm" })).toEqual({
    key: "release",
    label: "Release",
    state: "complete",
  });
  expect(releaseStage({ ...releasedSummary, releaseVerificationSource: "superseded_mcm" })).toEqual(
    {
      key: "release",
      label: "Release",
      state: "complete",
      detailLabel: "Via other release",
    },
  );
  expect(
    releaseStage({ ...releasedSummary, releaseVerificationSource: "plus_live_commit" }),
  ).toEqual({
    key: "release",
    label: "Release",
    state: "complete",
    detailLabel: "Via other release",
  });
  expect(releaseStage(releasedSummary)).toEqual({
    key: "release",
    label: "Release",
    state: "complete",
  });
  expect(
    releaseStage({
      ...releasedSummary,
      releasedServices: 0,
      progress: "delivery_complete",
      synced: true,
      releaseSkipped: true,
      releaseVerificationSource: "superseded_mcm",
    }),
  ).toEqual({ key: "release", label: "Release", state: "skipped" });
});

it("parses MCM plan IDs from bare input and URLs", () => {
  expect(parseMcmPlanIdInput("1139671")).toBe("1139671");
  expect(parseMcmPlanIdInput("  #1139671 ")).toBe("1139671");
  expect(parseMcmPlanIdInput("MCM #1139671")).toBe("1139671");
  expect(parseMcmPlanIdInput("https://mcm.mws.sankuai.com/#/mine/plan/detail/1139671")).toBe(
    "1139671",
  );
  expect(parseMcmPlanIdInput("https://mcm.mws.sankuai.com/plan/1139671")).toBe("1139671");
  expect(parseMcmPlanIdInput("https://mcm.mws.sankuai.com/plan/1139671?from=message")).toBe(
    "1139671",
  );
  expect(parseMcmPlanIdInput("https://mcm.mws.sankuai.com/plan?planId=1139671")).toBe("1139671");
  expect(parseMcmPlanIdInput("https://mcm.mws.sankuai.com/detail?id=1139671")).toBe("1139671");
  expect(parseMcmPlanIdInput("")).toBeNull();
  expect(parseMcmPlanIdInput("not a plan")).toBeNull();
  expect(parseMcmPlanIdInput("0")).toBeNull();
  expect(parseMcmPlanIdInput("0123")).toBeNull();
  expect(parseMcmPlanIdInput("MCM #")).toBeNull();
  expect(parseMcmPlanIdInput("https://mcm.mws.sankuai.com/plan/detail/0")).toBeNull();
});

it("shortens commit SHAs to seven trimmed characters", () => {
  expect(shortCommitSha(null)).toBeNull();
  expect(shortCommitSha(undefined)).toBeNull();
  expect(shortCommitSha("   ")).toBeNull();
  expect(shortCommitSha("  abcdef1234567890  ")).toBe("abcdef1");
  expect(shortCommitSha("abc")).toBe("abc");
});

const task = (patch: Partial<WorkItem> = {}): WorkItem => ({
  id: WorkItemId.make("task"),
  projectId: ProjectId.make("project"),
  title: "Fix login",
  description: "",
  constraints: [],
  acceptanceCriteria: [],
  specRevision: 1,
  version: 1,
  status: "todo",
  priority: "P2",
  archived: false,
  sources: [],
  executions: [],
  submission: null,
  acceptedAt: null,
  createdAt: "2026-11-09T00:00:00.000Z",
  updatedAt: "2026-11-09T00:00:00.000Z",
  ...patch,
});

it("binds checks and protection to the inspected repository and rejects unsafe check paths", () => {
  const target = {
    repoKey: ".",
    repoIdentity: { kind: "remote" as const, canonicalId: "example.org/org/repo" },
  };
  const draft = verificationDefaults("Tests");
  const check = { ...draft.checks[0]!, command: "test --all", mustContain: " ok\npassed" };
  const spec = buildVerificationSpec(target, { ...draft, checks: [check] });
  expect(spec?.checks[0]).toMatchObject({
    repoKey: ".",
    outputGuards: { mustContain: [" ok", "passed"] },
  });
  const optimized = {
    ...spec!,
    optimization: {
      metricCheckId: check.id,
      direction: "maximize" as const,
      extractor: { type: "json_path" as const, path: "metrics.total" },
      targetValue: 0,
    },
  };
  const restored = verificationDraftFromSpec(optimized);
  expect(buildVerificationSpec(target, restored)).toEqual(optimized);
  expect(
    buildVerificationSpec(target, { ...restored, checks: [{ ...check, id: "other" }] }),
  ).toBeNull();
  expect(spec?.protectedPaths).toContainEqual({ repoKey: ".", pattern: "**/package.json" });
  expect(buildVerificationSpec(target, { ...draft, checks: [check, check] })).toBeNull();
  for (const patch of [
    { cwd: "../other" },
    { cwd: "/tmp" },
    { id: "../test" },
    { timeoutSeconds: 4 },
    { mustContain: "1\n2\n3\n4\n5" },
  ])
    expect(
      buildVerificationSpec(target, { ...draft, checks: [{ ...check, ...patch }] }),
    ).toBeNull();
});

it("round-trips approved combined checks, service commands and per-repository protections without retargeting them", () => {
  const repositories = ["api", "web"].map((repoKey) => ({
    repoKey,
    readOnly: repoKey === "web",
    repoIdentity: { kind: "local" as const, canonicalId: repoKey },
  }));
  const draft = verificationDefaults("Tests");
  const check = { ...draft.checks[0]!, command: "test --all", repoKey: "web" };
  const spec = buildVerificationSpec(repositories, {
    ...draft,
    checks: [check, { ...check, id: "contract", repoKey: null }],
    services: [
      {
        rowKey: "row",
        id: "api",
        name: "API",
        repoKey: "api",
        command: "start",
        readiness: { type: "tcp", portOffset: 1 },
        startupTimeoutSeconds: 30,
      },
    ],
    protectedPaths: "shared",
    repositoryPatterns: new Map([["api", "specific"]]),
  });
  expect(spec?.protectedPaths).toEqual([
    { repoKey: "api", pattern: "shared" },
    { repoKey: "api", pattern: "specific" },
  ]);
  const restored = verificationDraftFromSpec(spec!);
  expect(buildVerificationSpec(repositories, restored)).toEqual(spec);
  expect(buildVerificationSpec([repositories[0]!], restored)).toBeNull();
  expect(buildVerificationSpec([repositories[1]!], restored)).toBeNull();
});

it("keeps a verification backlink on its execution host and hides it on older hosts", () => {
  const workItemId = WorkItemId.make("same-item");
  const thread = {
    environmentId: EnvironmentId.make("linked"),
    verificationRun: { runId: VerificationRunId.make("run"), workItemId },
  };
  expect(verificationTaskLink(thread, { verifiedRuns: true })).toEqual({
    detailEnvironmentId: thread.environmentId,
    workItemId,
  });
  expect(verificationTaskLink(thread, {})).toBeNull();
  expect(verificationTaskLink(thread, { verifiedRuns: false })).toBeNull();
});

it("rechecks the original evidence after a failed retry but never accepts stale, paused or superseded work", () => {
  const runId = VerificationRunId.make("passed");
  const attemptId = VerificationAttemptId.make("verified");
  const verifiedAt = task().createdAt;
  const verification = {
    runId,
    status: "passed",
    mode: "agent_loop",
    specRevision: 1,
    attemptCount: 1,
    maxAttempts: 5,
    stale: false,
    staleReason: null,
    latestReasonCode: null,
    repoCount: 1,
    parentRunId: null,
    verifiedAttemptId: attemptId,
    verifiedBundleSha: "candidate",
    updatedAt: verifiedAt,
    threadId: null,
  } as const;
  const item = task({
    status: "in_review",
    verification,
    delivery: {
      issue: {
        provider: "github",
        repository: "acme/app",
        id: "1",
        url: "https://github.com/acme/app/issues/1",
      },
      scope: {
        revision: 1,
        confirmedRevision: null,
        requiredPullRequests: [],
        changedServices: [],
      },
      evidence: { pullRequests: [], releases: [], planIds: [], anomaly: null },
    },
    submission: {
      summary: "review",
      executionIds: [],
      artifacts: [],
      createdAt: verifiedAt,
      specRevision: 1,
      verificationEvidence: {
        runId,
        attemptId,
        specHash: "spec",
        verifiedAt,
        manifest: {
          schemaVersion: 1,
          baselineBundleSha: "base",
          candidateBundleSha: "candidate",
          repoSnapshots: [],
        },
      },
    },
  });
  expect(verificationReview(item).canAccept).toBe(true);
  const parallel = {
    ...item,
    submission: {
      ...item.submission!,
      verificationEvidence: {
        ...item.submission!.verificationEvidence!,
        requiresTrackSelection: true,
      },
    },
  };
  expect(verificationReview(parallel).canAccept).toBe(false);
  expect(verificationReview(parallel, "track-B").canAccept).toBe(true);
  expect(verificationReview(item).canStart).toBe(false);
  expect(verificationReview({ ...item, submission: null, status: "in_progress" }).canStart).toBe(
    true,
  );
  const retry = {
    ...verification,
    status: "failed",
    mode: "verify_only",
    runId: VerificationRunId.make("retry"),
    parentRunId: runId,
    stale: true,
    staleReason: "workspace_changed",
  } as const;
  expect(verificationReview({ ...item, verification: retry })).toMatchObject({
    canAccept: false,
    reverifyParent: runId,
  });
  expect(
    verificationReview({
      ...item,
      verification: { ...retry, status: "cancelled", stale: false, staleReason: null },
    }),
  ).toMatchObject({
    canAccept: false,
    reverifyParent: runId,
  });
  expect(
    verificationProgress(
      { ...verification, status: "paused", attemptCount: 2, latestReasonCode: "no_changes" },
      undefined,
    ).attemptCount,
  ).toBe(2);
  expect(
    verificationProgress(
      {
        ...verification,
        status: "paused",
        attemptCount: 0,
        latestReasonCode: "protected_path_changed",
      },
      undefined,
    ).attemptCount,
  ).toBe(1);
  for (const patch of [
    { status: "paused" },
    { status: "stopping" },
    { staleReason: "spec_changed" },
    { specRevision: 2 },
  ] as const)
    expect(verificationReview({ ...item, verification: { ...retry, ...patch } })).toMatchObject({
      canAccept: false,
      reverifyParent: undefined,
    });
  expect(workItemVerificationActive({ verification: { ...verification, status: "paused" } })).toBe(
    true,
  );
  expect(workItemVerificationActive({ verification: { ...verification, status: "passed" } })).toBe(
    false,
  );
  expect(
    workItemBlockedByVerification({
      status: "in_review",
      hasVerificationEvidence: true,
      verification: { ...retry, status: "cancelled" },
    }),
  ).toBe(true);
  expect(
    workItemBlockedByVerification({
      status: "in_review",
      hasVerificationEvidence: true,
      verification: { ...retry, status: "failed" },
    }),
  ).toBe(true);
  expect(
    workItemBlockedByVerification({
      status: "in_review",
      verification,
    }),
  ).toBe(false);
  expect(
    workItemBlockedByVerification({
      status: "in_review",
      verification: { ...retry, status: "passed" },
    }),
  ).toBe(false);
  expect(
    workItemBlockedByVerification({
      status: "todo",
      verification: { ...verification, status: "failed" },
    }),
  ).toBe(false);
  const spec = buildVerificationSpec(
    { repoKey: ".", repoIdentity: { kind: "local", canonicalId: "/repo/.git" } },
    {
      ...verificationDefaults("Tests"),
      checks: [
        {
          id: "unit.test_1",
          name: "Tests",
          command: "npm test",
          cwd: "pkg",
          timeoutSeconds: 60,
          mustContain: "PASS",
          mustNotContain: "SKIP",
        },
        {
          id: "workspace-check",
          name: "Workspace",
          repoKey: null,
          command: "echo ok",
          cwd: "",
          timeoutSeconds: 30,
          mustContain: "",
          mustNotContain: "",
        },
      ],
    },
  );
  expect(spec).not.toBeNull();
  expect(spec?.checks[1]?.repoKey).toBeNull();
  expect(
    buildVerificationSpec(
      { repoKey: ".", repoIdentity: { kind: "local", canonicalId: "/repo/.git" } },
      verificationDraftFromSpec(spec!),
    ),
  ).toEqual(spec);
});

it("submits only selected successful results for the current specification", () => {
  const current = WorkItemExecutionId.make("current");
  const previous = WorkItemExecutionId.make("previous");
  const failed = WorkItemExecutionId.make("failed");
  const cancelled = WorkItemExecutionId.make("cancelled");
  const running = WorkItemExecutionId.make("running");
  const unselected = WorkItemExecutionId.make("unselected");
  const missing = WorkItemExecutionId.make("missing");
  const selected = [previous, failed, cancelled, running, missing, current];
  const item = {
    specRevision: 2,
    executions: [
      { id: previous, specRevision: 1, status: "completed" },
      { id: current, specRevision: 2, status: "completed" },
      { id: failed, specRevision: 2, status: "failed" },
      { id: cancelled, specRevision: 2, status: "cancelled" },
      { id: running, specRevision: 2, status: "running" },
      { id: unselected, specRevision: 2, status: "completed" },
    ],
  } satisfies Parameters<typeof selectWorkItemResultIds>[0];

  expect(selectWorkItemResultIds(item, selected)).toEqual([current]);
  expect(selectWorkItemResultIds({ ...item, specRevision: 3 }, selected)).toEqual([]);
});

it("keeps the owner's change request in a continuation draft", () => {
  const prompt = buildWorkItemContinuePrompt(
    task({
      specRevision: 2,
      reviewFeedback: "Keep existing credentials and verify remote login.",
    }),
  );
  expect(prompt).toContain("Specification revision: 2");
  expect(prompt).toContain("Keep existing credentials and verify remote login.");
});

it("keeps the newest task when live pages overlap during a move between cursors", () => {
  const previous = task();
  const edited = task({ version: 2, status: "in_progress", updatedAt: "2026-11-09T00:01:00.000Z" });
  const runtimeUpdate = task({
    version: 2,
    status: "in_progress",
    updatedAt: "2026-11-09T00:02:00.000Z",
  });
  const other = task({ id: WorkItemId.make("other") });
  expect(
    mergeWorkItemPages([
      { items: [runtimeUpdate] },
      { items: [previous, other] },
      { items: [edited] },
    ]),
  ).toEqual([runtimeUpdate, other]);
  expect(
    mergeWorkItemPages([
      { items: [previous] },
      { items: [edited] },
      { items: [runtimeUpdate, other] },
    ]),
  ).toEqual([runtimeUpdate, other]);
});

it("reuses a failed dispatch identity but keeps an explicit additional dispatch independent", () => {
  const retryCommands = new Map<string, CommandId>();
  const input: WorkItemCommandInput = {
    type: "create",
    commandId: CommandId.make("first"),
    projectId: ProjectId.make("project"),
    title: "Task",
    description: "",
    constraints: [],
    acceptanceCriteria: [],
    priority: "P2",
    sources: [],
  };
  const original = prepareWorkItemCommandRetry(input, retryCommands, "intent-a");
  const retried = prepareWorkItemCommandRetry(
    { ...input, commandId: CommandId.make("retry") },
    retryCommands,
    "intent-a",
  );
  expect(retried.input.commandId).toBe(original.input.commandId);
  const additional = prepareWorkItemCommandRetry(
    { ...input, commandId: CommandId.make("additional") },
    retryCommands,
    "intent-b",
  );
  expect(additional.input.commandId).toBe("additional");
  retryCommands.delete(original.key);
  const afterSuccess = prepareWorkItemCommandRetry(
    { ...input, commandId: CommandId.make("after-success") },
    retryCommands,
    "intent-a",
  );
  expect(afterSuccess.input.commandId).toBe("after-success");
});

it("reuses a verification command identity only for the same host and intent key", () => {
  const retries = new Map<string, CommandId>();
  const startKey = JSON.stringify(["start", EnvironmentId.make("env-a"), { workItemId: "task" }]);
  const original = prepareVerificationCommandRetry(retries, startKey, CommandId.make("first"));
  const retried = prepareVerificationCommandRetry(retries, startKey, CommandId.make("retry"));
  expect(retried.commandId).toBe(original.commandId);
  const otherHost = prepareVerificationCommandRetry(
    retries,
    JSON.stringify(["start", EnvironmentId.make("env-b"), { workItemId: "task" }]),
    CommandId.make("other-host"),
  );
  expect(otherHost.commandId).toBe("other-host");
  expect(
    prepareVerificationCommandRetry(
      retries,
      JSON.stringify(["reverify", EnvironmentId.make("env-a"), { parentRunId: "run" }]),
      CommandId.make("reverify"),
    ).commandId,
  ).toBe("reverify");
  retries.delete(original.key);
  expect(prepareVerificationCommandRetry(retries, startKey, CommandId.make("next")).commandId).toBe(
    "next",
  );
});

it("merges issue sources and local tasks without duplicating tracked issues", () => {
  const projectId = ProjectId.make("project");
  const local = { ...task(), executionCount: 1, activeExecutionCount: 1 };
  const issue = {
    id: "12",
    url: "https://github.com/org/repo/issues/12",
    title: "External issue",
    state: "Open",
    stateCategory: "todo" as const,
    type: "Issue",
    assignees: [],
    priority: "",
    updatedAt: local.updatedAt,
  };
  const result = {
    groups: [
      {
        source: { provider: "github" as const, host: "github.com", scope: "org/repo" },
        projectIds: [projectId],
        issues: [issue],
        hasMore: false,
      },
    ],
    failures: [],
  };
  const tracked = {
    ...local,
    id: WorkItemId.make("tracked"),
    issue: {
      provider: "github" as const,
      id: issue.id,
      host: "github.com",
      repository: "org/repo",
      number: "12",
      url: issue.url,
    },
  };
  const meituan = {
    groups: [
      {
        ...result.groups[0]!,
        source: { provider: "meituan" as const, host: "mep.sankuai.com", scope: "123" },
        issues: [
          { ...issue, url: "https://mep.sankuai.com/ones/123/12", title: "ONES requirement" },
        ],
      },
    ],
    failures: [],
  };
  expect(mergeRequirementEntries([result, meituan], [local, tracked], new Map())).toHaveLength(3);
  const entries = mergeRequirementEntries([result, result], [local, tracked], new Map());
  expect(entries.map((entry) => entry.key).sort()).toEqual([issue.url, "local:task"].sort());
  expect(entries.find((entry) => entry.kind === "local")?.group).toBe("todo");
  expect(mergeRequirementEntries([], [local], new Map(), { source: "github" })).toEqual([]);
  expect(
    mergeRequirementEntries([], [{ ...tracked, archived: true }], new Map(), {
      archived: true,
    }).map((entry) => entry.key),
  ).toEqual(["local:tracked"]);
  expect(mergeRequirementEntries([], [tracked], new Map()).map((entry) => entry.key)).toEqual([
    "local:tracked",
  ]);
  expect(
    mergeRequirementEntries([], [{ ...tracked, archived: true }], new Map(), {
      archived: true,
      source: "github",
    }).map((entry) => entry.key),
  ).toEqual(["local:tracked"]);
  expect(
    mergeRequirementEntries([], [{ ...tracked, archived: true }], new Map(), {
      archived: true,
      source: "meituan",
    }),
  ).toEqual([]);
  expect(
    mergeRequirementEntries([result], [local], new Map(), { source: "local" }).map(
      (entry) => entry.key,
    ),
  ).toEqual(["local:task"]);
  expect(mergeRequirementEntries([], [local], new Map(), { query: "LOGIN" })).toHaveLength(1);
  expect(mergeRequirementEntries([], [local], new Map(), { query: "missing" })).toEqual([]);
  expect(
    mergeRequirementEntries([result], [{ ...local, archived: true }], new Map(), {
      archived: true,
    }).map((entry) => entry.key),
  ).toEqual(["local:task"]);
  expect(
    mergeRequirementEntries([], [{ ...local, status: "in_review" }], new Map())[0]?.group,
  ).toBe("active");
  const awaitingRelease = {
    ...task(),
    executionCount: 0,
    activeExecutionCount: 0,
    status: "done" as const,
    deliverySummary: {
      revision: 1,
      progress: "awaiting_release" as const,
      mergedPullRequests: 1,
      requiredPullRequests: 1,
      releasedServices: 0,
      changedServices: 1,
      synced: false,
      error: null,
    },
  };
  expect(requirementGroup(awaitingRelease.status, awaitingRelease.deliverySummary)).toBe("release");
  const pendingReview = {
    ...tracked,
    status: "in_review" as const,
    hasVerificationEvidence: true,
    deliverySummary: {
      ...awaitingRelease.deliverySummary,
      progress: "delivery_complete" as const,
      synced: true,
    },
  };
  const rejected = {
    ...pendingReview,
    status: "in_progress" as const,
    hasVerificationEvidence: false,
    deliveryAcceptanceRequired: true,
  };
  expect(workItemBlockedByVerification(rejected)).toBe(false);
  expect(mergeRequirementEntries([], [rejected], new Map())[0]?.group).toBe("active");
  const byIssue = new Map([[issue.url, pendingReview]]);
  expect(mergeRequirementEntries([result], [pendingReview], byIssue)[0]?.group).toBe("active");
  expect(mergeRequirementEntries([], [pendingReview], byIssue)[0]?.group).toBe("active");
  expect(
    mergeRequirementEntries([], [{ ...pendingReview, status: "done" }], byIssue)[0]?.group,
  ).toBe("done");
  expect(
    mergeRequirementEntries([], [awaitingRelease], new Map(), { issueState: "closed" }).map(
      (entry) => entry.key,
    ),
  ).toEqual(["local:task"]);
  expect(mergeRequirementEntries([], [awaitingRelease], new Map(), { issueState: "open" })).toEqual(
    [],
  );
});

it("gives distinct keys and disambiguated labels to same-team Linear create targets across projects", () => {
  const targets = trackerCreateTargets({
    viewers: {},
    trackers: [
      {
        tracker: "linear" as never,
        host: "linear.app",
        projectCount: 2,
        capabilities: {
          create: true,
          edit: true,
          comment: true,
          labels: true,
          assignees: true,
          reactions: true,
          templates: true,
          linkedPullRequests: true,
          events: true,
          search: true,
        },
        configured: true,
        detail: null,
      },
    ],
    entries: [],
    errors: [],
    nextCursors: {},
    scopes: [
      {
        projectId: ProjectId.make("p-acme"),
        tracker: "linear" as never,
        host: "linear.app",
        scope: "ENG",
      },
      {
        projectId: ProjectId.make("p-globex"),
        tracker: "linear" as never,
        host: "linear.app",
        scope: "ENG",
      },
    ],
  });
  expect(targets).toHaveLength(2);
  expect(new Set(targets.map(trackerCreateTargetKey)).size).toBe(2);
  const projects = [
    { id: ProjectId.make("p-acme"), title: "Acme App" },
    { id: ProjectId.make("p-globex"), title: "Globex App" },
  ];
  expect(targets.map((target) => trackerCreateTargetLabel(target, targets, projects))).toEqual([
    "Linear · ENG (Acme App)",
    "Linear · ENG (Globex App)",
  ]);
  const sameTitleProjects = [
    { id: ProjectId.make("p-acme"), title: "App", workspaceRoot: "/work/acme/app" },
    { id: ProjectId.make("p-globex"), title: "App", workspaceRoot: "/work/globex/app" },
  ];
  expect(
    targets.map((target) => trackerCreateTargetLabel(target, targets, sameTitleProjects)),
  ).toEqual(["Linear · ENG (App · /work/acme/app)", "Linear · ENG (App · /work/globex/app)"]);
});

it("formats GitHub, GitLab, and Meituan pull request URLs as short repository references", () => {
  expect(pullRequestLabel("https://github.com/acme/app/pull/1")).toBe("app #1");
  expect(pullRequestLabel("https://github.com/acme/app/pulls/2")).toBe("app #2");
  expect(pullRequestLabel("https://gitlab.example.com/group/repo/-/merge_requests/42")).toBe(
    "repo #42",
  );
  expect(
    pullRequestLabel("https://dev.sankuai.com/code/repo-detail/sa/beidou-bigdata/pr/118"),
  ).toBe("beidou-bigdata #118");
  expect(
    pullRequestLabel("https://dev.sankuai.com/code/repo-detail/sa/beidou-bigdata/pr/118/overview"),
  ).toBe("beidou-bigdata #118");
  expect(
    pullRequestLabel("https://code.sankuai.com/projects/FE/repos/t3-demo/pull-requests/101"),
  ).toBe("t3-demo #101");
});

it("computes Meituan default development end date in Asia/Shanghai and skips weekends", () => {
  expect(defaultMeituanDevEndDate(DateTime.makeUnsafe("2026-12-07T02:00:00Z"))).toBe("2026-12-11");
  expect(defaultMeituanDevEndDate(DateTime.makeUnsafe("2026-12-11T10:00:00Z"))).toBe("2026-12-11");
  expect(defaultMeituanDevEndDate(DateTime.makeUnsafe("2026-12-11T17:00:00Z"))).toBeNull();
  expect(defaultMeituanDevEndDate(DateTime.makeUnsafe("2026-12-06T16:30:00Z"))).toBe("2026-12-11");
  expect(
    formatWorkItemDraftBody({
      description: "Fix issue form",
      constraints: ["No side chat"],
      acceptanceCriteria: ["Works on all providers"],
    }),
  ).toBe(
    "Fix issue form\n\nConstraints\n- No side chat\n\nAcceptance criteria\n- Works on all providers",
  );
});

it("translates known verification diagnostic messages and leaves unknown messages intact", () => {
  expect(
    verificationDiagnosticLabel(
      "Model output reached the token limit (max_output_tokens). Check the model or gateway output limit.",
      (key) => `translated:${key}`,
    ),
  ).toMatch(/^translated:/);
  expect(
    verificationDiagnosticLabel(
      "Verification executor encountered an infrastructure error.",
      (key) => `translated:${key}`,
    ),
  ).toMatch(/^translated:/);
  expect(
    verificationDiagnosticLabel(
      "The provider rejected the request parameters.",
      (key) => `translated:${key}`,
    ),
  ).toMatch(/^translated:/);
  expect(
    verificationDiagnosticLabel("Custom historical pause message.", (key) => `translated:${key}`),
  ).toBe("Custom historical pause message.");
  for (const protoKey of ["constructor", "toString", "__proto__"]) {
    expect(verificationDiagnosticLabel(protoKey, (key) => `translated:${key}`)).toBe(protoKey);
  }
});
