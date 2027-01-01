import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as BrowserTests from "./BrowserTests.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const tests = yield* BrowserTests.BrowserTests;
    const forge = yield* PullRequestService.PullRequestService;
    const seen = new Map<string, { updated: string; sha: string }>();
    const scan = Effect.fn("BrowserTests.scan")(function* () {
      const rules = yield* tests.pullRequests;
      const retained = new Set<string>();
      for (const projectId of new Set(rules.map((item) => item.projectId))) {
        const page = yield* forge
          .list({ projectId, state: "open", brief: true })
          .pipe(Effect.orElseSucceed(() => null));
        if (!page) continue;
        for (const entry of page.entries) {
          const { number, repository, host, updatedAt } = entry;
          const matching = rules.filter(
            (item) =>
              item.projectId === projectId && item.rule.repository === host + "/" + repository,
          );
          if (!matching.length) continue;
          const key = encode([
            projectId,
            host,
            repository,
            number,
            matching.map((r) => r.enabledAt),
          ]);
          retained.add(key);
          const old = seen.get(key);
          if (old?.updated === updatedAt) continue;
          const detail = yield* forge
            .detail({ projectId, host, repository, number, allowStale: false })
            .pipe(Effect.orElseSucceed(() => null));
          if (!detail?.headSha) continue;
          const sha = detail.headSha;
          const created = DateTime.toEpochMillis(DateTime.makeUnsafe(entry.createdAt));
          for (const item of matching) {
            const opened = !old && item.rule.opened && created >= item.enabledAt;
            const changed = old && item.rule.updated && old.sha !== sha;
            if (opened || changed)
              yield* tests
                .trigger(item, {
                  repository: item.rule.repository,
                  number,
                  sha,
                  url: entry.url.split(/[?#]/)[0] ?? "",
                })
                .pipe(Effect.ignore);
          }
          seen.set(key, { updated: updatedAt, sha });
        }
      }
      for (const key of seen.keys()) if (!retained.has(key)) seen.delete(key);
    });
    yield* scan().pipe(
      Effect.ignore,
      Effect.repeat(Schedule.spaced("45 seconds")),
      Effect.forkScoped,
    );
  }),
);
