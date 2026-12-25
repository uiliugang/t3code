import type {
  OrchestrationProjectShell,
  OrchestrationV2ThreadShell,
  PullRequestRef,
  PullRequestSummary,
  SourceControlProviderKind,
  ThreadPullRequestKey,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestsOf,
} from "../sourceControl/threadPullRequests.ts";
import { ownPullRequestRepositories, pullRequestSyncKey } from "./pullRequestSyncKey.ts";

export interface PullRequestTarget {
  readonly url?: string | undefined;
  readonly repository?: string | undefined;
  readonly number?: number | undefined;
  readonly host?: string | undefined;
  readonly target?: ThreadPullRequestKey["target"];
}

export class PullRequestUrlInvalidError extends Schema.TaggedError<
  PullRequestUrlInvalidError,
  { readonly brand: unique symbol }
>()("PullRequestUrlInvalidError", {}) {
  override get message(): string {
    return "This is not a recognised pull request URL. For other HTTP(S) URLs, also pass repository and number.";
  }
}

export class PullRequestTargetIncompleteError extends Schema.TaggedError<
  PullRequestTargetIncompleteError,
  { readonly brand: unique symbol }
>()("PullRequestTargetIncompleteError", {}) {
  override get message(): string {
    return "Pass url, or number and repository (default: this project's).";
  }
}

export class PullRequestBranchHasNoneError extends Schema.TaggedError<PullRequestBranchHasNoneError>()(
  "PullRequestBranchHasNoneError",
  {},
) {
  override get message(): string {
    return "This thread's branch has no known PR. Pass number, or open one with pull_request_create.";
  }
}

export class PullRequestHostRequiredError extends Schema.TaggedError<
  PullRequestHostRequiredError,
  { readonly brand: unique symbol }
>()("PullRequestHostRequiredError", {}) {
  override get message(): string {
    return "This thread's project has no recognised remote. Pass host or url.";
  }
}

export class PullRequestUrlUnavailableError extends Schema.TaggedError<
  PullRequestUrlUnavailableError,
  { readonly brand: unique symbol }
>()("PullRequestUrlUnavailableError", {}) {
  override get message(): string {
    return "This thread's project is on a host with no known pull request URL shape. Pass url.";
  }
}

export class PullRequestRepositoryInvalidError extends Schema.TaggedError<PullRequestRepositoryInvalidError>()(
  "PullRequestRepositoryInvalidError",
  {},
) {
  override get message(): string {
    return "Pass repository as owner/repo, without the host.";
  }
}

export type PullRequestTargetError =
  | PullRequestUrlInvalidError
  | PullRequestTargetIncompleteError
  | PullRequestHostRequiredError
  | PullRequestUrlUnavailableError
  | PullRequestRepositoryInvalidError;

export interface ResolvedTarget extends ThreadPullRequestKey {
  readonly url: string;
}

export function isProjectPullRequest(
  project: OrchestrationProjectShell,
  target: { readonly host: string; readonly repository: string },
): boolean {
  const own = pullRequestSyncKey(
    { projectId: project.id, host: target.host, repository: target.repository, number: 1 },
    project.repositoryIdentity,
  );
  return (
    own !== null &&
    ownPullRequestRepositories(project.repositoryIdentity).some(
      ({ key }) => own.host === key.host && own.repository === key.repository,
    )
  );
}

const listingProvider = Symbol.for("@t3tools/pullRequest/listingProvider");

type ProjectWithListingProvider = OrchestrationProjectShell & {
  readonly [listingProvider]?: SourceControlProviderKind | undefined;
};

/** Keeps an origin remote's dynamically discovered provider without altering the upstream identity. */
export function withListingProvider(
  project: OrchestrationProjectShell,
  provider: SourceControlProviderKind,
): OrchestrationProjectShell {
  const tagged: ProjectWithListingProvider = { ...project, [listingProvider]: provider };
  return tagged;
}

