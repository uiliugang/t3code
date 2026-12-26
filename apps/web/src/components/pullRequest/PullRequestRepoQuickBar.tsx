import {
  pullRequestRepositoryMonogram,
  splitPullRequestRepositoryName,
  type PullRequestRepositoryFacet,
} from "@t3tools/client-runtime/pull-request-grouping";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ArrowLeftIcon, ChevronsDownUpIcon, ChevronsUpDownIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { Button } from "../ui/button";

export function PullRequestRepoMonogram({ name }: { readonly name: string }) {
  return (
    <span
      aria-hidden="true"
      className="inline-flex size-4.5 shrink-0 items-center justify-center rounded-sm bg-muted text-3xs leading-none font-semibold tracking-tight text-muted-foreground select-none"
    >
      {pullRequestRepositoryMonogram(name)}
    </span>
  );
}

export function PullRequestRepoQuickBar({
  facets,
  scopedProjectId,
  scopedEnvironmentId,
  scopedProject,
  scopedProjectTitle,
  collapsibleRepoCount,
  allReposCollapsed,
  onSelectRepository,
  onClearRepositoryScope,
  onToggleAllCollapsed,
}: {
  readonly facets: ReadonlyArray<PullRequestRepositoryFacet>;
  readonly scopedProjectId: ProjectId | undefined;
  readonly scopedEnvironmentId: EnvironmentId | undefined;
  readonly scopedProject: ProjectFaviconProject | undefined;
  readonly scopedProjectTitle: string | undefined;
  readonly collapsibleRepoCount: number;
  readonly allReposCollapsed: boolean;
  readonly onSelectRepository: (target: {
    readonly projectId: ProjectId;
    readonly environmentId?: string | undefined;
  }) => void;
  readonly onClearRepositoryScope: () => void;
  readonly onToggleAllCollapsed: () => void;
}) {
  const gt = useGT();
  if (facets.length <= 1 && scopedProjectId === undefined) return null;

  const matchesScopedFacet = (facet: PullRequestRepositoryFacet) =>
    scopedProjectId !== undefined &&
    facet.projectId === scopedProjectId &&
    (scopedEnvironmentId === undefined ||
      facet.environmentId === undefined ||
      facet.environmentId === scopedEnvironmentId);

  const totalFacetCount = facets.reduce((sum, facet) => sum + facet.count, 0);
  const activeFacet = facets.find(matchesScopedFacet);
  const fallbackSplit = splitPullRequestRepositoryName(scopedProjectTitle ?? scopedProjectId ?? "");
  const scopeNamespace = activeFacet ? activeFacet.namespace : fallbackSplit.namespace;
  const scopeName = activeFacet ? activeFacet.name : fallbackSplit.name;

  return (
    <div className="flex flex-col gap-3">
      {facets.length > 1 ? (
        <div className="flex min-w-0 items-center gap-2">
          <div
            role="group"
            aria-label={gt`Filter by repository`}
            className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto pr-5 [-ms-overflow-style:none] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden [mask-image:linear-gradient(to_right,black_calc(100%-20px),transparent)]"
          >
            <button
              type="button"
              aria-pressed={scopedProjectId === undefined}
              onClick={onClearRepositoryScope}
              className={cn(
                "inline-flex h-7.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                scopedProjectId === undefined
                  ? "bg-foreground text-background"
                  : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
              )}
            >
              <span>{gt`All repositories`}</span>
              <span
                className={cn(
                  "shrink-0 text-2xs tabular-nums",
                  scopedProjectId === undefined ? "text-background/75" : "text-muted-foreground/70",
                )}
              >
                {totalFacetCount}
              </span>
            </button>
            {facets.map((facet) => {
              const active = matchesScopedFacet(facet);
              return (
                <button
                  key={facet.key}
                  type="button"
                  aria-pressed={active}
                  onClick={() =>
                    onSelectRepository({
                      projectId: facet.projectId,
                      environmentId: facet.environmentId,
                    })
                  }
                  className={cn(
                    "inline-flex h-7.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2.5 text-xs font-medium whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    active
                      ? "bg-foreground text-background"
                      : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                  )}
                >
                  {facet.reviewRequestedCount > 0 ? (
                    <span
                      aria-hidden
                      className={cn(
                        "size-1.5 shrink-0 rounded-full",
                        active ? "bg-background/85" : "bg-info",
                      )}
                    />
                  ) : null}
                  <span data-privacy="project" className="max-w-44 truncate">
                    {facet.displayName}
                  </span>
                  <span
                    className={cn(
                      "shrink-0 text-2xs tabular-nums",
                      active ? "text-background/75" : "text-muted-foreground/70",
                    )}
                  >
                    {facet.count}
                  </span>
                </button>
              );
            })}
          </div>
          {scopedProjectId === undefined && collapsibleRepoCount > 0 ? (
            <Button size="xs" variant="ghost-muted" onClick={onToggleAllCollapsed}>
              {allReposCollapsed ? (
                <ChevronsUpDownIcon aria-hidden />
              ) : (
                <ChevronsDownUpIcon aria-hidden />
              )}
              <span>{allReposCollapsed ? gt`Expand all` : gt`Collapse all`}</span>
            </Button>
          ) : null}
        </div>
      ) : null}

      {scopedProjectId !== undefined ? (
        <div className="flex items-center gap-2 border-b border-border/50 px-3 pb-2.5">
          {scopedProject ? (
            <ProjectFavicon project={scopedProject} className="size-4.5 shrink-0" />
          ) : (
            <PullRequestRepoMonogram name={scopeName} />
          )}
          <span data-privacy="project" className="min-w-0 flex-1 truncate text-sm leading-tight">
            {scopeNamespace ? (
              <span className="font-normal text-muted-foreground">{scopeNamespace}/</span>
            ) : null}
            <span className="font-semibold text-foreground">{scopeName}</span>
          </span>
          <Button size="xs" variant="ghost-muted" onClick={onClearRepositoryScope}>
            <ArrowLeftIcon aria-hidden />
            <span>{gt`All repositories`}</span>
          </Button>
        </div>
      ) : null}
    </div>
  );
}
