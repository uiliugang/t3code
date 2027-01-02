import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { MergedSkillsRegistry } from "@t3tools/client-runtime/state/skills";
import {
  buildCustomMarketplaceSourceInput,
  findInstalledSkillMatch,
  formatMarketplacePopularityCount,
} from "@t3tools/client-runtime/state/skillsMarketplace";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  skillFailureMessage,
  type EnvironmentId,
  type MarketplaceSkillSummary,
  type MarketplaceSort,
  type MarketplaceSourceDescriptor,
  type MarketplaceSourceWarning,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useLocale, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  BadgeCheckIcon,
  CompassIcon,
  DownloadIcon,
  Maximize2Icon,
  Minimize2Icon,
  PlusIcon,
  SearchIcon,
  StarIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { isElectron } from "../../env";
import { cn } from "../../lib/utils";
import { COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS } from "../../workspaceTitlebar";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { skillAtoms, useSkillActions } from "../../state/skills";
import { PreviewPanelShell } from "../preview/PreviewPanelShell";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Separator } from "../ui/separator";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  formatMarketplaceSourceLabel,
  marketplaceItemKey,
  MarketplacePreviewDrawer,
} from "./MarketplacePreviewDrawer";
import { SkillsHeaderBar, type SkillsWorkbenchTab } from "./SkillsPage";
import {
  useSkillsWorkbenchOverrides,
  type SkillWorkbenchEnvironment,
} from "./skillsWorkbenchOverrides";

const SEARCH_DEBOUNCE_MS = 250;
const MARKETPLACE_PAGE_SIZE = 20;

type CustomSourceKindChoice = "auto" | "git" | "marketplace";

