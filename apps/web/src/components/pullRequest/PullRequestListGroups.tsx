import type {
  PullRequestEntryRole,
  PullRequestListGroupBy,
  PullRequestRepositoryGroupSection,
  PullRequestRepositorySection,
} from "@t3tools/client-runtime/pull-request-grouping";
import type { EnvironmentId, ProjectId, PullRequestAction } from "@t3tools/contracts";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  EyeIcon,
  LayersIcon,
  PenLineIcon,
  UserCheckIcon,
  UsersIcon,
  type LucideIcon,
} from "lucide-react";
import { Fragment, useDeferredValue, useId, type RefCallback } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { cn } from "~/lib/utils";
import { getSourceControlPresentationForKind } from "~/sourceControlPresentation";
import { ProjectFavicon, type ProjectFaviconProject } from "../ProjectFavicon";
import { Separator } from "../ui/separator";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  pullRequestEntryKey,
  scorePullRequestMatch,
  type EnvironmentPullRequestEntry,
  type PullRequestGroup,
} from "./pullRequestList.logic";
import { pullRequestProjectKey } from "./PullRequestListFilters";
import { PullRequestRepoMonogram } from "./PullRequestRepoQuickBar";
import { PullRequestRow, type PullRequestRowTarget } from "./PullRequestRow";
import {
  PullRequestSpeedModeProvider,
  type PullRequestSpeedActionResult,
} from "./PullRequestSpeedActions";

const GROUP_ICONS: Record<string, LucideIcon> = {
  authored: PenLineIcon,
  reviewRequested: EyeIcon,
  others: UsersIcon,
};

const MATCHED_ELSEWHERE_SCORE = 10;
const FIRST_PAINT_ROWS = 24;

type SelectedPullRequestTarget = {
  readonly environmentId: string | undefined;
  readonly repository: string;
  readonly host: string | undefined;
  readonly target: PullRequestRowTarget["target"];
  readonly number: number;
} | null;

function isSelectedPullRequest(
  selected: SelectedPullRequestTarget,
  entry: EnvironmentPullRequestEntry,
): boolean {
  return (
    selected !== null &&
    selected.environmentId === entry.environmentId &&
    selected.repository === entry.repository &&
    selected.host?.toLowerCase() === entry.host.toLowerCase() &&
    selected.target?.provider === entry.target?.provider &&
    selected.target?.origin === entry.target?.origin &&
    selected.number === entry.number
  );
}

function firstPaintGroups<Group extends { entries: ReadonlyArray<unknown> }>(
  groups: ReadonlyArray<Group>,
): ReadonlyArray<Group> {
  let left = FIRST_PAINT_ROWS;
  return groups.flatMap((group) => {
    const entries = group.entries.slice(0, left);
    left -= entries.length;
    return entries.length === 0 ? [] : [{ ...group, entries }];
  });
}

function firstPaintRepositorySections(
  sections: ReadonlyArray<PullRequestRepositorySection<EnvironmentPullRequestEntry>>,
  collapsedRepos: ReadonlySet<string>,
  searchActive: boolean,
): ReadonlyArray<PullRequestRepositorySection<EnvironmentPullRequestEntry>> {
  let left = FIRST_PAINT_ROWS;
  const result: PullRequestRepositorySection<EnvironmentPullRequestEntry>[] = [];
  for (const section of sections) {
    if (section.kind === "repository" && !searchActive && collapsedRepos.has(section.key)) {
      result.push(section);
      continue;
    }
    if (left <= 0) break;
    const entries = section.entries.slice(0, left);
    left -= entries.length;
    if (entries.length > 0) {
      result.push({ ...section, entries });
    }
  }
  return result;
}

function PullRequestGroupHeader({
  group,
  count,
}: {
  group: { key: string; label: string };
  count: number;
}) {
  const resolve = useMessages();
  const Icon = GROUP_ICONS[group.key] ?? LayersIcon;
  return (
    <div className="flex items-center gap-2 px-3 pb-1 text-xs font-medium text-muted-foreground/70">
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <h2 className="shrink-0">{resolve(group.label)}</h2>
      <span className="shrink-0 tabular-nums text-muted-foreground/50">{count}</span>
      <Separator className="min-w-2 flex-1" />
    </div>
  );
}

