import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type { EnvironmentId } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowUpCircleIcon,
  BookOpenIcon,
  CheckCircle2Icon,
  FolderIcon,
  GlobeIcon,
  LayersIcon,
  LockIcon,
  PlusIcon,
  RefreshCwIcon,
} from "lucide-react";
import { type CSSProperties, type ComponentType, type KeyboardEvent, useId } from "react";

import { RelativeTime } from "~/components/RelativeTime";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Separator } from "../ui/separator";
import {
  partitionWorkbenchSkillGroups,
  tagColorHex,
  type WorkbenchSkillBadgeKind,
  type WorkbenchSkillGroup,
} from "./skillsWorkbench.logic";

function shortDigest(digest: string | null | undefined): string {
  if (!digest) return "";
  return digest.slice(0, 8);
}

function SkillRowLeadingGlyph({
  kind,
  syncedEnvironmentCount,
}: {
  readonly kind: WorkbenchSkillBadgeKind;
  readonly syncedEnvironmentCount: number;
}) {
  switch (kind) {
    case "version-conflict":
    case "local-modified":
    case "pending-tags":
      return (
        <AlertTriangleIcon
          aria-hidden="true"
          className="size-3.5 shrink-0 text-warning-foreground"
        />
      );
    case "failed":
      return (
        <AlertTriangleIcon aria-hidden="true" className="size-3.5 shrink-0 text-destructive" />
      );
    case "update-available":
      return <ArrowUpCircleIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />;
    case "waiting-transfer":
    case "downloading":
      return (
        <RefreshCwIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      );
    case "local-only":
      return <LockIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />;
    default:
      return (
        <BookOpenIcon
          aria-hidden="true"
          className={cn(
            "size-3.5 shrink-0",
            syncedEnvironmentCount > 0 ? "text-success-foreground" : "text-muted-foreground",
          )}
        />
      );
  }
}

function SkillRowStatusWord({ group }: { readonly group: WorkbenchSkillGroup }) {
  const gt = useGT();
  const { badge } = group.status;
  switch (badge) {
    case "version-conflict":
      return (
        <span className="inline-flex items-center gap-1 text-warning-foreground">
          <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0" />
          <span>{gt`Version conflict`}</span>
        </span>
      );
    case "local-modified":
      return (
        <span className="inline-flex items-center gap-1 text-warning-foreground">
          <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0" />
          <span>{gt`Local modified`}</span>
        </span>
      );
    case "failed":
      return (
        <span className="inline-flex items-center gap-1 text-destructive">
          <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0" />
          <span>{gt`Failed`}</span>
        </span>
      );
    case "pending-tags":
      return (
        <span className="inline-flex items-center gap-1 text-warning-foreground">
          <AlertTriangleIcon aria-hidden="true" className="size-3 shrink-0" />
          <span>{gt`Pending tags`}</span>
        </span>
      );
    case "waiting-transfer":
      return <span className="text-muted-foreground">{gt`Waiting transfer`}</span>;
    case "downloading":
      return <span className="text-muted-foreground">{gt`Syncing`}</span>;
    case "update-available":
      return (
        <span className="inline-flex items-center gap-1 text-info-foreground">
          <ArrowUpCircleIcon aria-hidden="true" className="size-3 shrink-0" />
          <span>{gt`Update available`}</span>
        </span>
      );
    case "local-only":
      return <span className="text-muted-foreground">{gt`Local only`}</span>;
    default: {
      const count = group.syncedEnvironmentCount;
      if (count === 0) {
        const hasMetadataOnly = group.environmentEntries.some(
          (entry) => entry.installation?.status === "metadata-only",
        );
        const hasNotInScope = group.environmentEntries.some(
          (entry) => entry.installation?.status === "not-in-scope",
        );
        return (
          <span className="text-muted-foreground">
            {hasMetadataOnly
              ? gt`Metadata only`
              : hasNotInScope
                ? gt`Not in scope`
                : gt`Not synced`}
          </span>
        );
      }
      return (
        <span className="inline-flex items-center gap-1 text-success-foreground">
          <CheckCircle2Icon aria-hidden="true" className="size-3 shrink-0" />
          <span>
            {count > 1
              ? gt`${plural({ count }, { one: part`${{ count }} env synced`, other: part`${{ count }} envs synced` })}`
              : gt`Synced`}
          </span>
        </span>
      );
    }
  }
}

