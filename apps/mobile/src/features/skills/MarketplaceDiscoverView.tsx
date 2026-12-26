import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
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
  type MarketplaceInstallResult,
  type MarketplaceSecurityEvaluation,
  type MarketplaceSkillSummary,
  type MarketplaceSort,
  type MarketplaceSourceDescriptor,
  type MarketplaceSourceWarning,
} from "@t3tools/contracts";
import { part, plural, useGT, useLocale, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import * as Dialog from "../../components/ui/Dialog";
import { EmptyState } from "../../components/ui/EmptyState";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { Menu } from "../../components/ui/Menu";
import { Notice } from "../../components/ui/Notice";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import {
  skillEnvironmentIdsKey,
  skillMarketplaceEnvironmentIdsAtom,
  skillMarketplacePermissionsAtom,
  useSkillActions,
} from "../../state/skills";
import { MarketplacePreviewSheet } from "./MarketplacePreviewSheet";
import {
  formatMarketplaceSourceLabel,
  formatMarketplaceVersionLabel,
  marketplaceItemKey,
  mergeMarketplaceSearchPages,
  resolveMarketplaceTargetEnvironmentId,
  selectLocalizedMarketplaceDescription,
  type MobileMarketplaceEnvironmentOption,
  type MobileSkillEnvironmentSummary,
} from "./skillsMobile.logic";

const SEARCH_DEBOUNCE_MS = 250;
const MARKETPLACE_PAGE_SIZE = 20;

type CustomSourceKindChoice = "auto" | "git" | "marketplace";

type ActionNotice = {
  readonly tone: "default" | "danger";
  readonly message: string;
};

function RowPill(props: {
  readonly label: string;
  readonly tone: "accent" | "warning" | "danger" | "muted";
}) {
  const containerClassName =
    props.tone === "danger"
      ? "bg-danger"
      : props.tone === "warning"
        ? "bg-warning"
        : props.tone === "accent"
          ? "bg-update"
          : "bg-subtle";
  const textClassName =
    props.tone === "danger"
      ? "text-danger-foreground"
      : props.tone === "warning"
        ? "text-warning-foreground"
        : props.tone === "accent"
          ? "text-update-foreground"
          : "text-foreground-muted";
  return (
    <View className={`shrink-0 rounded-full px-2.5 py-0.5 ${containerClassName}`}>
      <Text className={`text-xs font-t3-medium ${textClassName}`}>{props.label}</Text>
    </View>
  );
}

function CachedVerdictPill(props: { readonly verdict: MarketplaceSecurityEvaluation["verdict"] }) {
  const gt = useGT();
  switch (props.verdict) {
    case "safe":
      return <RowPill label={gt`Safe`} tone="accent" />;
    case "caution":
      return <RowPill label={gt`Caution`} tone="warning" />;
    case "warning":
      return <RowPill label={gt`Warning`} tone="danger" />;
    case "unknown":
      return <RowPill label={gt`Unknown`} tone="muted" />;
  }
}

function AddCustomMarketplaceSourceSheet(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly onAdded: (sourceId: string, sourceLabel: string) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const actions = useSkillActions();

  const [label, setLabel] = useState("");
  const [url, setUrl] = useState("");
  const [kindChoice, setKindChoice] = useState<CustomSourceKindChoice>("auto");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const handleSubmit = async () => {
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
      environmentId: props.environmentId,
      input: {
        type: "source.save",
        source: built.source,
      },
    });
    setSubmitting(false);

    if (result._tag === "Success") {
      props.onAdded(built.source.id, built.source.label);
      return;
    }

    if (isAtomCommandInterrupted(result)) return;

    setFormError(
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        gt`Could not save custom marketplace source.`,
    );
  };

  return (
    <Sheet title={gt`Add custom source`} onClose={props.onClose} dismissDisabled={submitting}>
      <SheetScrollView
        className="flex-1"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 px-5 pt-4"
      >
        <Text className="text-xs text-foreground-muted">
          {gt`Connect a Git repository or marketplace.json catalog on ${{ environment: props.environmentLabel }}.`}
        </Text>

        <View className="gap-1.5">
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            {gt`Source name`}
          </Text>
          <AppTextInput
            accessibilityLabel={gt`Source name`}
            placeholder={gt`e.g. Team Skills`}
            value={label}
            editable={!submitting}
            autoCapitalize="words"
            autoCorrect={false}
            returnKeyType="next"
            onChangeText={(next) => {
              setLabel(next);
              if (formError !== null) setFormError(null);
            }}
          />
        </View>

        <View className="gap-1.5">
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            {gt`Source URL`}
          </Text>
          <AppTextInput
            accessibilityLabel={gt`Source URL`}
            placeholder="https://github.com/org/skills.git"
            value={url}
            editable={!submitting}
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
            returnKeyType="done"
            onSubmitEditing={() => void handleSubmit()}
            onChangeText={(next) => {
              setUrl(next);
              if (formError !== null) setFormError(null);
            }}
          />
          <Text className="text-xs text-foreground-muted">
            {gt`Supports Git repository URLs (HTTPS/SSH, optional #branch) or marketplace.json URLs.`}
          </Text>
        </View>

        <View className="gap-1.5">
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            {gt`Source type`}
          </Text>
          <SegmentedControl<CustomSourceKindChoice>
            selected={kindChoice}
            onSelect={(next) => {
              if (!submitting) setKindChoice(next);
            }}
            options={[
              { value: "auto", label: gt`Auto` },
              { value: "git", label: gt`Git repository` },
              { value: "marketplace", label: gt`Marketplace JSON` },
            ]}
          />
        </View>

        {formError !== null ? <ErrorBanner message={formError} /> : null}

        <Button
          label={submitting ? gt`Adding…` : gt`Add source`}
          tone="primary"
          fullWidth
          loading={submitting}
          disabled={submitting}
          onPress={() => void handleSubmit()}
        />
      </SheetScrollView>
    </Sheet>
  );
}

