import { describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  SourceControlProviderKind,
  type PullRequestListEntry,
} from "@t3tools/contracts";

import {
  areAllRepositoriesCollapsed,
  groupPullRequestsByRepositorySchemeB,
  mergeRepositoryFacetsForScopedView,
  normalizeCollapsedRepositories,
  pullRequestEntryRole,
  pullRequestRepositoryGroupKey,
  pullRequestRepositoryMonogram,
  splitPullRequestRepositoryName,
  toggleAllRepositoriesCollapsed,
  toggleCollapsedRepository,
} from "./pullRequestGrouping.ts";

type TestEntry = PullRequestListEntry & { readonly environmentId?: string };

function makePr(overrides: Partial<TestEntry> & { readonly number: number }): TestEntry {
  const repository = overrides.repository ?? "sa/beidou-dcim";
  const host = overrides.host ?? "code.example.com";
  return {
    provider: SourceControlProviderKind.make("github"),
    host,
    projectId: ProjectId.make(repository),
    projectTitle: repository,
    repository,
    title: `PR #${overrides.number}`,
    url: `https://${host}/${repository}/pull/${overrides.number}`,
    author: { login: "teammate", name: null, avatarUrl: null },
    headBranch: "feature",
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 10,
    deletions: 2,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    viewerReviewRequested: false,
    labels: [],
    ...overrides,
  };
}