interface SharedListProps {
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string> | null;
  readonly query: string;
  readonly selected: SelectedPullRequestTarget;
  readonly showProvider: boolean;
  readonly statsRef: RefCallback<HTMLDivElement>;
  readonly onSelect: (entry: PullRequestRowTarget) => void;
  readonly onIntent: (entry: PullRequestRowTarget | null) => void;
  readonly hostActionsOf: (entry: EnvironmentPullRequestEntry) => ReadonlySet<PullRequestAction>;
  readonly onActed: (result: PullRequestSpeedActionResult) => void;
  readonly closingKeys: ReadonlySet<string>;
  readonly sweepingKeys: ReadonlySet<string>;
  readonly onCloseSweepStart: (entry: EnvironmentPullRequestEntry, event: PointerEvent) => void;
}

function PullRequestListRowItem({
  entry,
  showProjectTitle,
  showProvider,
  environmentLabel,
  roleBadge,
  query,
  selected,
  statsRef,
  onSelect,
  onIntent,
  hostActionsOf,
  onActed,
  closingKeys,
  sweepingKeys,
  onCloseSweepStart,
}: Omit<SharedListProps, "environmentLabels" | "showProvider"> & {
  readonly entry: EnvironmentPullRequestEntry;
  readonly showProjectTitle: boolean;
  readonly showProvider: boolean;
  readonly environmentLabel?: string | undefined;
  readonly roleBadge?: PullRequestEntryRole;
}) {
  const entryKey = pullRequestEntryKey(entry);
  return (
    <PullRequestRow
      statsKey={entryKey}
      statsRef={statsRef}
      entry={entry}
      showProjectTitle={showProjectTitle}
      showProvider={showProvider}
      {...(environmentLabel !== undefined ? { environmentLabel } : {})}
      {...(roleBadge !== undefined ? { roleBadge } : {})}
      matchedElsewhere={
        query.length > 0 && scorePullRequestMatch(entry, query) <= MATCHED_ELSEWHERE_SCORE
      }
      selected={isSelectedPullRequest(selected, entry)}
      onSelect={onSelect}
      onIntent={onIntent}
      hostActions={hostActionsOf(entry)}
      onActed={onActed}
      closing={closingKeys.has(entryKey)}
      sweeping={sweepingKeys.has(entryKey)}
      onCloseSweepStart={onCloseSweepStart}
    />
  );
}

function PullRequestInvolvementGroups({
  groups,
  environmentLabels,
  query,
  selected,
  showProvider,
  statsRef,
  onSelect,
  onIntent,
  hostActionsOf,
  onActed,
  closingKeys,
  sweepingKeys,
  onCloseSweepStart,
}: SharedListProps & {
  readonly groups: ReadonlyArray<PullRequestGroup<EnvironmentPullRequestEntry>>;
}) {
  // Every row mounts tooltips and actions; painting a first screenful before the rest keeps
  // opening the page from blocking on the whole list.
  const shownGroups = useDeferredValue(groups, firstPaintGroups(groups));
  const counts = new Map(groups.map((group) => [group.key, group.entries.length]));
  return (
    <div className={cn("space-y-3", sweepingKeys.size > 0 && "**:pointer-events-none")}>
      {shownGroups.map((group) => (
        <div key={group.key}>
          {group.label ? (
            <PullRequestGroupHeader
              group={group}
              count={counts.get(group.key) ?? group.entries.length}
            />
          ) : null}
          {group.entries.map((entry, index) => (
            <Fragment key={pullRequestEntryKey(entry)}>
              {index > 0 ? <Separator /> : null}
              <PullRequestListRowItem
                entry={entry}
                showProjectTitle
                showProvider={showProvider}
                environmentLabel={environmentLabels?.get(entry.environmentId)}
                query={query}
                selected={selected}
                statsRef={statsRef}
                onSelect={onSelect}
                onIntent={onIntent}
                hostActionsOf={hostActionsOf}
                onActed={onActed}
                closingKeys={closingKeys}
                sweepingKeys={sweepingKeys}
                onCloseSweepStart={onCloseSweepStart}
              />
            </Fragment>
          ))}
        </div>
      ))}
    </div>
  );
}

