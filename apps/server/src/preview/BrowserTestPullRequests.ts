import type {
  ProjectId,
  PullRequestListInput,
  PullRequestListEntry,
  PullRequestRef,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as BrowserTests from "./BrowserTests.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
type Page = Pick<
  PullRequestService.ListResult,
  "errors" | "truncated" | "nextCursors" | typeof PullRequestService.truncatedWithoutCursor
> & {
  entries: ReadonlyArray<
    Pick<PullRequestListEntry, "number" | "repository" | "host" | "updatedAt" | "createdAt" | "url">
  >;
};

export function makeScan<E>(
  tests: Pick<BrowserTests.BrowserTests["Service"], "pullRequests" | "trigger">,
  forge: {
    list: (input: PullRequestListInput & { brief: true }) => Effect.Effect<Page, E>;
    detail: (input: PullRequestRef) => Effect.Effect<{ headSha?: string | undefined }, E>;
  },
) {
  const seen = new Map<string, { updated: string; sha: string; rule: string }>();
  const pending = new Map<
    ProjectId,
    {
      rules: string;
      retained: Set<string>;
      cursors: PullRequestListInput["cursors"];
      complete: boolean;
    }
  >();
  return Effect.fn("BrowserTests.scan")(function* () {
    const rules = (yield* tests.pullRequests).map((item) => ({
      ...item,
      key: encode([item.projectId, item.rule.id, item.enabledAt]),
    }));
    const active = new Set(rules.map((item) => item.key));
    for (const [key, record] of seen) if (!active.has(record.rule)) seen.delete(key);
    const projects = new Set(rules.map((item) => item.projectId));
    for (const id of pending.keys()) if (!projects.has(id)) pending.delete(id);
    for (const projectId of projects) {
      const projectRules = rules.filter((item) => item.projectId === projectId);
      const signature = encode(projectRules.map((item) => item.key).sort());
      const previous = pending.get(projectId);
      const cycle =
        previous?.rules === signature
          ? previous
          : {
              rules: signature,
              retained: new Set<string>(),
              cursors: undefined,
              complete: true,
            };
      pending.delete(projectId);
      for (let remaining = 5; remaining > 0; remaining--) {
        const { cursors } = cycle;
        const page = yield* forge
          .list({ projectId, state: "open", brief: true, ...(cursors && { cursors }) })
          .pipe(Effect.orElseSucceed(() => null));
        if (!page) break;
        // A truncated repository may have no continuation even when a sibling has one.
        if (page.errors.length || page[PullRequestService.truncatedWithoutCursor])
          cycle.complete = false;
        for (const entry of page.entries) {
          const { number, repository, host, updatedAt } = entry;
          const matching = projectRules.flatMap((item) => {
            if (item.rule.repository !== host + "/" + repository) return [];
            const key = encode([item.key, host, repository, number]);
            cycle.retained.add(key);
            const old = seen.get(key);
            return old?.updated === updatedAt ? [] : [{ item, key, old }];
          });
          if (!matching.length) continue;
          const detail = yield* forge
            .detail({ projectId, host, repository, number, allowStale: false })
            .pipe(Effect.orElseSucceed(() => null));
          if (!detail?.headSha) continue;
          const sha = detail.headSha;
          const created = DateTime.toEpochMillis(DateTime.makeUnsafe(entry.createdAt));
          for (const { item, key, old } of matching) {
            const opened = !old && item.rule.opened && created >= item.enabledAt;
            const changed = old && item.rule.updated && old.sha !== sha;
            if (opened || changed) {
              const triggered = yield* tests
                .trigger(item, {
                  repository: item.rule.repository,
                  number,
                  sha,
                  url: entry.url.split(/[?#]/)[0] ?? "",
                })
                .pipe(Effect.isSuccess);
              if (!triggered) continue;
            }
            seen.set(key, { updated: updatedAt, sha, rule: item.key });
          }
        }
        // Only a complete listing proves an unseen pull request has closed.
        if (Object.keys(page.nextCursors).length === 0) {
          if (cycle.complete && !page.truncated) {
            const keys = new Set(projectRules.map((item) => item.key));
            for (const [key, record] of seen)
              if (keys.has(record.rule) && !cycle.retained.has(key)) seen.delete(key);
          }
          break;
        }
        const advancing = Object.entries(page.nextCursors).filter(
          ([key, value]) => cursors?.[key] !== value,
        );
        if (!advancing.length) break;
        if (advancing.length !== Object.keys(page.nextCursors).length) cycle.complete = false;
        cycle.cursors = Object.fromEntries(advancing);
        if (remaining === 1) pending.set(projectId, cycle);
      }
    }
  });
}

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const scan = makeScan(
      yield* BrowserTests.BrowserTests,
      yield* PullRequestService.PullRequestService,
    );
    yield* scan().pipe(
      Effect.ignore,
      Effect.repeat(Schedule.spaced("45 seconds")),
      Effect.forkScoped,
    );
  }),
);
