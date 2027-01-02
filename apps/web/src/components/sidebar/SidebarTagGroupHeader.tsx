import { useDroppable } from "@dnd-kit/core";
import type {
  SidebarGroupDot,
  SidebarGroupKind,
} from "@t3tools/client-runtime/state/sidebar-tag-projection";
import type { ContextMenuSource, TagEntity, TagId } from "@t3tools/contracts";
import { ChevronDownIcon, CornerUpLeftIcon, FolderIcon, PinIcon, PlusIcon } from "lucide-react";
import { msg, useGT, useMessages, type Msg } from "gt-react";
import { memo } from "react";

import type { PreviousThreadHighlightStyle } from "~/hooks/usePreviousThreadHighlight";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { TagGlyph } from "../TagGlyph";
import { Button } from "../ui/button";

export const TAG_GROUP_DROP_PREFIX = "tag-group-drop:";

function tagGroupDroppableId(groupKey: string): string {
  return `${TAG_GROUP_DROP_PREFIX}${groupKey}`;
}

export function tagGroupRowId(groupKey: string): string {
  return `group:${groupKey}`;
}

const GROUP_DOT_CLASS_NAME: Record<SidebarGroupDot, string> = {
  attention: "bg-warning",
  failed: "bg-error",
  unread: "bg-success",
  working: "bg-info",
};

const GROUP_DOT_LABEL: Record<SidebarGroupDot, string | Msg> = {
  attention: msg({ context: "sidebar group status, read after its name" })`, needs you`,
  failed: msg({ context: "sidebar group status, read after its name" })`, failed`,
  unread: msg({ context: "sidebar group status, read after its name" })`, unread`,
  working: msg({ context: "sidebar group status, read after its name" })`, working`,
};

export interface SidebarTagGroupHeaderProps {
  readonly groupKey: string;
  readonly kind: SidebarGroupKind;
  readonly tagId: TagId | null;
  readonly tag: TagEntity | null;
  readonly repositoryKey: string | null;
  readonly label: string;
  readonly pinned: boolean;
  readonly collapsed: boolean;
  readonly first?: boolean;
  readonly totalCount: number;
  readonly dot: SidebarGroupDot | null;
  readonly previousThreadProxy?: PreviousThreadHighlightStyle | null;
  readonly isDropActive?: boolean;
  readonly onToggle: (groupKey: string) => void;
  readonly onNewThread?: (
    tagId: TagId | null,
    repositoryKey: string | null,
    options?: { readonly forcePicker?: boolean },
  ) => void;
  readonly onContextMenu?: (
    target: {
      readonly kind: SidebarGroupKind;
      readonly tag: TagEntity | null;
      readonly repositoryKey: string | null;
    },
    position: { x: number; y: number },
    source: ContextMenuSource,
  ) => void;
}

