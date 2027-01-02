import { describe, expect, it } from "@effect/vitest";
import {
  CheckpointRef,
  DEFAULT_BASELINE_TEST_PRESET_VERSION,
  DEFAULT_VERIFICATION_BUDGET,
  DEFAULT_VERIFICATION_PROTECTED_PATHS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  VerificationError,
  VerificationReasonCode,
  VerificationRunId,
  WorkItemId,
  type VerificationRepoSnapshot,
  type VerificationSpec,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { resolveReview } from "./VerificationBlindReview.ts";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Store from "./VerificationStore.ts";
import optimizationMigration from "../persistence/Migrations/241_VerificationOptimization.ts";
import repoTracksMigration from "../persistence/Migrations/237_VerificationRepoTracks.ts";
import reviewMigration from "../persistence/Migrations/242_VerificationBlindReview.ts";
import parallelMigration from "../persistence/Migrations/243_VerificationParallelTracks.ts";
import migration from "../persistence/Migrations/230_VerificationRuns.ts";
import { decideVerificationAttempt, formatReworkFeedback } from "./decide.ts";
import {
  safeFailureMessage,
  sanitizeParallelTrackDiagnostic,
  summarizeExecutorProviderFailure,
  VERIFICATION_FAILURE_SUMMARIES,
} from "./VerificationExecutor.ts";
import {
  computeCandidateBundleSha,
  computeRepoIdentitiesHash,
  computeRepoKeyHash,
  computeSpecHash,
  normalizeVerificationSpec,
} from "./hash.ts";
import { extractMetric, improvesMetric, reachedTarget } from "./optimization.ts";
import { evaluateVerificationScope } from "./scopeGuard.ts";

const api = { repoKey: "api", repoIdentity: { kind: "remote", canonicalId: "A" } } as const;
const web = {
  repoKey: "web",
  repoIdentity: { kind: "local", canonicalId: "B" },
  readOnly: true,
} as const;
const check = {
  id: "unit",
  name: "Unit tests",
  repoKey: "api",
  command: "vp test",
  timeoutSeconds: 30,
};
const spec: VerificationSpec = {
  digestVersion: 1,
  repositories: [api, web],
  checks: [check],
  protectedPaths: DEFAULT_VERIFICATION_PROTECTED_PATHS.map((pattern) => ({
    repoKey: "api",
    pattern,
  })),
  protectBaselineTests: true,
  baselineTestPresetVersion: DEFAULT_BASELINE_TEST_PRESET_VERSION,
  requireChanges: true,
  budget: DEFAULT_VERIFICATION_BUDGET,
};

describe("verification approval and evidence", () => {
  it.effect(
    "interrupts a timed-out review and only reuses matching terminal evidence on recovery",
    () =>
      Effect.gen(function* () {
        const threadId = ThreadId.make("review-thread");
        const recorded = {
          reviewThreadId: threadId,
          verdict: "pass",
          summary: "OK",
          durationMs: 1,
          findings: [],
        } as const;
        const started = yield* Deferred.make<void>();
        let attempts = 0;
        let active = false;
        const execute = Effect.gen(function* () {
          attempts++;
          active = true;
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never;
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              active = false;
            }),
          ),
        );
        const timed = yield* resolveReview(threadId, null, false, 30000, execute).pipe(
          Effect.flip,
          Effect.forkChild,
        );
        yield* Deferred.await(started);
        yield* TestClock.adjust("30 seconds");
        expect((yield* Fiber.join(timed)).reasonCode).toBe("review_unavailable");
        expect(active).toBe(false);
        expect(yield* resolveReview(threadId, recorded, true, 0, execute)).toEqual(recorded);
        for (const result of [null, { ...recorded, reviewThreadId: ThreadId.make("other") }]) {
          const error = yield* Effect.flip(resolveReview(threadId, result, true, 30000, execute));
          expect(error.reasonCode).toBe("review_unavailable");
        }
        expect(attempts).toBe(1);
      }),
  );
  it("binds each repo key to its identity and tree, independent of order and checkpoint commits", () => {
    const swapped = [
      { ...api, repoIdentity: web.repoIdentity },
      { ...web, repoIdentity: api.repoIdentity },
    ];
    const hash = computeRepoIdentitiesHash([api, web]);
    expect(computeRepoIdentitiesHash([web, api])).toBe(hash);
    expect(computeRepoIdentitiesHash(swapped)).not.toBe(hash);
    const snapshots: VerificationRepoSnapshot[] = [api, web].map(
      ({ repoKey, repoIdentity }, index) => ({
        repoKey,
        repoIdentity,
        baseCommitSha: "a".repeat(40),
        baselineTreeSha: "b".repeat(40),
        candidateCommitSha: "c".repeat(40),
        candidateTreeSha: String(index).repeat(40),
        checkpointRef: CheckpointRef.make(
          "refs/t3/verification/run/" + computeRepoKeyHash(repoKey) + "/attempt-1",
        ),
      }),
    );
    const bundle = computeCandidateBundleSha(snapshots);
    expect(
      computeCandidateBundleSha(
        snapshots.toReversed().map((row) => ({ ...row, candidateCommitSha: "d".repeat(40) })),
      ),
    ).toBe(bundle);
    expect(
      computeCandidateBundleSha(
        snapshots.map((row, i) => ({ ...row, repoIdentity: swapped[i]!.repoIdentity })),
      ),
    ).not.toBe(bundle);
    expect(
      computeCandidateBundleSha(
        snapshots.map((row, i) => ({
          ...row,
          candidateTreeSha: snapshots[1 - i]!.candidateTreeSha,
        })),
      ),
    ).not.toBe(bundle);
    expect(computeRepoKeyHash("../api")).toMatch(/^[a-f0-9]{16}$/);
  });

  it("normalizes equivalent specs and binds command order, exact literals and permissions", () => {
    const hash = (overrides: Partial<VerificationSpec>) =>
      computeSpecHash({
        projectId: ProjectId.make("project"),
        spec: { ...spec, ...overrides },
      });
    const blindReview = {
      enabled: true,
      modelSelection: { instanceId: ProviderInstanceId.make("reviewer"), model: "review" },
      timeoutSeconds: 180,
    };
    expect(hash({ blindReview: { ...blindReview, enabled: false } })).toBe(hash({}));
    expect(hash({ blindReview })).not.toBe(hash({}));
    expect(hash({ blindReview })).not.toBe(
      hash({ blindReview: { ...blindReview, timeoutSeconds: 30 } }),
    );
    expect(hash({ blindReview })).not.toBe(
      hash({
        blindReview: {
          ...blindReview,
          modelSelection: { ...blindReview.modelSelection, model: "other" },
        },
      }),
    );
    const second = { ...check, id: "lint", command: "vp run check" };
    const expected = hash({ checks: [check, second] });
    expect(
      hash({
        checks: [
          {
            ...check,
            name: "Renamed",
            cwd: "./",
            repoKey: " api ",
            outputGuards: { mustContain: [], mustNotContain: [] },
          },
          second,
        ],
        repositories: [web, api, { ...api, repoKey: " api " }],
        protectedPaths: [...spec.protectedPaths.toReversed(), spec.protectedPaths[0]!],
      }),
    ).toBe(expected);
    expect(hash({ checks: [second, check] })).not.toBe(expected);
    expect(hash({ checks: [{ ...check, command: "vp test --help" }, second] })).not.toBe(expected);
    expect(
      hash({
        checks: [
          { ...check, outputGuards: { mustContain: ["ok.* "], mustNotContain: [] } },
          second,
        ],
      }),
    ).not.toBe(expected);
    expect(hash({ repositories: [api, { ...web, readOnly: false }] })).not.toBe(hash({}));
    expect(
      normalizeVerificationSpec({ ...spec, checks: [{ ...check, cwd: "./pkg//./api/" }] }).checks[0]
        ?.cwd,
    ).toBe("pkg/api");
  });

  it("preserves P0 single-checkout approvals and binds service ports, probes, commands and working directories", () => {
    const single = {
      ...spec,
      repositories: [{ ...api, repoKey: "." }],
      checks: [{ ...check, repoKey: "." }],
      protectedPaths: [],
    };
    const hash = (value: VerificationSpec) =>
      computeSpecHash({ projectId: ProjectId.make("project"), spec: value });
    expect(hash(single)).toBe("ad900da9af33d9d615d51b5b3748ad1150b76260ee7aec16768e9e0f51853e22");
    expect(hash({ ...single, services: [] })).toBe(hash(single));
    const service = {
      id: "api",
      name: "API",
      repoKey: "api",
      command: "start",
      readiness: { type: "http", portOffset: 1, path: "/health" },
      startupTimeoutSeconds: 10,
    } as const;
    const combined = { ...spec, checks: [{ ...check, repoKey: null }], services: [service] };
    expect(hash({ ...combined, services: [{ ...service, name: "Other label", cwd: "./" }] })).toBe(
      hash(combined),
    );
    for (const change of [
      { cwd: "pkg" },
      { command: "other" },
      { repoKey: "web" },
      { startupTimeoutSeconds: 11 },
      { readiness: { ...service.readiness, path: "/other" } },
      { readiness: { ...service.readiness, portOffset: 2 } },
    ]) {
      expect(hash({ ...combined, services: [{ ...service, ...change }] })).not.toBe(hash(combined));
    }
    for (const change of [
      { cwd: "../web" },
      { id: "base" },
      { repoKey: "other" },
      { readiness: { ...service.readiness, path: "//remote" } },
    ])
      expect(() => hash({ ...combined, services: [{ ...service, ...change }] })).toThrow(
        VerificationError,
      );
    expect(() => hash({ ...combined, services: [service, { ...service, id: "second" }] })).toThrow(
      VerificationError,
    );
  });

  it("refuses ambiguous targets, dangling references and cwd traversal before approval", () => {
    for (const override of [
      { repositories: [api, { ...web, repoKey: "api" }] },
      { checks: [check, { ...check, id: " unit " }] },
      { checks: [{ ...check, repoKey: "other" }] },
      { protectedPaths: [{ repoKey: "other", pattern: "**" }] },
      ...["../pkg", "src/../pkg", "/tmp", "./C:/tmp", "pkg\\..\\tmp"].map((cwd) => ({
        checks: [{ ...check, cwd }],
      })),
    ]) {
      expect(() => normalizeVerificationSpec({ ...spec, ...override })).toThrow(VerificationError);
    }
  });
});