function MarketplaceDiscoverEnvironmentPane(props: {
  readonly activeEnvironment: MobileMarketplaceEnvironmentOption;
  readonly marketplaceEnvironments: ReadonlyArray<MobileMarketplaceEnvironmentOption>;
  readonly onSelectEnvironment: (environmentId: EnvironmentId) => void;
  readonly registry: MergedSkillsRegistry;
  readonly tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">;
  readonly connectedEnvironments: ReadonlyArray<MobileSkillEnvironmentSummary>;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly refreshToken: number;
  readonly onRefreshSettled?: (token: number) => void;
  readonly onInstalledSkill: (input: {
    readonly result: MarketplaceInstallResult;
    readonly summary: MarketplaceSkillSummary;
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
  }) => void;
  readonly onViewInstalledSkill: (skillKey: string) => void;
}) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const actions = useSkillActions();

  const { activeEnvironment, marketplaceEnvironments, registry, tagRegistry } = props;
  const environmentId = activeEnvironment.environmentId;
  const canUseMarketplace = activeEnvironment.canUseMarketplace;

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
  const [loadMoreError, setLoadMoreError] = useState<string | null>(null);

  const [selectedSummary, setSelectedSummary] = useState<MarketplaceSkillSummary | null>(null);
  const [addSourceOpen, setAddSourceOpen] = useState(false);
  const [removingSourceId, setRemovingSourceId] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<ActionNotice | null>(null);
  const [verdictsByKey, setVerdictsByKey] = useState<
    Readonly<Record<string, MarketplaceSecurityEvaluation["verdict"]>>
  >({});

  const catalogSeqRef = useRef(0);
  const catalogAbortRef = useRef<AbortController | null>(null);
  const searchSeqRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const debounceTimerRef = useRef<ReturnType<typeof globalThis.setTimeout> | null>(null);

  const trimmedSubmittedQuery = submittedQuery.trim();
  const catalogRequestKey = `${environmentId}\0${catalogNonce}\0${props.refreshToken}`;
  const searchRequestKey = `${environmentId}\0${selectedSourceId ?? ""}\0${trimmedSubmittedQuery}\0${sort}\0${verifiedOnly ? "1" : "0"}\0${searchNonce}\0${props.refreshToken}`;
  const catalogLoading = canUseMarketplace && settledCatalogKey !== catalogRequestKey;
  const searchLoading = canUseMarketplace && settledSearchKey !== searchRequestKey;

  const runCatalogRequest = useEffectEvent((targetEnvId: EnvironmentId, signal: AbortSignal) =>
    actions.marketplaceCatalog({ environmentId: targetEnvId, input: {} }, { signal }),
  );

  const runSearchRequest = useEffectEvent(
    (targetEnvId: EnvironmentId, targetPage: number, signal: AbortSignal) =>
      actions.marketplaceSearch(
        {
          environmentId: targetEnvId,
          input: {
            ...(selectedSourceId !== null ? { sourceId: selectedSourceId } : {}),
            ...(trimmedSubmittedQuery.length > 0 ? { query: trimmedSubmittedQuery } : {}),
            sort,
            verifiedOnly,
            page: targetPage,
            pageSize: MARKETPLACE_PAGE_SIZE,
          },
        },
        { signal },
      ),
  );

  const formatCatalogError = useEffectEvent(
    (cause: unknown): string =>
      errorDisplayMessage(cause, m) ?? gt`Could not load marketplace sources.`,
  );

  const formatSearchError = useEffectEvent(
    (cause: unknown): string =>
      errorDisplayMessage(cause, m) ?? gt`Could not load marketplace skills.`,
  );

  const notifyRefreshSettled = useEffectEvent((token: number) => {
    props.onRefreshSettled?.(token);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- clears pending search debounce timer on unmount
  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        globalThis.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
    };
  }, []);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches marketplace source catalog on environment mount or refresh with sequence and abort guards
  useEffect(() => {
    if (!canUseMarketplace) return;
    catalogSeqRef.current += 1;
    const seq = catalogSeqRef.current;
    catalogAbortRef.current?.abort();
    const controller = new AbortController();
    catalogAbortRef.current = controller;

    void runCatalogRequest(environmentId, controller.signal).then((result) => {
      if (catalogSeqRef.current !== seq || controller.signal.aborted) return;
      setSettledCatalogKey(catalogRequestKey);
      if (result._tag === "Success") {
        setCatalogSources(result.value.sources);
        setCatalogError(null);
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        setCatalogError(formatCatalogError(squashAtomCommandFailure(result)));
      }
    });

    return () => {
      catalogSeqRef.current += 1;
      catalogAbortRef.current?.abort();
      catalogAbortRef.current = null;
    };
  }, [canUseMarketplace, catalogRequestKey, environmentId]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches page-1 marketplace search results when filters or refresh token change with sequence and abort guards
  useEffect(() => {
    if (!canUseMarketplace) return;
    searchSeqRef.current += 1;
    const seq = searchSeqRef.current;
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    const tokenForRun = props.refreshToken;

    void runSearchRequest(environmentId, 1, controller.signal).then((result) => {
      if (searchSeqRef.current !== seq || controller.signal.aborted) return;
      setSettledSearchKey(searchRequestKey);
      setLoadingMore(false);
      setLoadMoreError(null);
      notifyRefreshSettled(tokenForRun);
      if (result._tag === "Success") {
        setItems(mergeMarketplaceSearchPages([], result.value.items));
        setHasMore(result.value.hasMore);
        setWarnings(result.value.warnings);
        setPage(1);
        setSearchError(null);
        return;
      }
      if (!isAtomCommandInterrupted(result)) {
        setItems([]);
        setHasMore(false);
        setWarnings([]);
        setSearchError(formatSearchError(squashAtomCommandFailure(result)));
      }
    });

    return () => {
      searchSeqRef.current += 1;
      searchAbortRef.current?.abort();
      searchAbortRef.current = null;
    };
  }, [canUseMarketplace, environmentId, props.refreshToken, searchRequestKey]);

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
    if (!canUseMarketplace) return;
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

  const handleResetFilters = () => {
    handleClearQuery();
    setSelectedSourceId(null);
    setVerifiedOnly(false);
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
    setLoadMoreError(null);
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
      setItems((current) => mergeMarketplaceSearchPages(current, result.value.items));
      setHasMore(result.value.hasMore);
      setWarnings(result.value.warnings);
      setPage(nextPage);
      return;
    }

    if (!isAtomCommandInterrupted(result)) {
      setLoadMoreError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Could not load more skills.`,
      );
    }
  };

  const executeRemoveCustomSource = async (source: MarketplaceSourceDescriptor) => {
    if (
      !canUseMarketplace ||
      removingSourceId !== null ||
      source.builtIn ||
      !source.capabilities.removable
    ) {
      return;
    }
    setRemovingSourceId(source.id);
    setSelectedSummary((current) => (current?.sourceId === source.id ? null : current));
    setActionNotice(null);
    const result = await actions.mutate({
      environmentId,
      input: {
        type: "source.remove",
        sourceId: source.id,
      },
    });
    setRemovingSourceId(null);

    if (result._tag === "Success") {
      if (selectedSourceId === source.id) {
        setSelectedSourceId(null);
      }
      setSelectedSummary((current) => (current?.sourceId === source.id ? null : current));
      setActionNotice({
        tone: "default",
        message: gt`Removed source ${{ name: source.label }}`,
      });
      setCatalogNonce((current) => current + 1);
      setSearchNonce((current) => current + 1);
      return;
    }

    if (!isAtomCommandInterrupted(result)) {
      setActionNotice({
        tone: "danger",
        message:
          errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Could not remove source.`,
      });
    }
  };

  const confirmRemoveCustomSource = (source: MarketplaceSourceDescriptor) => {
    if (
      !canUseMarketplace ||
      removingSourceId !== null ||
      source.builtIn ||
      !source.capabilities.removable
    ) {
      return;
    }
    Dialog.confirm({
      title: gt`Remove custom source?`,
      message: gt`Remove ${{ name: source.label }} from ${{ environment: activeEnvironment.label }}?`,
      confirmText: gt`Remove`,
      cancelText: gt`Cancel`,
      destructive: true,
      onConfirm: () => {
        void executeRemoveCustomSource(source);
      },
    });
  };

  const sortLabel = sort === "popular" ? gt`Popular` : gt`Recent`;
  const hasActiveFilters =
    trimmedSubmittedQuery.length > 0 || verifiedOnly || selectedSourceId !== null;
  const count = items.length;
  const selectedInstalledMatch =
    selectedSummary !== null
      ? findInstalledSkillMatch(registry, selectedSummary, environmentId)
      : null;

  const warningSummaryMessage =
    warnings.length > 0
      ? gt`Some marketplace sources returned partial errors: ${{
          details: warnings
            .map(
              (warning) =>
                `${warning.sourceLabel}: ${warning.message || skillFailureMessage(warning.reason)}`,
            )
            .join(" · "),
        }}`
      : null;

  return (
    <View className="gap-4">
      <View className="gap-3">
        <View className="flex-row items-center gap-2 rounded-2xl border border-input-border bg-input px-3.5">
          <SymbolView name="magnifyingglass" size={16} tintColorClassName="accent-icon-muted" />
          <AppTextInput
            accessibilityLabel={gt`Search marketplace skills`}
            placeholder={gt`Search marketplace skills`}
            value={queryInput}
            editable={canUseMarketplace}
            autoCapitalize="none"
            autoCorrect={false}
            returnKeyType="search"
            onChangeText={handleQueryChange}
            onSubmitEditing={handleImmediateSearch}
            className="min-h-11 flex-1 border-0 bg-transparent px-0 py-2 text-sm"
          />
          {queryInput.length > 0 && canUseMarketplace ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={gt`Clear search`}
              hitSlop={8}
              onPress={handleClearQuery}
              className="size-7 items-center justify-center active:opacity-60"
            >
              <SymbolView
                name="xmark.circle.fill"
                size={16}
                tintColorClassName="accent-icon-muted"
              />
            </Pressable>
          ) : null}
        </View>

        <View className="flex-row flex-wrap items-center gap-2">
          {marketplaceEnvironments.length > 1 ? (
            <Menu
              actions={marketplaceEnvironments.map((env) => ({
                id: env.environmentId,
                title: env.label,
                state: env.environmentId === environmentId ? ("on" as const) : ("off" as const),
              }))}
              onPressAction={({ nativeEvent }) => {
                props.onSelectEnvironment(nativeEvent.event as EnvironmentId);
              }}
            >
              <Chip
                label={activeEnvironment.label}
                accessibilityLabel={gt`Target environment: ${{ environment: activeEnvironment.label }}`}
                icon="desktopcomputer"
                trailingIcon="chevron.down"
                selected
              />
            </Menu>
          ) : null}

          <Menu
            actions={[
              {
                id: "popular",
                title: gt`Popular`,
                state: sort === "popular" ? "on" : "off",
                attributes: { disabled: !canUseMarketplace },
              },
              {
                id: "recent",
                title: gt`Recent`,
                state: sort === "recent" ? "on" : "off",
                attributes: { disabled: !canUseMarketplace },
              },
            ]}
            onPressAction={({ nativeEvent }) => {
              if (!canUseMarketplace) return;
              const next = nativeEvent.event;
              if (next === "popular" || next === "recent") {
                setSort(next);
              }
            }}
          >
            <Chip
              label={sortLabel}
              accessibilityLabel={gt`Sort skills: ${{ sort: sortLabel }}`}
              icon="arrow.up.arrow.down"
              trailingIcon="chevron.down"
              disabled={!canUseMarketplace}
            />
          </Menu>

          <Chip
            label={gt`Verified only`}
            icon="checkmark.shield"
            selected={verifiedOnly}
            disabled={!canUseMarketplace}
            onPress={() => setVerifiedOnly((current) => !current)}
          />

          <Chip
            label={gt`Add source`}
            icon="plus"
            disabled={!canUseMarketplace}
            onPress={() => setAddSourceOpen(true)}
          />
        </View>

        {canUseMarketplace ? (
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerClassName="flex-row items-center gap-2"
          >
            <Chip
              label={gt`All`}
              selected={selectedSourceId === null}
              onPress={() => setSelectedSourceId(null)}
            />
            {catalogSources.map((source) => {
              const active = selectedSourceId === source.id;
              const displayLabel = formatMarketplaceSourceLabel(source, m);
              const chipLabel = source.enabled
                ? displayLabel
                : gt`${{ source: displayLabel }} (Disabled)`;
              const isRemoving = removingSourceId === source.id;

              if (!source.builtIn && source.capabilities.removable) {
                return (
                  <View key={source.id} className="flex-row items-center gap-1">
                    <Chip
                      label={chipLabel}
                      selected={active}
                      disabled={isRemoving}
                      onPress={() => setSelectedSourceId(source.id)}
                    />
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={gt`Remove source ${{ name: source.label }}`}
                      hitSlop={8}
                      disabled={isRemoving}
                      onPress={() => confirmRemoveCustomSource(source)}
                      className="size-7 items-center justify-center rounded-full bg-subtle active:opacity-60"
                    >
                      <SymbolView name="trash" size={13} tintColorClassName="accent-icon-muted" />
                    </Pressable>
                  </View>
                );
              }

              return (
                <Chip
                  key={source.id}
                  label={chipLabel}
                  selected={active}
                  onPress={() => setSelectedSourceId(source.id)}
                />
              );
            })}
          </ScrollView>
        ) : null}
      </View>

      {!canUseMarketplace ? (
        <Notice
          tone="warning"
          icon="exclamationmark.triangle"
          message={gt`Provider management permission is required on ${{ environment: activeEnvironment.label }} to browse, add sources, or install skills from the marketplace.`}
        />
      ) : (
        <>
          {actionNotice !== null ? (
            actionNotice.tone === "danger" ? (
              <ErrorBanner message={actionNotice.message} />
            ) : (
              <Notice message={actionNotice.message} onDismiss={() => setActionNotice(null)} />
            )
          ) : null}

          {!catalogLoading && catalogError !== null ? (
            <View className="gap-2">
              <ErrorBanner message={catalogError} />
              <View className="self-start">
                <Button
                  label={gt`Retry`}
                  icon="arrow.clockwise"
                  tone="secondary"
                  size="compact"
                  onPress={() => setCatalogNonce((current) => current + 1)}
                />
              </View>
            </View>
          ) : null}

          {warningSummaryMessage !== null ? (
            <Notice
              tone="warning"
              icon="exclamationmark.triangle"
              message={warningSummaryMessage}
            />
          ) : null}

          <View className="flex-row items-center justify-between gap-2">
            <Text className="text-xs text-foreground-muted">
              {searchLoading
                ? gt`Searching marketplace…`
                : gt`${plural({ count }, { one: part`${{ count }} skill`, other: part`${{ count }} skills` })}`}
            </Text>
            {hasActiveFilters ? (
              <Pressable
                accessibilityRole="button"
                hitSlop={8}
                onPress={handleResetFilters}
                className="active:opacity-60"
              >
                <Text className="text-xs font-t3-medium text-primary-text">
                  {gt`Reset filters`}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {searchError !== null ? (
            <View className="gap-3 py-2">
              <ErrorBanner message={searchError} />
              <View className="self-start">
                <Button
                  label={gt`Retry`}
                  icon="arrow.clockwise"
                  tone="secondary"
                  size="compact"
                  onPress={() => setSearchNonce((current) => current + 1)}
                />
              </View>
            </View>
          ) : searchLoading && items.length === 0 ? (
            <View className="flex-row items-center justify-center gap-2.5 py-12">
              <AppActivityIndicator size="small" />
              <Text className="text-sm text-foreground-muted">
                {gt`Loading marketplace skills…`}
              </Text>
            </View>
          ) : items.length === 0 ? (
            <View className="py-8">
              <EmptyState
                variant="plain"
                icon="doc.text"
                title={
                  hasActiveFilters
                    ? gt`No matching marketplace skills`
                    : gt`No marketplace skills available`
                }
                detail={
                  hasActiveFilters
                    ? gt`Try another keyword, source, or turn off Verified only.`
                    : gt`Refresh or add a custom Git repository or marketplace.json source.`
                }
                actionLabel={hasActiveFilters ? gt`Reset filters` : gt`Add source`}
                onAction={hasActiveFilters ? handleResetFilters : () => setAddSourceOpen(true)}
              />
            </View>
          ) : (
            <View>
              {items.map((item, index) => {
                const key = marketplaceItemKey(item);
                const match = findInstalledSkillMatch(registry, item, environmentId);
                const cachedVerdict = verdictsByKey[key];
                const description = selectLocalizedMarketplaceDescription(item, locale);
                const sourceDisplayLabel = formatMarketplaceSourceLabel(
                  { kind: item.sourceKind, label: item.sourceLabel },
                  m,
                );
                const versionText = formatMarketplaceVersionLabel(item.version);
                const downloadsCount = item.popularity?.installs ?? item.popularity?.downloads;
                const starsCount = item.popularity?.stars;
                const isSourceRemoving = removingSourceId === item.sourceId;

                return (
                  <Pressable
                    key={key}
                    accessibilityRole="button"
                    accessibilityLabel={item.name}
                    disabled={isSourceRemoving}
                    onPress={() => {
                      if (isSourceRemoving) return;
                      setSelectedSummary(item);
                    }}
                    className={`flex-row items-center gap-3 py-3.5 ${isSourceRemoving ? "opacity-50" : "active:opacity-70"} ${index > 0 ? "border-t border-border-subtle" : ""}`}
                  >
                    <View className="min-w-0 flex-1 gap-1.5">
                      <View className="flex-row items-center justify-between gap-2">
                        <View className="min-w-0 flex-1 flex-row items-center gap-1.5">
                          <Text
                            numberOfLines={1}
                            className="min-w-0 shrink font-mono text-sm font-t3-bold text-foreground"
                          >
                            {item.name}
                          </Text>
                          {item.verified ? (
                            <SymbolView
                              name="checkmark.shield"
                              size={14}
                              tintColorClassName="accent-update-foreground"
                              accessibilityLabel={gt`Verified`}
                            />
                          ) : null}
                        </View>
                        <View className="flex-row shrink-0 items-center gap-1.5">
                          {cachedVerdict !== undefined ? (
                            <CachedVerdictPill verdict={cachedVerdict} />
                          ) : null}
                          {match.installed ? (
                            <RowPill
                              label={match.installedOnTargetEnv ? gt`Installed` : gt`Synced`}
                              tone={match.installedOnTargetEnv ? "accent" : "muted"}
                            />
                          ) : null}
                        </View>
                      </View>

                      {description.length > 0 ? (
                        <Text numberOfLines={2} className="text-xs text-foreground-muted">
                          {description}
                        </Text>
                      ) : null}

                      <View className="flex-row flex-wrap items-center gap-2">
                        <RowPill label={sourceDisplayLabel} tone="muted" />
                        {versionText !== null ? (
                          <Text className="font-mono text-xs text-foreground-muted">
                            {versionText}
                          </Text>
                        ) : null}
                        {downloadsCount !== undefined && downloadsCount > 0 ? (
                          <View className="flex-row items-center gap-1">
                            <SymbolView
                              name="tray.and.arrow.down"
                              size={12}
                              tintColorClassName="accent-icon-muted"
                            />
                            <Text className="text-xs text-foreground-muted">
                              {formatMarketplacePopularityCount(downloadsCount)}
                            </Text>
                          </View>
                        ) : null}
                        {starsCount !== undefined && starsCount > 0 ? (
                          <View className="flex-row items-center gap-1">
                            <SymbolView
                              name="star"
                              size={12}
                              tintColorClassName="accent-icon-muted"
                            />
                            <Text className="text-xs text-foreground-muted">
                              {formatMarketplacePopularityCount(starsCount)}
                            </Text>
                          </View>
                        ) : null}
                        {item.author ? (
                          <Text
                            numberOfLines={1}
                            className="min-w-0 shrink text-xs text-foreground-muted"
                          >
                            {item.author}
                          </Text>
                        ) : null}
                      </View>
                    </View>

                    <SymbolView
                      name="chevron.right"
                      size={13}
                      tintColorClassName="accent-chevron"
                      type="monochrome"
                    />
                  </Pressable>
                );
              })}

              {loadMoreError !== null ? (
                <View className="pt-3">
                  <ErrorBanner message={loadMoreError} />
                </View>
              ) : null}

              {hasMore ? (
                <View className="pt-4">
                  <Button
                    label={loadingMore ? gt`Loading more…` : gt`Load more`}
                    tone="secondary"
                    fullWidth
                    loading={loadingMore}
                    disabled={loadingMore || searchLoading}
                    onPress={() => void handleLoadMore()}
                  />
                </View>
              ) : null}
            </View>
          )}
        </>
      )}

      {selectedSummary !== null && selectedInstalledMatch !== null ? (
        <MarketplacePreviewSheet
          key={`${environmentId}:${marketplaceItemKey(selectedSummary)}`}
          environmentId={environmentId}
          environmentLabel={activeEnvironment.label}
          summary={selectedSummary}
          connectedEnvironments={props.connectedEnvironments}
          environmentLabels={props.environmentLabels}
          tagRegistry={tagRegistry}
          installedMatch={selectedInstalledMatch}
          canInstall={canUseMarketplace}
          onClose={() => setSelectedSummary(null)}
          onPreviewLoaded={(loaded) => {
            if (loaded.evaluation === undefined) return;
            const loadedKey = marketplaceItemKey(selectedSummary);
            const verdict = loaded.evaluation.verdict;
            setVerdictsByKey((current) =>
              current[loadedKey] === verdict ? current : { ...current, [loadedKey]: verdict },
            );
          }}
          onInstalled={(result, installedSummary) => {
            setSelectedSummary(null);
            props.onInstalledSkill({
              result,
              summary: installedSummary,
              environmentId,
              environmentLabel: activeEnvironment.label,
            });
          }}
          onViewInstalledSkill={(skillKey) => {
            setSelectedSummary(null);
            props.onViewInstalledSkill(skillKey);
          }}
        />
      ) : null}

      {addSourceOpen ? (
        <AddCustomMarketplaceSourceSheet
          environmentId={environmentId}
          environmentLabel={activeEnvironment.label}
          onClose={() => setAddSourceOpen(false)}
          onAdded={(sourceId, sourceLabel) => {
            setAddSourceOpen(false);
            setSelectedSourceId(sourceId);
            setSelectedSummary(null);
            setActionNotice({
              tone: "default",
              message: gt`Added source ${{ name: sourceLabel }}`,
            });
            setCatalogNonce((current) => current + 1);
            setSearchNonce((current) => current + 1);
          }}
        />
      ) : null}
    </View>
  );
}