function PullRequestRepositorySectionBlock({
  section,
  totalCount,
  expanded,
  searchActive,
  project,
  environmentLabels,
  query,
  selected,
  showProvider,
  roleOf,
  onToggleCollapse,
  onFocusRepository,
  statsRef,
  onSelect,
  onIntent,
  hostActionsOf,
  onActed,
  closingKeys,
  sweepingKeys,
  onCloseSweepStart,
}: SharedListProps & {
  readonly section: PullRequestRepositoryGroupSection<EnvironmentPullRequestEntry>;
  readonly totalCount: number;
  readonly expanded: boolean;
  readonly searchActive: boolean;
  readonly project: ProjectFaviconProject | undefined;
  readonly roleOf: (entry: EnvironmentPullRequestEntry) => PullRequestEntryRole;
  readonly onToggleCollapse: (repoKey: string) => void;
  readonly onFocusRepository: (target: {
    readonly projectId: ProjectId;
    readonly environmentId?: string | undefined;
  }) => void;
}) {
  const gt = useGT();
  const contentId = useId();
  const { Icon: ProviderIcon, providerName } = getSourceControlPresentationForKind(
    section.provider,
  );
  const hoistedEnvironmentLabel =
    section.sharedEnvironmentId !== undefined
      ? environmentLabels?.get(section.sharedEnvironmentId as EnvironmentId)
      : undefined;
  const focusLabel = gt({
    context: "verb, filter pull requests to only this repository",
  })`Focus`;

  return (
    <section>
      <div className="group/repo-header relative flex items-center gap-2 rounded-lg px-3 py-2 transition-colors hover:bg-accent/50">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={expanded ? contentId : undefined}
          aria-label={section.repository}
          disabled={searchActive}
          onClick={() => onToggleCollapse(section.key)}
          className="absolute inset-0 cursor-pointer rounded-lg outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-default"
        />
        <span className="pointer-events-none flex w-4 shrink-0 items-center justify-center text-muted-foreground">
          {expanded ? (
            <ChevronDownIcon aria-hidden className="size-3.5" />
          ) : (
            <ChevronRightIcon aria-hidden className="size-3.5" />
          )}
        </span>
        <span className="pointer-events-none inline-flex shrink-0 items-center">
          {project ? (
            <ProjectFavicon project={project} className="size-4.5 shrink-0" />
          ) : (
            <PullRequestRepoMonogram name={section.name} />
          )}
        </span>
        <h2
          data-privacy="project"
          className="pointer-events-none min-w-0 truncate text-sm leading-tight"
        >
          {section.namespace ? (
            <span className="font-normal text-muted-foreground">{section.namespace}/</span>
          ) : null}
          <span className="font-semibold text-foreground">{section.name}</span>
        </h2>
        <span className="pointer-events-none shrink-0 text-xs font-medium tabular-nums text-muted-foreground/75">
          {totalCount}
        </span>
        {showProvider && section.sharedProvider ? (
          <SharedTooltipTrigger
            render={<span className="relative z-10 inline-flex shrink-0 text-muted-foreground" />}
            label={providerName}
          >
            <ProviderIcon aria-label={providerName} className="size-3.5" />
          </SharedTooltipTrigger>
        ) : null}
        {hoistedEnvironmentLabel ? (
          <span
            data-privacy="project"
            className="pointer-events-none hidden min-w-0 max-w-28 shrink truncate text-2xs text-muted-foreground @sm/pr-list:inline"
          >
            {hoistedEnvironmentLabel}
          </span>
        ) : null}
        <div className="ml-auto flex shrink-0 items-center gap-2 pl-2 [@media(hover:hover)_and_(pointer:fine)]:grid [@media(hover:hover)_and_(pointer:fine)]:justify-items-end">
          <div className="pointer-events-none flex items-center gap-2 text-2xs tabular-nums text-muted-foreground [@media(hover:hover)_and_(pointer:fine)]:col-start-1 [@media(hover:hover)_and_(pointer:fine)]:row-start-1 [@media(hover:hover)_and_(pointer:fine)]:transition-opacity [@media(hover:hover)_and_(pointer:fine)]:duration-150 [@media(hover:hover)_and_(pointer:fine)]:group-hover/repo-header:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:group-has-[:focus-visible]/repo-header:opacity-0">
            {section.reviewRequestedCount > 0 ? (
              <span className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-info-foreground">
                <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-info" />
                {gt`${plural(
                  { count: section.reviewRequestedCount },
                  {
                    one: part`${{ count: section.reviewRequestedCount }} to review`,
                    other: part`${{ count: section.reviewRequestedCount }} to review`,
                  },
                )}`}
              </span>
            ) : null}
            {!expanded && section.latestUpdatedAt && section.latestTimestamp > 0 ? (
              <span className="whitespace-nowrap">
                <T context="followed by a relative time such as 5m ago or just now">
                  Latest{" "}
                  <Var>
                    <RelativeTime timestamp={section.latestUpdatedAt} />
                  </Var>
                </T>
              </span>
            ) : null}
          </div>
          <button
            type="button"
            aria-label={gt({
              context: "verb, filter pull requests to only this repository",
            })`Focus ${{ repository: section.repository }}`}
            onClick={() =>
              onFocusRepository({
                projectId: section.projectId,
                environmentId: section.environmentId,
              })
            }
            className="relative z-10 inline-flex h-6 cursor-pointer items-center rounded-md border border-border/70 bg-background/95 px-2 text-xs font-medium text-muted-foreground outline-none hover:bg-accent hover:text-foreground focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring [@media(hover:hover)_and_(pointer:fine)]:pointer-events-none [@media(hover:hover)_and_(pointer:fine)]:col-start-1 [@media(hover:hover)_and_(pointer:fine)]:row-start-1 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 [@media(hover:hover)_and_(pointer:fine)]:transition-opacity [@media(hover:hover)_and_(pointer:fine)]:duration-150 [@media(hover:hover)_and_(pointer:fine)]:focus-visible:pointer-events-auto [@media(hover:hover)_and_(pointer:fine)]:focus-visible:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-hover/repo-header:pointer-events-auto [@media(hover:hover)_and_(pointer:fine)]:group-hover/repo-header:opacity-100 [@media(hover:hover)_and_(pointer:fine)]:group-has-[:focus-visible]/repo-header:pointer-events-auto [@media(hover:hover)_and_(pointer:fine)]:group-has-[:focus-visible]/repo-header:opacity-100"
          >
            {focusLabel}
          </button>
        </div>
      </div>
      {expanded ? (
        <>
          <div aria-hidden className="mr-3 ml-9 h-px bg-border/50" />
          <div id={contentId} className="mt-1 space-y-0.5">
            {section.entries.map((entry) => (
              <PullRequestListRowItem
                key={pullRequestEntryKey(entry)}
                entry={entry}
                showProjectTitle={false}
                showProvider={showProvider && !section.sharedProvider}
                environmentLabel={
                  section.sharedEnvironmentId
                    ? undefined
                    : environmentLabels?.get(entry.environmentId)
                }
                roleBadge={roleOf(entry)}
                query={query}
                selected={selected}
                statsRef={statsRef}
                onSelect={onSelect}
                onIntent={onIntent}
                hostActionsOf={hostActionsOf}
                onActed={onActed}
                closingKeys={closingKeys}
                sweepingKeys={sweepingKeys}
                onCloseSweepStart={onCloseSweepStart}
              />
            ))}
          </div>
        </>
      ) : null}
    </section>
  );
}