describe("metric verification", () => {
  const optimization = {
    metricCheckId: "unit",
    extractor: { type: "json_path", path: "metrics.p95Ms" },
    direction: "maximize",
    minImprovementDelta: 2,
    targetValue: 95,
  } as const;

  it("binds the extraction and comparison rules to approval and rejects dangling or unsafe extractors", () => {
    const hash = (value: VerificationSpec) =>
      computeSpecHash({ projectId: ProjectId.make("project"), spec: value });
    const approved = hash({ ...spec, optimization });
    expect(approved).not.toBe(hash(spec));
    for (const change of [
      { targetValue: 90 },
      { minImprovementDelta: 1 },
      { direction: "minimize" as const },
      { extractor: { type: "json_path" as const, path: "metrics.total" } },
    ])
      expect(hash({ ...spec, optimization: { ...optimization, ...change } })).not.toBe(approved);
    expect(() =>
      hash({ ...spec, optimization: { ...optimization, metricCheckId: "absent" } }),
    ).toThrow(VerificationError);
    for (const pattern of ["(", "x".repeat(201)])
      expect(() =>
        hash({
          ...spec,
          optimization: { ...optimization, extractor: { type: "regex", pattern, group: 1 } },
        }),
      ).toThrow(VerificationError);
  });

  it.live("extracts only finite values and cuts off malicious patterns", () =>
    Effect.gen(function* () {
      const read = (text: string) => extractMetric(optimization.extractor, Buffer.from(text));
      expect(yield* read('{"metrics":{"p95Ms":0}}')).toBe(0);
      for (const text of ['{"metrics":{"p95Ms":"90"}}', '{"metrics":{"p95Ms":1e999}}', "NaN", "{}"])
        expect(yield* read(text)).toBeNull();
      expect(
        yield* extractMetric(
          { type: "regex", pattern: "(a+)+$", group: 1 },
          Buffer.from("a".repeat(60000) + "!"),
        ),
      ).toBeNull();
      expect(improvesMetric(optimization, 91, 90)).toBe(false);
      expect(improvesMetric(optimization, 92, 90)).toBe(true);
      expect(reachedTarget(optimization, 95)).toBe(true);
    }),
  );
});

