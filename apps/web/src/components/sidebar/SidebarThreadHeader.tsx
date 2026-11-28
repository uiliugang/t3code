import { useUiTranslation } from "../../hooks/useUiTranslation";
import { SearchIcon, SquarePenIcon, XIcon, ListFilterIcon } from "lucide-react";
import {
  useState,
  useEffect,
  useRef,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import { Menu, MenuTrigger, MenuPopup, MenuCheckboxItem } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export interface SidebarThreadHeaderProps {
  showSettled: boolean;
  showArchived: boolean;
  onShowSettledChange: (value: boolean) => void;
  onShowArchivedChange: (value: boolean) => void;
  hasProjects: boolean;
  projectScope: ReactNode;
  onNewThread: (event: ReactMouseEvent) => void;
  newThreadDisabled: boolean;
  newThreadShortcutLabel: string | null | undefined;
  newThreadInProjectShortcutLabel: string | null | undefined;
  showNewThreadInProjectHint: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  searchResultCount: number;
  activeSearchResultIndex: number;
  onClearSearch: () => void;
}

export function SidebarThreadHeader({
  showSettled,
  showArchived,
  onShowSettledChange,
  onShowArchivedChange,
  hasProjects,
  projectScope,
  onNewThread,
  newThreadDisabled,
  newThreadShortcutLabel,
  newThreadInProjectShortcutLabel,
  showNewThreadInProjectHint,
  searchInputRef,
  searchQuery,
  onSearchQueryChange,
  onSearchKeyDown,
  isSearching,
  searchResultCount,
  activeSearchResultIndex,
  onClearSearch,
}: SidebarThreadHeaderProps) {
  const t = useUiTranslation();
  const [searchOpen, setSearchOpen] = useState(false);
  const returnSearchFocus = useRef(false);
  const expanded = searchOpen || searchQuery.length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the search input after the user expands it
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen, searchInputRef]);
  const resultsVisible = isSearching && searchResultCount > 0;
  // Shrinking results can remove the active option; never leave aria-activedescendant pointing at it.
  const activeResultExists = resultsVisible && activeSearchResultIndex < searchResultCount;
  const newThreadLabel = newThreadShortcutLabel
    ? t("New thread ({shortcut})", { shortcut: newThreadShortcutLabel })
    : t("New thread");

  return (
    <div className="flex items-center gap-1">
      {!expanded ? (
        <span className="min-w-0 flex-1 px-2 text-xs font-medium text-sidebar-muted-foreground">
          {t("Threads")}
        </span>
      ) : null}
      {expanded ? (
        <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
          <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
          <SidebarInput
            ref={searchInputRef}
            nativeInput
            type="search"
            value={searchQuery}
            onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Escape" &&
                !event.nativeEvent.isComposing &&
                searchQuery.length === 0
              ) {
                event.preventDefault();
                event.stopPropagation();
                returnSearchFocus.current = true;
                setSearchOpen(false);
              } else onSearchKeyDown(event);
            }}
            placeholder={t("Search")}
            aria-label={t("Search threads")}
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={resultsVisible}
            aria-controls={resultsVisible ? "sidebar-thread-search-results" : undefined}
            aria-activedescendant={
              activeResultExists
                ? `sidebar-thread-search-result-${activeSearchResultIndex}`
                : undefined
            }
            className="min-w-0 flex-1"
          />
          {expanded ? (
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              className="shrink-0"
              aria-label={t(isSearching ? "Clear thread search" : "Close thread search")}
              onClick={() => {
                if (searchQuery.length > 0) {
                  onClearSearch();
                  searchInputRef.current?.focus();
                } else {
                  returnSearchFocus.current = true;
                  setSearchOpen(false);
                }
              }}
            >
              <XIcon className="size-3" />
            </Button>
          ) : null}
        </div>
      ) : (
        <SidebarHeaderIconButton
          label={t("Search threads")}
          ref={(node) => {
            if (node && returnSearchFocus.current) {
              node.focus();
              returnSearchFocus.current = false;
            }
          }}
          onClick={() => setSearchOpen(true)}
        >
          <SearchIcon />
        </SidebarHeaderIconButton>
      )}
      <Menu>
        <MenuTrigger
          render={
            <SidebarHeaderIconButton
              label={t("Filter threads")}
              isActive={showSettled || showArchived}
            />
          }
        >
          <ListFilterIcon />
        </MenuTrigger>
        <MenuPopup align="end">
          <MenuCheckboxItem
            checked={showSettled}
            onCheckedChange={onShowSettledChange}
            closeOnClick={false}
          >
            {t("Settled")}
          </MenuCheckboxItem>
          <MenuCheckboxItem
            checked={showArchived}
            onCheckedChange={onShowArchivedChange}
            closeOnClick={false}
          >
            {t("Archived")}
          </MenuCheckboxItem>
        </MenuPopup>
      </Menu>
      <div className="flex shrink-0 items-center">
        {hasProjects ? projectScope : null}
        <SidebarHeaderIconButton
          label={t("New thread")}
          disabled={newThreadDisabled}
          onClick={onNewThread}
          tooltip={
            showNewThreadInProjectHint ? (
              <span className="flex flex-col gap-0.5">
                <span>{newThreadLabel}</span>
                <span className="text-muted-foreground">
                  {t("New thread in current project: Shift+click")}
                  {newThreadInProjectShortcutLabel ? ` (${newThreadInProjectShortcutLabel})` : ""}
                </span>
              </span>
            ) : (
              newThreadLabel
            )
          }
        >
          <SquarePenIcon />
        </SidebarHeaderIconButton>
      </div>
    </div>
  );
}

export function SidebarHeaderIconButton({
  label,
  tooltip = label,
  className,
  children,
  ...rest
}: {
  label: string;
  tooltip?: ReactNode;
  className?: string | undefined;
  children?: ReactNode;
} & Omit<
  ComponentProps<typeof SidebarMenuButton>,
  "children" | "className" | "tooltip" | "aria-label"
>) {
  return (
    <SharedTooltipTrigger
      render={
        <SidebarMenuButton
          size="icon"
          type="button"
          aria-label={label}
          {...rest}
          className={cn("relative size-7 shrink-0", className)}
        />
      }
      label={tooltip}
    >
      {children}
      <span
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-1/2 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
      />
    </SharedTooltipTrigger>
  );
}
