import {
  EnvironmentId,
  ProjectId,
  type PullRequestSummary,
  SourceControlProviderKind,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { reconcileThreadPullRequestSnapshots } from "@t3tools/client-runtime/state/pull-requests";
import type { Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

const observationRegistry = await vi.hoisted(async () =>
  (await import("effect/reactivity")).AtomRegistry.make(),
);

vi.mock("@effect/atom-react", () => ({
  useAtomValue: <A, B>(atom: Atom.Atom<A>, select: (value: A) => B) =>
    select(observationRegistry.get(atom)),
}));

import {
  observePullRequestSummary,
  useReconciledThreadPullRequests,
} from "./pull-request-observations";

import {
  knownPullRequestSummary,
  presentThreadLinkedPullRequests,
  rememberBounded,
  resolveThreadPrSource,
} from "./thread-pr-presentation";

function linkedPr(
  number: number,
  overrides: Partial<ThreadPullRequestLink> = {},
): ThreadPullRequestLink {
  return {
    host: "github.com",
    repository: "t3tools/t3code",
    number,
    url: `https://github.com/t3tools/t3code/pull/${number}`,
    source: "manual",
    linkedAt: "2026-09-08T00:00:00.000Z",
    stack: null,
    snapshot: {
      state: "open",
      title: `Change ${number}`,
      headBranch: `change-${number}`,
      baseBranch: "main",
      isDraft: false,
      updatedAt: null,
      syncedAt: "2026-09-08T00:00:00.000Z",
    },
    ...overrides,
  };
}

describe("presentThreadLinkedPullRequests", () => {
  it("uses the top of a derived stack even when its bottom was linked later", () => {
    const bottom = linkedPr(1, { linkedAt: "2026-09-09T00:00:00.000Z" });
    const top = linkedPr(2);
    expect(
      presentThreadLinkedPullRequests([
        bottom,
        {
          ...top,
          snapshot: { ...top.snapshot!, baseBranch: "change-1" },
        },
      ]),
    ).toMatchObject({ kind: "stack", label: "2", number: 2, url: top.url });
  });

  it("names a single link with its host's term", () => {
    expect(presentThreadLinkedPullRequests([linkedPr(7)])?.accessibilityLabel).toBe(
      "#7 pull request open",
    );
    expect(
      presentThreadLinkedPullRequests([
        linkedPr(7, {
          host: "gitlab.com",
          repository: "t3tools/t3code",
          url: "https://gitlab.com/t3tools/t3code/-/merge_requests/7",
        }),
      ])?.accessibilityLabel,
    ).toBe("#7 merge request open");
  });
});

describe("linked pull requests reconciled with host answers", () => {
  it("shows a merge answered after the link was saved, and never reopens a saved merge", () => {
    const saved = [linkedPr(3)];
    const merged = {
      state: "merged" as const,
      isDraft: false,
      title: "Change 3",
      updatedAt: "2026-09-10T00:00:00.000Z",
    };
    const environmentId = EnvironmentId.make("pr-detail");
    const link = saved[0]!;
    const answer: PullRequestSummary = {
      ...merged,
      provider: SourceControlProviderKind.make("github"),
      projectId: ProjectId.make("project"),
      repository: link.repository,
      number: link.number,
      url: link.url,
      headBranch: "change-3",
      baseBranch: "main",
    };
    observePullRequestSummary(observationRegistry, environmentId, {
      ...answer,
      state: "closed",
      observedAt: 200,
    });
    observePullRequestSummary(observationRegistry, environmentId, {
      ...answer,
      state: "open",
      observedAt: 100,
    });
    expect(useReconciledThreadPullRequests(environmentId, saved)[0]?.snapshot?.state).toBe(
      "closed",
    );
    observePullRequestSummary(observationRegistry, environmentId, answer);
    const reconciled = useReconciledThreadPullRequests(environmentId, saved);
    expect(useReconciledThreadPullRequests(EnvironmentId.make("other-environment"), saved)).toBe(
      saved,
    );
    expect(
      resolveThreadPrSource(
        { pullRequests: reconciled, linkedPullRequest: null, branchPullRequest: null },
        true,
      ),
    ).toMatchObject({
      linkedPresentation: { number: 3, state: "merged" },
    });
    expect(
      reconcileThreadPullRequestSnapshots(reconciled, () => ({
        ...merged,
        state: "open",
        updatedAt: "2026-09-11T00:00:00.000Z",
      })),
    ).toBe(reconciled);
  });
});

describe("resolveThreadPrSource compatibility", () => {
  const legacyRef = {
    projectId: ProjectId.make("project"),
    repository: "t3tools/t3code",
    number: 1,
    url: "https://github.com/t3tools/t3code/pull/1",
  };
  const branchRef = { ...legacyRef, number: 2, url: "https://github.com/t3tools/t3code/pull/2" };

  it("polls the stored reference before the server config loads", () => {
    expect(
      resolveThreadPrSource(
        { pullRequests: [], linkedPullRequest: legacyRef, branchPullRequest: branchRef },
        false,
      ),
    ).toEqual({ linkedPresentation: null, pullRequestRef: legacyRef });
  });

  it("uses snapshots without polling once the server config loads", () => {
    expect(
      resolveThreadPrSource(
        { pullRequests: [linkedPr(3)], linkedPullRequest: legacyRef, branchPullRequest: branchRef },
        true,
      ),
    ).toMatchObject({ linkedPresentation: { number: 3 }, pullRequestRef: null });
  });

  it("does not revive a removed modern link from the compatibility reference", () => {
    expect(
      resolveThreadPrSource(
        { pullRequests: [], linkedPullRequest: legacyRef, branchPullRequest: branchRef },
        true,
      ),
    ).toEqual({ linkedPresentation: null, pullRequestRef: branchRef });
  });

  it("does not poll when a modern link is waiting for its first snapshot", () => {
    expect(
      resolveThreadPrSource(
        {
          pullRequests: [linkedPr(3, { snapshot: null })],
          linkedPullRequest: legacyRef,
          branchPullRequest: branchRef,
        },
        true,
      ),
    ).toMatchObject({ linkedPresentation: { number: 3, state: null }, pullRequestRef: null });
  });
});

describe("knownPullRequestSummary", () => {
  it("seeds from the newest summary of the same pull request, never another's", () => {
    const projectId = ProjectId.make("project");
    const link = linkedPr(7);
    const threads = [
      {
        projectId,
        pullRequests: [
          { ...link, snapshot: { ...link.snapshot!, updatedAt: "2026-09-08T00:00:00.000Z" } },
        ],
      },
    ];
    const listed: PullRequestSummary = {
      provider: SourceControlProviderKind.make("github"),
      projectId,
      repository: "t3tools/t3code",
      number: 7,
      title: "Listed title",
      url: "https://github.com/t3tools/t3code/pull/7",
      state: "open",
      headBranch: "change-7",
      baseBranch: "main",
      updatedAt: "2026-09-09T00:00:00.000Z",
    };
    const lookup = (host: string, number: number, summaries = [listed]) =>
      knownPullRequestSummary(
        {
          host,
          repository: "t3tools/t3code",
          number,
          target: { provider: SourceControlProviderKind.make("github"), origin: `https://${host}` },
        },
        threads,
        summaries,
      );

    expect(lookup("github.com", 7, [])?.title).toBe("Change 7");
    expect(lookup("github.com", 7)?.title).toBe("Listed title");
    expect(lookup("github.com", 8)).toBeUndefined();
    expect(lookup("gitlab.com", 7)).toBeUndefined();
    expect(lookup("github.com:8443", 7)).toBeUndefined();

    const sameVersion = { ...listed, updatedAt: "2026-09-08T00:00:00.000Z" };
    const syncedAt = Date.parse(link.snapshot!.syncedAt);
    expect(lookup("github.com", 7, [{ ...sameVersion, observedAt: syncedAt - 1 }])?.title).toBe(
      "Change 7",
    );
    expect(lookup("github.com", 7, [{ ...sameVersion, observedAt: syncedAt + 1 }])?.title).toBe(
      "Listed title",
    );
  });
});

describe("rememberBounded", () => {
  it("moves a re-answered entry to the newest slot and evicts the oldest past the limit", () => {
    let snapshots: ReadonlyMap<string, number> = new Map();
    snapshots = rememberBounded(snapshots, "a", 1, 2);
    snapshots = rememberBounded(snapshots, "b", 2, 2);
    snapshots = rememberBounded(snapshots, "a", 3, 2);
    snapshots = rememberBounded(snapshots, "c", 4, 2);
    expect([...snapshots]).toEqual([
      ["a", 3],
      ["c", 4],
    ]);
  });
});
