import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { SourceControlProviderKind } from "@t3tools/contracts";

import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import { KnownWorkflowRuns, type KnownWorkflowRun } from "./gitHubConditionalChecks.ts";
import type {
  GitHubPullRequestCore,
  GitHubPullRequestSearchItem,
} from "./gitHubPullRequestJson.ts";
import { gitHubViewerPermissions, make } from "./GitHubPullRequestProvider.ts";

const mockGitHubPullRequestApi = Layer.mock(GitHubPullRequestApi.GitHubPullRequestApi);
/** The API with a policy that runs every call as it is: these tests map answers, not accounts. */
const mockApi = (api: Parameters<typeof mockGitHubPullRequestApi>[0]) =>
  Layer.merge(
    mockGitHubPullRequestApi({ getPullRequestChecks: () => Effect.succeed(null), ...api }),
    Layer.mock(GitHubRequestPolicy.GitHubRequestPolicy)({
      withRepositoryAccount: (_input, effect) => effect,
    }),
  );

const coreFields = {
  maintainerCanModify: true,
  canEditMaintainerEdits: false,
  reviewRequestTeams: [],
  checksTruncated: false,
  comparison: { behindBy: 0, viewerCanUpdate: true },
  viewerAccess: {
    canWrite: true,
    canTriage: true,
    canUpdate: true,
    didAuthor: false,
    mergeCapabilities: { merge: true, squash: true, rebase: true },
    autoMergeAllowed: true,
  },
};

it.effect("maps credential verification failures without relabeling operation failures", () =>
  Effect.gen(function* () {
    let verificationFails = true;
    let operations = 0;
    const provider = yield* make.pipe(
      Effect.provide(
        mockApi({
          revalidateChecks: (_input, read) => read,
          withVerifiedCredential: (_input, use) =>
            verificationFails
              ? Effect.fail(
                  new GitHubPullRequestApi.GitHubViewerLoginUnavailableError({
                    cwd: "/w",
                  }),
                )
              : use({ accountId: "123", viewer: "viewer", credentialFingerprint: "fingerprint" }),
        }),
      ),
    );
    const verify = provider.withVerifiedCredential;
    if (verify === undefined)
      return yield* Effect.die("credential verification was not implemented");
    const input = { cwd: "/w", host: "github.com" };
    const operation = () =>
      Effect.sync(() => {
        operations++;
      }).pipe(Effect.andThen(Effect.fail("operation-failed")));
    expect(yield* verify(input, operation).pipe(Effect.flip)).toMatchObject({
      _tag: "PullRequestProviderError",
      operation: "routeIdentity",
    });
    expect(operations).toBe(0);
    verificationFails = false;
    expect(yield* verify(input, operation).pipe(Effect.flip)).toBe("operation-failed");
    expect(operations).toBe(1);
  }),
);

it.effect.each([
  { status: 403, githubErrorTypes: [], reason: "forbidden" },
  { status: 503, githubErrorTypes: [], reason: "failed" },
  { status: 200, githubErrorTypes: ["FORBIDDEN"], reason: "forbidden" },
])("classifies GitHub response $status as $reason", ({ status, githubErrorTypes, reason }) =>
  Effect.gen(function* () {
    const provider = yield* make.pipe(
      Effect.provide(
        mockApi({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.fail(
              new GitHubRequestPolicy.GitHubApiResponseError({
                host: "github.com",
                operation: "detail",
                status,
                githubErrorTypes,
              }),
            ),
        }),
      ),
    );
    const error = yield* provider
      .getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      })
      .pipe(Effect.flip);
    expect(error.reason).toBe(reason);
  }),
);

