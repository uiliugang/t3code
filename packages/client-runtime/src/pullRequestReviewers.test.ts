import { describe, expect, it } from "@effect/vitest";

import {
  hostReviewerQuery,
  mergeReviewerCandidates,
  parseReviewerIds,
  reviewerCandidateView,
} from "./pullRequestReviewers.ts";

const reviewer = (
  login: string,
  { isRequested = false, name = null, kind = "user" } = {} as {
    isRequested?: boolean;
    name?: string | null;
    kind?: "user" | "team";
  },
) => ({ login, name, avatarUrl: null, id: login, kind, isRequested });

describe("parseReviewerIds", () => {
  it.each([
    ["", []],
    [" , , ", []],
    [" liugang59 ", ["liugang59"]],
    ["liugang59, zhangsan,LIUGANG59,,", ["liugang59", "zhangsan"]],
    ["liugang59，zhangsan", ["liugang59", "zhangsan"]],
  ])("parses comma-separated reviewer IDs: %s", (input, expected) => {
    expect(parseReviewerIds(input)).toEqual(expected);
  });
});

describe("mergeReviewerCandidates", () => {
  it("narrows the loaded candidates by login or name", () => {
    const loaded = [
      reviewer("ada"),
      reviewer("grace", { name: "Grace Hopper" }),
      reviewer("linus"),
    ];
    expect(mergeReviewerCandidates(loaded, [], "HOP").map((entry) => entry.login)).toEqual([
      "grace",
    ]);
  });

  it("matches accented names and logins from an unaccented query", () => {
    const loaded = [reviewer("jose", { name: "José Núñez" }), reviewer("zoë"), reviewer("noel")];
    expect(mergeReviewerCandidates(loaded, [], "nunez").map((entry) => entry.login)).toEqual([
      "jose",
    ]);
    expect(mergeReviewerCandidates(loaded, [], "zoe").map((entry) => entry.login)).toEqual(["zoë"]);
  });

  it("adds candidates only the host's search found, after the loaded ones", () => {
    const loaded = [reviewer("ada"), reviewer("adam")];
    const searched = [reviewer("adam"), reviewer("adalbert")];
    expect(mergeReviewerCandidates(loaded, searched, "ada").map((entry) => entry.login)).toEqual([
      "ada",
      "adam",
      "adalbert",
    ]);
  });

  it("keeps a host match on a field absent from the loaded row", () => {
    const loaded = [reviewer("ada", { isRequested: true })];
    expect(mergeReviewerCandidates(loaded, [reviewer("ada")], "ada@example.com")).toEqual(loaded);
  });
});

describe("reviewerCandidateView", () => {
  const firstPage = { candidates: [reviewer("ada"), reviewer("grace")], truncated: true };
  const idle = { data: null, isPending: false, error: null };

  it.each([
    {
      name: "a host without search, as from an older server, narrows the loaded page itself",
      searchable: false,
      query: "zed",
      debouncedQuery: "zed",
      search: idle,
      expected: { hostQuery: null, logins: [], searchPending: false, truncation: "unsearchable" },
    },
    {
      name: "a searchable host is asked once the debounce catches up",
      searchable: true,
      query: "zed",
      debouncedQuery: "zed",
      search: {
        data: { candidates: [reviewer("zed")], truncated: false },
        isPending: false,
        error: null,
      },
      expected: { hostQuery: "zed", logins: ["zed"], searchPending: false, truncation: null },
    },
    {
      name: "an empty query lists the loaded page and offers search",
      searchable: true,
      query: "",
      debouncedQuery: "",
      search: idle,
      expected: {
        hostQuery: null,
        logins: ["ada", "grace"],
        searchPending: false,
        truncation: "searchable",
      },
    },
  ])("$name", ({ searchable, query, debouncedQuery, search, expected }) => {
    const input = { loaded: firstPage, searchable, query, debouncedQuery };
    const view = reviewerCandidateView({ ...input, search });
    expect({
      hostQuery: hostReviewerQuery(input),
      logins: view.candidates.map((entry) => entry.login),
      searchPending: view.searchPending,
      truncation: view.truncation,
    }).toEqual(expected);
  });
});