interface MarketplaceDiscoverViewProps {
  readonly registry: MergedSkillsRegistry;
  readonly tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">;
  readonly connectedEnvironments: ReadonlyArray<MobileSkillEnvironmentSummary>;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly initialEnvironmentId?: EnvironmentId | null;
  readonly selectedEnvironmentId?: EnvironmentId | null;
  readonly onSelectEnvironment?: (environmentId: EnvironmentId) => void;
  readonly refreshToken: number;
  readonly onRefreshSettled?: (token: number) => void;
  readonly onOpenLegacyManage: (environmentId?: EnvironmentId) => void;
  readonly onInstalledSkill: (input: {
    readonly result: MarketplaceInstallResult;
    readonly summary: MarketplaceSkillSummary;
    readonly environmentId: EnvironmentId;
    readonly environmentLabel: string;
  }) => void;
  readonly onViewInstalledSkill: (skillKey: string) => void;
}

export function MarketplaceDiscoverView(props: MarketplaceDiscoverViewProps) {
  const gt = useGT();
  const marketplaceEnvIds = useAtomValue(skillMarketplaceEnvironmentIdsAtom);
  const marketplacePermissions = useAtomValue(
    skillMarketplacePermissionsAtom(skillEnvironmentIdsKey(marketplaceEnvIds)),
  );
  const [internalSelectedEnvId, setInternalSelectedEnvId] = useState<EnvironmentId | null>(null);

  const selectedEnvId =
    props.selectedEnvironmentId !== undefined ? props.selectedEnvironmentId : internalSelectedEnvId;
  const handleSelectEnvironment = (environmentId: EnvironmentId) => {
    if (props.onSelectEnvironment) {
      props.onSelectEnvironment(environmentId);
      return;
    }
    setInternalSelectedEnvId(environmentId);
  };

  const marketplaceEnvironments: ReadonlyArray<MobileMarketplaceEnvironmentOption> =
    marketplaceEnvIds.map((envId, index) => ({
      environmentId: envId,
      label:
        props.environmentLabels.get(envId) ??
        props.connectedEnvironments.find((env) => env.environmentId === envId)?.label ??
        envId,
      canUseMarketplace: marketplacePermissions[index] === true,
    }));

  const activeEnvId = resolveMarketplaceTargetEnvironmentId({
    marketplaceEnvironments,
    selectedEnvironmentId: selectedEnvId,
    preferredEnvironmentId: props.initialEnvironmentId ?? null,
  });
  const activeEnvironment =
    marketplaceEnvironments.find((env) => env.environmentId === activeEnvId) ?? null;

  if (activeEnvironment === null) {
    return (
      <View className="py-8">
        <EmptyState
          variant="plain"
          icon="globe"
          title={gt`Marketplace discovery requires a newer server`}
          detail={gt`Connect or upgrade an environment server with skill marketplace support to browse sources, inspect digest-locked previews, and install skills.`}
          actionLabel={gt`Manage legacy skills`}
          onAction={() => props.onOpenLegacyManage(props.initialEnvironmentId ?? undefined)}
        />
      </View>
    );
  }

  return (
    <MarketplaceDiscoverEnvironmentPane
      key={activeEnvironment.environmentId}
      activeEnvironment={activeEnvironment}
      marketplaceEnvironments={marketplaceEnvironments}
      onSelectEnvironment={handleSelectEnvironment}
      registry={props.registry}
      tagRegistry={props.tagRegistry}
      connectedEnvironments={props.connectedEnvironments}
      environmentLabels={props.environmentLabels}
      refreshToken={props.refreshToken}
      onRefreshSettled={props.onRefreshSettled}
      onInstalledSkill={props.onInstalledSkill}
      onViewInstalledSkill={props.onViewInstalledSkill}
    />
  );
}