describe("gitHubViewerPermissions", () => {
  it("offers everything to a viewer who can write to the repository", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: true,
        canDeleteBranch: true,
        canTriage: true,
        canUpdate: true,
        didAuthor: false,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: [
        "delete-branch",
        "merge",
        "enable-auto-merge",
        "disable-auto-merge",
        "revert",
        "approve-workflows",
        "ready",
        "draft",
        "close",
        "reopen",
      ],
      comment: true,
      resolve: true,
      stackRebase: true,
      verdicts: ["comment", "approve", "request-changes"],
      requestReviewers: true,
      labels: true,
    });
  });

  it("leaves a passer-by on a repository they can only read nothing but the review", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: false,
        canTriage: false,
        canUpdate: false,
        didAuthor: false,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: [],
      comment: true,
      resolve: false,
      verdicts: ["comment", "approve", "request-changes"],
      requestReviewers: false,
      labels: false,
    });
  });

  it("keeps an author's own pull request theirs to close, with read access and no more", () => {
    expect(
      gitHubViewerPermissions({
        canWrite: false,
        canTriage: false,
        canUpdate: true,
        didAuthor: true,
        autoMergeAllowed: true,
      }),
    ).toEqual({
      actions: ["ready", "draft", "close", "reopen"],
      comment: true,
      resolve: true,
      verdicts: ["comment"],
      requestReviewers: false,
      labels: false,
    });
  });

  it.effect("uses the permissions carried by the core read without a second request", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const detail = yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(detail.viewerPermissions).toEqual({
        maintainerEdits: false,
        actions: ["ready", "draft", "close", "reopen"],
        comment: true,
        resolve: false,
        verdicts: ["comment", "approve", "request-changes"],
        requestReviewers: false,
        labels: false,
      });
      expect(detail.workflowApprovalsRequired).toBeUndefined();
      expect(detail.checks).toContainEqual({
        name: "Workflow approval status",
        status: "action-required",
        description: "GitHub could not determine whether workflows are awaiting approval.",
        url: null,
        placeholder: true,
      });
      for (const fingerprint of ["broad", "restricted", "broad"]) {
        const scoped = yield* provider
          .getChangeRequest({
            cwd: "/w",
            repository: "acme/web",
            host: "github.com",
            number: 7,
          })
          .pipe(
            Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, {
              host: "github.com",
              token: Redacted.make("credential"),
              credentialFingerprint: fingerprint,
            }),
          );
        expect(scoped.mergeCapabilities.squash).toBe(fingerprint !== "restricted");
      }
    }).pipe(
      Effect.provide(
        mockApi({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.succeed({
              ...coreFields,
              comparison: null,
              viewerAccess: { ...coreFields.viewerAccess, canWrite: false, canTriage: false },
              number: 7,
              title: "Pull request 7",
              url: "https://github.com/acme/web/pull/7",
              author: null,
              isCrossRepository: true,
              headRepositoryOwner: null,
              headBranch: "feat/page",
              baseBranch: "main",
              state: "open" as const,
              isDraft: false,
              mergeability: "mergeable" as const,
              reviewDecision: null,
              additions: 1,
              deletions: 1,
              createdAt: "2026-07-01T00:00:00Z",
              updatedAt: "2026-07-02T00:00:00Z",
              reviewRequestLogins: [],
              hasTeamReviewRequest: false,
              checksState: null,
              labels: [],
              body: "",
              changedFiles: 1,
              mergedAt: null,
              closedAt: null,
              checks: [],
              comments: [],
              commits: [],
            }).pipe(
              Effect.flatMap((detail) =>
                GitHubRequestPolicy.PinnedGitHubCredential.pipe(
                  Effect.map((credential) => ({
                    ...detail,
                    viewerAccess: {
                      ...detail.viewerAccess,
                      mergeCapabilities: {
                        ...detail.viewerAccess.mergeCapabilities,
                        squash: credential?.credentialFingerprint !== "restricted",
                      },
                    },
                  })),
                ),
              ),
            ),
        }),
      ),
    ),
  );

  it.effect("keeps fork workflows awaiting approval out of the passing state", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const detail = yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      const readChecks = provider.getChangeRequestChecks;
      if (readChecks === undefined) return yield* Effect.die("checks read missing");
      expect(
        yield* readChecks({ cwd: "/w", repository: "acme/web", host: "github.com", number: 7 }),
      ).toEqual({
        state: detail.state,
        checks: detail.checks,
        workflowApprovalsRequired: 1,
        detail,
      });
      expect(detail.workflowApprovalsRequired).toBe(1);
      expect(detail.checks).toEqual([
        {
          name: "manual gate",
          status: "action-required",
          description: null,
          url: "https://example.com/manual-gate",
        },
        {
          name: "build",
          status: "success",
          description: null,
          url: null,
        },
        {
          name: "contributor tests",
          status: "action-required",
          description: "A maintainer must approve this workflow before it can run.",
          url: "https://github.com/acme/web/actions/runs/123",
        },
      ]);
    }).pipe(
      Effect.provide(
        mockApi({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () =>
            Effect.succeed({
              ...coreFields,
              number: 7,
              title: "Pull request 7",
              url: "https://github.com/acme/web/pull/7",
              author: null,
              isCrossRepository: true,
              headRepositoryOwner: "octocat",
              headSha: "abc123",
              headBranch: "feat/page",
              baseBranch: "main",
              state: "open",
              isDraft: false,
              mergeability: "mergeable",
              reviewDecision: null,
              additions: 1,
              deletions: 1,
              createdAt: "2026-07-01T00:00:00Z",
              updatedAt: "2026-07-02T00:00:00Z",
              reviewRequestLogins: [],
              hasTeamReviewRequest: false,
              checksState: "passing",
              labels: [],
              body: "",
              changedFiles: 1,
              mergedAt: null,
              closedAt: null,
              checks: [
                {
                  name: "manual gate",
                  status: "action-required",
                  description: null,
                  url: "https://example.com/manual-gate",
                },
                { name: "build", status: "success", description: null, url: null },
              ],
              comments: [],
              commits: [],
            }),
          listHeadWorkflowRuns: () => Effect.succeed({ unfinished: [], pullRequestRuns: [] }),
          listWorkflowRunsRequiringApproval: () =>
            Effect.succeed([
              {
                pullRequestNumbers: [7],
                id: 123,
                name: "contributor tests",
                url: "https://github.com/acme/web/actions/runs/123",
              },
            ]),
          getViewerAccess: () =>
            Effect.succeed({
              canWrite: true,
              canTriage: true,
              canUpdate: true,
              didAuthor: false,
              mergeCapabilities: { merge: true, squash: true, rebase: true },
              autoMergeAllowed: true,
            }),
        }),
      ),
    ),
  );
});