function PullRequestRepositoryGroups({
  sections,
  roleOf,
  collapsedRepos,
  searchActive,
  projectByKey,
  onToggleRepoCollapse,
  onFocusRepository,
  environmentLabels,
  query,
  selected,
  showProvider,
  statsRef,
  onSelect,
  onIntent,
  hostActionsOf,
  onActed,
  closingKeys,
  sweepingKeys,
  onCloseSweepStart,
}: SharedListProps & {
  readonly sections: ReadonlyArray<PullRequestRepositorySection<EnvironmentPullRequestEntry>>;
  readonly roleOf: (entry: EnvironmentPullRequestEntry) => PullRequestEntryRole;
  readonly collapsedRepos: ReadonlySet<string>;
  readonly searchActive: boolean;
  readonly projectByKey: ReadonlyMap<string, ProjectFaviconProject>;
  readonly onToggleRepoCollapse: (repoKey: string) => void;
  readonly onFocusRepository: (target: {
    readonly projectId: ProjectId;
    readonly environmentId?: string | undefined;
  }) => void;
}) {
  const gt = useGT();
  const shownSections = useDeferredValue(
    sections,
    firstPaintRepositorySections(sections, collapsedRepos, searchActive),
  );
  const counts = new Map(sections.map((section) => [section.key, section.entries.length]));

  return (
    <div className={cn("space-y-4", sweepingKeys.size > 0 && "**:pointer-events-none")}>
      {shownSections.map((section) => {
        if (section.kind === "relevant") {
          return (
            <section key={section.key}>
              <div className="flex items-center gap-2 px-3 py-2">
                <span className="flex w-4 shrink-0 items-center justify-center text-muted-foreground">
                  <UserCheckIcon aria-hidden className="size-3.5" />
                </span>
                <h2 className="text-sm font-semibold text-foreground">{gt`Relevant to you`}</h2>
                <span className="shrink-0 text-xs font-medium tabular-nums text-muted-foreground/75">
                  {counts.get(section.key) ?? section.entries.length}
                </span>
              </div>
              <div aria-hidden className="mr-3 ml-9 h-px bg-border/50" />
              <div className="mt-1 space-y-0.5">
                {section.entries.map((entry) => (
                  <PullRequestListRowItem
                    key={pullRequestEntryKey(entry)}
                    entry={entry}
                    showProjectTitle
                    showProvider={showProvider}
                    environmentLabel={environmentLabels?.get(entry.environmentId)}
                    roleBadge={roleOf(entry)}
                    query={query}
                    selected={selected}
                    statsRef={statsRef}
                    onSelect={onSelect}
                    onIntent={onIntent}
                    hostActionsOf={hostActionsOf}
                    onActed={onActed}
                    closingKeys={closingKeys}
                    sweepingKeys={sweepingKeys}
                    onCloseSweepStart={onCloseSweepStart}
                  />
                ))}
              </div>
            </section>
          );
        }

        if (section.kind === "repository") {
          const expanded = searchActive || !collapsedRepos.has(section.key);
          const project =
            section.environmentId !== undefined
              ? projectByKey.get(
                  pullRequestProjectKey({
                    id: section.projectId,
                    environmentId: section.environmentId as EnvironmentId,
                  }),
                )
              : undefined;
          return (
            <PullRequestRepositorySectionBlock
              key={section.key}
              section={section}
              totalCount={counts.get(section.key) ?? section.entries.length}
              expanded={expanded}
              searchActive={searchActive}
              project={project}
              environmentLabels={environmentLabels}
              query={query}
              selected={selected}
              showProvider={showProvider}
              roleOf={roleOf}
              onToggleCollapse={onToggleRepoCollapse}
              onFocusRepository={onFocusRepository}
              statsRef={statsRef}
              onSelect={onSelect}
              onIntent={onIntent}
              hostActionsOf={hostActionsOf}
              onActed={onActed}
              closingKeys={closingKeys}
              sweepingKeys={sweepingKeys}
              onCloseSweepStart={onCloseSweepStart}
            />
          );
        }

        const multipleRepos = section.entries.some(
          (entry) => entry.repository !== section.entries[0]?.repository,
        );
        const sharedProvider =
          !multipleRepos &&
          section.entries.every((entry) => entry.provider === section.entries[0]?.provider);
        const sharedEnvironment =
          !multipleRepos &&
          section.entries.every(
            (entry) => entry.environmentId === section.entries[0]?.environmentId,
          );
        return (
          <div key={section.key} className="space-y-0.5">
            {section.entries.map((entry) => (
              <PullRequestListRowItem
                key={pullRequestEntryKey(entry)}
                entry={entry}
                showProjectTitle={multipleRepos}
                showProvider={showProvider && !sharedProvider}
                environmentLabel={
                  sharedEnvironment ? undefined : environmentLabels?.get(entry.environmentId)
                }
                roleBadge={roleOf(entry)}
                query={query}
                selected={selected}
                statsRef={statsRef}
                onSelect={onSelect}
                onIntent={onIntent}
                hostActionsOf={hostActionsOf}
                onActed={onActed}
                closingKeys={closingKeys}
                sweepingKeys={sweepingKeys}
                onCloseSweepStart={onCloseSweepStart}
              />
            ))}
          </div>
        );
      })}
    </div>
  );
}