function SkillGroupHeader({
  id,
  Icon,
  label,
  count,
  warn = false,
}: {
  readonly id: string;
  readonly Icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  readonly label: string;
  readonly count: number;
  readonly warn?: boolean;
}) {
  return (
    <div
      role="presentation"
      className={cn(
        "flex items-center gap-2 px-3 pb-1 text-xs font-medium",
        warn ? "text-warning-foreground" : "text-muted-foreground/70",
      )}
    >
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <span id={id} className="shrink-0">
        {label}
      </span>
      <span aria-hidden="true" className="shrink-0 tabular-nums text-muted-foreground/50">
        {count}
      </span>
      <Separator role="none" className="min-w-2 flex-1" />
    </div>
  );
}

function moveListboxOptionFocus(event: KeyboardEvent<HTMLElement>): void {
  if (
    event.key !== "ArrowDown" &&
    event.key !== "ArrowUp" &&
    event.key !== "Home" &&
    event.key !== "End"
  ) {
    return;
  }
  const options = Array.from(
    event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]:not([disabled])'),
  );
  if (options.length === 0) return;
  const currentIndex = options.findIndex((element) => element === document.activeElement);
  let nextIndex = 0;
  if (event.key === "ArrowDown") {
    nextIndex = currentIndex >= 0 ? (currentIndex + 1) % options.length : 0;
  } else if (event.key === "ArrowUp") {
    nextIndex =
      currentIndex >= 0 ? (currentIndex - 1 + options.length) % options.length : options.length - 1;
  } else if (event.key === "End") {
    nextIndex = options.length - 1;
  }
  event.preventDefault();
  options[nextIndex]?.focus();
}

const MAX_ENV_CHIPS = 3;
const MAX_TAG_CHIPS = 2;

function SkillListRow({
  group,
  selected,
  tabIndex,
  environmentLabels,
  tagRegistry,
  onSelect,
}: {
  readonly group: WorkbenchSkillGroup;
  readonly selected: boolean;
  readonly tabIndex: 0 | -1;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly tagRegistry: Pick<MergedTagRegistry, "tagsById" | "activeTagsById">;
  readonly onSelect: (groupKey: string) => void;
}) {
  const gt = useGT();
  const source = group.primary.definition.meta.value.source;
  const isLocalSource = source.kind === "local";
  const digest = shortDigest(group.primary.definition.desiredRelease.value.digest);

  const visibleEnvs = group.displayEnvironmentIds.slice(0, MAX_ENV_CHIPS);
  const hiddenEnvCount = group.displayEnvironmentIds.length - visibleEnvs.length;

  const visibleTags = group.canonicalTagIds.slice(0, MAX_TAG_CHIPS);
  const hiddenTagCount = group.canonicalTagIds.length - visibleTags.length;

  return (
    <button
      type="button"
      role="option"
      aria-selected={selected}
      tabIndex={tabIndex}
      data-skill-row={group.primary.key}
      data-skill-group={group.key}
      data-skill-badge={group.status.badge ?? "healthy"}
      onClick={() => onSelect(group.key)}
      className={cn(
        "flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
        selected
          ? "bg-accent forced-colors:outline-2 forced-colors:outline-solid forced-colors:-outline-offset-2"
          : "hover:bg-accent/60",
      )}
    >
      <span className="mt-0.75 flex w-4 shrink-0 justify-center">
        <SkillRowLeadingGlyph
          kind={group.status.badge}
          syncedEnvironmentCount={group.syncedEnvironmentCount}
        />
      </span>

      <span className="flex min-w-0 flex-1 flex-col gap-1">
        <span className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="min-w-0 truncate text-sm font-medium text-foreground">{group.name}</span>
          {digest ? (
            <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground/70">
              {digest}
            </span>
          ) : null}
          {group.hasMultipleDigests ? (
            <Badge variant="outline" size="sm">
              {gt`Multi-version`}
            </Badge>
          ) : null}

          {group.showAllEnvironmentsChip ? (
            <Badge variant="secondary" size="sm">
              {gt`All environments`}
            </Badge>
          ) : (
            <>
              {visibleEnvs.map((envId) => (
                <Badge key={envId} variant="secondary" size="sm" data-privacy="project">
                  {environmentLabels.get(envId) ?? envId}
                </Badge>
              ))}
              {hiddenEnvCount > 0 ? (
                <Badge variant="secondary" size="sm">
                  +{hiddenEnvCount}
                </Badge>
              ) : null}
            </>
          )}

          {visibleTags.map((tagId) => {
            const entity = tagRegistry.activeTagsById.get(tagId);
            const label = `#${entity?.name ?? tagId}`;
            const color = tagColorHex(entity?.color);
            return (
              <Badge
                key={tagId}
                variant={color ? "label" : "secondary"}
                size="sm"
                {...(color ? { style: { "--label": color } as CSSProperties } : {})}
              >
                {label}
              </Badge>
            );
          })}
          {hiddenTagCount > 0 ? (
            <Badge variant="secondary" size="sm">
              +{hiddenTagCount}
            </Badge>
          ) : null}

          {group.status.hasCliExport ? (
            <Badge variant="outline" size="sm">
              {gt`CLI`}
            </Badge>
          ) : null}
        </span>

        {group.description ? (
          <span className="line-clamp-2 text-xs leading-snug text-muted-foreground/85">
            {group.description}
          </span>
        ) : null}

        <span className="flex min-w-0 items-center gap-2 text-2xs text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1">
            {isLocalSource ? (
              <FolderIcon aria-hidden="true" className="size-3 shrink-0 opacity-70" />
            ) : (
              <GlobeIcon aria-hidden="true" className="size-3 shrink-0 opacity-70" />
            )}
            <span className="max-w-36 truncate">{source.sourceId}</span>
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-2 whitespace-nowrap">
            {group.status.badge !== "local-only" ? <SkillRowStatusWord group={group} /> : null}
            {group.latestUpdatedAt ? (
              <span className="shrink-0 tabular-nums text-muted-foreground/75">
                <RelativeTime timestamp={group.latestUpdatedAt} />
              </span>
            ) : null}
          </span>
        </span>
      </span>
    </button>
  );
}

