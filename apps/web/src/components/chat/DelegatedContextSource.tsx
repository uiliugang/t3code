import { formatDelegatedContextTokenCap } from "@t3tools/client-runtime/state/subagent-display";
import type { DelegatedTaskContextSource } from "@t3tools/contracts";
import { part, plural, T, useGT, Var } from "gt-react";
import { GitForkIcon } from "lucide-react";

import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { TimelineSystemDivider } from "./TimelineSystemDivider";

/** The short neutral label a row or hover card shows for a forked context snapshot. */
export function DelegatedContextSourceLabel(props: {
  readonly contextSource: DelegatedTaskContextSource | undefined;
  readonly className?: string;
}) {
  const source = props.contextSource;
  if (source === undefined) return null;
  return (
    <span
      className={cn(
        "inline-flex min-w-0 max-w-40 shrink-0 items-center gap-0.5 text-muted-foreground",
        props.className,
      )}
    >
      <GitForkIcon aria-hidden className="size-2.5 shrink-0" />
      <span className="min-w-0 truncate">
        {source.mode === "fork_parent" ? (
          <T>Inherited parent context</T>
        ) : source.sourceThreadTitle !== undefined ? (
          <T>
            Context from{" "}
            <Var>
              <span data-privacy="title" dir={textDirection(source.sourceThreadTitle)}>
                {source.sourceThreadTitle}
              </span>
            </Var>
          </T>
        ) : (
          <T>Inherited thread context</T>
        )}
      </span>
    </span>
  );
}

function useDelegatedContextItemsText(selected: number, omitted: number): string {
  const gt = useGT();
  if (omitted > 0) {
    return gt`${plural(
      { count: selected },
      {
        one: part`${{ count: selected }} item`,
        other: part`${{ count: selected }} items`,
      },
    )} (${{ omitted: omitted }} omitted)`;
  }
  return gt`${plural(
    { count: selected },
    {
      one: part`${{ count: selected }} item`,
      other: part`${{ count: selected }} items`,
    },
  )}`;
}

/** The full breakdown of a forked context snapshot, as one aligned hover-card row. */
export function DelegatedContextSourceDetail(props: {
  readonly contextSource: DelegatedTaskContextSource | undefined;
  readonly className?: string;
}) {
  const source = props.contextSource;
  if (source === undefined) return null;
  return <DelegatedContextSourceDetailRow source={source} className={props.className} />;
}

function DelegatedContextSourceDetailRow(props: {
  readonly source: DelegatedTaskContextSource;
  readonly className?: string | undefined;
}) {
  const { source } = props;
  const items = useDelegatedContextItemsText(source.selectedItems, source.omittedItems);
  const cap = formatDelegatedContextTokenCap(source.tokenBudget);
  return (
    <div className={cn("flex min-w-0 items-start gap-2", props.className)}>
      <GitForkIcon aria-hidden className="mt-0.5 size-3 shrink-0" />
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="min-w-0 truncate">
          {source.mode === "fork_parent" ? (
            <T>Parent context</T>
          ) : source.sourceThreadTitle !== undefined ? (
            <T>
              Context from{" "}
              <Var>
                <span data-privacy="title" dir={textDirection(source.sourceThreadTitle)}>
                  {source.sourceThreadTitle}
                </span>
              </Var>
            </T>
          ) : (
            <T>Thread context</T>
          )}
        </span>
        <span className="min-w-0 whitespace-normal text-muted-foreground/80">
          {items}
          {" · "}
          <T>
            <Var>{cap}</Var> cap
          </T>
          {source.sourceWasRunning ? (
            <>
              {" · "}
              <T>live snapshot</T>
            </>
          ) : null}
        </span>
      </div>
    </div>
  );
}

/** The flat children delimiter that says a delegated child was warm-started from another thread. */
export function DelegatedContextDivider(props: {
  readonly contextSource: DelegatedTaskContextSource;
  /** Absent while the source is the view around this child. */
  readonly onOpen?: (() => void) | undefined;
}) {
  const gt = useGT();
  const source = props.contextSource;
  const sourceLabel =
    source.mode === "fork_parent" ? gt`Inherited parent context` : gt`Inherited context`;
  const items = useDelegatedContextItemsText(source.selectedItems, source.omittedItems);
  return (
    <TimelineSystemDivider
      icon={GitForkIcon}
      label={`${sourceLabel} · ${items}`}
      detail={source.mode === "fork_thread" ? source.sourceThreadTitle : undefined}
      detailDataPrivacy="title"
      {...(props.onOpen === undefined
        ? {}
        : { actionLabel: gt`Open source thread`, onAction: props.onOpen })}
    />
  );
}
