import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Clock from "effect/Clock";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { PositiveInt, type PullRequestChecks } from "@t3tools/contracts";

import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import {
  extractPullRequestWorkflowRuns,
  toUnfinishedWorkflowRuns,
  type GitHubPullRequestDetail,
  type GitHubWorkflowRunApproval,
} from "./gitHubPullRequestJson.ts";
import type { GitHubPullRequestApiError } from "./GitHubPullRequestApi.ts";
import type { ProviderRepositoryRef } from "@t3tools/source-control-core/server/PullRequestProvider";

const HeadSchema = Schema.Struct({
  head: Schema.Struct({
    sha: Schema.String.check(Schema.isPattern(/^[a-f0-9]{40,64}$/)),
    // Null once the fork a pull request came from has been deleted.
    repo: Schema.NullOr(Schema.Struct({ id: PositiveInt })),
  }),
  base: Schema.Struct({ repo: Schema.Struct({ id: PositiveInt }) }),
});
const decodeHead = Schema.decodeUnknownEffect(Schema.fromJsonString(HeadSchema));

class ChecksUnavailable extends Schema.TaggedError<
  ChecksUnavailable,
  { readonly brand: unique symbol }
>()("ChecksUnavailable", {
  unsupported: Schema.Boolean,
}) {}

class HeadStopped extends Schema.TaggedError<HeadStopped, { readonly brand: unique symbol }>()(
  "HeadStopped",
  {},
) {}

const WorkflowRunSchema = Schema.Struct({
  pull_requests: Schema.optional(Schema.Array(Schema.Struct({ number: Schema.Int }))),
  id: Schema.Int,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  html_url: Schema.optional(Schema.NullOr(Schema.String)),
  event: Schema.optional(Schema.NullOr(Schema.String)),
  status: Schema.optional(Schema.NullOr(Schema.String)),
  conclusion: Schema.optional(Schema.NullOr(Schema.String)),
  head_branch: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeWorkflowRuns = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ workflow_runs: Schema.Array(WorkflowRunSchema) })),
);

export type KnownWorkflowRun = typeof WorkflowRunSchema.Type;

export const KnownWorkflowRuns = Context.Reference<{
  readonly headSha: string;
  readonly runs: ReadonlyArray<KnownWorkflowRun> | null;
  readonly unfinished?: ReadonlyArray<GitHubWorkflowRunApproval> | undefined;
} | null>("@t3tools/source-control-github/server/gitHubConditionalChecks/KnownWorkflowRuns", {
  defaultValue: () => null,
});

type Validator = {
  etag: string | undefined;
  next: boolean;
  workflowRuns?: Option.Option<ReadonlyArray<KnownWorkflowRun>>;
};

const UNSUPPORTED_STATUSES = new Set([404, 405, 501]);