const openDetail = {
  ...coreFields,
  number: 7,
  title: "Pull request 7",
  url: "https://github.com/acme/web/pull/7",
  author: null,
  isCrossRepository: true,
  headRepositoryOwner: "acme",
  headSha: "abc123",
  headBranch: "feat/page",
  baseBranch: "main",
  state: "open" as const,
  isDraft: false,
  mergeability: "mergeable" as const,
  reviewDecision: null,
  additions: 1,
  deletions: 1,
  createdAt: "2026-07-01T00:00:00Z",
  updatedAt: "2026-07-02T00:00:00Z",
  reviewRequestLogins: [],
  hasTeamReviewRequest: false,
  checksState: null,
  labels: [],
  body: "",
  changedFiles: 1,
  mergedAt: null,
  closedAt: null,
  checks: [],
  comments: [],
  commits: [],
};

const sameRepositoryChecks = [
  { name: "CodeRabbit", status: "skipped" as const, description: null, url: null },
  {
    name: "lint",
    status: "pending" as const,
    description: null,
    url: "https://github.com/acme/web/actions/runs/201/job/1",
  },
];

it.effect("adds unstarted same-repository workflow runs as pending, not as approvals", () =>
  Effect.gen(function* () {
    const provider = yield* make;
    const input = { cwd: "/w", repository: "acme/web", host: "github.com", number: 7 };
    const detail = yield* provider.getChangeRequest(input);

    expect(detail.workflowApprovalsRequired).toBe(0);
    expect(detail.checks).toEqual([
      ...sameRepositoryChecks,
      {
        name: "CI",
        status: "pending",
        description: "This workflow run has not finished.",
        url: "https://github.com/acme/web/actions/runs/202",
      },
    ]);
    // Reading the checks alone keeps the same unfinished runs.
    const refreshed = yield* provider.getChangeRequestChecks!(input);
    expect(refreshed.checks).toEqual(detail.checks);
  }).pipe(
    Effect.provide(
      mockApi({
        revalidateChecks: (_input, read) => read,
        getPullRequestDetail: () =>
          Effect.succeed({ ...openDetail, isCrossRepository: false, checks: sameRepositoryChecks }),
        getPullRequestChecks: () =>
          Effect.succeed({
            state: "open",
            headSha: openDetail.headSha,
            checks: sameRepositoryChecks,
            workflowRuns: {
              awaitingApproval: false,
              unfinished: [
                {
                  pullRequestNumbers: [],
                  id: 201,
                  name: "Lint",
                  url: "https://github.com/acme/web/actions/runs/201",
                },
                {
                  pullRequestNumbers: [],
                  id: 202,
                  name: "CI",
                  url: "https://github.com/acme/web/actions/runs/202",
                },
              ],
            },
          }),
        // Run 201 is represented by its running job; run 202 is queued before any job exists.
        listHeadWorkflowRuns: () =>
          Effect.succeed({
            unfinished: [
              {
                pullRequestNumbers: [],
                id: 201,
                name: "Lint",
                url: "https://github.com/acme/web/actions/runs/201",
              },
              {
                pullRequestNumbers: [],
                id: 202,
                name: "CI",
                url: "https://github.com/acme/web/actions/runs/202",
              },
            ],
            pullRequestRuns: [],
          }),
        listWorkflowRunsRequiringApproval: () => Effect.succeed([]),
        getViewerAccess: () =>
          Effect.succeed({
            canWrite: true,
            canTriage: true,
            canUpdate: true,
            didAuthor: false,
            mergeCapabilities: { merge: true, squash: true, rebase: true },
            autoMergeAllowed: true,
          }),
      }),
    ),
  ),
);

it.effect(
  "shares complete head workflow runs via KnownWorkflowRuns and falls back when incomplete",
  () =>
    Effect.gen(function* () {
      const observedKnown: Array<{
        readonly headSha: string;
        readonly runs: ReadonlyArray<KnownWorkflowRun> | null;
      } | null> = [];
      let pullRequestRuns: ReadonlyArray<KnownWorkflowRun> | null = [
        {
          id: 301,
          status: "completed",
          conclusion: "action_required",
          head_branch: "feat/page",
          pull_requests: [{ number: 7 }],
        },
      ];
      const provider = yield* make.pipe(
        Effect.provide(
          mockApi({
            revalidateChecks: (_input, read) => read,
            getPullRequestDetail: () => Effect.succeed(openDetail),
            listHeadWorkflowRuns: () =>
              Effect.succeed({
                unfinished: [],
                pullRequestRuns,
              }),
            listWorkflowRunsRequiringApproval: () =>
              KnownWorkflowRuns.pipe(
                Effect.tap((known) => Effect.sync(() => void observedKnown.push(known))),
                Effect.as([]),
              ),
          }),
        ),
      );

      yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });
      pullRequestRuns = null;
      yield* provider.getChangeRequest({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(observedKnown).toEqual([
        {
          headSha: "abc123",
          runs: [
            {
              id: 301,
              status: "completed",
              conclusion: "action_required",
              head_branch: "feat/page",
              pull_requests: [{ number: 7 }],
            },
          ],
        },
        null,
      ]);
    }),
);

