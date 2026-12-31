import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as Board from "./GitHubIssues.ts";

const source = { provider: "github" as const, host: "github.com", scope: "acme/repo" };
const row = {
  number: 5,
  html_url: "https://github.com/acme/repo/issues/5",
  title: "Old matching issue",
  state: "closed",
  state_reason: "not_planned",
  updated_at: "2026-01-01T00:00:00Z",
  assignees: [{ login: "teammate" }],
};

describe("GitHub issue board", () => {
  it.effect("finds assignees beyond the first page and bounds full-page lookups", () =>
    Effect.gen(function* () {
      const calls: GitHubRest.GitHubRestInput[] = [];
      let fullPages = false;
      const board = yield* Board.make.pipe(
        Effect.provide(
          Layer.mock(GitHubRest.GitHubRest)({
            rest: (input) => {
              calls.push(input);
              const page = new URLSearchParams(input.path.split("?")[1]).get("page") ?? "1";
              return Effect.succeed({
                status: 200,
                headers: {},
                truncated: false,
                invalidUtf8: false,
                body: JSON.stringify(
                  page === "1" || fullPages
                    ? Array.from({ length: 100 }, (_, index) => ({
                        login: `user-${page}-${index}`,
                      }))
                    : [{ login: "Late-Teammate" }],
                ),
              });
            },
          }),
        ),
      );
      expect(yield* board.people({ cwd: "/repo", source, query: "late-team" })).toEqual([
        { value: "Late-Teammate", label: "Late-Teammate" },
      ]);
      expect(calls).toHaveLength(2);
      calls.length = 0;
      fullPages = true;
      yield* board.people({ cwd: "/repo", source, query: "absent" });
      expect(calls).toHaveLength(10);
    }),
  );
  it.effect(
    "searches the repository on the server and preserves native closure reasons and reopening",
    () =>
      Effect.gen(function* () {
        const calls: GitHubRest.GitHubRestInput[] = [];
        const board = yield* Board.make.pipe(
          Effect.provide(
            Layer.mock(GitHubRest.GitHubRest)({
              rest: (input) => {
                calls.push(input);
                return Effect.succeed({
                  status: 200,
                  headers: {},
                  body: JSON.stringify(
                    input.path.startsWith("search/") ? { items: [row], total_count: 51 } : row,
                  ),
                  truncated: false,
                  invalidUtf8: false,
                });
              },
            }),
          ),
        );
        const result = yield* board.search({
          cwd: "/repo",
          source,
          query: "Old matching",
          assignee: "teammate",
          page: 1,
        });
        const params = new URLSearchParams(calls[0]!.path.split("?")[1]);
        expect(params.get("q")).toBe(
          'repo:acme/repo is:issue assignee:teammate "Old matching" in:title',
        );
        expect(result).toMatchObject({
          hasMore: true,
          issues: [{ state: "closed · not_planned", stateCategory: "done" }],
        });
        expect((yield* board.read({ cwd: "/repo", source, id: "5" })).transitions).toEqual([
          { value: "open", label: "Reopen" },
        ]);
        expect(
          (yield* board
            .setState({ cwd: "/repo", source, id: "5", state: "doing" })
            .pipe(Effect.flip)).reason,
        ).toBe("invalid-state");
        yield* board.setState({ cwd: "/repo", source, id: "5", state: "open" });
        expect(calls.filter((call) => call.method === "PATCH").map((call) => call.body)).toEqual([
          { state: "open" },
        ]);
      }),
  );

  it.effect("caches the viewer login per host and credential and does not cache failures", () =>
    Effect.gen(function* () {
      let fingerprint = "fp-one";
      let login = "julius";
      let failViewer = false;
      const viewerRequests: GitHubRest.GitHubRestInput[] = [];
      const listRequests: GitHubRest.GitHubRestInput[] = [];
      const board = yield* Board.make.pipe(
        Effect.provide(
          // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- exercises the viewer cache at the GitHub REST boundary.
          Layer.mock(GitHubRest.GitHubRest)({
            credential: () =>
              Effect.succeed({
                token: Redacted.make(`token-${fingerprint}`),
                fingerprint,
                source: "gh" as const,
              }),
            rest: (input) => {
              if (input.path === "user") {
                viewerRequests.push(input);
                if (failViewer) {
                  return Effect.fail(
                    new GitHubRequestPolicy.GitHubApiResponseError({
                      host: input.host,
                      operation: input.operation,
                      status: 500,
                    }),
                  );
                }
                return Effect.succeed({
                  status: 200,
                  headers: {},
                  body: JSON.stringify({ login }),
                  truncated: false,
                  invalidUtf8: false,
                });
              }
              listRequests.push(input);
              return Effect.succeed({
                status: 200,
                headers: {},
                body: "[]",
                truncated: false,
                invalidUtf8: false,
              });
            },
          }),
        ),
      );
      const search = (host = "github.com") =>
        board.search({
          cwd: "/repo",
          source: { ...source, host },
          assignee: "me",
          query: "",
          page: 1,
        });
      const lastAssignee = () =>
        new URLSearchParams(listRequests.at(-1)!.path.split("?")[1]).get("assignee");

      yield* Effect.all([search(), search(), search("GitHub.com")], { concurrency: "unbounded" });
      expect(viewerRequests).toHaveLength(1);
      expect(lastAssignee()).toBe("julius");

      yield* search();
      expect(viewerRequests).toHaveLength(1);
      yield* TestClock.adjust("29 minutes");
      yield* search();
      expect(viewerRequests).toHaveLength(1);
      yield* TestClock.adjust("2 minutes");
      yield* search();
      expect(viewerRequests).toHaveLength(2);

      fingerprint = "fp-two";
      login = "theo";
      yield* search();
      expect(viewerRequests).toHaveLength(3);
      expect(lastAssignee()).toBe("theo");

      fingerprint = "fp-three";
      failViewer = true;
      expect(yield* Effect.flip(search())).toMatchObject({ reason: "unavailable" });
      expect(viewerRequests).toHaveLength(4);
      failViewer = false;
      yield* search();
      expect(viewerRequests).toHaveLength(5);
      expect(lastAssignee()).toBe("theo");
    }),
  );
});