describe("verification scope", () => {
  const added = { repoKey: "api", status: "added", isSymlink: false } as const;
  it("allows new tests and catches replacements, mode changes and the deleted side of renames", () => {
    const paths = [
      "foo.test.ts",
      "foo_test.go",
      "src/a.test.ts",
      "a.spec.js",
      "pkg/a_test.go",
      "test_api.py",
      "pkg/api_test.py",
    ];
    const additions = paths.map((path) => ({ ...added, path }));
    const diffs = [
      ...additions,
      ...additions.map((row) => ({ ...row, status: "modified" as const })),
      { ...added, path: "old.test.ts", status: "deleted" },
      { ...added, path: "renamed.ts" },
      { ...added, path: "mode.spec.ts", status: "mode_changed" },
      { ...added, path: "link.test.ts", status: "modified", isSymlink: true },
    ] as const;
    const scope = evaluateVerificationScope({ spec, diffs });
    expect(scope.hasWritableRepoChanges).toBe(true);
    expect(scope.violatedPaths.map((entry) => entry.path)).toEqual([
      ...paths,
      "old.test.ts",
      "mode.spec.ts",
      "link.test.ts",
    ]);
    expect(
      evaluateVerificationScope({ spec: { ...spec, protectBaselineTests: false }, diffs })
        .violatedPaths,
    ).toEqual([]);
  });

  it("protects config globs even for additions and never counts a read-only diff as writable", () => {
    const changes = ["package.json", ".hidden/vitest.config.ts", ".github/workflows/test.yml"];
    const scope = evaluateVerificationScope({
      spec,
      diffs: changes.map((path) => ({ ...added, path })),
    });
    expect(scope.violatedPaths.map((entry) => entry.path)).toEqual(changes);
    const readOnly = evaluateVerificationScope({
      spec,
      diffs: [{ ...added, repoKey: "web", path: "src/index.ts" }],
    });
    expect(readOnly.violatedPaths).toEqual([{ repoKey: "web", path: "src/index.ts" }]);
    expect(readOnly.hasWritableRepoChanges).toBe(false);
  });
});