export const SidebarTagGroupHeader = memo(function SidebarTagGroupHeader({
  groupKey,
  kind,
  tagId,
  tag,
  repositoryKey,
  label,
  pinned,
  collapsed,
  first = false,
  totalCount,
  dot,
  previousThreadProxy = null,
  isDropActive,
  onToggle,
  onNewThread,
  onContextMenu,
}: SidebarTagGroupHeaderProps) {
  const gt = useGT();
  const m = useMessages();
  const canAcceptTagDrop = kind === "tag" || kind === "scratch";
  const { setNodeRef, isOver } = useDroppable({
    id: tagGroupDroppableId(groupKey),
    disabled: !canAcceptTagDrop,
    data: { kind: "tag-group-drop", groupKey, tagId, groupKind: kind },
  });

  const rowId = tagGroupRowId(groupKey);
  const showDropHighlight = canAcceptTagDrop && (isDropActive || isOver);
  const isTag = kind === "tag" && tag !== null;
  const isRepositoryHeader =
    repositoryKey !== null && (kind === "repository" || kind === "untagged_repository");
  const isScratch = kind === "scratch";
  const dotClass = dot ? GROUP_DOT_CLASS_NAME[dot] : null;
  const dotLabel = dot ? m(GROUP_DOT_LABEL[dot]) : null;
  const activePreviousProxy = collapsed ? previousThreadProxy : null;
  const canCreate = kind === "tag" || kind === "repository" || kind === "untagged_repository";

  return (
    <li
      ref={setNodeRef}
      data-testid="sidebar-tag-group-header"
      data-tag-group-key={groupKey}
      data-tag-id={tagId ?? undefined}
      data-group-kind={kind}
      className={cn("group/tag-group relative list-none", first ? "mt-0" : "mt-2 first:mt-0")}
    >
      <div
        data-previous-thread-proxy={activePreviousProxy ?? undefined}
        className={cn(
          "isolate relative flex h-7 w-full items-center rounded-(--control-radius) transition-colors hover:bg-sidebar-row-hover",
          activePreviousProxy === "glyph" &&
            "bg-info/8 ring-1 ring-inset ring-info/25 hover:bg-info/12",
          activePreviousProxy === "trail" &&
            "bg-sidebar-foreground/4 after:pointer-events-none after:absolute after:inset-0 after:rounded-(--control-radius) after:border after:border-dashed after:border-info/45 after:content-['']",
          showDropHighlight && "bg-sidebar-row-hover ring-1 ring-inset ring-primary/70",
        )}
      >
        <button
          type="button"
          data-sidebar-row={rowId}
          aria-expanded={!collapsed}
          onClick={() => onToggle(groupKey)}
          onContextMenu={
            onContextMenu && (isTag || isRepositoryHeader)
              ? (event) => {
                  event.preventDefault();
                  onContextMenu(
                    { kind, tag, repositoryKey },
                    { x: event.clientX, y: event.clientY },
                    contextMenuSourceOf(event),
                  );
                }
              : undefined
          }
          className="relative z-10 flex h-7 min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-(--control-radius) px-(--sidebar-row-content-inset) text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        >
          <span aria-hidden className="inline-flex size-3.5 shrink-0 items-center justify-center">
            {isTag ? (
              <TagGlyph
                icon={tag.icon}
                color={tag.color}
                neutralClassName="text-(--sidebar-icon-color)"
                className="size-3.5 shrink-0"
              />
            ) : (
              <FolderIcon
                className={cn(
                  "size-3.5 shrink-0",
                  isScratch ? "text-sidebar-muted-foreground/70" : "text-(--sidebar-icon-color)",
                )}
              />
            )}
          </span>
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-xs",
              isScratch
                ? "font-medium text-sidebar-muted-foreground"
                : "font-semibold text-sidebar-foreground/85",
            )}
            data-privacy={isScratch || isTag ? undefined : "project"}
            dir={textDirection(label)}
          >
            {label}
          </span>
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1.5 transition-opacity",
              canCreate &&
                onNewThread &&
                "pointer-fine:group-hover/tag-group:opacity-0 pointer-fine:group-has-[[data-sidebar-action-for]:focus-visible]/tag-group:opacity-0",
            )}
          >
            {pinned ? (
              <PinIcon
                aria-label={gt`Pinned tag`}
                className="size-3 shrink-0 text-sidebar-muted-foreground/70"
              />
            ) : null}
            {activePreviousProxy === "glyph" ? (
              <CornerUpLeftIcon
                data-testid="sidebar-tag-group-previous-proxy"
                aria-label={gt`Contains previous thread`}
                className="size-3 shrink-0 text-info-foreground"
              />
            ) : activePreviousProxy === "trail" ? (
              <span
                data-testid="sidebar-tag-group-previous-proxy"
                role="img"
                aria-label={gt`Contains previous thread`}
                className="size-2 shrink-0 rounded-full border-2 border-info-foreground bg-sidebar"
              />
            ) : null}
            {dotClass ? (
              <span
                data-testid="sidebar-tag-group-dot"
                data-dot-kind={dot}
                className={cn("size-2 shrink-0 rounded-full", dotClass)}
                aria-label={dotLabel ?? undefined}
              />
            ) : null}
            <span
              data-testid="sidebar-tag-group-count"
              className="shrink-0 text-2xs font-medium tabular-nums text-sidebar-muted-foreground/80"
            >
              {totalCount}
            </span>
            <ChevronDownIcon
              aria-hidden
              data-testid="sidebar-tag-group-chevron"
              className={cn(
                "size-3.5 shrink-0 text-sidebar-muted-foreground/70 transition-transform duration-150 motion-reduce:transition-none",
                collapsed && "-rotate-90",
              )}
            />
          </span>
        </button>
        {canCreate && onNewThread ? (
          <span
            className={cn(
              "inline-flex shrink-0 items-center transition-opacity",
              "pointer-fine:pointer-events-none pointer-fine:absolute pointer-fine:end-[calc(var(--sidebar-row-content-inset)-0.1875rem)] pointer-fine:top-1/2 pointer-fine:z-20 pointer-fine:-translate-y-1/2 pointer-fine:opacity-0",
              "pointer-fine:group-hover/tag-group:pointer-events-auto pointer-fine:group-hover/tag-group:opacity-100",
              "pointer-fine:has-[:focus-visible]:pointer-events-auto pointer-fine:has-[:focus-visible]:opacity-100",
              "not-pointer-fine:me-1",
            )}
          >
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              data-sidebar-action-for={rowId}
              aria-label={gt`New thread in ${{ name: label }}`}
              onClick={(event) => {
                event.stopPropagation();
                if (event.shiftKey) {
                  onNewThread(tagId, repositoryKey, { forcePicker: true });
                } else {
                  onNewThread(tagId, repositoryKey);
                }
              }}
            >
              <PlusIcon className="size-3.5" />
            </Button>
          </span>
        ) : null}
      </div>
    </li>
  );
});
