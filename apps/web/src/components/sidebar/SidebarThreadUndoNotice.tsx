import { useAtomValue } from "@effect/atom-react";
import { msg, useMessages, plural, part } from "gt-react";
import { useState } from "react";

import {
  threadUndoLabel,
  undoLatestThreadAction,
  useThreadUndoNotice,
} from "../../hooks/showThreadUndoNotice";
import { cn } from "../../lib/utils";
import { primaryServerKeybindingsAtom } from "../../state/server";
import { InlineButton } from "../ui/button";
import { useMobileSidebarSheetMounted } from "../ui/sidebar";

const SHORT_SUMMARY = {
  Settled: ({ count }: { count: number }) =>
    msg`${plural(
      { count },
      {
        "=1": "Settled,",
        other: part`Settled ${{ count }},`,
      },
    )}`,
  Snoozed: ({ count }: { count: number }) =>
    msg`${plural(
      { count },
      {
        "=1": "Snoozed,",
        other: part`Snoozed ${{ count }},`,
      },
    )}`,
  Unpinned: ({ count }: { count: number }) =>
    msg`${plural(
      { count },
      {
        "=1": "Unpinned,",
        other: part`Unpinned ${{ count }},`,
      },
    )}`,
  Archived: ({ count }: { count: number }) =>
    msg`${plural(
      { count },
      {
        "=1": "Archived,",
        other: part`Archived ${{ count }},`,
      },
    )}`,
  Discarded: ({ count }: { count: number }) =>
    msg`${plural(
      { count },
      {
        "=1": "Discarded,",
        other: part`Discarded ${{ count }},`,
      },
    )}`,
};

export function SidebarThreadUndoNotice({ inSidebar = false }: { inSidebar?: boolean }) {
  const notice = useThreadUndoNotice((state) => state.notice);
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);
  const m = useMessages();
  const mobileSidebarSheetMounted = useMobileSidebarSheetMounted();
  // Short enough to fit beside the utility icons; screen readers hear the full summary.
  const summary = notice ? m(SHORT_SUMMARY[notice.action]({ count: notice.count })) : null;

  // Keeps the last text on screen while it fades out, then unmounts on transitionend.
  const [shownSummary, setShownSummary] = useState(summary);
  if (summary && summary !== shownSummary) setShownSummary(summary);
  const text = summary ?? shownSummary;
  if (!text || inSidebar !== mobileSidebarSheetMounted) return null;

  return (
    <div
      className={cn("pointer-events-none relative z-40", !inSidebar && "w-0 shrink-0")}
      aria-hidden={!summary}
      inert={!summary}
    >
      <div
        onTransitionEnd={(event) => {
          if (!summary && event.target === event.currentTarget) setShownSummary(null);
        }}
        className={cn(
          "pointer-events-auto flex w-max max-w-[calc(100vw-2rem)] flex-wrap items-center gap-x-2 gap-y-1 rounded-lg border border-border bg-popover px-3 py-2 text-xs leading-6 text-popover-foreground shadow-sm transition-opacity duration-200 ease-out starting:opacity-0",
          !inSidebar &&
            "absolute bottom-[max(1rem,env(safe-area-inset-bottom))] left-[max(1rem,env(safe-area-inset-left))]",
          !summary && "opacity-0",
        )}
      >
        <span>{text}</span>
        <InlineButton onClick={undoLatestThreadAction} touchTarget="padded">
          {threadUndoLabel(keybindings, m)}
        </InlineButton>
      </div>
    </div>
  );
}