describe("verification decisions", () => {
  const state = {
    mode: "agent_loop",
    previousReasonCode: null,
    attemptCount: 2,
    consecutiveCodeFailures: 1,
    budget: DEFAULT_VERIFICATION_BUDGET,
    nowMs: 1,
    deadlineMs: 2,
  } as const;
  it("only retries code failures and never sends verify-only runs back to the agent", () => {
    const decisions = {
      check_failed: "rework",
      review_rejected: "rework",
      review_unavailable: "pause",
      check_timed_out: "rework",
      output_guard_failed: "rework",
      no_changes: "rework",
      protected_path_changed: "pause",
      workspace_changed: "pause",
      candidate_incomplete: "pause",
      environment_blocked: "pause",
      checkpoint_unavailable: "pause",
      executor_interfered: "pause",
      crash_during_check: "pause",
      infrastructure_error: "pause",
      approval_revoked: "stop",
      spec_changed: "stop",
      budget_exhausted: "stop",
      cancelled: "stop",
    } as const satisfies Record<VerificationReasonCode, string>;
    for (const reasonCode of VerificationReasonCode.literals) {
      const expected = decisions[reasonCode];
      expect(decideVerificationAttempt({ ...state, reasonCode })).toEqual({
        decision: expected,
        reasonCode,
        consecutiveCodeFailures: expected === "rework" ? 2 : 1,
      });
      if (expected === "pause") {
        expect(
          decideVerificationAttempt({
            ...state,
            reasonCode,
            attemptCount: state.budget.maxAttempts,
          }),
        ).toMatchObject({ decision: "pause", reasonCode });
      }
      expect(
        decideVerificationAttempt({ ...state, mode: "verify_only", reasonCode }).decision,
      ).toBe(expected === "pause" ? "pause" : "stop");
    }
    expect(
      decideVerificationAttempt({ ...state, mode: "verify_only", reasonCode: null }).decision,
    ).toBe("accept_for_review");
  });

  it("pauses repeated failures and stops retrying at either budget limit", () => {
    const failure = { ...state, reasonCode: "check_failed" } as const;
    expect(
      decideVerificationAttempt({
        ...state,
        previousReasonCode: "no_changes",
        reasonCode: "no_changes",
      }).decision,
    ).toBe("pause");
    expect(decideVerificationAttempt({ ...failure, consecutiveCodeFailures: 2 }).decision).toBe(
      "pause",
    );
    for (const exhausted of [
      { nowMs: state.deadlineMs },
      { attemptCount: state.budget.maxAttempts },
    ]) {
      expect(decideVerificationAttempt({ ...failure, ...exhausted })).toMatchObject({
        decision: "stop",
        reasonCode: "budget_exhausted",
      });
    }
    expect(
      decideVerificationAttempt({
        ...state,
        attemptCount: state.budget.maxAttempts,
        reasonCode: null,
      }).decision,
    ).toBe("accept_for_review");
  });

  it("bounds feedback and quotes log output and repository paths", () => {
    const feedback = formatReworkFeedback({
      decisionMessage: null,
      reasonCode: "check_failed",
      violatedPaths: [{ repoKey: "api", path: "package.json" }],
      checks: Array.from({ length: 8 }, (_, i) => ({
        checkId: String(i),
        passed: false,
        exitCode: 1,
        timedOut: false,
        outputGuardFailed: false,
        durationMs: 3,
        logTail: "x".repeat(3000) + "\nfailed",
      })),
    });
    expect(feedback.length).toBeLessThanOrEqual(6000);
    expect(feedback).toContain('Check "0": exit 1');
    expect(feedback).toContain("api/package.json");
    expect(feedback).toContain("\\nfailed");
  });
});