export function projectForPullRequestListing(
  project: OrchestrationProjectShell,
): OrchestrationProjectShell {
  const identity = project.repositoryIdentity;
  const origin = identity?.origin;
  if (identity == null || origin === undefined) return project;
  const remoteUrl = origin.remoteUrl ?? `https://${origin.canonicalKey}`;
  const recognized = sourceControlDefinitions.recognizeRemote(remoteUrl);
  const refined = (project as ProjectWithListingProvider)[listingProvider];
  const sameHost =
    origin.canonicalKey.split("/")[0]?.toLowerCase() ===
    identity.canonicalKey.split("/")[0]?.toLowerCase();
  const provider =
    refined !== undefined && refined !== "unknown"
      ? refined
      : recognized !== null && recognized.kind !== "unknown"
        ? recognized.kind
        : sameHost && identity.provider !== undefined && identity.provider !== "unknown"
          ? identity.provider
          : recognized?.kind;
  return {
    ...project,
    repositoryIdentity: {
      canonicalKey: origin.canonicalKey,
      locator: { source: "git-remote", remoteName: "origin", remoteUrl },
      displayName: origin.displayName ?? origin.canonicalKey.split("/").slice(1).join("/"),
      ...(provider === undefined ? {} : { provider }),
    },
  };
}

function normalizedHost(host: string): string {
  return URL.parse(`https://${host}`)?.hostname.toLowerCase() ?? host.toLowerCase();
}

/** A bare PR number defaults to a fork's `origin` repository rather than its upstream. */
export function projectForNamedPullRequest(
  input: PullRequestTarget,
  project: OrchestrationProjectShell | undefined,
): OrchestrationProjectShell | undefined {
  if (input.url !== undefined || project === undefined) return project;
  const identity = project.repositoryIdentity;
  if (identity?.origin === undefined) return project;
  const listing = projectForPullRequestListing(project);
  const originHost = identity.origin.canonicalKey.split("/")[0]?.toLowerCase();
  const upstreamHost = identity.canonicalKey.split("/")[0]?.toLowerCase();
  const wantedHost = input.host === undefined ? undefined : normalizedHost(input.host);
  if (input.repository === undefined) {
    return wantedHost !== undefined && wantedHost === upstreamHost && wantedHost !== originHost
      ? project
      : listing;
  }
  if (wantedHost !== undefined) {
    return wantedHost === originHost && wantedHost !== upstreamHost ? listing : project;
  }
  const originSelector =
    listing.repositoryIdentity == null
      ? null
      : sourceControlDefinitions.repositorySelector(listing.repositoryIdentity);
  const upstreamSelector = sourceControlDefinitions.repositorySelector(identity);
  return originSelector !== null &&
    originSelector.toLowerCase() === input.repository.toLowerCase() &&
    upstreamSelector?.toLowerCase() !== input.repository.toLowerCase()
    ? listing
    : project;
}

function projectHostAndProvider(project: OrchestrationProjectShell | undefined): {
  readonly host: string | null;
  readonly kind: SourceControlProviderKind | null;
} {
  const identity = project?.repositoryIdentity;
  const kind = identity?.provider ?? null;
  if (!identity || kind === null) return { host: null, kind: null };
  return {
    host: sourceControlDefinitions.changeRequestHost(identity, kind),
    kind,
  };
}

// A known forge's change request URLs all parse, so anything else on its host is not one.
function hasKnownForge(host: string, project: OrchestrationProjectShell | undefined): boolean {
  if (sourceControlDefinitions.recognizeRemote(`https://${host}`)?.kind !== "unknown") return true;
  const projectHost = projectHostAndProvider(project);
  return projectHost.kind !== "unknown" && projectHost.host?.toLowerCase() === host;
}