it.effect(
  "overlaps listHeadWorkflowRuns with getPullRequestDetail when an open headSha is known on non-cloud hosts",
  () =>
    Effect.gen(function* () {
      const ref = { cwd: "/w", repository: "acme/web", host: "ghe.example.com", number: 7 };
      let headRunsStarted = yield* Deferred.make<void>();
      const requestedHeadShas: Array<string> = [];
      let detailHeadSha = "abc123";
      let detailState: "open" | "merged" = "open";
      let summaryState: "open" | "closed" = "open";
      let waitForSpeculativeHeadRuns = true;

      const provider = yield* make.pipe(
        Effect.provide(
          mockApi({
            getPullRequestSummary: () =>
              Effect.succeed({
                number: 7,
                title: "Page",
                url: "https://github.com/acme/web/pull/7",
                author: null,
                headBranch: "feat/page",
                baseBranch: "main",
                state: summaryState,
                isDraft: false,
                mergeability: "mergeable" as const,
                additions: 1,
                deletions: 0,
                createdAt: "2026-07-01T00:00:00Z",
                updatedAt: "2026-07-02T00:00:00Z",
                reviewRequestLogins: [],
                hasTeamReviewRequest: false,
                labels: [],
                reviewDecision: null,
                checksState: null,
              }),
            getPullRequestWatchFingerprint: () =>
              Effect.succeed({
                status:
                  detailState === "open"
                    ? `OPEN MERGEABLE ${detailHeadSha}   0`
                    : `MERGED MERGEABLE ${detailHeadSha}   0`,
                remarks: "0  0  0",
              }),
            getPullRequestDetail: () =>
              Effect.gen(function* () {
                if (waitForSpeculativeHeadRuns) {
                  yield* Deferred.await(headRunsStarted);
                }
                return { ...openDetail, state: detailState, headSha: detailHeadSha };
              }),
            listHeadWorkflowRuns: ({ headSha }) =>
              Effect.gen(function* () {
                requestedHeadShas.push(headSha);
                yield* Deferred.succeed(headRunsStarted, undefined);
                return {
                  unfinished: [
                    {
                      pullRequestNumbers: [],
                      id: headSha === "abc123" ? 501 : 502,
                      name: `CI-${headSha}`,
                      url: `https://github.com/acme/web/actions/runs/${headSha}`,
                    },
                  ],
                  pullRequestRuns: [],
                };
              }),
            listWorkflowRunsRequiringApproval: () => Effect.succeed([]),
          }),
        ),
      );

      yield* provider.getChangeRequestWatchFingerprint!(ref);
      // An open summary that omits headSha must keep the previously cached open headSha hint.
      yield* provider.getChangeRequestSummary!(ref);
      const first = yield* provider.getChangeRequest(ref);
      expect(requestedHeadShas).toEqual(["abc123"]);
      expect(first.checks).toContainEqual(expect.objectContaining({ name: "CI-abc123" }));

      // If headSha moved since the cached hint, discard the speculative read and fetch the new head.
      headRunsStarted = yield* Deferred.make<void>();
      detailHeadSha = "def456";
      const second = yield* provider.getChangeRequest(ref);
      expect(requestedHeadShas).toEqual(["abc123", "abc123", "def456"]);
      expect(second.checks).toContainEqual(expect.objectContaining({ name: "CI-def456" }));

      // A closed summary clears the open head hint so the follow-up read skips speculation.
      waitForSpeculativeHeadRuns = false;
      summaryState = "closed";
      detailState = "merged";
      yield* provider.getChangeRequestSummary!(ref);
      yield* provider.getChangeRequest(ref);
      expect(requestedHeadShas).toEqual(["abc123", "abc123", "def456"]);

      // A merged fingerprint also clears any cached open head hint.
      detailState = "open";
      yield* provider.getChangeRequestWatchFingerprint!(ref);
      detailState = "merged";
      yield* provider.getChangeRequestWatchFingerprint!(ref);
      yield* provider.getChangeRequest(ref);
      expect(requestedHeadShas).toEqual(["abc123", "abc123", "def456"]);
    }),
);