interface MarketplaceEnvironmentOption {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly canUseMarketplace: boolean;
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

function formatVersionLabel(version: string | undefined): string | null {
  if (!version) return null;
  const trimmed = version.trim();
  if (trimmed.length === 0) return null;
  return trimmed.startsWith("v") ? trimmed : `v${trimmed}`;
}

function mergeSearchItems(
  current: ReadonlyArray<MarketplaceSkillSummary>,
  incoming: ReadonlyArray<MarketplaceSkillSummary>,
): ReadonlyArray<MarketplaceSkillSummary> {
  const seen = new Set(current.map(marketplaceItemKey));
  const appended = incoming.filter((item) => {
    const key = marketplaceItemKey(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (current.length === 0) return appended;
  return appended.length > 0 ? [...current, ...appended] : current;
}

function AddCustomMarketplaceSourceDialog({
  environmentId,
  environmentLabel,
  onAdded,
  onClose,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly onAdded: (sourceId: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const actions = overrides?.actions ?? liveActions;
  const formId = useId();
  const labelInputId = useId();
  const urlInputId = useId();

  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [kindChoice, setKindChoice] = useState<CustomSourceKindChoice>("auto");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const kindLabels: Record<CustomSourceKindChoice, string> = {
    auto: gt`Auto`,
    git: gt`Git repository`,
    marketplace: gt`Marketplace JSON`,
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;

    const built = buildCustomMarketplaceSourceInput({
      label,
      url,
      kind: kindChoice === "auto" ? undefined : kindChoice,
    });
    if (!built.ok) {
      switch (built.reason) {
        case "empty-label":
          setFormError(gt`Enter a name for this source.`);
          return;
        case "empty-url":
          setFormError(gt`Enter a Git repository URL or marketplace.json URL.`);
          return;
        case "invalid-url":
          setFormError(
            gt`Enter a valid HTTPS, SSH, or localhost HTTP URL with a safe optional #ref.`,
          );
          return;
      }
    }

    setSubmitting(true);
    setFormError(null);
    const result = await actions.mutate({
      environmentId,
      input: {
        type: "source.save",
        source: built.source,
      },
    });
    setSubmitting(false);

    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Added source ${{ name: built.source.label }}`,
      });
      onAdded(built.source.id);
      return;
    }

    const detail = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
    setFormError(detail ?? gt`Could not save custom marketplace source.`);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !submitting && onClose()}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{gt`Add custom source`}</DialogTitle>
          <DialogDescription>
            <T>
              Connect a Git repository or marketplace.json catalog on{" "}
              <span data-privacy="project">
                <Var>{environmentLabel}</Var>
              </span>
              .
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id={formId}
            onSubmit={(event) => void handleSubmit(event)}
            className="flex flex-col gap-4"
          >
            <div className="flex flex-col gap-1.5">
              <label htmlFor={labelInputId} className="text-xs font-medium text-foreground">
                {gt`Source name`}
              </label>
              <Input
                id={labelInputId}
                aria-label={gt`Source name`}
                placeholder={gt`e.g. Team Skills`}
                value={label}
                disabled={submitting}
                onChange={(event) => {
                  setLabel(event.target.value);
                  if (formError !== null) setFormError(null);
                }}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <label htmlFor={urlInputId} className="text-xs font-medium text-foreground">
                {gt`Source URL`}
              </label>
              <Input
                id={urlInputId}
                aria-label={gt`Source URL`}
                placeholder="https://github.com/org/skills.git"
                value={url}
                disabled={submitting}
                onChange={(event) => {
                  setUrl(event.target.value);
                  if (formError !== null) setFormError(null);
                }}
              />
              <p className="text-xs text-muted-foreground">
                {gt`Supports Git repository URLs (HTTPS/SSH, optional #branch) or marketplace.json URLs.`}
              </p>
            </div>

            <div className="flex flex-col gap-1.5">
              <span className="text-xs font-medium text-foreground">{gt`Source type`}</span>
              <Select
                value={kindChoice}
                disabled={submitting}
                onValueChange={(next) => {
                  if (next === "auto" || next === "git" || next === "marketplace") {
                    setKindChoice(next);
                  }
                }}
              >
                <SelectTrigger aria-label={gt`Source type`}>
                  <SelectValue>{kindLabels[kindChoice]}</SelectValue>
                </SelectTrigger>
                <SelectPopup alignItemWithTrigger={false}>
                  {(["auto", "git", "marketplace"] as const).map((option) => (
                    <SelectItem key={option} value={option}>
                      {kindLabels[option]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>

            {formError !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {formError}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={submitting} onClick={onClose}>
            {gt`Cancel`}
          </Button>
          <Button type="submit" form={formId} variant="default" disabled={submitting}>
            {submitting ? gt`Adding...` : gt`Add source`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function SkillsDiscoverEnvironmentPane({
  activeEnvironment,
  marketplaceEnvironments,
  onSelectEnvironment,
  registry,
  tagRegistry,
  connectedEnvironments,
  environmentLabels,
  isCompactViewport,
  canInstall,
  onSelectTab,
  onOpenInstall,
  onInstalledSkill,
}: {
  readonly activeEnvironment: MarketplaceEnvironmentOption;
  readonly marketplaceEnvironments: ReadonlyArray<MarketplaceEnvironmentOption>;
  readonly onSelectEnvironment: (environmentId: EnvironmentId) => void;
  readonly registry: MergedSkillsRegistry;
  readonly tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">;
  readonly connectedEnvironments: ReadonlyArray<SkillWorkbenchEnvironment>;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly isCompactViewport: boolean;
  readonly canInstall: boolean;
  readonly onSelectTab: (tab: SkillsWorkbenchTab) => void;
  readonly onOpenInstall: () => void;
  readonly onInstalledSkill: (skillKey: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const resolve = useMessages();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const actions = overrides?.actions ?? liveActions;
  const verifiedSwitchId = useId();

  const environmentId = activeEnvironment.environmentId;
  const canUseMarketplace = activeEnvironment.canUseMarketplace;
  const preferZh = locale.toLowerCase().startsWith("zh");

  const [catalogSources, setCatalogSources] = useState<ReadonlyArray<MarketplaceSourceDescriptor>>(
    [],
  );
  const [settledCatalogKey, setSettledCatalogKey] = useState<string | null>(null);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogNonce, setCatalogNonce] = useState(0);

  const [selectedSourceId, setSelectedSourceId] = useState<string | null>(null);
  const [queryInput, setQueryInput] = useState("");
  const [submittedQuery, setSubmittedQuery] = useState("");
  const [sort, setSort] = useState<MarketplaceSort>("popular");
  const [verifiedOnly, setVerifiedOnly] = useState(false);
  const [searchNonce, setSearchNonce] = useState(0);

  const [items, setItems] = useState<ReadonlyArray<MarketplaceSkillSummary>>([]);
  const [hasMore, setHasMore] = useState(false);
  const [warnings, setWarnings] = useState<ReadonlyArray<MarketplaceSourceWarning>>([]);
  const [page, setPage] = useState(1);
  const [settledSearchKey, setSettledSearchKey] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);

  const [selectedSummary, setSelectedSummary] = useState<MarketplaceSkillSummary | null>(null);
  const [desktopPanelMaximized, setDesktopPanelMaximized] = useState(false);
  const [mobilePreviewOpen, setMobilePreviewOpen] = useState(false);
  const [addSourceOpen, setAddSourceOpen] = useState(false);
  const [removingSourceId, setRemovingSourceId] = useState<string | null>(null);

  const catalogSeqRef = useRef(0);
  const catalogAbortRef = useRef<AbortController | null>(null);
  const searchSeqRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);
  const selectedSummarySourceIdRef = useRef<string | null>(null);

  const catalogRequestKey = `${environmentId}\0${catalogNonce}`;
  const trimmedSubmittedQuery = submittedQuery.trim();
  const searchRequestKey = `${environmentId}\0${selectedSourceId ?? ""}\0${trimmedSubmittedQuery}\0${sort}\0${verifiedOnly ? "1" : "0"}\0${searchNonce}`;

  const catalogLoading = canUseMarketplace && settledCatalogKey !== catalogRequestKey;
  const searchLoading = canUseMarketplace && settledSearchKey !== searchRequestKey;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending search debounce timer on unmount
  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        globalThis.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads marketplace source catalog on environment mount or refresh with sequence and abort guards
  useEffect(() => {
    if (!canUseMarketplace) return;
    catalogSeqRef.current += 1;
    const seq = catalogSeqRef.current;
    catalogAbortRef.current?.abort();
    const controller = new AbortController();
    catalogAbortRef.current = controller;

    void actions
      .marketplaceCatalog({ environmentId, input: {} }, { signal: controller.signal })
      .then((result) => {
        if (catalogSeqRef.current !== seq || controller.signal.aborted) return;
        setSettledCatalogKey(catalogRequestKey);
        if (result._tag === "Success") {
          setCatalogSources(result.value.sources);
          setCatalogError(null);
          return;
        }
        setCatalogError(
          thrownErrorMessage(squashAtomCommandFailure(result), resolve) ??
            gt`Could not load marketplace sources.`,
        );
      });

    return () => {
      catalogSeqRef.current += 1;
      catalogAbortRef.current?.abort();
      catalogAbortRef.current = null;
    };
  }, [actions, canUseMarketplace, catalogRequestKey, environmentId, gt, resolve]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- executes page-1 marketplace search when filters or query change with sequence and abort guards
  useEffect(() => {
    if (!canUseMarketplace) return;
    searchSeqRef.current += 1;
    const seq = searchSeqRef.current;
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;

    void actions
      .marketplaceSearch(
        {
          environmentId,
          input: {
            ...(selectedSourceId !== null ? { sourceId: selectedSourceId } : {}),
            ...(trimmedSubmittedQuery.length > 0 ? { query: trimmedSubmittedQuery } : {}),
            sort,
            verifiedOnly,
            page: 1,
            pageSize: MARKETPLACE_PAGE_SIZE,
          },
        },
        { signal: controller.signal },
      )
      .then((result) => {
        if (searchSeqRef.current !== seq || controller.signal.aborted) return;
        setSettledSearchKey(searchRequestKey);
        setLoadingMore(false);
        if (result._tag === "Success") {
          setItems(mergeSearchItems([], result.value.items));
          setHasMore(result.value.hasMore);
          setWarnings(result.value.warnings);
          setPage(1);
          setSearchError(null);
          return;
        }
        setItems([]);
        setHasMore(false);
        setWarnings([]);
        setSearchError(
          thrownErrorMessage(squashAtomCommandFailure(result), resolve) ??
            gt`Could not load marketplace skills.`,
        );
      });

    return () => {
      searchSeqRef.current += 1;
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
    };
  }, [
    actions,
    canUseMarketplace,
    environmentId,
    gt,
    resolve,
    searchRequestKey,
    selectedSourceId,
    sort,
    trimmedSubmittedQuery,
    verifiedOnly,
  ]);

  const handleQueryChange = (next: string) => {
    setQueryInput(next);
    if (debounceTimerRef.current !== null) {
      globalThis.clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = globalThis.setTimeout(() => {
      debounceTimerRef.current = null;
      setSubmittedQuery(next);
    }, SEARCH_DEBOUNCE_MS);
  };

  const handleImmediateSearch = () => {
    if (debounceTimerRef.current !== null) {
      globalThis.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    if (submittedQuery.trim() === queryInput.trim()) {
      setSearchNonce((current) => current + 1);
      return;
    }
    setSubmittedQuery(queryInput);
  };

  const handleClearQuery = () => {
    if (debounceTimerRef.current !== null) {
      globalThis.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    setQueryInput("");
    setSubmittedQuery("");
  };

  const handleRefresh = () => {
    if (!canUseMarketplace) return;
    setCatalogNonce((current) => current + 1);
    setSearchNonce((current) => current + 1);
  };

  const handleLoadMore = async () => {
    if (!canUseMarketplace || loadingMore || searchLoading || !hasMore) return;
    searchSeqRef.current += 1;
    const seq = searchSeqRef.current;
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;

    const nextPage = page + 1;
    setLoadingMore(true);
    const result = await actions.marketplaceSearch(
      {
        environmentId,
        input: {
          ...(selectedSourceId !== null ? { sourceId: selectedSourceId } : {}),
          ...(trimmedSubmittedQuery.length > 0 ? { query: trimmedSubmittedQuery } : {}),
          sort,
          verifiedOnly,
          page: nextPage,
          pageSize: MARKETPLACE_PAGE_SIZE,
        },
      },
      { signal: controller.signal },
    );
    if (searchSeqRef.current !== seq || controller.signal.aborted) return;
    setLoadingMore(false);

    if (result._tag === "Success") {
      setItems((current) => mergeSearchItems(current, result.value.items));
      setHasMore(result.value.hasMore);
      setWarnings(result.value.warnings);
      setPage(nextPage);
      return;
    }

    const detail = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
    toastManager.add({
      type: "error",
      title: gt`Could not load more skills`,
      description: detail ?? undefined,
    });
  };

  const handleRemoveCustomSource = async (source: MarketplaceSourceDescriptor) => {
    if (
      !canUseMarketplace ||
      removingSourceId !== null ||
      source.builtIn ||
      !source.capabilities.removable
    ) {
      return;
    }
    const confirmed = await requestConfirmDialog(
      gt`Remove custom marketplace source ${{ name: source.label }}?`,
      { variant: "destructive" },
    );
    if (!confirmed) return;

    setRemovingSourceId(source.id);
    if (selectedSummarySourceIdRef.current === source.id) {
      selectedSummarySourceIdRef.current = null;
      setSelectedSummary(null);
      setMobilePreviewOpen(false);
    } else {
      setSelectedSummary((current) => (current?.sourceId === source.id ? null : current));
    }

    const result = await actions.mutate({
      environmentId,
      input: {
        type: "source.remove",
        sourceId: source.id,
      },
    });
    setRemovingSourceId(null);

    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Removed source ${{ name: source.label }}`,
      });
      if (selectedSourceId === source.id) {
        setSelectedSourceId(null);
      }
      if (selectedSummarySourceIdRef.current === source.id) {
        selectedSummarySourceIdRef.current = null;
        setSelectedSummary(null);
        setMobilePreviewOpen(false);
      } else {
        setSelectedSummary((current) => (current?.sourceId === source.id ? null : current));
      }
      setCatalogNonce((current) => current + 1);
      setSearchNonce((current) => current + 1);
      return;
    }

    const detail = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
    toastManager.add({
      type: "error",
      title: gt`Could not remove source`,
      description: detail ?? undefined,
    });
  };

  const sortLabels: Record<MarketplaceSort, string> = {
    popular: gt`Popular`,
    recent: gt`Recent`,
  };

  const selectedKey = selectedSummary !== null ? marketplaceItemKey(selectedSummary) : null;
  const selectedInstalledMatch =
    selectedSummary !== null
      ? findInstalledSkillMatch(registry, selectedSummary, environmentId)
      : null;
  const showDesktopPreviewPanel =
    !isCompactViewport && selectedSummary !== null && selectedInstalledMatch !== null;
  const listMaximizedAway = showDesktopPreviewPanel && desktopPanelMaximized;

  return (
    <div className="relative flex min-h-0 flex-1">
      <div
        inert={listMaximizedAway}
        className={cn(
          "@container/skills-list flex min-h-0 min-w-0 flex-col overflow-x-hidden bg-background",
          listMaximizedAway ? "w-0 flex-none" : "flex-1",
        )}
      >
        <SkillsHeaderBar
          countLabel={items.length > 0 ? items.length : null}
          activeTab="discover"
          onSelectTab={onSelectTab}
          canInstall={canInstall}
          onOpenInstall={onOpenInstall}
          rightPanelOpen={showDesktopPreviewPanel}
        />

        <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
          <WorkspacePageContainer width="expanded" className="min-h-full gap-4">
            <div className="flex flex-wrap items-center gap-2">
              {marketplaceEnvironments.length > 1 ? (
                <div className="w-40 shrink-0">
                  <Select
                    value={environmentId}
                    onValueChange={(next) => {
                      if (next) onSelectEnvironment(next as EnvironmentId);
                    }}
                  >
                    <SelectTrigger aria-label={gt`Target environment`} data-privacy="project">
                      <SelectValue>{activeEnvironment.label}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      {marketplaceEnvironments.map((env) => (
                        <SelectItem
                          key={env.environmentId}
                          value={env.environmentId}
                          data-privacy="project"
                        >
                          {env.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : null}

              <div className="min-w-44 flex-1">
                <InputGroup className="min-w-0 flex-1 **:[input]:h-9 sm:**:[input]:h-8">
                  <InputGroupAddon>
                    <SearchIcon aria-hidden="true" />
                  </InputGroupAddon>
                  <InputGroupInput
                    type="text"
                    aria-label={gt`Search marketplace skills`}
                    placeholder={gt`Search marketplace skills`}
                    value={queryInput}
                    disabled={!canUseMarketplace}
                    onChange={(event) => handleQueryChange(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        handleImmediateSearch();
                      }
                    }}
                  />
                  {queryInput.length > 0 ? (
                    <InputGroupAddon align="inline-end">
                      <Button
                        size="icon-xs"
                        variant="ghost"
                        aria-label={gt`Clear search`}
                        disabled={!canUseMarketplace}
                        onClick={handleClearQuery}
                      >
                        <XIcon />
                      </Button>
                    </InputGroupAddon>
                  ) : null}
                </InputGroup>
              </div>

              <div className="w-36 shrink-0">
                <Select
                  value={sort}
                  disabled={!canUseMarketplace}
                  onValueChange={(next) => {
                    if (next === "popular" || next === "recent") {
                      setSort(next);
                    }
                  }}
                >
                  <SelectTrigger aria-label={gt`Sort skills`}>
                    <SelectValue>{sortLabels[sort]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    {(["popular", "recent"] as const).map((option) => (
                      <SelectItem key={option} value={option}>
                        {sortLabels[option]}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <label
                htmlFor={verifiedSwitchId}
                className="inline-flex shrink-0 cursor-pointer items-center gap-2 px-1 text-xs text-muted-foreground select-none"
              >
                <Switch
                  id={verifiedSwitchId}
                  size="sm"
                  aria-label={gt`Verified only`}
                  checked={verifiedOnly}
                  disabled={!canUseMarketplace}
                  onCheckedChange={(checked) => setVerifiedOnly(checked)}
                />
                <span>{gt`Verified only`}</span>
              </label>

              <Button
                size="icon"
                variant="outline"
                aria-label={gt`Refresh marketplace`}
                disabled={!canUseMarketplace || catalogLoading || searchLoading}
                onClick={handleRefresh}
              >
                <RefreshIcon size="md" refreshing={catalogLoading || searchLoading} />
              </Button>

              <Button
                variant="outline"
                disabled={!canUseMarketplace}
                onClick={() => setAddSourceOpen(true)}
              >
                <PlusIcon />
                <span>{gt`Add source`}</span>
              </Button>
            </div>

            {!canUseMarketplace ? (
              <Alert variant="warning">
                <AlertTriangleIcon aria-hidden="true" />
                <AlertDescription>
                  <T>
                    Provider management permission is required on{" "}
                    <span data-privacy="project">
                      <Var>{activeEnvironment.label}</Var>
                    </span>{" "}
                    to browse, add sources, or install skills from the marketplace.
                  </T>
                </AlertDescription>
              </Alert>
            ) : (
              <>
                <div
                  role="group"
                  aria-label={gt`Marketplace sources`}
                  className="flex flex-wrap items-center gap-1.5"
                >
                  <button
                    type="button"
                    aria-pressed={selectedSourceId === null}
                    onClick={() => setSelectedSourceId(null)}
                    className={cn(
                      "cursor-pointer rounded-md border px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                      selectedSourceId === null
                        ? "border-foreground bg-foreground text-background"
                        : "border-border bg-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                    )}
                  >
                    {gt`All`}
                  </button>

                  {catalogSources.map((source) => {
                    const active = selectedSourceId === source.id;
                    const displayLabel = formatMarketplaceSourceLabel(source, resolve);
                    const isRemoving = removingSourceId === source.id;
                    return (
                      <div key={source.id} className="inline-flex items-center gap-1">
                        <button
                          type="button"
                          aria-pressed={active}
                          disabled={isRemoving}
                          data-marketplace-source={source.id}
                          onClick={() => setSelectedSourceId(source.id)}
                          className={cn(
                            "inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-50",
                            active
                              ? "border-foreground bg-foreground text-background"
                              : "border-border bg-transparent text-muted-foreground hover:bg-accent/60 hover:text-foreground",
                            !source.enabled && !active && "opacity-60",
                          )}
                        >
                          <span>
                            {source.enabled
                              ? displayLabel
                              : gt`${{ source: displayLabel }} (Disabled)`}
                          </span>
                        </button>
                        {!source.builtIn && source.capabilities.removable ? (
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={gt`Remove source ${{ name: source.label }}`}
                            disabled={isRemoving}
                            onClick={() => void handleRemoveCustomSource(source)}
                          >
                            <Trash2Icon />
                          </Button>
                        ) : null}
                      </div>
                    );
                  })}
                </div>

                {catalogError !== null ? (
                  <Alert variant="error" size="compact">
                    <AlertTriangleIcon aria-hidden="true" />
                    <AlertDescription>{catalogError}</AlertDescription>
                    <AlertAction>
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => setCatalogNonce((current) => current + 1)}
                      >
                        {gt`Retry`}
                      </Button>
                    </AlertAction>
                  </Alert>
                ) : null}

                {warnings.length > 0 ? (
                  <Alert variant="warning" size="compact">
                    <AlertTriangleIcon aria-hidden="true" />
                    <AlertDescription>
                      <p className="font-medium text-warning-foreground">
                        {gt`Some marketplace sources returned partial errors:`}
                      </p>
                      <ul className="flex flex-col gap-0.5">
                        {warnings.map((warning) => (
                          <li key={`${warning.sourceId}:${warning.reason}`}>
                            {gt`${{ source: warning.sourceLabel }}: ${{ message: warning.message || skillFailureMessage(warning.reason) }}`}
                          </li>
                        ))}
                      </ul>
                    </AlertDescription>
                  </Alert>
                ) : null}

                {searchError !== null ? (
                  <Alert variant="error">
                    <AlertTriangleIcon aria-hidden="true" />
                    <AlertDescription>{searchError}</AlertDescription>
                    <AlertAction>
                      <Button
                        size="xs"
                        variant="outline"
                        onClick={() => setSearchNonce((current) => current + 1)}
                      >
                        {gt`Retry`}
                      </Button>
                    </AlertAction>
                  </Alert>
                ) : searchLoading && items.length === 0 ? (
                  <div
                    role="status"
                    className="flex flex-1 items-center justify-center px-6 py-12 text-sm text-muted-foreground"
                  >
                    {gt`Loading marketplace skills...`}
                  </div>
                ) : items.length === 0 ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-12 text-center">
                    <p className="text-sm font-medium text-foreground">
                      {trimmedSubmittedQuery.length > 0 || verifiedOnly || selectedSourceId !== null
                        ? gt`No matching marketplace skills`
                        : gt`No marketplace skills available`}
                    </p>
                    <p className="max-w-xs text-xs text-muted-foreground">
                      {trimmedSubmittedQuery.length > 0 || verifiedOnly || selectedSourceId !== null
                        ? gt`Try another keyword, source, or turn off Verified only.`
                        : gt`Refresh or add a custom Git repository or marketplace.json source.`}
                    </p>
                    {trimmedSubmittedQuery.length > 0 ||
                    verifiedOnly ||
                    selectedSourceId !== null ? (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          handleClearQuery();
                          setSelectedSourceId(null);
                          setVerifiedOnly(false);
                        }}
                      >
                        {gt`Reset filters`}
                      </Button>
                    ) : null}
                  </div>
                ) : (
                  <section className="flex flex-col gap-0.5 pb-6">
                    <div className="flex items-center gap-2 px-3 pb-1 text-xs font-medium text-muted-foreground/70">
                      <CompassIcon aria-hidden="true" className="size-3.5 shrink-0" />
                      <h2 className="shrink-0">
                        {searchLoading ? gt`Searching marketplace...` : gt`Marketplace skills`}
                      </h2>
                      <span className="shrink-0 tabular-nums text-muted-foreground/50">
                        {items.length}
                      </span>
                      <Separator className="min-w-2 flex-1" />
                    </div>

                    <div
                      role="listbox"
                      aria-label={gt`Marketplace skills`}
                      onKeyDown={moveListboxOptionFocus}
                      className="flex flex-col gap-0.5"
                    >
                      {items.map((item, index) => {
                        const key = marketplaceItemKey(item);
                        const selected = key === selectedKey;
                        const focusable =
                          selected ||
                          ((selectedKey === null ||
                            !items.some(
                              (candidate) => marketplaceItemKey(candidate) === selectedKey,
                            )) &&
                            index === 0);
                        const match = findInstalledSkillMatch(registry, item, environmentId);
                        const description = preferZh
                          ? item.descriptionZh || item.description
                          : item.description || item.descriptionZh || "";
                        const sourceDisplayLabel = formatMarketplaceSourceLabel(
                          { kind: item.sourceKind, label: item.sourceLabel },
                          resolve,
                        );
                        const versionText = formatVersionLabel(item.version);
                        const downloadsCount =
                          item.popularity?.installs ?? item.popularity?.downloads;
                        const starsCount = item.popularity?.stars;
                        const isSourceRemoving = removingSourceId === item.sourceId;

                        return (
                          <button
                            key={key}
                            type="button"
                            role="option"
                            aria-selected={selected}
                            tabIndex={focusable ? 0 : -1}
                            disabled={isSourceRemoving}
                            data-marketplace-row={item.slug}
                            onClick={() => {
                              if (removingSourceId === item.sourceId) return;
                              selectedSummarySourceIdRef.current = item.sourceId;
                              setSelectedSummary(item);
                              if (isCompactViewport) setMobilePreviewOpen(true);
                            }}
                            className={cn(
                              "flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50",
                              selected ? "bg-accent" : "hover:bg-accent/60",
                            )}
                          >
                            <span className="mt-0.75 flex w-4 shrink-0 justify-center">
                              {match.installed ? (
                                <BadgeCheckIcon
                                  aria-hidden="true"
                                  className="size-3.5 shrink-0 text-success-foreground"
                                />
                              ) : (
                                <CompassIcon
                                  aria-hidden="true"
                                  className="size-3.5 shrink-0 text-info"
                                />
                              )}
                            </span>

                            <span className="flex min-w-0 flex-1 flex-col gap-1">
                              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                                <span className="truncate text-sm font-medium text-foreground">
                                  {item.name}
                                </span>
                                {item.slug !== item.name ? (
                                  <span className="hidden truncate font-mono text-xs text-muted-foreground sm:inline">
                                    {item.slug}
                                  </span>
                                ) : null}
                                {versionText !== null ? (
                                  <span className="shrink-0 font-mono text-xs text-muted-foreground/70">
                                    {versionText}
                                  </span>
                                ) : null}
                                <Badge variant="secondary" size="sm">
                                  {sourceDisplayLabel}
                                </Badge>
                                {item.verified ? (
                                  <Badge variant="info" size="sm">
                                    <BadgeCheckIcon aria-hidden="true" />
                                    {gt`Verified`}
                                  </Badge>
                                ) : null}
                                {match.installed ? (
                                  <Badge
                                    variant={match.installedOnTargetEnv ? "success" : "secondary"}
                                    size="sm"
                                  >
                                    {match.installedOnTargetEnv
                                      ? gt`Installed`
                                      : gt`Installed elsewhere`}
                                  </Badge>
                                ) : null}
                                <span className="ml-auto flex shrink-0 items-center gap-2 font-mono text-2xs tabular-nums text-muted-foreground">
                                  {downloadsCount !== undefined && downloadsCount > 0 ? (
                                    <span className="inline-flex items-center gap-0.5">
                                      <DownloadIcon className="size-3" aria-hidden="true" />
                                      <span>
                                        {formatMarketplacePopularityCount(downloadsCount)}
                                      </span>
                                    </span>
                                  ) : null}
                                  {starsCount !== undefined && starsCount > 0 ? (
                                    <span className="inline-flex items-center gap-0.5">
                                      <StarIcon className="size-3" aria-hidden="true" />
                                      <span>{formatMarketplacePopularityCount(starsCount)}</span>
                                    </span>
                                  ) : null}
                                </span>
                              </span>

                              <span className="flex min-w-0 items-center gap-2 text-2xs text-muted-foreground">
                                {item.author ? (
                                  <span className="shrink-0">{item.author}</span>
                                ) : null}
                                {description ? (
                                  <span className="min-w-0 flex-1 truncate text-muted-foreground/75">
                                    {description}
                                  </span>
                                ) : null}
                              </span>
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {hasMore ? (
                      <div className="flex justify-center pt-3">
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={loadingMore || searchLoading}
                          onClick={() => void handleLoadMore()}
                        >
                          {loadingMore ? gt`Loading more...` : gt`Load more`}
                        </Button>
                      </div>
                    ) : null}
                  </section>
                )}
              </>
            )}
          </WorkspacePageContainer>
        </div>
      </div>

      {showDesktopPreviewPanel ? (
        <PreviewPanelShell
          mode="inline"
          open
          maximized={desktopPanelMaximized}
          widthStorageKey="t3code:skills-panel-width"
          defaultWidth={typeof window === "undefined" ? 640 : Math.floor(window.innerWidth / 2)}
          workspaceLabel={gt`Marketplace preview`}
        >
          <div
            className={cn(
              "flex h-(--workspace-topbar-height) shrink-0 items-center justify-between gap-2 border-b border-border px-3",
              isElectron && "drag-region",
              isElectron && "wco:pr-(--workspace-native-controls-inset)",
              desktopPanelMaximized && COLLAPSED_SIDEBAR_TITLEBAR_INSET_CLASS,
            )}
          >
            <div className="inline-flex h-7 min-w-0 items-center gap-1.5 rounded-md bg-accent px-2.5 text-xs font-medium text-foreground [-webkit-app-region:no-drag]">
              <CompassIcon aria-hidden="true" className="size-3.5 shrink-0 text-info" />
              <span className="truncate">{selectedSummary.name}</span>
            </div>
            <div className="flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
              <SharedTooltipTrigger
                side="bottom"
                label={desktopPanelMaximized ? gt`Restore panel` : gt`Maximize panel`}
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost-muted"
                    aria-label={desktopPanelMaximized ? gt`Restore panel` : gt`Maximize panel`}
                    onClick={() => setDesktopPanelMaximized((current) => !current)}
                  >
                    {desktopPanelMaximized ? (
                      <Minimize2Icon className="size-3.5" />
                    ) : (
                      <Maximize2Icon className="size-3.5" />
                    )}
                  </Button>
                }
              />
              <SharedTooltipTrigger
                side="bottom"
                label={gt`Close details`}
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost-muted"
                    aria-label={gt`Close details`}
                    onClick={() => {
                      selectedSummarySourceIdRef.current = null;
                      setSelectedSummary(null);
                      setDesktopPanelMaximized(false);
                    }}
                  >
                    <XIcon className="size-3.5" />
                  </Button>
                }
              />
            </div>
          </div>
          <MarketplacePreviewDrawer
            key={`${environmentId}:${marketplaceItemKey(selectedSummary)}`}
            environmentId={environmentId}
            environmentLabel={activeEnvironment.label}
            summary={selectedSummary}
            connectedEnvironments={connectedEnvironments}
            environmentLabels={environmentLabels}
            tagRegistry={tagRegistry}
            installedMatch={selectedInstalledMatch}
            canInstall={canUseMarketplace}
            onViewInstalledSkill={onInstalledSkill}
          />
        </PreviewPanelShell>
      ) : null}

      {isCompactViewport ? (
        <Sheet
          open={mobilePreviewOpen && selectedSummary !== null}
          onOpenChange={(open) => setMobilePreviewOpen(open)}
        >
          <SheetPopup side="right">
            {selectedSummary !== null && selectedInstalledMatch !== null ? (
              <>
                <SheetHeader>
                  <SheetTitle>{selectedSummary.name}</SheetTitle>
                </SheetHeader>
                <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                  <MarketplacePreviewDrawer
                    key={`${environmentId}:${marketplaceItemKey(selectedSummary)}`}
                    environmentId={environmentId}
                    environmentLabel={activeEnvironment.label}
                    summary={selectedSummary}
                    connectedEnvironments={connectedEnvironments}
                    environmentLabels={environmentLabels}
                    tagRegistry={tagRegistry}
                    installedMatch={selectedInstalledMatch}
                    canInstall={canUseMarketplace}
                    hideTitle
                    onViewInstalledSkill={(skillKey) => {
                      setMobilePreviewOpen(false);
                      onInstalledSkill(skillKey);
                    }}
                  />
                </div>
              </>
            ) : null}
          </SheetPopup>
        </Sheet>
      ) : null}

      {addSourceOpen ? (
        <AddCustomMarketplaceSourceDialog
          environmentId={environmentId}
          environmentLabel={activeEnvironment.label}
          onClose={() => setAddSourceOpen(false)}
          onAdded={(sourceId) => {
            setAddSourceOpen(false);
            setSelectedSourceId(sourceId);
            selectedSummarySourceIdRef.current = null;
            setSelectedSummary(null);
            setDesktopPanelMaximized(false);
            setMobilePreviewOpen(false);
            setCatalogNonce((current) => current + 1);
            setSearchNonce((current) => current + 1);
          }}
        />
      ) : null}
    </div>
  );
}

export function SkillsDiscoverView({
  registry,
  tagRegistry,
  environments,
  environmentLabels,
  isCompactViewport,
  canInstall,
  onSelectTab,
  onOpenInstall,
  onInstalledSkill,
}: {
  readonly registry: MergedSkillsRegistry;
  readonly tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">;
  readonly environments: ReadonlyArray<SkillWorkbenchEnvironment>;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly isCompactViewport: boolean;
  readonly canInstall: boolean;
  readonly onSelectTab: (tab: SkillsWorkbenchTab) => void;
  readonly onOpenInstall: () => void;
  readonly onInstalledSkill: (skillKey: string) => void;
}) {
  const gt = useGT();
  const overrides = useSkillsWorkbenchOverrides();
  const liveMarketplaceEnvIds = useAtomValue(skillAtoms.marketplaceEnvironmentIdsAtom);
  const marketplaceEnvIds = overrides?.marketplaceEnvironmentIds ?? liveMarketplaceEnvIds;

  const useLiveMarketplacePermissions =
    overrides?.permissions?.canUseMarketplace === undefined &&
    overrides?.permissions?.canUseMarketplaceByEnvironment === undefined;
  const liveMarketplacePermissions = useAtomValue(
    skillAtoms.marketplacePermissionsAtom(
      useLiveMarketplacePermissions ? environmentIdsKey(marketplaceEnvIds) : "",
    ),
  );

  const marketplaceEnvironments: ReadonlyArray<MarketplaceEnvironmentOption> =
    marketplaceEnvIds.map((envId, index) => ({
      environmentId: envId,
      label:
        environmentLabels.get(envId) ??
        environments.find((env) => env.environmentId === envId)?.label ??
        envId,
      canUseMarketplace:
        overrides?.permissions?.canUseMarketplaceByEnvironment?.get(envId) ??
        overrides?.permissions?.canUseMarketplace ??
        liveMarketplacePermissions[index] === true,
    }));

  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(null);
  const activeEnvironment =
    marketplaceEnvironments.find((env) => env.environmentId === selectedEnvId) ??
    marketplaceEnvironments.find((env) => env.canUseMarketplace) ??
    marketplaceEnvironments[0] ??
    null;

  if (activeEnvironment === null) {
    return (
      <div className="@container/skills-list flex min-h-0 flex-1 flex-col bg-background">
        <SkillsHeaderBar
          activeTab="discover"
          onSelectTab={onSelectTab}
          canInstall={canInstall}
          onOpenInstall={onOpenInstall}
          rightPanelOpen={false}
        />
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-12">
          <div className="flex w-full max-w-md flex-col items-start gap-3">
            <h2 className="text-base font-semibold text-foreground">
              {gt`Marketplace discovery requires a newer server`}
            </h2>
            <p className="text-sm text-muted-foreground">
              {gt`Connect or upgrade an environment server with skill marketplace support to browse sources, inspect digest-locked previews, and install skills.`}
            </p>
            <div className="pt-1">
              <Button size="sm" variant="outline" render={<Link to="/settings/skills" />}>
                {gt`Open legacy settings`}
              </Button>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <SkillsDiscoverEnvironmentPane
      key={activeEnvironment.environmentId}
      activeEnvironment={activeEnvironment}
      marketplaceEnvironments={marketplaceEnvironments}
      onSelectEnvironment={setSelectedEnvId}
      registry={registry}
      tagRegistry={tagRegistry}
      connectedEnvironments={environments}
      environmentLabels={environmentLabels}
      isCompactViewport={isCompactViewport}
      canInstall={canInstall}
      onSelectTab={onSelectTab}
      onOpenInstall={onOpenInstall}
      onInstalledSkill={onInstalledSkill}
    />
  );
}