export const makeChecksRevalidator = Effect.gen(function* () {
  const api = yield* GitHubRest.GitHubRest;
  const appAccess = yield* GitHubAppAccess.GitHubAppAccess;
  const entries = yield* Cache.makeWith(
    (_key: string) =>
      Effect.sync(() => ({
        gate: Semaphore.makeUnsafe(1),
        validators: new Map<string, Validator>(),
        head: null as typeof HeadSchema.Type | null,
        value: null as PullRequestChecks | null,
        readAt: 0,
        supported: true,
      })),
    { capacity: 128, timeToLive: () => "30 minutes" },
  );
  return <
    T extends Pick<GitHubPullRequestDetail, "state" | "checks" | "headSha"> & {
      readonly workflowApprovalsRequired?: number;
    },
  >(
    input: ProviderRepositoryRef & { readonly number: number },
    read: Effect.Effect<T, GitHubPullRequestApiError>,
  ): Effect.Effect<T | PullRequestChecks, GitHubPullRequestApiError> =>
    Effect.gen(function* () {
      const host = normalizeHost(input.host);
      const existingPin = yield* GitHubRequestPolicy.PinnedGitHubCredential;
      const syntheticPin =
        existingPin === null
          ? Option.getOrNull(
              Option.map(
                // A pinned credential is never handed on, so pick one that reaches this repository.
                yield* Effect.option(appAccess.credentialFor(host, input.repository)),
                (held) => ({
                  host,
                  token: held.token,
                  credentialFingerprint: held.fingerprint,
                  ...(held.source === undefined ? {} : { source: held.source }),
                  ...(held.account === undefined ? {} : { account: held.account }),
                }),
              ),
            )
          : null;
      const credential = existingPin ?? syntheticPin;
      if (credential === null) return yield* read;
      const withPin = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
        syntheticPin === null
          ? effect
          : effect.pipe(
              Effect.provideService(GitHubRequestPolicy.PinnedGitHubCredential, syntheticPin),
            );
      const key = `${credential.credentialFingerprint}\0${host}\0${input.repository.toLowerCase()}\0${input.number}`;
      const entry = yield* Cache.get(entries, key);
      return yield* entry.gate.withPermit(
        Effect.gen(function* () {
          if (!entry.supported) return yield* read;
          const fail = (status: number) =>
            new GitHubRequestPolicy.GitHubApiResponseError({
              host: input.host,
              operation: "revalidateChecks",
              status,
            });
          type EndpointFetch =
            | { readonly _tag: "unavailable"; readonly unsupported: boolean }
            | { readonly _tag: "notModified"; readonly next: boolean }
            | {
                readonly _tag: "updated";
                readonly validatorKey: string;
                readonly validator: Validator;
                readonly head?: typeof HeadSchema.Type;
              };
          type RevalidateEndpointsResult =
            | {
                readonly available: true;
                readonly changed: boolean;
                readonly updates: ReadonlyMap<string, Validator>;
                readonly runPages: ReadonlyArray<string>;
              }
            | { readonly available: false; readonly unsupported: boolean };

          const get = Effect.fn("gitHubConditionalChecks.get")(function* (
            endpoint: string,
            kind?: "head" | "runs",
          ): Effect.fn.Return<EndpointFetch, GitHubPullRequestApiError> {
            const validatorKey = endpoint.toLowerCase();
            const previous = entry.validators.get(validatorKey);
            const response = yield* withPin(
              api.rest({
                host: input.host,
                operation: "revalidateChecks",
                path: endpoint,
                ...(previous?.etag ? { ifNoneMatch: previous.etag } : {}),
              }),
            ).pipe(
              Effect.map((ok) => ({ _tag: "ok" as const, response: ok })),
              Effect.catchTags({
                GitHubApiNotFoundError: () =>
                  Effect.succeed({ _tag: "unavailable" as const, unsupported: true }),
                GitHubApiResponseError: (error) =>
                  Effect.succeed({
                    _tag: "unavailable" as const,
                    unsupported: UNSUPPORTED_STATUSES.has(error.status),
                  }),
              }),
            );
            if (response._tag === "unavailable") {
              return response;
            }
            const rest = response.response;
            if (rest.status === 304 && previous) {
              return { _tag: "notModified", next: previous.next };
            }
            if (rest.status !== 200 || rest.truncated) {
              return yield* fail(rest.status);
            }
            const decodedHead =
              kind === "head"
                ? yield* decodeHead(rest.body).pipe(Effect.mapError(() => fail(rest.status)))
                : undefined;
            const validator: Validator = {
              etag: rest.headers["etag"]?.trim(),
              next: /rel="next"/.test(rest.headers["link"] ?? ""),
              ...(kind === "runs"
                ? {
                    workflowRuns: Option.map(
                      decodeWorkflowRuns(rest.body),
                      (decoded) => decoded.workflow_runs,
                    ),
                  }
                : {}),
            };
            return {
              _tag: "updated",
              validatorKey,
              validator,
              ...(decodedHead === undefined ? {} : { head: decodedHead }),
            };
          });
          const root = `repos/${input.repository}`;
          const revalidateHeadEndpoints = (
            headSha: string,
          ): Effect.Effect<RevalidateEndpointsResult, GitHubPullRequestApiError> =>
            Effect.suspend(() => {
              const runsEndpoint = `${root}/actions/runs?head_sha=${headSha}`;
              const endpoints = [
                `${root}/commits/${headSha}/check-runs?filter=all`,
                `${root}/commits/${headSha}/status`,
                runsEndpoint,
              ];
              const updates = new Map<string, Validator>();
              const runPages: Array<string> = [];
              let changed = false;
              // Each endpoint has its own cursor; only pages within one endpoint depend on each other.
              // An unavailable endpoint interrupts the others so the fallback read starts at once.
              return Effect.forEach(
                endpoints,
                Effect.fn("gitHubConditionalChecks.revalidateEndpoint")(function* (endpoint) {
                  for (let page = 1; ; page++) {
                    if (page > 100) return yield* fail(200);
                    const paged = `${endpoint}${endpoint.includes("?") ? "&" : "?"}per_page=100&page=${page}`;
                    const fetched = yield* get(
                      paged,
                      endpoint === runsEndpoint ? "runs" : undefined,
                    );
                    if (fetched._tag === "unavailable") {
                      return yield* new ChecksUnavailable({ unsupported: fetched.unsupported });
                    }
                    if (endpoint === runsEndpoint) runPages.push(paged.toLowerCase());
                    if (fetched._tag === "updated") {
                      changed = true;
                      updates.set(fetched.validatorKey, fetched.validator);
                      if (!fetched.validator.next) return;
                    } else if (!fetched.next) {
                      return;
                    }
                  }
                }),
                { concurrency: 3, discard: true },
              ).pipe(
                Effect.map((): RevalidateEndpointsResult => ({
                  available: true,
                  changed,
                  updates,
                  runPages,
                })),
                Effect.catchTags({
                  ChecksUnavailable: ({ unsupported }) =>
                    Effect.succeed<RevalidateEndpointsResult>({
                      available: false,
                      unsupported,
                    }),
                }),
              );
            });

          const pullEndpoint = `${root}/pulls/${input.number}`;
          const cachedHeadSha = entry.head?.head.sha ?? null;
          let headFetch: EndpointFetch;
          let endpointsResult: RevalidateEndpointsResult | null = null;
          if (cachedHeadSha !== null) {
            // Defer entry mutations until pulls/{n} confirms the cached head SHA is still live,
            // interrupting the speculative check endpoints immediately if the head moved.
            let stoppedHead: EndpointFetch | null = null;
            [headFetch, endpointsResult] = yield* Effect.all(
              [
                get(pullEndpoint, "head").pipe(
                  Effect.flatMap((fetched) => {
                    if (
                      fetched._tag === "unavailable" ||
                      (fetched._tag === "updated" &&
                        fetched.head !== undefined &&
                        fetched.head.head.sha !== cachedHeadSha)
                    ) {
                      stoppedHead = fetched;
                      return Effect.fail(new HeadStopped());
                    }
                    return Effect.succeed(fetched);
                  }),
                ),
                revalidateHeadEndpoints(cachedHeadSha),
              ],
              { concurrency: 2 },
            ).pipe(
              Effect.catchTags({
                HeadStopped: () => Effect.succeed([stoppedHead!, null] as const),
              }),
            );
          } else {
            headFetch = yield* get(pullEndpoint, "head");
          }

          if (headFetch._tag === "unavailable") {
            entry.supported &&= !headFetch.unsupported;
            entry.value = null;
            return yield* read;
          }
          if (headFetch._tag === "updated") {
            entry.value = null;
            if (headFetch.head !== undefined) {
              if (entry.head?.head.sha !== headFetch.head.head.sha) entry.validators.clear();
              entry.head = headFetch.head;
            }
            entry.validators.set(headFetch.validatorKey, headFetch.validator);
          }
          const head = entry.head;
          if (head === null) return yield* fail(200);

          const finalEndpoints = endpointsResult ?? (yield* revalidateHeadEndpoints(head.head.sha));
          if (!finalEndpoints.available) {
            entry.supported &&= !finalEndpoints.unsupported;
            entry.value = null;
            return yield* read;
          }
          if (finalEndpoints.changed) {
            entry.value = null;
          }
          for (const [validatorKey, validator] of finalEndpoints.updates) {
            entry.validators.set(validatorKey, validator);
          }
          const now = yield* Clock.currentTimeMillis;
          if (entry.value !== null && now - entry.readAt < 5 * 60_000) return entry.value;
          const pages = finalEndpoints.runPages.map(
            (endpoint) => entry.validators.get(endpoint)?.workflowRuns ?? Option.none(),
          );
          const allRuns = pages.every(Option.isSome)
            ? pages.flatMap((page) => (Option.isSome(page) ? page.value : []))
            : null;
          const known =
            allRuns === null
              ? null
              : {
                  headSha: head.head.sha,
                  runs: extractPullRequestWorkflowRuns(allRuns),
                  unfinished: toUnfinishedWorkflowRuns(allRuns),
                };
          const fresh = yield* withPin(read.pipe(Effect.provideService(KnownWorkflowRuns, known)));
          const value = {
            state: fresh.state,
            checks: fresh.checks,
            ...(fresh.workflowApprovalsRequired === undefined
              ? {}
              : { workflowApprovalsRequired: fresh.workflowApprovalsRequired }),
          };
          entry.value =
            fresh.workflowApprovalsRequired !== undefined && fresh.headSha === head.head.sha
              ? value
              : null;
          entry.readAt = now;
          return fresh;
        }),
      );
    });
});