it.effect("migration 230 keeps paused runs exclusive and frees the work item on completion", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`PRAGMA foreign_keys = ON`;
    yield* migration;
    const insert = (id: string, status: string) => sql`
      INSERT INTO verification_runs (
        id, request_key, work_item_id, project_id, repo_identities_hash, mode,
        spec_revision, digest_version, spec_hash, frozen_spec_json, status, deadline_at, started_at, updated_at
      ) VALUES (${id}, ${id}, 'item', 'project', 'repos', 'agent_loop', 1, 1, 'spec', '{}', ${status}, 'end', 'start', 'start')
    `;
    yield* insert("first", "paused");
    expect(yield* Effect.isFailure(insert("second", "queued"))).toBe(true);
    yield* sql`UPDATE verification_runs SET status = 'passed' WHERE id = 'first'`;
    yield* insert("second", "queued");
    expect(yield* Effect.isFailure(insert("third", "checking"))).toBe(true);
    const attempt = (id: string) => sql`
      INSERT INTO verification_attempts (id, run_id, sequence, phase, started_at)
      VALUES (${id}, 'second', 1, 'editing', 'start')
    `;
    yield* attempt("a");
    yield* reviewMigration;
    yield* sql`UPDATE verification_runs SET status = 'reviewing' WHERE id = 'second'`;
    expect(yield* Effect.isFailure(insert("third", "checking"))).toBe(true);
    yield* parallelMigration;
    yield* sql`INSERT INTO verification_parallel_tracks
      (track_id,run_id,label,thread_id,participant_json,status,started_at)
      VALUES ('a','second','A','one','{}','checking','start')`;
    expect(yield* Effect.isFailure(insert("third", "queued"))).toBe(true);
    expect(yield* Effect.isFailure(attempt("b"))).toBe(true);
    yield* sql`DELETE FROM verification_runs WHERE id = 'second'`;
    expect(yield* sql`SELECT id FROM verification_attempts`).toEqual([]);
    expect(yield* sql`SELECT track_id FROM verification_parallel_tracks`).toEqual([]);
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
);

