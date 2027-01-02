import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, TagId } from "@t3tools/contracts";
import {
  StackActions,
  useNavigation,
  useRoute,
  type StaticScreenProps,
} from "@react-navigation/native";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { GlobalEnvironmentPill } from "../../components/GlobalEnvironmentPickerSheet";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { EmptyState } from "../../components/ui/EmptyState";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { Menu } from "../../components/ui/Menu";
import { Notice } from "../../components/ui/Notice";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { useEnvironments } from "../../state/environments";
import {
  filterVisibleEnvironments,
  useGlobalEnvironmentFilter,
} from "../../state/global-environment-filter";
import {
  skillEnvironmentIdsKey,
  skillMarketplaceEnvironmentIdsAtom,
  skillMarketplacePermissionsAtom,
  useMergedSkillsRegistry,
  useSkillActions,
  useSkillSyncBridgeStatus,
} from "../../state/skills";
import { useMergedTagRegistry } from "../../state/tags";
import { useWorkspaceState } from "../../state/workspace";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { MarketplaceDiscoverView } from "./MarketplaceDiscoverView";
import { SkillDetailSheet } from "./SkillDetailSheet";
import {
  buildMobileSkillItems,
  classifyMobileSkillStatus,
  countAttentionSkills,
  createMobileSkillSelection,
  filterMobileSkillItems,
  formatMobileScopeSummary,
  resolveMarketplaceTargetEnvironmentId,
  resolveSelectedMobileSkillItem,
  type MobileMarketplaceEnvironmentOption,
  type MobileSkillBadgeKind,
  type MobileSkillEnvironmentSummary,
  type MobileSkillSelection,
} from "./skillsMobile.logic";

type SkillsTab = "installed" | "discover";

export type SkillsRouteParams = {
  readonly environmentId?: EnvironmentId;
};

function SkillRowBadge(props: { readonly kind: Exclude<MobileSkillBadgeKind, null> }) {
  const gt = useGT();
  let label: string;
  let tone: "warning" | "danger" | "muted";
  switch (props.kind) {
    case "version-conflict":
      label = gt`Version conflict`;
      tone = "warning";
      break;
    case "local-modified":
      label = gt`Local modified`;
      tone = "warning";
      break;
    case "failed":
      label = gt`Failed`;
      tone = "danger";
      break;
    case "pending-tags":
      label = gt`Pending tags`;
      tone = "warning";
      break;
    case "waiting-transfer":
      label = gt`Waiting transfer`;
      tone = "muted";
      break;
    case "downloading":
      label = gt`Syncing`;
      tone = "muted";
      break;
    case "update-available":
      label = gt`Update available`;
      tone = "muted";
      break;
    case "local-only":
      label = gt`Local only`;
      tone = "muted";
      break;
  }
  const containerClassName =
    tone === "danger" ? "bg-danger" : tone === "warning" ? "bg-warning" : "bg-subtle";
  const textClassName =
    tone === "danger"
      ? "text-danger-foreground"
      : tone === "warning"
        ? "text-warning-foreground"
        : "text-foreground-muted";
  return (
    <View className={`shrink-0 rounded-full px-2.5 py-0.5 ${containerClassName}`}>
      <Text className={`text-xs font-t3-medium ${textClassName}`}>{label}</Text>
    </View>
  );
}

