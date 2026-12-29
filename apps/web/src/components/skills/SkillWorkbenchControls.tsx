import type { TagIconName } from "@t3tools/contracts";
import type { ReactNode } from "react";

import { cn } from "../../lib/utils";
import { TagGlyph } from "../TagGlyph";

export const SKILL_SEGMENT_TRACK_CLASS =
  "inline-flex w-fit max-w-full flex-wrap items-center gap-0.5 self-start rounded-lg bg-secondary/80 p-0.5 dark:bg-foreground/[0.06]";

export function skillSegmentClass(active: boolean): string {
  return cn(
    "inline-flex h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md px-3 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-50",
    active
      ? "bg-background text-foreground shadow-2xs ring-1 ring-border/60 dark:bg-foreground/[0.12] dark:ring-foreground/15"
      : "text-muted-foreground hover:text-foreground",
  );
}

export function skillChoiceChipClass(selected: boolean): string {
  return cn(
    "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border px-3 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-50",
    selected
      ? "border-foreground/25 bg-foreground/[0.08] font-medium text-foreground dark:border-foreground/30 dark:bg-foreground/[0.12]"
      : "border-border/80 bg-transparent text-muted-foreground hover:border-foreground/20 hover:bg-secondary/50 hover:text-foreground",
  );
}

export function SkillTagChipContent({
  label,
  icon,
}: {
  readonly label: string;
  readonly icon?: TagIconName | null | undefined;
}) {
  const visibleName = label.startsWith("#") ? label.slice(1) : label;
  return (
    <>
      <TagGlyph icon={icon} className="size-3.5 opacity-75" />
      <span className="sr-only">{label}</span>
      <span aria-hidden="true">{visibleName}</span>
    </>
  );
}

export function SkillPropertyRow({
  label,
  description,
  children,
}: {
  readonly label: string;
  readonly description?: string | undefined;
  readonly children: ReactNode;
}) {
  return (
    <section className="grid grid-cols-1 gap-2.5 py-5 first:pt-2 sm:grid-cols-[140px_minmax(0,1fr)] sm:items-start sm:gap-6">
      <div className="flex flex-col gap-1 sm:pt-1.5">
        <h3 className="text-sm font-medium text-foreground">{label}</h3>
        {description ? (
          <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-2.5">{children}</div>
    </section>
  );
}