it.effect(
  "serializes active runs, replays requests, and projects one latest summary per task",
  () =>
    Effect.gen(function* () {
      yield* migration;
      yield* repoTracksMigration;
      yield* reviewMigration;
      const store = yield* Store.VerificationStore;
      const workItemId = WorkItemId.make("task");
      const input = {
        id: VerificationRunId.make("first"),
        workItemId,
        mode: "agent_loop",
        spec,
        projectId: ProjectId.make("project"),
        specRevision: 1,
        requestKey: "first",
        deadlineAt: "2026-12-01T10:00:00.000Z",
      } as const;
      expect(yield* store.listActiveRunsForRecovery()).toEqual([]);
      const run = yield* store.createRun(input);
      yield* optimizationMigration;
      expect(yield* store.getRun(run.id)).toEqual(run);
      const second = { ...input, id: VerificationRunId.make("second"), requestKey: "second" };
      expect(yield* store.createRun({ ...input, id: second.id })).toEqual(run);
      const cas = {
        runId: run.id,
        expectedVersion: run.version,
        expectedStatus: run.status,
        patch: { status: "paused" },
      } as const;
      const paused = yield* store.transitionRun(cas);
      expect((yield* Effect.flip(store.transitionRun(cas))).code).toBe("conflict");
      expect(
        (yield* Effect.flip(store.transitionRun({ ...cas, expectedVersion: paused.version }))).code,
      ).toBe("conflict");
      expect(yield* store.listActiveRunsForRecovery()).toEqual([paused]);
      expect((yield* Effect.flip(store.createRun(second))).code).toBe("conflict");
      const stopping = yield* store.transitionRun({
        ...cas,
        expectedVersion: paused.version,
        expectedStatus: "paused",
        patch: { status: "stopping" },
      });
      expect((yield* Effect.flip(store.createRun(second))).code).toBe("conflict");
      expect(yield* store.listActiveRunsForRecovery()).toEqual([stopping]);
      yield* store.transitionRun({
        ...cas,
        expectedVersion: stopping.version,
        expectedStatus: "stopping",
        patch: { status: "cancelled" },
      });
      const latest = yield* store.createRun(second);
      const other = yield* store.createRun({
        ...input,
        id: VerificationRunId.make("other"),
        workItemId: WorkItemId.make("other"),
        requestKey: "other",
      });
      const summaries = yield* store.getLatestSummariesByWorkItemIds([
        workItemId,
        other.workItemId,
      ]);
      expect(summaries.size).toBe(2);
      expect(summaries.get(workItemId)).toMatchObject({
        runId: latest.id,
        status: "queued",
        repoCount: 2,
        maxAttempts: spec.budget.maxAttempts,
        stale: false,
      });
      expect(yield* store.getLatestRunForWorkItem(workItemId)).toEqual(latest);
      expect(yield* store.getActiveRunForWorkItem(workItemId)).toEqual(latest);
    }).pipe(
      Effect.provide(
        Store.layer.pipe(Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" }))),
      ),
    ),
);

describe("VerificationExecutor failure diagnostics", () => {
  it("maps known provider failures to safe fixed summaries without echoing raw payloads", () => {
    expect(
      summarizeExecutorProviderFailure({
        class: "unknown",
        message: "Incomplete response returned, reason: max_output_tokens",
        code: null,
        retryable: false,
      }),
    ).toBe(VERIFICATION_FAILURE_SUMMARIES.maxOutputTokens);
    expect(
      summarizeExecutorProviderFailure({
        class: "provider_error",
        message:
          "Thread belongs to a different Codex connection. Authorization: Bearer sk-secret1234567890123456",
        code: null,
        retryable: false,
      }),
    ).toBe(VERIFICATION_FAILURE_SUMMARIES.connectionMismatch);
    expect(
      summarizeExecutorProviderFailure({
        class: "usage_limit",
        message: "Quota exhausted",
        code: "rate_limit",
        retryable: true,
      }),
    ).toBe(VERIFICATION_FAILURE_SUMMARIES.usageLimit);
    expect(
      summarizeExecutorProviderFailure({
        class: "transport_error",
        message: "ECONNREFUSED https://secret-host.internal/api?token=abc",
        code: null,
        retryable: true,
      }),
    ).toBe(VERIFICATION_FAILURE_SUMMARIES.transportError);
    expect(
      summarizeExecutorProviderFailure({
        class: "permission_error",
        message: "401 Unauthorized",
        code: null,
        retryable: false,
      }),
    ).toBe(VERIFICATION_FAILURE_SUMMARIES.permissionError);
    expect(
      summarizeExecutorProviderFailure({
        class: "validation_error",
        message: "Unsupported parameter: max_output_tokens must be <= 4096",
        code: null,
        retryable: false,
      }),
    ).toBe(VERIFICATION_FAILURE_SUMMARIES.validationError);
    expect(
      summarizeExecutorProviderFailure({
        class: "provider_error",
        message: "Provider instance is disabled.",
        code: null,
        retryable: false,
      }),
    ).toBe(VERIFICATION_FAILURE_SUMMARIES.providerDisabled);
    expect(
      summarizeExecutorProviderFailure({
        class: "usage_limit",
        message: "Rate limit exceeded for max_output_tokens",
        code: null,
        retryable: true,
      }),
    ).toBe(VERIFICATION_FAILURE_SUMMARIES.usageLimit);
    expect(
      summarizeExecutorProviderFailure({
        class: "provider_error",
        message: "Invalid request: max_output_tokens exceeds the model limit",
        code: null,
        retryable: false,
      }),
    ).toBe(VERIFICATION_FAILURE_SUMMARIES.infrastructureFallback);
    expect(
      summarizeExecutorProviderFailure({
        class: "provider_error",
        message: "Unsupported reasoning parameter: max_output_tokens",
        code: null,
        retryable: false,
      }),
    ).toBe(VERIFICATION_FAILURE_SUMMARIES.infrastructureFallback);
    expect(
      summarizeExecutorProviderFailure({
        class: "provider_error",
        message: "Provider instance codex-main is disabled for this project.",
        code: null,
        retryable: false,
      }),
    ).toBe(VERIFICATION_FAILURE_SUMMARIES.providerDisabled);
    expect(
      sanitizeParallelTrackDiagnostic(VERIFICATION_FAILURE_SUMMARIES.infrastructureFallback),
    ).toBe(VERIFICATION_FAILURE_SUMMARIES.parallelInfrastructureFallback);
    expect(sanitizeParallelTrackDiagnostic(VERIFICATION_FAILURE_SUMMARIES.validationError)).toBe(
      VERIFICATION_FAILURE_SUMMARIES.parallelValidationError,
    );
    expect(
      sanitizeParallelTrackDiagnostic(
        "Failed\nAuthorization: Bearer sk-secret1234567890123456\nhttps://example.com?token=abc",
      ),
    ).not.toMatch(/sk-secret1234567890123456|token=abc|\n/);
    expect(
      summarizeExecutorProviderFailure({
        class: "unknown",
        message:
          'Raw stack\nBearer sk-secret1234567890123456\n{"api_key":"topsecret","url":"https://example.com/a?key=1"}',
        code: null,
        retryable: false,
      }),
    ).toBe(VERIFICATION_FAILURE_SUMMARIES.infrastructureFallback);
    expect(summarizeExecutorProviderFailure(null)).toBe(
      VERIFICATION_FAILURE_SUMMARIES.infrastructureFallback,
    );
  });

  it("sanitizes verification errors and maps launch/disabled tags safely", () => {
    const sanitized = safeFailureMessage(
      "infrastructure_error",
      new VerificationError({
        code: "execution",
        reasonCode: "infrastructure_error",
        message:
          "Gateway failed\nAuthorization: Bearer topsecret-token\nhttps://example.com/p?api_key=123456 " +
          "x".repeat(300),
      }),
    );
    expect(sanitized).not.toContain("\n");
    expect(sanitized).not.toContain("topsecret-token");
    expect(sanitized).not.toContain("api_key=123456");
    expect(sanitized.length).toBeLessThanOrEqual(240);
    expect(
      safeFailureMessage("environment_blocked", {
        _tag: "ThreadManagementProviderInstanceDisabledError",
      }),
    ).toBe(VERIFICATION_FAILURE_SUMMARIES.providerDisabled);
    expect(
      safeFailureMessage("environment_blocked", {
        _tag: "ThreadLaunchError",
        operation: "run-setup-script",
        cause: new Error("sensitive cause"),
      }),
    ).toBe("Project setup script failed while preparing the verification worktree.");
  });
});