export function PullRequestListGroups({
  groupBy,
  groups,
  repositorySections,
  roleOf,
  collapsedRepos,
  searchActive,
  projectByKey,
  onToggleRepoCollapse,
  onFocusRepository,
  environmentLabels,
  query,
  selected,
  showProvider,
  statsRef,
  onSelect,
  onIntent,
  hostActionsOf,
  onActed,
  closingKeys,
  sweepingKeys,
  onCloseSweepStart,
}: SharedListProps & {
  readonly groupBy: PullRequestListGroupBy;
  readonly groups: ReadonlyArray<PullRequestGroup<EnvironmentPullRequestEntry>>;
  readonly repositorySections: ReadonlyArray<
    PullRequestRepositorySection<EnvironmentPullRequestEntry>
  >;
  readonly roleOf: (entry: EnvironmentPullRequestEntry) => PullRequestEntryRole;
  readonly collapsedRepos: ReadonlySet<string>;
  readonly searchActive: boolean;
  readonly projectByKey: ReadonlyMap<string, ProjectFaviconProject>;
  readonly onToggleRepoCollapse: (repoKey: string) => void;
  readonly onFocusRepository: (target: {
    readonly projectId: ProjectId;
    readonly environmentId?: string | undefined;
  }) => void;
}) {
  return (
    <PullRequestSpeedModeProvider>
      {groupBy === "repository" ? (
        <PullRequestRepositoryGroups
          sections={repositorySections}
          roleOf={roleOf}
          collapsedRepos={collapsedRepos}
          searchActive={searchActive}
          projectByKey={projectByKey}
          onToggleRepoCollapse={onToggleRepoCollapse}
          onFocusRepository={onFocusRepository}
          environmentLabels={environmentLabels}
          query={query}
          selected={selected}
          showProvider={showProvider}
          statsRef={statsRef}
          onSelect={onSelect}
          onIntent={onIntent}
          hostActionsOf={hostActionsOf}
          onActed={onActed}
          closingKeys={closingKeys}
          sweepingKeys={sweepingKeys}
          onCloseSweepStart={onCloseSweepStart}
        />
      ) : (
        <PullRequestInvolvementGroups
          groups={groups}
          environmentLabels={environmentLabels}
          query={query}
          selected={selected}
          showProvider={showProvider}
          statsRef={statsRef}
          onSelect={onSelect}
          onIntent={onIntent}
          hostActionsOf={hostActionsOf}
          onActed={onActed}
          closingKeys={closingKeys}
          sweepingKeys={sweepingKeys}
          onCloseSweepStart={onCloseSweepStart}
        />
      )}
    </PullRequestSpeedModeProvider>
  );
}
