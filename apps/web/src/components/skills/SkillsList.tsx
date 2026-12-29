import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { PlusIcon } from "lucide-react";

import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  classifyWorkbenchSkillStatus,
  formatWorkbenchScopeSummary,
  type WorkbenchSkillBadgeKind,
  type WorkbenchSkillItem,
} from "./skillsWorkbench.logic";

function SkillStatusIndicator({ kind }: { readonly kind: Exclude<WorkbenchSkillBadgeKind, null> }) {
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
        <span className="shrink-0 rounded-md bg-foreground/[0.05] px-1.5 py-0.5 text-2xs leading-none text-muted-foreground">
          {gt`Local only`}
        </span>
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

  const nameCounts = new Map<string, number>();
  for (const item of items) {
    const normalized = item.definition.meta.value.name.toLowerCase();
    nameCounts.set(normalized, (nameCounts.get(normalized) ?? 0) + 1);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {items.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-14 text-center">
          <p className="text-sm font-medium text-foreground">
            {totalCount > 0 ? gt`No matching skills` : gt`No synced skills yet`}
          </p>
          <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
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
        <div
          role="listbox"
          aria-label={gt`Skills list`}
          className="flex flex-col gap-1 px-4 pt-3 pb-6"
        >
          {items.map((item) => {
            const selected = item.key === selectedKey;
            const status = classifyWorkbenchSkillStatus(item);
            const isDuplicateName =
              (nameCounts.get(item.definition.meta.value.name.toLowerCase()) ?? 0) > 1;
            const scopeSummary = formatWorkbenchScopeSummary(item, {
              environmentLabels,
              tagRegistry,
              resolve,
              omitLocalOnlyPrefix: status.badge === "local-only",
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
                  "flex w-full cursor-pointer flex-col gap-1.5 rounded-lg px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  selected
                    ? "bg-background text-foreground shadow-2xs ring-1 ring-border/70 dark:bg-foreground/[0.07] dark:ring-foreground/15"
                    : "hover:bg-foreground/[0.04]",
                )}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-sm leading-snug font-medium text-foreground">
                    {item.definition.meta.value.name}
                  </span>
                  {status.badge !== null ? <SkillStatusIndicator kind={status.badge} /> : null}
                </div>
                {item.definition.meta.value.description ? (
                  <p className="truncate text-xs leading-relaxed text-muted-foreground">
                    {item.definition.meta.value.description}
                  </p>
                ) : null}
                <div className="flex items-center justify-between gap-2 pt-0.5 text-xs text-muted-foreground/90">
                  <span
                    data-privacy="project"
                    className={cn(
                      "min-w-0 truncate",
                      isDuplicateName && "font-medium text-foreground/80",
                    )}
                  >
                    {scopeSummary}
                  </span>
                  {status.hasCliExport ? (
                    <span className="shrink-0 rounded bg-foreground/[0.05] px-1.5 py-0.5 font-mono text-3xs leading-none text-muted-foreground">
                      {gt`CLI`}
                    </span>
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
