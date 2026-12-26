import { expect, it } from "vite-plus/test";
import type { PullRequestSavedView } from "../../persistence/mobile-preferences";
import { pullRequestSavedViewPreferences, pullRequestViewMatches } from "./pullRequestSavedViews";

const view = {
  id: "review",
  name: "Review queue",
  environmentId: "remote",
  query: "bug",
  controls: {
    state: "open",
    involvement: "reviewing",
    filters: {
      author: "me",
      draft: "hide",
      labels: [["bug", "fix"], ["urgent"]],
      excludedLabels: ["hold", "later"],
    },
    sort: "created",
    groupBy: "involvement",
    projectId: "project",
    projectEnvironmentId: "remote",
  },
} as const satisfies PullRequestSavedView;

it("applies a view's environment and controls while keeping other environments' controls", () => {
  const local = { state: "merged", involvement: "authored", filters: {}, sort: "oldest" } as const;
  expect(
    pullRequestSavedViewPreferences(
      { pullRequestListFilters: { environmentId: "local", controls: { local } } },
      view,
    ),
  ).toEqual({
    pullRequestListFilters: {
      environmentId: "remote",
      controls: { local, remote: view.controls },
    },
  });
});

it("distinguishes saved views by grouping mode with repository as the default", () => {
  const base = {
    environmentId: null,
    query: "",
    controls: { state: "open", involvement: "all", filters: {}, sort: "updated" },
  } as const;
  expect(
    pullRequestViewMatches(base, {
      ...base,
      controls: { ...base.controls, groupBy: "repository" },
    }),
  ).toBe(true);
  expect(
    pullRequestViewMatches(base, {
      ...base,
      controls: { ...base.controls, groupBy: "involvement" },
    }),
  ).toBe(false);
});