it.effect(
  "skips listHeadWorkflowRuns when KnownWorkflowRuns already supplies unfinished runs for the head",
  () =>
    Effect.gen(function* () {
      let headRunsCalls = 0;
      const provider = yield* make.pipe(
        Effect.provide(
          mockApi({
            revalidateChecks: (_input, read) =>
              read.pipe(
                Effect.provideService(KnownWorkflowRuns, {
                  headSha: "abc123",
                  runs: [],
                  unfinished: [
                    {
                      pullRequestNumbers: [],
                      id: 401,
                      name: "Queued Build",
                      url: "https://github.com/acme/web/actions/runs/401",
                    },
                  ],
                }),
              ),
            getPullRequestDetail: () => Effect.succeed(openDetail),
            listHeadWorkflowRuns: () =>
              Effect.sync(() => {
                headRunsCalls += 1;
                return { unfinished: [], pullRequestRuns: [] };
              }),
            listWorkflowRunsRequiringApproval: () => Effect.succeed([]),
          }),
        ),
      );

      const checks = yield* provider.getChangeRequestChecks!({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(headRunsCalls).toBe(0);
      expect(checks.checks).toContainEqual({
        name: "Queued Build",
        status: "pending",
        description: "This workflow run has not finished.",
        url: "https://github.com/acme/web/actions/runs/401",
      });
      expect(checks.detail).toBeDefined();

      const cachedProvider = yield* make.pipe(
        Effect.provide(
          mockApi({
            revalidateChecks: () =>
              Effect.succeed({
                state: "open" as const,
                checks: [],
                workflowApprovalsRequired: 0,
              }),
          }),
        ),
      );
      const cachedChecks = yield* cachedProvider.getChangeRequestChecks!({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });
      expect(cachedChecks.detail).toBeUndefined();
    }),
);

it.effect(
  "skips REST workflow run reads when GraphQL checkSuites already supplied workflowRuns",
  () =>
    Effect.gen(function* () {
      let headRunsCalls = 0;
      let approvalCalls = 0;
      const provider = yield* make.pipe(
        Effect.provide(
          mockApi({
            revalidateChecks: (_input, read) => read,
            getPullRequestWatchFingerprint: () =>
              Effect.succeed({
                status: "OPEN MERGEABLE abc123   0",
                remarks: "0  0  0",
              }),
            getPullRequestDetail: () =>
              Effect.succeed({
                ...openDetail,
                workflowRuns: {
                  awaitingApproval: false,
                  unfinished: [
                    {
                      pullRequestNumbers: [],
                      id: 501,
                      name: "Queued GraphQL CI",
                      url: "https://github.com/acme/web/actions/runs/501",
                    },
                  ],
                },
              }),
            listHeadWorkflowRuns: () =>
              Effect.sync(() => {
                headRunsCalls += 1;
                return { unfinished: [], pullRequestRuns: [] };
              }),
            listWorkflowRunsRequiringApproval: () =>
              Effect.sync(() => {
                approvalCalls += 1;
                return [];
              }),
          }),
        ),
      );

      const ref = {
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      };
      // Caching an open headSha on github.com must not trigger a speculative REST read.
      yield* provider.getChangeRequestWatchFingerprint!(ref);
      const detail = yield* provider.getChangeRequest(ref);

      expect(headRunsCalls).toBe(0);
      expect(approvalCalls).toBe(0);
      expect(detail.workflowApprovalsRequired).toBe(0);
      expect(detail.checks).toContainEqual({
        name: "Queued GraphQL CI",
        status: "pending",
        description: "This workflow run has not finished.",
        url: "https://github.com/acme/web/actions/runs/501",
      });
    }),
);

it.effect(
  "speculates REST workflow runs on github.com only after a fallback and stops once GraphQL checkSuites recovers",
  () =>
    Effect.gen(function* () {
      const ref = { cwd: "/w", repository: "acme/web", host: "github.com", number: 7 };
      let headRunsStarted = yield* Deferred.make<void>();
      let inlineWorkflowRuns = false;
      let waitForSpeculation = false;
      let headRunsCalls = 0;

      const provider = yield* make.pipe(
        Effect.provide(
          mockApi({
            revalidateChecks: (_input, read) => read,
            getPullRequestDetail: () =>
              Effect.gen(function* () {
                if (waitForSpeculation) {
                  yield* Deferred.await(headRunsStarted);
                } else {
                  yield* Effect.yieldNow;
                }
                return {
                  ...openDetail,
                  ...(inlineWorkflowRuns
                    ? { workflowRuns: { awaitingApproval: false, unfinished: [] } }
                    : {}),
                };
              }),
            getPullRequestChecks: () =>
              Effect.succeed({
                state: "open" as const,
                headSha: "abc123",
                checks: [],
                workflowRuns: { awaitingApproval: false, unfinished: [] },
              }),
            listHeadWorkflowRuns: () =>
              Effect.gen(function* () {
                headRunsCalls += 1;
                yield* Deferred.succeed(headRunsStarted, undefined);
                return { unfinished: [], pullRequestRuns: [] };
              }),
            listWorkflowRunsRequiringApproval: () => Effect.succeed([]),
          }),
        ),
      );

      // First detail read has workflowRuns === undefined, recording the REST fallback for this PR.
      yield* provider.getChangeRequest(ref);
      expect(headRunsCalls).toBe(1);

      // Next detail read overlaps listHeadWorkflowRuns with getPullRequestDetail.
      headRunsStarted = yield* Deferred.make<void>();
      waitForSpeculation = true;
      yield* provider.getChangeRequest(ref);
      expect(headRunsCalls).toBe(2);

      // Once getPullRequestChecks succeeds via GraphQL checkSuites, clear the REST fallback hint.
      waitForSpeculation = false;
      inlineWorkflowRuns = true;
      yield* provider.getChangeRequestChecks!(ref);
      yield* provider.getChangeRequest(ref);
      expect(headRunsCalls).toBe(2);
    }),
);

describe("getViewerPermissions", () => {
  const layerWithDetail = (
    detail: Effect.Effect<GitHubPullRequestCore, GitHubPullRequestApi.GitHubPullRequestApiError>,
    onDetail: (allowReserve: boolean) => void = () => {},
  ) =>
    mockApi({
      revalidateChecks: (_input, read) => read,
      getPullRequestDetail: () =>
        SourceControlRateLimit.Interactive.pipe(
          Effect.tap((allowReserve) => Effect.sync(() => onDetail(allowReserve))),
          Effect.flatMap(() => detail),
        ),
      getViewerAccess: () => Effect.die("Unexpected access read"),
    });

  it.effect("answers access and update-branch from the one detail read", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const permissions = yield* provider.getViewerPermissions({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
      });

      expect(permissions.actions).toContain("merge");
      expect(permissions.actions).toContain("update-branch");
      expect(permissions.updateMethods).toEqual(["merge", "rebase"]);
      expect("headSha" in permissions).toBe(false);
    }).pipe(
      Effect.provide(
        layerWithDetail(
          Effect.succeed({ ...openDetail, comparison: { behindBy: 3, viewerCanUpdate: true } }),
        ),
      ),
    ),
  );

  it.effect("returns headSha only when includeHeadSha is true", () =>
    Effect.gen(function* () {
      const provider = yield* make;
      const fromAccess = yield* provider.getViewerPermissions({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
        includeUpdateBranch: false,
        includeHeadSha: true,
      });
      const fromDetail = yield* provider.getViewerPermissions({
        cwd: "/w",
        repository: "acme/web",
        host: "github.com",
        number: 7,
        includeHeadSha: true,
      });

      expect(fromAccess.headSha).toBe("light-head-sha");
      expect(fromDetail.headSha).toBe(openDetail.headSha);
    }).pipe(
      Effect.provide(
        mockApi({
          revalidateChecks: (_input, read) => read,
          getPullRequestDetail: () => Effect.succeed(openDetail),
          getViewerAccess: () =>
            Effect.succeed({
              canWrite: true,
              canTriage: true,
              canUpdate: true,
              didAuthor: false,
              autoMergeAllowed: true,
              headSha: "light-head-sha",
            }),
        }),
      ),
    ),
  );
});