export function SkillsList({
  groups,
  totalCount,
  selectedKey,
  environmentLabels,
  tagRegistry,
  hasActiveFilters,
  canInstall = true,
  onSelect,
  onClearFilters,
  onOpenInstall,
}: {
  readonly groups: ReadonlyArray<WorkbenchSkillGroup>;
  readonly totalCount: number;
  readonly selectedKey: string | null;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly tagRegistry: Pick<MergedTagRegistry, "tagsById" | "activeTagsById">;
  readonly hasActiveFilters: boolean;
  readonly canInstall?: boolean;
  readonly onSelect: (groupKey: string) => void;
  readonly onClearFilters: () => void;
  readonly onOpenInstall: () => void;
}) {
  const gt = useGT();
  const listId = useId();

  if (groups.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-16 text-center">
        <p className="text-sm font-medium text-foreground">
          {totalCount > 0 ? gt`No matching skills` : gt`No synced skills yet`}
        </p>
        <p className="max-w-xs text-xs text-muted-foreground">
          {totalCount > 0
            ? gt`Adjust your search or filters to see other skills.`
            : gt`Install a skill or adopt local discoveries in Settings to get started.`}
        </p>
        {hasActiveFilters && totalCount > 0 ? (
          <Button size="sm" variant="outline" onClick={onClearFilters}>
            {gt`Clear filters`}
          </Button>
        ) : (
          <Button size="sm" variant="default" disabled={!canInstall} onClick={onOpenInstall}>
            <PlusIcon />
            {gt`Install`}
          </Button>
        )}
      </div>
    );
  }

  const { attention, synced, local } = partitionWorkbenchSkillGroups(groups);
  const sections: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly Icon: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
    readonly warn?: boolean;
    readonly items: ReadonlyArray<WorkbenchSkillGroup>;
  }> = [
    ...(attention.length > 0
      ? [
          {
            key: "attention",
            label: gt`Needs attention`,
            Icon: AlertTriangleIcon,
            warn: true,
            items: attention,
          },
        ]
      : []),
    ...(synced.length > 0
      ? [
          {
            key: "synced",
            label: gt`Synced across environments`,
            Icon: LayersIcon,
            items: synced,
          },
        ]
      : []),
    ...(local.length > 0
      ? [
          {
            key: "local",
            label: gt`Local only`,
            Icon: LockIcon,
            items: local,
          },
        ]
      : []),
  ];

  const orderedGroups = [...attention, ...synced, ...local];
  const focusableKey =
    (selectedKey !== null && orderedGroups.some((group) => group.key === selectedKey)
      ? selectedKey
      : orderedGroups[0]?.key) ?? null;

  return (
    <div
      role="listbox"
      aria-label={gt`Skills list`}
      onKeyDown={moveListboxOptionFocus}
      className="flex flex-col gap-5 pb-6"
    >
      {sections.map((section) => {
        const headingId = `${listId}-${section.key}`;
        return (
          <div
            key={section.key}
            role="group"
            aria-labelledby={headingId}
            className="flex flex-col gap-0.5"
          >
            <SkillGroupHeader
              id={headingId}
              Icon={section.Icon}
              label={section.label}
              count={section.items.length}
              warn={section.warn === true}
            />
            {section.items.map((group) => (
              <SkillListRow
                key={group.key}
                group={group}
                selected={group.key === selectedKey}
                tabIndex={group.key === focusableKey ? 0 : -1}
                environmentLabels={environmentLabels}
                tagRegistry={tagRegistry}
                onSelect={onSelect}
              />
            ))}
          </div>
        );
      })}
    </div>
  );
}
