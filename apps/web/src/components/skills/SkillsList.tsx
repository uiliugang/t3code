import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { BookOpenIcon, MonitorIcon, PlusIcon, SearchXIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  classifyWorkbenchSkillStatus,
  formatWorkbenchScopeSummary,
  type WorkbenchSkillBadgeKind,
  type WorkbenchSkillItem,
} from "./skillsWorkbench.logic";

function SkillStatusBadge({ kind }: { readonly kind: Exclude<WorkbenchSkillBadgeKind, null> }) {
  const gt = useGT();
  switch (kind) {
    case "version-conflict":
      return (
        <Badge variant="warning" size="sm">
          {gt`Version conflict`}
        </Badge>
      );
    case "local-modified":
      return (
        <Badge variant="warning" size="sm">
          {gt`Local modified`}
        </Badge>
      );
    case "failed":
      return (
        <Badge variant="error" size="sm">
          {gt`Failed`}
        </Badge>
      );
    case "pending-tags":
      return (
        <Badge variant="warning" size="sm">
          {gt`Pending tags`}
        </Badge>
      );
    case "waiting-transfer":
      return (
        <Badge variant="secondary" size="sm">
          {gt`Waiting transfer`}
        </Badge>
      );
    case "downloading":
      return (
        <Badge variant="secondary" size="sm">
          {gt`Syncing`}
        </Badge>
      );
    case "update-available":
      return (
        <Badge variant="info" size="sm">
          {gt`Update available`}
        </Badge>
      );
    case "local-only":
      return (
        <Badge variant="outline" size="sm">
          {gt`Local only`}
        </Badge>
      );
  }
}

export function SkillsList({
  items,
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
  readonly items: ReadonlyArray<WorkbenchSkillItem>;
  readonly totalCount: number;
  readonly selectedKey: string | null;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly tagRegistry: Pick<MergedTagRegistry, "tagsById" | "activeTagsById">;
  readonly hasActiveFilters: boolean;
  readonly canInstall?: boolean;
  readonly onSelect: (key: string) => void;
  readonly onClearFilters: () => void;
  readonly onOpenInstall: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      {items.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-12 text-center">
          <div className="rounded-xl bg-muted p-3 text-muted-foreground">
            {totalCount > 0 ? (
              <SearchXIcon aria-hidden="true" />
            ) : (
              <BookOpenIcon aria-hidden="true" />
            )}
          </div>
          <p className="text-sm font-medium text-foreground">
            {totalCount > 0 ? gt`No matching skills` : gt`No synced skills yet`}
          </p>
          <p className="max-w-xs text-xs text-muted-foreground">
            {totalCount > 0
              ? gt`Adjust your search or filters to see other skills.`
              : gt`Install a skill or adopt local discoveries from Manage to get started.`}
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
      ) : (
        <div role="listbox" aria-label={gt`Skills list`} className="flex flex-col gap-0.5 p-2">
          {items.map((item) => {
            const selected = item.key === selectedKey;
            const status = classifyWorkbenchSkillStatus(item);
            const scopeSummary = formatWorkbenchScopeSummary(item, {
              environmentLabels,
              tagRegistry,
              resolve,
            });
            return (
              <button
                key={item.key}
                type="button"
                role="option"
                aria-selected={selected}
                data-skill-row={item.key}
                data-skill-badge={status.badge ?? "healthy"}
                onClick={() => onSelect(item.key)}
                className={cn(
                  "flex w-full cursor-pointer flex-col gap-1 rounded-lg border px-3 py-2.5 text-start transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  selected ? "border-primary/25 bg-primary/8" : "border-transparent hover:bg-muted",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-sm font-semibold text-foreground">
                    {item.definition.meta.value.name}
                  </span>
                  {status.badge !== null ? <SkillStatusBadge kind={status.badge} /> : null}
                </div>
                {item.definition.meta.value.description ? (
                  <p className="truncate text-xs text-muted-foreground">
                    {item.definition.meta.value.description}
                  </p>
                ) : null}
                <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <MonitorIcon className="size-3.5 shrink-0" aria-hidden="true" />
                  <span className="truncate" data-privacy="project">
                    {scopeSummary}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span className="truncate">{item.definition.meta.value.source.sourceId}</span>
                  {item.kind === "local-only" && status.badge !== "local-only" ? (
                    <SkillStatusBadge kind="local-only" />
                  ) : null}
                  {status.hasCliExport ? (
                    <Badge variant="secondary" size="sm">
                      {gt`CLI`}
                    </Badge>
                  ) : null}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