describe("getChangeRequestActivity", () => {
  const readActivity = Effect.gen(function* () {
    const provider = yield* make;
    return yield* provider.getChangeRequestActivity({
      cwd: "/w",
      repository: "acme/web",
      host: "github.com",
      number: 7,
    });
  });

  const failingThreadRead = (error: GitHubPullRequestApi.GitHubPullRequestApiError) =>
    mockApi({
      getPullRequestActivity: () =>
        Effect.succeed({ author: null, comments: [], commits: [], truncated: false }),
      listReviewThreadComments: () => Effect.fail(error),
    });
  const retryAt = 1_900_000_000_000;

  it.effect.each([
    {
      name: "rate limit",
      error: new GitHubRequestPolicy.GitHubApiRateLimitError({
        host: "github.com",
        operation: "listReviewThreadComments",
        resource: "graphql",
        retryAt,
      }),
    },
    {
      name: "rate-limit pause",
      error: new SourceControlRateLimit.SourceControlRateLimitPausedError({
        provider: SourceControlProviderKind.make("github"),
        host: "github.com",
        resource: "graphql",
        retryAt,
      }),
    },
  ])("fails rate-limited when the review-thread read hits a $name", ({ error }) =>
    readActivity.pipe(
      Effect.flip,
      Effect.map((failure) =>
        expect(failure).toMatchObject({
          reason: "rate-limited",
          retryAt,
          rateLimitResource: "graphql",
        }),
      ),
      Effect.provide(failingThreadRead(error)),
    ),
  );

  it.effect(
    "keeps activity with truncated threads when the review-thread read fails otherwise",
    () =>
      readActivity.pipe(
        Effect.map((activity) => {
          expect(activity.reviewThreads).toEqual([]);
          expect(activity.reviewThreadsTruncated).toBe(true);
        }),
        Effect.provide(
          failingThreadRead(
            new GitHubRequestPolicy.GitHubApiResponseError({
              host: "github.com",
              operation: "listReviewThreadComments",
              status: 500,
            }),
          ),
        ),
      ),
  );
});

describe("listChangeRequests", () => {
  it.effect("counts a team review request as the viewer's only on search rows", () =>
    Effect.gen(function* () {
      const teamOnly = {
        number: 1,
        title: "Change",
        url: "https://github.com/acme/web/pull/1",
        author: null,
        headBranch: "feature",
        baseBranch: "main",
        state: "open" as const,
        isDraft: false,
        mergeability: "mergeable" as const,
        additions: 0,
        deletions: 0,
        createdAt: "2026-07-01T00:00:00Z",
        updatedAt: "2026-07-02T00:00:00Z",
        reviewRequestLogins: ["someone-else"],
        hasTeamReviewRequest: true,
        labels: [],
        reviewDecision: null,
        checksState: null,
      };
      const list = (continues: boolean, involvement: "all" | "reviewing") =>
        make.pipe(
          Effect.provide(
            mockApi({
              listPullRequests: () =>
                Effect.succeed({ items: [teamOnly], truncated: false, continues }),
            }),
          ),
          Effect.flatMap((provider) =>
            provider.listChangeRequests({
              cwd: "/w",
              host: "github.com",
              repository: "acme/web",
              state: "open",
              involvement,
              viewer: "Viewer",
              limit: 50,
            }),
          ),
        );
      const searched = yield* list(true, "reviewing");
      expect(searched.items[0]!.reviewRequestLogins).toEqual(["someone-else", "Viewer"]);
      const all = yield* list(true, "all");
      expect(all.items[0]!.reviewRequestLogins).toEqual(["someone-else"]);
      // The listing fallback keeps any team's request; it cannot say the team is the viewer's.
      const listed = yield* list(false, "reviewing");
      expect(listed.items[0]!.reviewRequestLogins).toEqual(["someone-else"]);
    }),
  );
});