export const resolveTarget = Effect.fn("PullRequestsToolkit.resolveTarget")(function* (
  input: PullRequestTarget,
  project: OrchestrationProjectShell | undefined,
) {
  if (input.url !== undefined) {
    const parsed = sourceControlDefinitions.parseChangeRequestUrl(input.url)?.link;
    if (parsed === undefined) {
      const url = URL.parse(input.url);
      if (
        url === null ||
        (url.protocol !== "https:" && url.protocol !== "http:") ||
        hasKnownForge(url.host.toLowerCase(), project) ||
        input.repository === undefined ||
        input.number === undefined
      ) {
        return yield* new PullRequestUrlInvalidError({});
      }
      return {
        ...normalizeThreadPullRequestKey({
          host: url.host,
          repository: input.repository,
          number: input.number,
          ...(input.target === undefined ? {} : { target: input.target }),
        }),
        url: input.url,
      } satisfies ResolvedTarget;
    }
    return {
      ...normalizeThreadPullRequestKey({
        ...parsed,
        ...(input.target === undefined ? {} : { target: input.target }),
        url: input.url,
      }),
      url: input.url,
    } satisfies ResolvedTarget;
  }
  // A bare number names a PR in the project's own repository.
  const projectHost = projectHostAndProvider(project);
  const onProjectHost =
    input.host === undefined ||
    projectHost.host === null ||
    URL.parse(`https://${input.host}`)?.hostname ===
      URL.parse(`https://${projectHost.host}`)?.hostname;
  const inputRepository =
    input.repository ??
    (project?.repositoryIdentity != null && onProjectHost
      ? (sourceControlDefinitions.repositorySelector(project.repositoryIdentity) ?? undefined)
      : undefined);
  if (inputRepository === undefined || input.number === undefined) {
    return yield* new PullRequestTargetIncompleteError({});
  }
  // Azure DevOps tools name the project's repository by its bare name, which no URL can be built
  // from, so it is read as the project's full repository path.
  const own =
    project?.repositoryIdentity == null || inputRepository.includes("/")
      ? null
      : pullRequestSyncKey(
          {
            projectId: project.id,
            host: input.host,
            repository: inputRepository,
            number: input.number,
          },
          project.repositoryIdentity,
        );
  const host = (own?.host ?? input.host ?? projectHost.host)?.toLowerCase();
  if (host === undefined) {
    return yield* new PullRequestHostRequiredError({});
  }
  const repository = (own?.repository ?? inputRepository).toLowerCase();
  // Without a URL, a public forge host says what shape its change request URLs take;
  // any other host is taken to run the project's own forge.
  const kind = sourceControlDefinitions.findByPublicHost(host)?.kind ?? projectHost.kind;
  const definition = kind === null ? null : sourceControlDefinitions.get(kind);
  const url =
    definition?.changeRequestUrl({
      host,
      repository,
      number: input.number,
      remoteUrl:
        input.host === undefined || host === projectHost.host
          ? project?.repositoryIdentity?.locator.remoteUrl
          : undefined,
    }) ?? null;
  if (url === null) {
    // A known forge returns no URL when the repository is not in its shape.
    return yield* definition === null || definition.kind === "unknown"
      ? new PullRequestUrlUnavailableError({})
      : new PullRequestRepositoryInvalidError({});
  }
  return {
    ...normalizeThreadPullRequestKey({
      host,
      repository,
      number: input.number,
      ...(input.target === undefined ? {} : { target: input.target }),
      url,
    }),
    url,
  } satisfies ResolvedTarget;
});

/** Whether a call names a pull request, even incompletely. One that does never gets a default. */
export const namesPullRequest = (input: PullRequestTarget) =>
  input.url !== undefined ||
  input.repository !== undefined ||
  input.number !== undefined ||
  input.host !== undefined;

/** The PR of the thread's branch, for a call that names none. */
export const resolveBranchTarget = Effect.fn("PullRequestsToolkit.resolveBranchTarget")(function* <
  E,
>(
  thread: OrchestrationV2ThreadShell,
  project: OrchestrationProjectShell | undefined,
  readSummary: (ref: PullRequestRef) => Effect.Effect<PullRequestSummary, E>,
) {
  // Status sync sets branchPullRequest later, so a PR this thread just opened counts too,
  // unless it is another branch's or another repository's.
  let opened: ReturnType<typeof threadPullRequestsOf>[number] | undefined;
  if (thread.branchPullRequest == null) {
    const listingProject =
      project?.repositoryIdentity?.origin === undefined
        ? undefined
        : projectForPullRequestListing(project);
    const candidates = threadPullRequestsOf(thread).filter(
      (link) =>
        link.source === "created" &&
        (link.snapshot === null || link.snapshot.headBranch === thread.branch) &&
        (project?.repositoryIdentity == null ||
          isProjectPullRequest(project, link) ||
          (listingProject !== undefined && isProjectPullRequest(listingProject, link))),
    );
    if (project?.repositoryIdentity != null) {
      opened = candidates.at(-1);
    } else {
      const repositories = new Set(
        candidates.map((link) => `${link.host.toLowerCase()}/${link.repository.toLowerCase()}`),
      );
      opened = repositories.size === 1 ? candidates.at(-1) : undefined;
    }
  }
  const known = thread.branchPullRequest ?? opened;
  if (known === undefined) return yield* new PullRequestBranchHasNoneError();
  // Its own URL names its host, which a project without a recognised remote cannot.
  const target = yield* resolveTarget(
    { url: known.url, repository: known.repository, number: known.number },
    project,
  );
  if (opened !== undefined && opened.snapshot === null) {
    // Not synced yet, so only the host knows which branch it was opened from.
    const summary = yield* readSummary({
      projectId: thread.projectId,
      host: target.host,
      repository: target.repository,
      number: target.number,
    });
    if (summary.headBranch !== thread.branch) return yield* new PullRequestBranchHasNoneError();
  }
  return target;
});