export function SkillsScreen(props: {
  readonly initialEnvironmentId?: EnvironmentId | null;
  readonly onOpenLegacyManage?: (environmentId?: EnvironmentId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const navigation = useNavigation();
  const route = useRoute();
  const { environments } = useEnvironments();
  const { environments: workspaceEnvironments } = useWorkspaceState();
  const knownEnvironmentIds = useMemo(
    () => workspaceEnvironments.filter((env) => env.isEnabled).map((env) => env.environmentId),
    [workspaceEnvironments],
  );
  const globalEnvFilter = useGlobalEnvironmentFilter(knownEnvironmentIds);
  const registry = useMergedSkillsRegistry();
  const bridgeStatus = useSkillSyncBridgeStatus();
  const tagRegistry = useMergedTagRegistry();
  const actions = useSkillActions();

  const initialEnvironmentId = props.initialEnvironmentId ?? null;
  const usesGlobalEnvironmentScope = initialEnvironmentId === null;
  const [activeTab, setActiveTab] = useState<SkillsTab>("installed");
  const [discoverEnvId, setDiscoverEnvId] = useState<EnvironmentId | null>(null);
  const [discoverRefreshToken, setDiscoverRefreshToken] = useState(0);
  const [settledDiscoverRefreshToken, setSettledDiscoverRefreshToken] = useState(0);
  const [installNotice, setInstallNotice] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [environmentFilterState, setEnvironmentFilterState] = useState<{
    readonly source: EnvironmentId | null;
    readonly value: EnvironmentId | null;
  }>(() => ({ source: initialEnvironmentId, value: initialEnvironmentId }));
  if (environmentFilterState.source !== initialEnvironmentId) {
    setEnvironmentFilterState({ source: initialEnvironmentId, value: initialEnvironmentId });
  }
  const explicitEnvironmentFilter =
    environmentFilterState.source === initialEnvironmentId
      ? environmentFilterState.value
      : initialEnvironmentId;
  const environmentFilter =
    explicitEnvironmentFilter ??
    (usesGlobalEnvironmentScope ? globalEnvFilter.selectedSingleEnvironmentId : null);
  const setEnvironmentFilter = (value: EnvironmentId | null) => {
    setEnvironmentFilterState({ source: initialEnvironmentId, value });
  };
  const [tagFilter, setTagFilter] = useState<TagId | null>(null);
  const [onlyAttention, setOnlyAttention] = useState(false);
  const [selectedSkill, setSelectedSkill] = useState<MobileSkillSelection | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  const environmentLabels = new Map<EnvironmentId, string>(
    environments.map((env) => [env.environmentId, env.label] as const),
  );

  const marketplaceEnvIds = useAtomValue(skillMarketplaceEnvironmentIdsAtom);
  const marketplacePermissions = useAtomValue(
    skillMarketplacePermissionsAtom(skillEnvironmentIdsKey(marketplaceEnvIds)),
  );
  const allMarketplaceEnvironments: ReadonlyArray<MobileMarketplaceEnvironmentOption> =
    marketplaceEnvIds.map((envId, index) => ({
      environmentId: envId,
      label: environmentLabels.get(envId) ?? envId,
      canUseMarketplace: marketplacePermissions[index] === true,
    }));
  const marketplaceEnvironments = usesGlobalEnvironmentScope
    ? filterVisibleEnvironments(allMarketplaceEnvironments, globalEnvFilter.excludedEnvironmentIds)
    : allMarketplaceEnvironments;
  const activeDiscoverEnvId = resolveMarketplaceTargetEnvironmentId({
    marketplaceEnvironments,
    selectedEnvironmentId: discoverEnvId,
    preferredEnvironmentId: environmentFilter ?? initialEnvironmentId,
  });
  const canRefreshDiscover =
    marketplaceEnvironments.find((env) => env.environmentId === activeDiscoverEnvId)
      ?.canUseMarketplace === true;
  const discoverRefreshing =
    canRefreshDiscover && discoverRefreshToken !== settledDiscoverRefreshToken;

  const connectedSkillSyncEnvironments: ReadonlyArray<MobileSkillEnvironmentSummary> = environments
    .filter(
      (env) =>
        env.connection.phase === "connected" &&
        env.serverConfig?.environment.capabilities.skillSync === true,
    )
    .map((env) => ({
      environmentId: env.environmentId,
      label: env.label,
      connected: true,
    }));

  const rawEffectiveEnvironments: ReadonlyArray<MobileSkillEnvironmentSummary> =
    connectedSkillSyncEnvironments.length > 0
      ? connectedSkillSyncEnvironments
      : registry.connectedEnvironmentIds.map((environmentId) => ({
          environmentId,
          label: environmentLabels.get(environmentId) ?? environmentId,
          connected: true,
        }));
  const effectiveEnvironments = usesGlobalEnvironmentScope
    ? filterVisibleEnvironments(rawEffectiveEnvironments, globalEnvFilter.excludedEnvironmentIds)
    : rawEffectiveEnvironments;

  const legacyEnvironmentLabels = Array.from(registry.legacyEnvironmentIds).map(
    (environmentId) => environmentLabels.get(environmentId) ?? environmentId,
  );

  const rawItems = buildMobileSkillItems(registry);
  const allItems =
    usesGlobalEnvironmentScope && globalEnvFilter.isFiltered && explicitEnvironmentFilter === null
      ? rawItems.filter((item) => {
          if (globalEnvFilter.visibleEnvironmentIds.length === 0) return false;
          if (item.kind === "local-only") {
            return !globalEnvFilter.excludedEnvironmentIds.has(item.originEnvironmentId);
          }
          const envScope = item.definition.scope.value.environments;
          if (envScope.mode === "all") return true;
          if (envScope.ids.some((id) => !globalEnvFilter.excludedEnvironmentIds.has(id))) {
            return true;
          }
          for (const id of item.installations.keys()) {
            if (!globalEnvFilter.excludedEnvironmentIds.has(id)) return true;
          }
          return false;
        })
      : rawItems;
  const attentionCount = countAttentionSkills(allItems);
  const filteredItems = filterMobileSkillItems(
    allItems,
    {
      search,
      environmentId: environmentFilter,
      tagId: tagFilter,
      onlyAttention,
    },
    tagRegistry,
  );

  const selectedItem =
    selectedSkill !== null
      ? resolveSelectedMobileSkillItem(allItems, selectedSkill, environmentFilter)
      : null;

  if (selectedSkill !== null && selectedItem === null) {
    setSelectedSkill(null);
  } else if (selectedSkill !== null && selectedItem !== null) {
    const nextSelection = createMobileSkillSelection(selectedItem);
    const envsChanged =
      selectedSkill.environmentIds.length !== nextSelection.environmentIds.length ||
      nextSelection.environmentIds.some((envId) => !selectedSkill.environmentIds.includes(envId));
    if (selectedItem.key !== selectedSkill.key || envsChanged) {
      setSelectedSkill(nextSelection);
    }
  }

  const hasActiveFilters =
    search.trim().length > 0 ||
    environmentFilter !== null ||
    (usesGlobalEnvironmentScope && globalEnvFilter.isFiltered) ||
    tagFilter !== null ||
    onlyAttention;

  const clearFilters = () => {
    setSearch("");
    setEnvironmentFilter(null);
    if (usesGlobalEnvironmentScope && globalEnvFilter.isFiltered) {
      globalEnvFilter.clearEnvironmentFilter();
    }
    setTagFilter(null);
    setOnlyAttention(false);
  };

  const handleOpenLegacyManage = (overrideEnvironmentId?: EnvironmentId) => {
    const targetEnvironmentId =
      overrideEnvironmentId ?? environmentFilter ?? props.initialEnvironmentId ?? undefined;
    if (props.onOpenLegacyManage) {
      props.onOpenLegacyManage(targetEnvironmentId);
      return;
    }
    const legacyParams = {
      mode: "legacy" as const,
      ...(targetEnvironmentId !== undefined ? { environmentId: targetEnvironmentId } : {}),
    };
    const state = navigation.getState();
    const routes = state?.routes ?? [];
    const currentIndex = routes.findIndex((candidate) => candidate.key === route.key);
    const resolvedIndex = currentIndex >= 0 ? currentIndex : (state?.index ?? routes.length - 1);
    const hasSettingsSkillsBelow = routes
      .slice(0, resolvedIndex)
      .some((candidate) => candidate.name === "SettingsSkills");
    if (hasSettingsSkillsBelow) {
      navigation.navigate("SettingsSkills", legacyParams);
      return;
    }
    navigation.dispatch(StackActions.push("SettingsSkills", legacyParams));
  };

  const handleRefreshDiscover = () => {
    if (!canRefreshDiscover || discoverRefreshing) return;
    setDiscoverRefreshToken((current) => current + 1);
  };

  const handleSync = async () => {
    if (bridgeStatus.running || refreshing || effectiveEnvironments.length === 0) return;
    setRefreshing(true);
    setSyncError(null);
    const result = await actions.reconcileNow(undefined);
    setRefreshing(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setSyncError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not sync skills across environments.`,
      );
    }
  };

  const count = filteredItems.length;
  const displayedError = syncError ?? bridgeStatus.lastError;
  const activeEnvironmentLabel =
    environmentFilter === null
      ? gt`All environments`
      : (environmentLabels.get(environmentFilter) ?? environmentFilter);
  const activeTagLabel =
    tagFilter === null
      ? gt`All tags`
      : `#${tagRegistry.activeTagsById.get(tagFilter)?.name ?? tagFilter}`;

  return (
    <SettingsScreen
      title={gt`Skills`}
      subtitle={
        activeTab === "installed" && bridgeStatus.running
          ? gt`Syncing…`
          : activeTab === "discover" && discoverRefreshing
            ? gt`Refreshing…`
            : undefined
      }
      actions={[
        activeTab === "discover"
          ? {
              accessibilityLabel: gt`Refresh marketplace`,
              icon: "arrow.triangle.2.circlepath",
              loading: discoverRefreshing,
              disabled: discoverRefreshing || !canRefreshDiscover,
              onPress: handleRefreshDiscover,
            }
          : {
              accessibilityLabel: gt`Sync`,
              icon: "arrow.triangle.2.circlepath",
              loading: bridgeStatus.running || refreshing,
              disabled: bridgeStatus.running || refreshing || effectiveEnvironments.length === 0,
              onPress: () => void handleSync(),
            },
        {
          accessibilityLabel: gt`Host management`,
          icon: "server.rack",
          onPress: () => handleOpenLegacyManage(),
        },
      ]}
    >
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerClassName="gap-4 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 20) + 20 }}
        refreshControl={
          <RefreshControl
            refreshing={
              activeTab === "discover" ? discoverRefreshing : refreshing || bridgeStatus.running
            }
            onRefresh={activeTab === "discover" ? handleRefreshDiscover : () => void handleSync()}
          />
        }
      >
        <SegmentedControl<SkillsTab>
          selected={activeTab}
          onSelect={(next) => {
            setActiveTab(next);
            if (next !== "discover") {
              setSettledDiscoverRefreshToken(discoverRefreshToken);
            }
          }}
          options={[
            { value: "installed", label: gt`My skills` },
            { value: "discover", label: gt`Discover` },
          ]}
        />

        {activeTab === "discover" ? (
          <MarketplaceDiscoverView
            registry={registry}
            tagRegistry={tagRegistry}
            connectedEnvironments={effectiveEnvironments}
            environmentLabels={environmentLabels}
            initialEnvironmentId={environmentFilter ?? initialEnvironmentId}
            selectedEnvironmentId={discoverEnvId}
            onSelectEnvironment={(nextEnvId) => {
              setDiscoverEnvId(nextEnvId);
              setSettledDiscoverRefreshToken(discoverRefreshToken);
            }}
            refreshToken={discoverRefreshToken}
            onRefreshSettled={(token) => setSettledDiscoverRefreshToken(token)}
            onOpenLegacyManage={(envId) => handleOpenLegacyManage(envId)}
            onInstalledSkill={({ result, summary, environmentLabel }) => {
              clearFilters();
              setSettledDiscoverRefreshToken(discoverRefreshToken);
              setInstallNotice(
                gt`Installed ${{ name: result.release.declaredName || summary.name }} on ${{ environment: environmentLabel }}.`,
              );
              setActiveTab("installed");
              if (
                effectiveEnvironments.length > 1 &&
                result.definition.propagation.value.mode !== "local-only"
              ) {
                void actions.reconcileNow(undefined);
              }
            }}
            onViewInstalledSkill={(skillKey) => {
              clearFilters();
              setSettledDiscoverRefreshToken(discoverRefreshToken);
              setActiveTab("installed");
              const matched = allItems.find((item) => item.key === skillKey);
              if (matched !== undefined) {
                setSelectedSkill(createMobileSkillSelection(matched));
              }
            }}
          />
        ) : (
          <>
            {installNotice !== null ? (
              <Notice message={installNotice} onDismiss={() => setInstallNotice(null)} />
            ) : null}

            {legacyEnvironmentLabels.length > 0 ? (
              <View className="gap-2">
                <Notice
                  tone="warning"
                  icon="exclamationmark.triangle"
                  message={gt`Upgrade server on ${{ environments: legacyEnvironmentLabels.join(", ") }} to enable cross-environment skill sync.`}
                />
                <View className="self-start">
                  <Button
                    label={gt`Manage legacy skills`}
                    tone="secondary"
                    size="compact"
                    onPress={() => handleOpenLegacyManage()}
                  />
                </View>
              </View>
            ) : null}

            {displayedError !== null ? <ErrorBanner message={displayedError} /> : null}

            {effectiveEnvironments.length === 0 ? (
              <View className="py-8">
                <EmptyState
                  variant="plain"
                  icon="server.rack"
                  title={gt`No skill-sync environments connected`}
                  detail={gt`Connect an environment with skill sync enabled, or manage skills on a single host.`}
                  actionLabel={gt`Host management`}
                  onAction={() => handleOpenLegacyManage()}
                />
              </View>
            ) : (
              <>
                <View className="gap-3">
                  <View className="flex-row items-center gap-2 rounded-2xl border border-input-border bg-input px-3.5">
                    <SymbolView
                      name="magnifyingglass"
                      size={16}
                      tintColorClassName="accent-icon-muted"
                    />
                    <AppTextInput
                      accessibilityLabel={gt`Search skills`}
                      placeholder={gt`Search skills`}
                      value={search}
                      onChangeText={setSearch}
                      autoCapitalize="none"
                      autoCorrect={false}
                      className="min-h-11 flex-1 border-0 bg-transparent px-0 py-2 text-sm"
                    />
                    {search.length > 0 ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={gt`Clear search`}
                        hitSlop={8}
                        onPress={() => setSearch("")}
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
                    {usesGlobalEnvironmentScope ? (
                      <GlobalEnvironmentPill
                        compact
                        onManageEnvironments={() => navigation.navigate("SettingsEnvironments")}
                      />
                    ) : (
                      <Menu
                        actions={[
                          {
                            id: "__all__",
                            title: gt`All environments`,
                            state: environmentFilter === null ? "on" : "off",
                          },
                          ...effectiveEnvironments.map((env) => ({
                            id: env.environmentId,
                            title: env.label,
                            state:
                              environmentFilter === env.environmentId
                                ? ("on" as const)
                                : ("off" as const),
                          })),
                        ]}
                        onPressAction={({ nativeEvent }) => {
                          const id = nativeEvent.event;
                          setEnvironmentFilter(id === "__all__" ? null : (id as EnvironmentId));
                        }}
                      >
                        <Chip
                          label={activeEnvironmentLabel}
                          icon="desktopcomputer"
                          trailingIcon="chevron.down"
                          selected={environmentFilter !== null}
                        />
                      </Menu>
                    )}

                    {tagRegistry.tags.length > 0 ? (
                      <Menu
                        actions={[
                          {
                            id: "__all__",
                            title: gt`All tags`,
                            state: tagFilter === null ? "on" : "off",
                          },
                          ...tagRegistry.tags.map((tag) => ({
                            id: tag.id,
                            title: `#${tag.name}`,
                            state: tagFilter === tag.id ? ("on" as const) : ("off" as const),
                          })),
                        ]}
                        onPressAction={({ nativeEvent }) => {
                          const id = nativeEvent.event;
                          setTagFilter(id === "__all__" ? null : (id as TagId));
                        }}
                      >
                        <Chip
                          label={activeTagLabel}
                          icon="tag"
                          trailingIcon="chevron.down"
                          selected={tagFilter !== null}
                        />
                      </Menu>
                    ) : null}

                    <Chip
                      label={
                        attentionCount > 0
                          ? gt`Needs attention (${{ count: attentionCount }})`
                          : gt`Needs attention`
                      }
                      icon="exclamationmark.triangle"
                      selected={onlyAttention}
                      onPress={() => setOnlyAttention((current) => !current)}
                    />
                  </View>
                </View>

                <View className="flex-row items-center justify-between gap-2">
                  <Text className="text-xs text-foreground-muted">
                    {gt`${plural({ count }, { one: part`${{ count }} skill`, other: part`${{ count }} skills` })}`}
                  </Text>
                  {hasActiveFilters ? (
                    <Pressable
                      accessibilityRole="button"
                      hitSlop={8}
                      onPress={clearFilters}
                      className="active:opacity-60"
                    >
                      <Text className="text-xs font-t3-medium text-primary-text">
                        {gt`Clear filters`}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                {filteredItems.length === 0 ? (
                  <View className="py-8">
                    <EmptyState
                      variant="plain"
                      icon="doc.text"
                      title={
                        allItems.length > 0 ? gt`No matching skills` : gt`No synced skills yet`
                      }
                      detail={
                        allItems.length > 0
                          ? gt`Adjust your search or filters to see other skills.`
                          : gt`Pull to refresh to sync across environments, or open host management to install skills.`
                      }
                      actionLabel={
                        hasActiveFilters && allItems.length > 0 ? gt`Clear filters` : gt`Sync`
                      }
                      onAction={
                        hasActiveFilters && allItems.length > 0
                          ? clearFilters
                          : () => void handleSync()
                      }
                    />
                  </View>
                ) : (
                  <View>
                    {filteredItems.map((item, index) => {
                      const status = classifyMobileSkillStatus(item);
                      const scopeSummary = formatMobileScopeSummary(item, {
                        environmentLabels,
                        tagRegistry,
                        resolve: m,
                      });
                      return (
                        <Pressable
                          key={item.key}
                          accessibilityRole="button"
                          accessibilityLabel={item.definition.meta.value.name}
                          onPress={() => setSelectedSkill(createMobileSkillSelection(item))}
                          className={`flex-row items-center gap-3 py-3.5 active:opacity-70 ${index > 0 ? "border-t border-border-subtle" : ""}`}
                        >
                          <View className="min-w-0 flex-1 gap-1">
                            <View className="flex-row items-center justify-between gap-2">
                              <Text
                                numberOfLines={1}
                                className="min-w-0 flex-1 font-mono text-sm font-t3-bold text-foreground"
                              >
                                {item.definition.meta.value.name}
                              </Text>
                              {status.badge !== null ? <SkillRowBadge kind={status.badge} /> : null}
                            </View>
                            {item.definition.meta.value.description ? (
                              <Text numberOfLines={1} className="text-xs text-foreground-muted">
                                {item.definition.meta.value.description}
                              </Text>
                            ) : null}
                            <View className="flex-row items-center gap-2">
                              <Text
                                numberOfLines={1}
                                className="min-w-0 shrink text-xs text-foreground-muted"
                              >
                                {scopeSummary}
                              </Text>
                              {status.hasCliExport ? (
                                <View className="rounded-full bg-subtle px-2 py-0.5">
                                  <Text className="text-xs font-t3-medium text-foreground-muted">
                                    {gt`CLI`}
                                  </Text>
                                </View>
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
                  </View>
                )}
              </>
            )}
          </>
        )}
      </ScreenScrollView>

      {selectedItem !== null ? (
        <SkillDetailSheet
          key={selectedItem.skillId}
          item={selectedItem}
          connectedEnvironments={effectiveEnvironments}
          environmentLabels={environmentLabels}
          tagRegistry={tagRegistry}
          onClose={() => setSelectedSkill(null)}
        />
      ) : null}
    </SettingsScreen>
  );
}

export function SkillsRouteScreen(props: {
  readonly route?: StaticScreenProps<SkillsRouteParams | undefined>["route"];
}) {
  return <SkillsScreen initialEnvironmentId={props.route?.params?.environmentId ?? null} />;
}
