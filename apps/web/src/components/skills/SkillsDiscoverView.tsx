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
import { part, plural, useGT, useLocale, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  BadgeCheckIcon,
  DownloadIcon,
  PlusIcon,
  SearchIcon,
  StarIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { cn } from "../../lib/utils";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { skillAtoms, useSkillActions } from "../../state/skills";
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
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  formatMarketplaceSourceLabel,
  marketplaceItemKey,
  MarketplacePreviewDrawer,
} from "./MarketplacePreviewDrawer";
import { skillChoiceChipClass } from "./SkillWorkbenchControls";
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
            {gt`Connect a Git repository or marketplace.json catalog on ${{ environment: environmentLabel }}.`}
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

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {!canUseMarketplace ? (
        <div className="flex flex-col">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border/70 px-4 py-3 sm:px-6">
            {marketplaceEnvironments.length > 1 ? (
              <div className="w-48">
                <Select
                  value={environmentId}
                  onValueChange={(next) => {
                    if (next) onSelectEnvironment(next as EnvironmentId);
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Target environment`}>
                    <SelectValue>{activeEnvironment.label}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    {marketplaceEnvironments.map((env) => (
                      <SelectItem key={env.environmentId} value={env.environmentId}>
                        {env.label}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
            ) : (
              <span className="text-xs text-muted-foreground">{activeEnvironment.label}</span>
            )}
            <Button size="sm" variant="outline" disabled onClick={() => setAddSourceOpen(true)}>
              <PlusIcon />
              <span>{gt`Add source`}</span>
            </Button>
          </div>
          <div className="mx-auto w-full max-w-3xl p-6 sm:p-8">
            <Alert variant="warning">
              <AlertTriangleIcon aria-hidden="true" />
              <AlertDescription>
                {gt`Provider management permission is required on ${{ environment: activeEnvironment.label }} to browse, add sources, or install skills from the marketplace.`}
              </AlertDescription>
            </Alert>
          </div>
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[380px_minmax(0,1fr)] xl:grid-cols-[416px_minmax(0,1fr)]">
          <div className="flex min-h-0 flex-col bg-sidebar/30 dark:bg-sidebar/20 lg:border-e lg:border-border/70">
            <div className="flex shrink-0 flex-col gap-2.5 border-b border-border/60 px-4 pt-4 pb-3">
              <div className="flex items-center gap-1.5">
                <div className="min-w-0 flex-1">
                  <InputGroup>
                    <InputGroupAddon>
                      <SearchIcon aria-hidden="true" />
                    </InputGroupAddon>
                    <InputGroupInput
                      size="sm"
                      aria-label={gt`Search marketplace skills`}
                      placeholder={gt`Search marketplace skills`}
                      value={queryInput}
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
                          onClick={handleClearQuery}
                        >
                          <XIcon />
                        </Button>
                      </InputGroupAddon>
                    ) : null}
                  </InputGroup>
                </div>

                <Button
                  size="icon-sm"
                  variant="ghost"
                  aria-label={gt`Refresh marketplace`}
                  disabled={catalogLoading || searchLoading}
                  onClick={handleRefresh}
                >
                  <RefreshIcon refreshing={catalogLoading || searchLoading} />
                </Button>

                <Button size="sm" variant="outline" onClick={() => setAddSourceOpen(true)}>
                  <PlusIcon />
                  <span>{gt`Add source`}</span>
                </Button>
              </div>

              <div
                role="group"
                aria-label={gt`Marketplace sources`}
                className="flex flex-wrap items-center gap-1.5"
              >
                <button
                  type="button"
                  aria-pressed={selectedSourceId === null}
                  onClick={() => setSelectedSourceId(null)}
                  className={cn(skillChoiceChipClass(selectedSourceId === null), "h-7 px-2.5")}
                >
                  {gt`All`}
                </button>

                {catalogSources.map((source) => {
                  const active = selectedSourceId === source.id;
                  const displayLabel = formatMarketplaceSourceLabel(source, resolve);
                  const isRemoving = removingSourceId === source.id;
                  return (
                    <div key={source.id} className="inline-flex items-center gap-0.5">
                      <button
                        type="button"
                        aria-pressed={active}
                        disabled={isRemoving}
                        data-marketplace-source={source.id}
                        onClick={() => setSelectedSourceId(source.id)}
                        className={cn(
                          skillChoiceChipClass(active),
                          "h-7 px-2.5",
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
                          variant="ghost-muted"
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

              <div className="flex flex-wrap items-center gap-2 pt-0.5">
                {marketplaceEnvironments.length > 1 ? (
                  <div className="min-w-0 flex-1">
                    <Select
                      value={environmentId}
                      onValueChange={(next) => {
                        if (next) onSelectEnvironment(next as EnvironmentId);
                      }}
                    >
                      <SelectTrigger size="compact" aria-label={gt`Target environment`}>
                        <SelectValue>{activeEnvironment.label}</SelectValue>
                      </SelectTrigger>
                      <SelectPopup alignItemWithTrigger={false}>
                        {marketplaceEnvironments.map((env) => (
                          <SelectItem key={env.environmentId} value={env.environmentId}>
                            {env.label}
                          </SelectItem>
                        ))}
                      </SelectPopup>
                    </Select>
                  </div>
                ) : null}

                <div className="w-28 shrink-0">
                  <Select
                    value={sort}
                    onValueChange={(next) => {
                      if (next === "popular" || next === "recent") {
                        setSort(next);
                      }
                    }}
                  >
                    <SelectTrigger size="compact" aria-label={gt`Sort skills`}>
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
                  className="ms-auto inline-flex shrink-0 cursor-pointer items-center gap-2 text-xs text-muted-foreground select-none"
                >
                  <Switch
                    id={verifiedSwitchId}
                    size="sm"
                    aria-label={gt`Verified only`}
                    checked={verifiedOnly}
                    onCheckedChange={(checked) => setVerifiedOnly(checked)}
                  />
                  <span>{gt`Verified only`}</span>
                </label>
              </div>
            </div>

            {catalogError !== null ? (
              <div className="shrink-0 border-b border-border/60 px-4 py-2.5">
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
              </div>
            ) : null}

            {warnings.length > 0 ? (
              <div className="shrink-0 border-b border-border/60 px-4 py-2.5">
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
              </div>
            ) : null}

            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              <div className="flex items-center justify-between px-4 py-2.5 text-xs text-muted-foreground">
                <span className="tabular-nums">
                  {searchLoading
                    ? gt`Searching marketplace...`
                    : gt`${plural({ count: items.length }, { one: part`${{ count: items.length }} skill`, other: part`${{ count: items.length }} skills` })}`}
                </span>
              </div>

              {searchError !== null ? (
                <div className="px-4 py-4">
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
                </div>
              ) : searchLoading && items.length === 0 ? (
                <div
                  role="status"
                  className="flex flex-1 items-center justify-center px-6 py-14 text-sm text-muted-foreground"
                >
                  {gt`Loading marketplace skills...`}
                </div>
              ) : items.length === 0 ? (
                <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 py-14 text-center">
                  <p className="text-sm font-medium text-foreground">
                    {trimmedSubmittedQuery.length > 0 || verifiedOnly || selectedSourceId !== null
                      ? gt`No matching marketplace skills`
                      : gt`No marketplace skills available`}
                  </p>
                  <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
                    {trimmedSubmittedQuery.length > 0 || verifiedOnly || selectedSourceId !== null
                      ? gt`Try another keyword, source, or turn off Verified only.`
                      : gt`Refresh or add a custom Git repository or marketplace.json source.`}
                  </p>
                  {trimmedSubmittedQuery.length > 0 || verifiedOnly || selectedSourceId !== null ? (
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
                <div className="flex flex-col gap-1 px-4 pb-6">
                  <div
                    role="listbox"
                    aria-label={gt`Marketplace skills`}
                    className="flex flex-col gap-1"
                  >
                    {items.map((item) => {
                      const key = marketplaceItemKey(item);
                      const selected = key === selectedKey;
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
                          disabled={isSourceRemoving}
                          data-marketplace-row={item.slug}
                          onClick={() => {
                            if (removingSourceId === item.sourceId) return;
                            selectedSummarySourceIdRef.current = item.sourceId;
                            setSelectedSummary(item);
                            if (isCompactViewport) setMobilePreviewOpen(true);
                          }}
                          className={cn(
                            "flex w-full cursor-pointer flex-col gap-1.5 rounded-lg px-3 py-2.5 text-left transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset disabled:cursor-not-allowed disabled:opacity-50",
                            selected
                              ? "bg-background text-foreground shadow-2xs ring-1 ring-border/70 dark:bg-foreground/[0.07] dark:ring-foreground/15"
                              : "hover:bg-foreground/[0.04]",
                          )}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate text-sm leading-snug font-medium text-foreground">
                                {item.name}
                              </span>
                              {item.slug !== item.name ? (
                                <span className="hidden truncate font-mono text-xs text-muted-foreground sm:inline">
                                  {item.slug}
                                </span>
                              ) : null}
                              {item.verified ? (
                                <BadgeCheckIcon
                                  className="size-3.5 shrink-0 text-info"
                                  aria-label={gt`Verified`}
                                />
                              ) : null}
                            </div>

                            <div className="flex shrink-0 items-center gap-1.5">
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
                            </div>
                          </div>

                          {description ? (
                            <p className="truncate text-xs leading-relaxed text-muted-foreground">
                              {description}
                            </p>
                          ) : null}

                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 pt-0.5 text-xs text-muted-foreground/90">
                            <span className="rounded bg-foreground/[0.05] px-1.5 py-0.5 text-2xs leading-none text-muted-foreground">
                              {sourceDisplayLabel}
                            </span>
                            {versionText !== null ? (
                              <span className="font-mono tabular-nums">{versionText}</span>
                            ) : null}
                            {downloadsCount !== undefined && downloadsCount > 0 ? (
                              <span className="inline-flex items-center gap-1 tabular-nums">
                                <DownloadIcon className="size-3" aria-hidden="true" />
                                <span>{formatMarketplacePopularityCount(downloadsCount)}</span>
                              </span>
                            ) : null}
                            {starsCount !== undefined && starsCount > 0 ? (
                              <span className="inline-flex items-center gap-1 tabular-nums">
                                <StarIcon className="size-3" aria-hidden="true" />
                                <span>{formatMarketplacePopularityCount(starsCount)}</span>
                              </span>
                            ) : null}
                            {item.author ? <span className="truncate">{item.author}</span> : null}
                          </div>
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
                </div>
              )}
            </div>
          </div>

          {!isCompactViewport ? (
            <div className="flex h-full min-h-0 flex-col overflow-hidden bg-background">
              {selectedSummary !== null && selectedInstalledMatch !== null ? (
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
              ) : (
                <div className="flex h-full items-center justify-center p-8 text-center text-sm text-muted-foreground">
                  {gt`Select a marketplace skill to inspect its digest-locked preview, security report, and install scope.`}
                </div>
              )}
            </div>
          ) : (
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
          )}
        </div>
      )}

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
  onInstalledSkill,
}: {
  readonly registry: MergedSkillsRegistry;
  readonly tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">;
  readonly environments: ReadonlyArray<SkillWorkbenchEnvironment>;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly isCompactViewport: boolean;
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
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-12">
        <div className="flex w-full max-w-md flex-col items-start gap-3">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">
            {gt`Marketplace discovery requires a newer server`}
          </h2>
          <p className="text-sm leading-relaxed text-muted-foreground">
            {gt`Connect or upgrade an environment server with skill marketplace support to browse sources, inspect digest-locked previews, and install skills.`}
          </p>
          <div className="pt-1">
            <Button size="sm" variant="outline" render={<Link to="/settings/skills" />}>
              {gt`Open legacy settings`}
            </Button>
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
      onInstalledSkill={onInstalledSkill}
    />
  );
}
