import { useGT } from "gt-react";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { HistoryIcon, SearchIcon, PlusIcon, FolderIcon, ServerIcon, XIcon } from "lucide-react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
  RefObject,
} from "react";

import { Button } from "../ui/button";
import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import { Menu, MenuTrigger, MenuPopup, MenuItem, MenuItemLabel } from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { textDirection } from "~/textDirection";
import { useSearchQueryHistoryStore } from "../../searchQueryHistoryStore";

export interface SidebarThreadHeaderProps {
  actionableFilter?: ReactNode;
  projectScope: ReactNode;
  activeProjectScopeLabel?: string | null | undefined;
  onClearProjectScope?: (() => void) | undefined;
  activeEnvironmentScopeLabel?: string | null | undefined;
  activeEnvironmentScopeIsPrivacySensitive?: boolean | undefined;
  onClearEnvironmentScope?: (() => void) | undefined;
  onNewThread: (event: ReactMouseEvent) => void;
  newThreadDisabled: boolean;
  newThreadShortcutLabel: string | null | undefined;
  onAddProject: () => void;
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
  actionableFilter,
  projectScope,
  activeProjectScopeLabel,
  onClearProjectScope,
  activeEnvironmentScopeLabel,
  activeEnvironmentScopeIsPrivacySensitive = false,
  onClearEnvironmentScope,
  onNewThread,
  newThreadDisabled,
  newThreadShortcutLabel,
  onAddProject,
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
  const gt = useGT();
  const history = useSearchQueryHistoryStore();
  const resultsVisible = isSearching && searchResultCount > 0;
  // Shrinking results can remove the active option; never leave aria-activedescendant pointing at it.
  const activeResultExists = resultsVisible && activeSearchResultIndex < searchResultCount;
  const newThreadLabel = newThreadDisabled ? t("Add project") : t("New thread");
  const newThreadTooltip =
    !newThreadDisabled && newThreadShortcutLabel
      ? gt`New thread (${{ shortcut: newThreadShortcutLabel }})`
      : newThreadLabel;

  return (
    <div className="flex flex-col gap-1">
      <div data-sidebar-toolbar="" className="isolate flex min-w-0 items-center gap-1">
        <div className="flex h-7 min-w-0 flex-1 items-center gap-1.5 rounded-(--control-radius) bg-sidebar-row-hover/65 px-2 text-xs text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
          <SearchIcon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-(--sidebar-icon-color)"
          />
          <SidebarInput
            ref={searchInputRef}
            nativeInput
            type="search"
            dir={textDirection(searchQuery) ?? "auto"}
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
                event.currentTarget.blur();
              } else onSearchKeyDown(event);
            }}
            placeholder={t("Search threads")}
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
          {history.queries.length > 0 ? (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon-micro"
                    variant="ghost-muted"
                    aria-label={gt`Recent searches`}
                  />
                }
              >
                <HistoryIcon className="size-3" />
              </MenuTrigger>
              <MenuPopup align="end" finalFocus={searchInputRef}>
                {history.queries.map((query) => (
                  <MenuItem key={query} onClick={() => onSearchQueryChange(query)}>
                    <MenuItemLabel dir={textDirection(query)}>{query}</MenuItemLabel>
                  </MenuItem>
                ))}
                <MenuItem
                  onClick={() => {
                    onSearchQueryChange("");
                    history.clear();
                  }}
                >
                  <MenuItemLabel>{gt`Clear search history`}</MenuItemLabel>
                </MenuItem>
              </MenuPopup>
            </Menu>
          ) : null}
          {searchQuery.length > 0 ? (
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              className="shrink-0"
              aria-label={t("Clear thread search")}
              onClick={() => {
                onClearSearch();
                searchInputRef.current?.focus();
              }}
            >
              <XIcon className="size-3" />
            </Button>
          ) : null}
        </div>
        {actionableFilter}
        {projectScope}
        <SharedTooltipTrigger
          label={newThreadTooltip}
          side="bottom"
          render={
            <SidebarMenuButton
              size="icon"
              type="button"
              aria-label={newThreadLabel}
              className="relative size-7 shrink-0 not-pointer-fine:overflow-visible"
              onClick={(event) => {
                if (newThreadDisabled) {
                  onAddProject();
                  return;
                }
                onNewThread(event);
              }}
            />
          }
        >
          <PlusIcon />
          <span
            aria-hidden
            className="absolute left-1/2 top-1/2 -z-10 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
          />
        </SharedTooltipTrigger>
      </div>
      {activeProjectScopeLabel ? (
        <div className="flex min-w-0 items-center gap-1.5 px-1.5 text-2xs text-sidebar-muted-foreground pointer-coarse:min-h-11">
          <FolderIcon className="size-3 shrink-0 text-(--sidebar-icon-color)" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">
            {isSearching
              ? t("Searching in {projects}", { projects: activeProjectScopeLabel })
              : activeProjectScopeLabel}
          </span>
          {onClearProjectScope ? (
            <SharedTooltipTrigger
              label={t("Show all projects")}
              render={
                <Button
                  type="button"
                  size="icon-micro"
                  variant="ghost-muted"
                  className="shrink-0"
                  aria-label={t("Show all projects")}
                  onClick={() => {
                    onClearProjectScope();
                    if (isSearching) searchInputRef.current?.focus();
                  }}
                />
              }
              side="bottom"
            >
              <XIcon className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
        </div>
      ) : null}
      {activeEnvironmentScopeLabel ? (
        <div className="flex min-w-0 items-center gap-1.5 px-1.5 text-2xs text-sidebar-muted-foreground pointer-coarse:min-h-11">
          <ServerIcon className="size-3 shrink-0 text-(--sidebar-icon-color)" aria-hidden="true" />
          <span
            data-privacy={activeEnvironmentScopeIsPrivacySensitive ? "project" : undefined}
            className="min-w-0 flex-1 truncate"
          >
            {gt`Environment: ${{ environment: activeEnvironmentScopeLabel }}`}
          </span>
          {onClearEnvironmentScope ? (
            <SharedTooltipTrigger
              label={gt`Show all environments`}
              render={
                <Button
                  type="button"
                  size="icon-micro"
                  variant="ghost-muted"
                  className="shrink-0"
                  aria-label={gt`Show all environments`}
                  onClick={() => {
                    onClearEnvironmentScope();
                    if (isSearching) searchInputRef.current?.focus();
                  }}
                />
              }
              side="bottom"
            >
              <XIcon className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
