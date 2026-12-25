import type { EnvironmentId, EnvironmentMachineKind } from "@t3tools/contracts";
import { part, plural, useGT } from "gt-react";
import { ChevronDownIcon, ChevronUpIcon, ServerIcon } from "lucide-react";
import { useId, useState } from "react";

import { cn } from "~/lib/utils";
import { ConnectionStatusDot } from "../ConnectionStatusDot";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Checkbox } from "../ui/checkbox";

export function useEnvironmentFilterLabel(
  environments: readonly { readonly environmentId: EnvironmentId; readonly label: string }[],
  excludedEnvironmentIds: ReadonlySet<EnvironmentId>,
) {
  const gt = useGT();
  const selected = environments.filter(
    (environment) => !excludedEnvironmentIds.has(environment.environmentId),
  );
  const filtered = selected.length < environments.length;
  const label = !filtered
    ? gt`All environments`
    : selected.length === 0
      ? gt`No environments`
      : selected.length === 1
        ? selected[0]!.label
        : gt`${plural(
            { count: selected.length },
            {
              other: part`${{ count: selected.length }} environments`,
            },
          )}`;
  return { selected, filtered, label };
}

export function SidebarEnvironmentFilter(props: {
  readonly label: string;
  readonly selectedCount: number;
  readonly environments: readonly {
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }[];
  readonly connectedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly excludedEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly machineByEnvironmentId: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly onChange: (excludedIds: ReadonlySet<EnvironmentId>) => void;
}) {
  const gt = useGT();
  const totalCount = props.environments.length;
  const allSelected = props.selectedCount === totalCount;
  const onlineCount = props.environments.filter((environment) =>
    props.connectedEnvironmentIds.has(environment.environmentId),
  ).length;
  const onlineSummaryDotClass =
    onlineCount === totalCount ? "bg-success" : onlineCount > 0 ? "bg-warning" : "bg-destructive";
  const onlineSummaryTextClass =
    onlineCount === totalCount
      ? "text-muted-foreground"
      : onlineCount > 0
        ? "text-warning-foreground"
        : "text-destructive-foreground";
  const [expanded, setExpanded] = useState(!allSelected);
  const panelId = useId();
  const summaryId = useId();
  const singleSelected = props.selectedCount === 1 && !allSelected;

  return (
    <div className="shrink-0 border-t border-border/70 p-1">
      <button
        type="button"
        aria-label={props.label}
        aria-describedby={totalCount > 0 ? summaryId : undefined}
        aria-expanded={expanded}
        aria-controls={panelId}
        onClick={() => setExpanded((value) => !value)}
        className="flex min-h-8 w-full cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-left text-base outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:min-h-7 sm:text-sm"
      >
        <ServerIcon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
        <span
          data-privacy={singleSelected ? "project" : undefined}
          className="min-w-0 flex-1 truncate"
        >
          {props.label}
        </span>
        {totalCount > 0 ? (
          <span
            id={summaryId}
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 text-2xs font-medium tabular-nums",
              onlineSummaryTextClass,
            )}
          >
            <span aria-hidden className={cn("size-1.5 rounded-full", onlineSummaryDotClass)} />
            <span>{gt`${{ online: onlineCount }}/${{ total: totalCount }} online`}</span>
          </span>
        ) : null}
        {expanded ? (
          <ChevronUpIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        ) : (
          <ChevronDownIcon aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
        )}
      </button>
      {expanded ? (
        <div
          id={panelId}
          role="group"
          aria-label={gt`Filter environments`}
          className="max-h-[min(14rem,calc(var(--available-height)-10rem))] overflow-y-auto"
        >
          <label className="flex min-h-8 cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-base hover:bg-accent sm:min-h-7 sm:text-sm">
            <Checkbox
              checked={allSelected}
              indeterminate={!allSelected && props.selectedCount > 0}
              onCheckedChange={(checked) =>
                props.onChange(
                  checked
                    ? new Set()
                    : new Set(props.environments.map((environment) => environment.environmentId)),
                )
              }
            />
            <span>{gt`All environments`}</span>
          </label>
          {props.environments.map((environment, index) => {
            const connected = props.connectedEnvironmentIds.has(environment.environmentId);
            const statusId = `${panelId}-env-${index}-status`;
            return (
              <label
                key={environment.environmentId}
                data-environment-connected={connected ? "true" : "false"}
                className="flex min-h-8 cursor-pointer items-center gap-2 rounded-sm px-2 py-1 text-base hover:bg-accent sm:min-h-7 sm:text-sm"
              >
                <Checkbox
                  aria-label={environment.label}
                  aria-describedby={statusId}
                  checked={!props.excludedEnvironmentIds.has(environment.environmentId)}
                  onCheckedChange={(checked) => {
                    const liveIds = new Set(props.environments.map((item) => item.environmentId));
                    const next = new Set(
                      [...props.excludedEnvironmentIds].filter((id) => liveIds.has(id)),
                    );
                    if (checked) next.delete(environment.environmentId);
                    else next.add(environment.environmentId);
                    props.onChange(next);
                  }}
                />
                <EnvironmentMachineIcon
                  aria-hidden
                  kind={props.machineByEnvironmentId.get(environment.environmentId) ?? "server"}
                  className={cn(
                    "size-3.5 shrink-0 text-muted-foreground",
                    !connected && "opacity-60",
                  )}
                />
                <span
                  data-privacy="project"
                  className={cn("min-w-0 flex-1 truncate", !connected && "text-muted-foreground")}
                >
                  {environment.label}
                </span>
                <span id={statusId} className="inline-flex shrink-0 items-center gap-1.5">
                  {environment.environmentId === props.primaryEnvironmentId ? (
                    <span className="text-xs text-muted-foreground">{gt`This machine`}</span>
                  ) : null}
                  {connected ? (
                    <span className="sr-only">{gt`Connected`}</span>
                  ) : (
                    <span className="text-xs text-destructive-foreground">{gt`Offline`}</span>
                  )}
                  <ConnectionStatusDot dotClassName={connected ? "bg-success" : "bg-destructive"} />
                </span>
              </label>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