describe("listChangeRequestsAcross", () => {
  const searched = (repository: string): GitHubPullRequestSearchItem => ({
    repository,
    number: 1,
    title: "Change",
    url: `https://github.com/${repository}/pull/1`,
    author: null,
    headBranch: "feature",
    baseBranch: "main",
    state: "open" as const,
    isDraft: false,
    mergeability: "mergeable" as const,
    additions: 0,
    deletions: 0,
    createdAt: "2026-07-01T00:00:00Z",
    updatedAt: "2026-07-02T00:00:00Z",
    reviewRequestLogins: [],
    hasTeamReviewRequest: false,
    labels: [],
    reviewDecision: null,
    checksState: null,
  });
  const across = {
    cwd: "/w",
    host: "github.com",
    repositories: ["acme/web", "acme/docs"],
    state: "open" as const,
    involvement: "all" as const,
    viewer: "viewer",
    limit: 50,
  };
  it.effect(
    "rechecks only unresolved open rows on both list paths and isolates missing answers",
    () =>
      Effect.gen(function* () {
        const item = { ...searched("acme/web"), nodeId: "web", mergeability: "unknown" as const };
        const items = [
          item,
          { ...item, repository: "acme/docs", nodeId: "docs" },
          { ...item, number: 2, nodeId: "closed", state: "closed" as const },
          { ...searched("acme/web"), number: 3, nodeId: "known" },
          { ...item, number: 4, nodeId: "retargeted" },
        ];
        const reads: Array<ReadonlyArray<string>> = [];
        const provider = yield* make.pipe(
          Effect.provide(
            mockApi({
              listPullRequests: () =>
                Effect.succeed({ items: [item], truncated: true, continues: false }),
              searchPullRequests: () => Effect.succeed({ items, truncated: false }),
              listMergeability: ({ ids }) => {
                reads.push(ids);
                return Effect.succeed(
                  ids
                    .filter((id) => id !== "docs")
                    .reverse()
                    .map((id) => ({
                      __typename: "PullRequest" as const,
                      id,
                      state: "OPEN" as const,
                      mergeable: "CONFLICTING" as const,
                      headRefName: item.headBranch,
                      baseRefName: id === "retargeted" ? "release" : item.baseBranch,
                      updatedAt: item.updatedAt,
                    })),
                );
              },
            }),
          ),
        );
        const search = yield* provider.listChangeRequestsAcross!(across).pipe(Effect.forkChild);
        const list = yield* provider
          .listChangeRequests({ ...across, repository: item.repository })
          .pipe(Effect.forkChild);
        yield* TestClock.adjust("6 seconds");
        expect((yield* Fiber.join(search)).items.map((row) => row.mergeability)).toEqual([
          "conflicting",
          "unknown",
          "unknown",
          "mergeable",
          "unknown",
        ]);
        expect(yield* Fiber.join(list)).toMatchObject({
          items: [{ mergeability: "conflicting" }],
          truncated: true,
          continues: false,
        });
        expect(reads).toEqual(expect.arrayContaining([["web"], ["web", "docs", "retargeted"]]));
        expect(reads).toHaveLength(2);
      }),
  );

  it.effect("keeps the page and completed batches when a mergeability read stalls", () =>
    Effect.gen(function* () {
      const items = Array.from({ length: 101 }, (_, index) => ({
        ...searched("acme/web"),
        number: index + 1,
        nodeId: String(index),
        mergeability: "unknown" as const,
      }));
      const provider = yield* make.pipe(
        Effect.provide(
          mockApi({
            listPullRequests: () => Effect.succeed({ items, truncated: false, continues: true }),
            listMergeability: ({ ids }) =>
              ids.length > 1
                ? Effect.never
                : Effect.succeed([
                    {
                      __typename: "PullRequest" as const,
                      id: "100",
                      state: "OPEN" as const,
                      mergeable: "CONFLICTING" as const,
                      headRefName: "feature",
                      baseRefName: "main",
                      updatedAt: "2026-07-02T00:00:00Z",
                    },
                  ]),
          }),
        ),
      );
      const read = yield* provider
        .listChangeRequests({ ...across, repository: "acme/web", limit: 101 })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("3 seconds");
      const page = yield* Fiber.join(read);
      expect(page.items).toHaveLength(101);
      expect(page.items[0]?.mergeability).toBe("unknown");
      expect(page.items[100]?.mergeability).toBe("conflicting");
    }),
  );

  type Search = Parameters<
    GitHubPullRequestApi.GitHubPullRequestApi["Service"]["searchPullRequests"]
  >[0];
  // Pages answer in turn; a one-repository check for any pull request answers from `covered`.
  const providerAnswering = (input: {
    readonly pages: Array<GitHubPullRequestApi.GitHubPullRequestSearchBatch>;
    readonly covered?: (repository: string) => boolean;
    readonly checks?: Array<string>;
  }) =>
    make.pipe(
      Effect.provide(
        mockApi({
          searchPullRequests: (search: Search) => {
            if (search.state !== "all") return Effect.succeed(input.pages.shift()!);
            const repository = search.repositories[0]!;
            input.checks?.push(repository);
            return input.covered === undefined
              ? Effect.fail(
                  new GitHubPullRequestApi.GitHubViewerLoginUnavailableError({ cwd: search.cwd }),
                )
              : Effect.succeed({
                  items: input.covered(repository) ? [searched(repository)] : [],
                  truncated: false,
                });
          },
        }),
      ),
      Effect.map((provider) => provider.listChangeRequestsAcross!),
    );

  it.effect("believes silence about a repository search covers, and checks it once", () =>
    Effect.gen(function* () {
      const checks: Array<string> = [];
      const read = yield* providerAnswering({
        pages: [
          { items: [searched("acme/web")], truncated: false },
          { items: [searched("acme/web")], truncated: false },
        ],
        covered: () => true,
        checks,
      });
      expect((yield* read(across)).unresolved).toEqual([]);
      expect((yield* read(across)).unresolved).toEqual([]);
      expect(checks).toEqual(["acme/docs"]);
    }),
  );

  it.effect("skips searchCoverage checks for query and cursor reads", () =>
    Effect.gen(function* () {
      const checks: Array<string> = [];
      const page = { items: [searched("acme/web")], truncated: false };
      const read = yield* providerAnswering({
        pages: [page, page, page],
        covered: (repository) => repository !== "acme/docs",
        checks,
      });
      // Its own read of a text or a cursor is the same search again.
      const cursor = { updatedBefore: "2026-07-02T00:00:00Z", delivered: 1, seenAt: [] };
      expect((yield* read({ ...across, query: "scroll" })).unresolved).toEqual([]);
      expect((yield* read({ ...across, cursor })).unresolved).toEqual([]);
      expect(checks).toEqual([]);
      expect((yield* read(across)).unresolved).toEqual(["acme/docs"]);
    }),
  );

  it.effect(
    "leaves a repository search does not cover to be read on its own and skips search on fallback",
    () =>
      Effect.gen(function* () {
        const listCalls: Array<{
          readonly repository: string;
          readonly skipSearch?: boolean;
          readonly hasSearchCovers: boolean;
          readonly brief?: boolean;
        }> = [];
        let webSearchCovers:
          | Effect.Effect<boolean, GitHubPullRequestApi.GitHubPullRequestApiError>
          | undefined;
        let probeCalls = 0;
        const provider = yield* make.pipe(
          Effect.provide(
            mockApi({
              listPullRequests: (input) => {
                listCalls.push({
                  repository: input.repository,
                  ...(input.skipSearch === undefined ? {} : { skipSearch: input.skipSearch }),
                  hasSearchCovers: input.searchCovers !== undefined,
                  ...(input.brief === undefined ? {} : { brief: input.brief }),
                });
                if (input.repository === "acme/web") webSearchCovers = input.searchCovers;
                return Effect.succeed({ items: [], truncated: false, continues: false });
              },
              searchPullRequests: (search: Search) => {
                if (search.state !== "all") {
                  return Effect.succeed({ items: [searched("acme/web")], truncated: false });
                }
                probeCalls += 1;
                const repository = search.repositories[0]!;
                return Effect.succeed({
                  items: repository !== "acme/docs" ? [searched(repository)] : [],
                  truncated: false,
                });
              },
            }),
          ),
        );
        expect((yield* provider.listChangeRequestsAcross!(across)).unresolved).toEqual([
          "acme/docs",
        ]);
        yield* provider.listChangeRequests({ ...across, repository: "acme/docs", brief: true });
        yield* provider.listChangeRequests({ ...across, repository: "acme/web" });
        expect(listCalls).toEqual([
          { repository: "acme/docs", skipSearch: true, hasSearchCovers: false, brief: true },
          { repository: "acme/web", hasSearchCovers: true },
        ]);
        expect(yield* webSearchCovers!).toBe(true);
        expect(probeCalls).toBe(1);
      }),
  );

  it.effect(
    "does not block or fail listChangeRequests while a searchCoverage probe is in flight or fails",
    () =>
      Effect.gen(function* () {
        const probeStarted = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        const listCalls: Array<{ readonly repository: string; readonly skipSearch?: boolean }> = [];
        const provider = yield* make.pipe(
          Effect.provide(
            mockApi({
              listPullRequests: (input) => {
                listCalls.push({
                  repository: input.repository,
                  ...(input.skipSearch === undefined ? {} : { skipSearch: input.skipSearch }),
                });
                return Effect.succeed({
                  items: [searched(input.repository)],
                  truncated: false,
                  continues: false,
                });
              },
              searchPullRequests: (search: Search) => {
                if (search.state !== "all") {
                  return Effect.succeed({ items: [searched("acme/web")], truncated: false });
                }
                return Deferred.succeed(probeStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseProbe)),
                  Effect.andThen(
                    Effect.fail(
                      new GitHubPullRequestApi.GitHubViewerLoginUnavailableError({
                        cwd: search.cwd,
                      }),
                    ),
                  ),
                );
              },
            }),
          ),
        );

        const acrossFiber = yield* provider.listChangeRequestsAcross!(across).pipe(
          Effect.forkChild,
        );
        yield* Deferred.await(probeStarted);

        // Concurrent listChangeRequests must complete without waiting on the in-flight probe.
        const whileInFlight = yield* provider.listChangeRequests({
          ...across,
          repository: "acme/docs",
        });
        expect(whileInFlight.items).toHaveLength(1);

        // Completing the probe with failure must neither fail across nor affect subsequent lists.
        yield* Deferred.succeed(releaseProbe, undefined);
        expect((yield* Fiber.join(acrossFiber)).unresolved).toEqual(["acme/docs"]);

        const afterFailure = yield* provider.listChangeRequests({
          ...across,
          repository: "acme/docs",
        });
        expect(afterFailure.items).toHaveLength(1);
        expect(listCalls).toEqual([{ repository: "acme/docs" }, { repository: "acme/docs" }]);
      }),
  );

  it.effect("vouches for no silent repository in a truncated first slice", () =>
    Effect.gen(function* () {
      const read = yield* providerAnswering({
        pages: [{ items: [searched("acme/web")], truncated: true }],
        covered: () => true,
      });
      expect((yield* read(across)).unresolved).toEqual(["acme/docs"]);
    }),
  );
});