describe("pullRequestGrouping", () => {
  it("pins relevant PRs first (reviewing before authored) and sorts repos by pending review then recency", () => {
    const viewers = { "env-1 code.example.com": "liugang59" };
    const entries = [
      makePr({
        number: 1094,
        environmentId: "env-1",
        repository: "sa/beidou-dcim",
        author: { login: "liugang59", name: null, avatarUrl: null },
        updatedAt: "2026-01-10T00:00:00Z",
      }),
      makePr({
        number: 1036,
        environmentId: "env-1",
        repository: "sa/beidou-dcim",
        viewerReviewRequested: true,
        updatedAt: "2026-01-05T00:00:00Z",
      }),
      makePr({
        number: 1168,
        environmentId: "env-1",
        repository: "sa/beidou-dcim",
        updatedAt: "2026-02-01T00:00:00Z",
      }),
      makePr({
        number: 2519,
        environmentId: "env-1",
        repository: "sa/beidou-fe",
        updatedAt: "2026-02-10T00:00:00Z",
      }),
      makePr({
        number: 4,
        environmentId: "env-1",
        repository: "sa/beidou-netflow",
        updatedAt: "2025-01-01T00:00:00Z",
      }),
    ];

    const { facets, sections } = groupPullRequestsByRepositorySchemeB({
      entries,
      involvement: "all",
      scopedToSingleProject: false,
      roleOf: (entry) => pullRequestEntryRole(entry, viewers),
    });

    // Repo with pending review ranks ahead of more recently updated repos without pending review.
    expect(facets.map((facet) => facet.repository)).toEqual([
      "sa/beidou-dcim",
      "sa/beidou-fe",
      "sa/beidou-netflow",
    ]);
    expect(facets[0]?.count).toBe(3);
    expect(facets[0]?.reviewRequestedCount).toBe(1);

    expect(sections.map((section) => section.kind)).toEqual([
      "relevant",
      "repository",
      "repository",
      "repository",
    ]);
    expect(sections[0]?.entries.map((entry) => entry.number)).toEqual([1036, 1094]);
    expect(sections[1]?.kind === "repository" ? sections[1].repository : null).toBe(
      "sa/beidou-dcim",
    );
    expect(sections[1]?.entries.map((entry) => entry.number)).toEqual([1168]);
    expect(sections[2]?.kind === "repository" ? sections[2].repository : null).toBe("sa/beidou-fe");
    expect(sections[3]?.kind === "repository" ? sections[3].repository : null).toBe(
      "sa/beidou-netflow",
    );
  });

  it("groups directly by repository without a relevant section when involvement is already narrowed", () => {
    const entries = [
      makePr({
        number: 1,
        repository: "sa/older-repo",
        viewerReviewRequested: true,
        updatedAt: "2026-01-01T00:00:00Z",
      }),
      makePr({
        number: 2,
        repository: "sa/newer-repo",
        viewerReviewRequested: true,
        updatedAt: "2026-02-01T00:00:00Z",
      }),
    ];

    const { sections } = groupPullRequestsByRepositorySchemeB({
      entries,
      involvement: "reviewing",
      scopedToSingleProject: false,
      roleOf: () => "reviewing",
    });

    expect(sections.map((section) => section.kind)).toEqual(["repository", "repository"]);
    expect(
      sections.map((section) => (section.kind === "repository" ? section.repository : "")),
    ).toEqual(["sa/newer-repo", "sa/older-repo"]);
  });

  it("resolves viewer roles with authored precedence over viewerReviewRequested across viewer formats", () => {
    const target = {
      provider: SourceControlProviderKind.make("gitlab"),
      origin: "https://gitlab.example.com",
    };
    const authoredAndReviewing = makePr({
      number: 10,
      environmentId: "env-1",
      host: "gitlab.example.com",
      target,
      author: { login: "Alice", name: null, avatarUrl: null },
      viewerReviewRequested: true,
    });
    const inlineViewer = makePr({
      number: 11,
      viewer: "bob",
      author: { login: "bob", name: null, avatarUrl: null },
      viewerReviewRequested: true,
    });

    const viewers = { "env-1 gitlab https://gitlab.example.com": "alice" };
    expect(pullRequestEntryRole(authoredAndReviewing, viewers)).toBe("authored");
    expect(pullRequestEntryRole(inlineViewer, {})).toBe("authored");

    const { facets } = groupPullRequestsByRepositorySchemeB({
      entries: [authoredAndReviewing],
      involvement: "all",
      scopedToSingleProject: false,
      roleOf: (entry) => pullRequestEntryRole(entry, viewers),
    });
    expect(facets[0]?.reviewRequestedCount).toBe(0);
  });

  it("replaces duplicate repo checkouts in place and zeroes settled empty scopes in mergeRepositoryFacetsForScopedView", () => {
    const laptopAlpha = makePr({
      number: 1,
      environmentId: "env-laptop",
      projectId: ProjectId.make("p-laptop"),
      repository: "sa/alpha",
      viewerReviewRequested: true,
      updatedAt: "2026-02-02T00:00:00Z",
    });
    const desktopAlpha = makePr({
      number: 1,
      environmentId: "env-desktop",
      projectId: ProjectId.make("p-desktop"),
      repository: "sa/alpha",
      updatedAt: "2026-02-02T00:00:00Z",
    });
    const beta = makePr({
      number: 2,
      environmentId: "env-laptop",
      projectId: ProjectId.make("p-beta"),
      repository: "sa/beta",
      updatedAt: "2026-02-01T00:00:00Z",
    });

    const unscoped = groupPullRequestsByRepositorySchemeB({
      entries: [laptopAlpha, beta],
      involvement: "all",
      scopedToSingleProject: false,
      roleOf: (entry) => (entry.viewerReviewRequested ? "reviewing" : null),
    });
    const desktopScoped = groupPullRequestsByRepositorySchemeB({
      entries: [desktopAlpha],
      involvement: "all",
      scopedToSingleProject: true,
      roleOf: () => null,
    });

    // Picking a second checkout of the same repository replaces the chip in place without duplicating keys.
    const replaced = mergeRepositoryFacetsForScopedView(
      unscoped.facets,
      desktopScoped.facets,
      {
        projectId: ProjectId.make("p-desktop"),
        environmentId: "env-desktop",
        title: "sa/alpha",
      },
      true,
    );
    expect(replaced).toHaveLength(2);
    expect(replaced.map((facet) => facet.projectId)).toEqual(["p-desktop", "p-beta"]);

    // While pending (currentSettled=false), retain previous counts; once settled empty, zero them out.
    const pendingEmpty = mergeRepositoryFacetsForScopedView(
      unscoped.facets,
      [],
      {
        projectId: ProjectId.make("p-laptop"),
        environmentId: "env-laptop",
        title: "sa/alpha",
      },
      false,
    );
    expect(pendingEmpty[0]?.count).toBe(1);
    expect(pendingEmpty[0]?.reviewRequestedCount).toBe(1);

    const settledEmpty = mergeRepositoryFacetsForScopedView(
      unscoped.facets,
      [],
      {
        projectId: ProjectId.make("p-laptop"),
        environmentId: "env-laptop",
        title: "sa/alpha",
      },
      true,
    );
    expect(settledEmpty[0]?.count).toBe(0);
    expect(settledEmpty[0]?.reviewRequestedCount).toBe(0);

    // Selecting a 0-PR project absent from unscopedFacets inserts a 0-count synthetic chip.
    const unseenEmpty = mergeRepositoryFacetsForScopedView(
      unscoped.facets,
      [],
      {
        projectId: ProjectId.make("p-gamma"),
        environmentId: "env-laptop",
        title: "sa/gamma",
      },
      true,
    );
    expect(unseenEmpty.map((facet) => `${facet.name}:${facet.count}`)).toEqual([
      "alpha:1",
      "beta:1",
      "gamma:0",
    ]);
  });

  it("disambiguates duplicate short names and same owner/repo across hosts", () => {
    const entries = [
      makePr({
        number: 1,
        host: "github.com",
        repository: "acme/web",
        updatedAt: "2026-02-03T00:00:00Z",
      }),
      makePr({
        number: 2,
        host: "gitlab.com",
        repository: "acme/web",
        updatedAt: "2026-02-02T00:00:00Z",
      }),
      makePr({
        number: 3,
        host: "github.com",
        repository: "team-b/web",
        updatedAt: "2026-02-01T00:00:00Z",
      }),
      makePr({
        number: 4,
        host: "github.com",
        repository: "acme/api",
        updatedAt: "2026-01-15T00:00:00Z",
      }),
    ];

    const { facets } = groupPullRequestsByRepositorySchemeB({
      entries,
      involvement: "all",
      scopedToSingleProject: false,
      roleOf: () => null,
    });

    expect(facets.map((facet) => facet.displayName)).toEqual([
      "github.com/acme/web",
      "gitlab.com/acme/web",
      "team-b/web",
      "api",
    ]);
    expect(splitPullRequestRepositoryName("sa/beidou-dcim")).toEqual({
      namespace: "sa",
      name: "beidou-dcim",
    });
    expect(pullRequestRepositoryMonogram("beidou-dcim")).toBe("BD");
    expect(pullRequestRepositoryGroupKey(entries[0]!)).toBe("github.com/acme/web");
  });

  it("toggles single/bulk collapsed state and retains newest entries past the cap", () => {
    const visible = ["a", "b"];
    let collapsed: ReadonlySet<string> = new Set();
    collapsed = toggleCollapsedRepository(collapsed, "a");
    expect(collapsed.has("a")).toBe(true);
    expect(areAllRepositoriesCollapsed(collapsed, visible)).toBe(false);

    collapsed = toggleAllRepositoriesCollapsed(collapsed, visible);
    expect(areAllRepositoriesCollapsed(collapsed, visible)).toBe(true);

    collapsed = toggleAllRepositoriesCollapsed(collapsed, visible);
    expect(collapsed.size).toBe(0);

    expect(normalizeCollapsedRepositories(["old-1", "old-2", "new-3", "new-4"], 2)).toEqual([
      "new-3",
      "new-4",
    ]);
  });
});
