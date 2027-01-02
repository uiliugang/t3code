import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, SkillMutation, TagId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT, useMessages, Var } from "gt-react";
import {
  AlertTriangleIcon,
  ArrowDownUpIcon,
  BookOpenIcon,
  CompassIcon,
  GlobeIcon,
  LayersIcon,
  ListFilterIcon,
  LockIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  TagIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import {
  filterVisibleEnvironments,
  useGlobalEnvironmentFilter,
} from "../../lib/globalEnvironmentFilter";
import { TagGlyph } from "../TagGlyph";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  skillMutatePermissionsAtom,
  useMergedSkillsRegistry,
  useSkillActions,
  useSkillSyncBridgeStatus,
} from "../../state/skills";
import { useMergedTagRegistry } from "../../state/tags";
import { PreviewPanelShell } from "../preview/PreviewPanelShell";
import { InstallDialog } from "../settings/SkillsSettings";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import {
  Menu,
  MenuCheckboxItem,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { SidebarInset } from "../ui/sidebar";
import { toastManager } from "../ui/toast";
import { SkillDetailDrawer } from "./SkillDetailDrawer";
import { SkillsDiscoverView } from "./SkillsDiscoverView";
import { SkillsList } from "./SkillsList";
import {
  buildWorkbenchSkillItems,
  filterWorkbenchSkillGroups,
  groupWorkbenchSkillItems,
  partitionWorkbenchSkillGroups,
  sortWorkbenchSkillGroups,
  type WorkbenchSkillSort,
} from "./skillsWorkbench.logic";
import {
  SkillsWorkbenchOverridesContext,
  useSkillsWorkbenchOverrides,
  type SkillWorkbenchEnvironment,
  type SkillsWorkbenchOverrides,
} from "./skillsWorkbenchOverrides";

export type SkillsWorkbenchTab = "installed" | "discover";

export function SkillsHeaderBar({
  countLabel,
  activeTab,
  onSelectTab,
  canInstall,
  onOpenInstall,
  rightPanelOpen,
}: {
  readonly countLabel?: string | number | null | undefined;
  readonly activeTab: SkillsWorkbenchTab;
  readonly onSelectTab: (tab: SkillsWorkbenchTab) => void;
  readonly canInstall: boolean;
  readonly onOpenInstall: () => void;
  readonly rightPanelOpen: boolean;
}) {
  const gt = useGT();
  return (
    <WorkspacePageHeader
      electron={isElectron}
      reserveNativeControls={!rightPanelOpen}
      className="relative border-b bg-background"
    >
      <WorkspaceBreadcrumb ariaLabel={gt`Skills breadcrumb`} className="shrink-0">
        <WorkspaceBreadcrumbItem current className="gap-1.5 sm:gap-2">
          <h1 className="shrink-0 whitespace-nowrap">{gt`Skills`}</h1>
          {countLabel !== null && countLabel !== undefined && countLabel !== "" ? (
            <span className="hidden shrink-0 text-xs font-medium tabular-nums text-muted-foreground @[30rem]/skills-list:inline">
              {countLabel}
            </span>
          ) : null}
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>

      <div className="min-w-0 flex-1" />

      <div className="flex shrink-0 items-center gap-1 sm:gap-1.5 [-webkit-app-region:no-drag]">
        <div
          role="tablist"
          aria-label={gt`Skills views`}
          className="inline-flex shrink-0 items-center gap-0.5 rounded-xl bg-muted/80 p-1"
        >
          {(
            [
              { id: "installed", label: gt`My Skills`, Icon: BookOpenIcon },
              { id: "discover", label: gt`Discover`, Icon: CompassIcon },
            ] as const
          ).map((item, index, list) => {
            const active = activeTab === item.id;
            const TabIcon = item.Icon;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={active}
                tabIndex={active ? 0 : -1}
                onClick={() => onSelectTab(item.id)}
                onKeyDown={(event) => {
                  const nextIndex =
                    event.key === "ArrowRight"
                      ? (index + 1) % list.length
                      : event.key === "ArrowLeft"
                        ? (index - 1 + list.length) % list.length
                        : event.key === "Home"
                          ? 0
                          : event.key === "End"
                            ? list.length - 1
                            : -1;
                  if (nextIndex < 0) return;
                  event.preventDefault();
                  onSelectTab(list[nextIndex]!.id);
                  (
                    event.currentTarget.parentElement?.children[nextIndex] as
                      | HTMLElement
                      | undefined
                  )?.focus();
                }}
                className={cn(
                  "inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-xs font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  active
                    ? "bg-background text-foreground shadow-2xs"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                <TabIcon
                  aria-hidden="true"
                  className="hidden size-3.5 shrink-0 @[32rem]/skills-list:block"
                />
                <span>{item.label}</span>
              </button>
            );
          })}
        </div>

        <Button
          size="sm"
          variant="outline"
          aria-label={gt`Install`}
          disabled={!canInstall}
          onClick={onOpenInstall}
        >
          <PlusIcon />
          <span className="hidden @[28rem]/skills-list:inline">{gt`Install`}</span>
        </Button>

        <SharedTooltipTrigger
          side="bottom"
          label={gt`Skill settings`}
          render={
            <Button
              size="icon-sm"
              variant="ghost-muted"
              aria-label={gt`Skill settings`}
              render={<Link to="/settings/skills" />}
            >
              <SettingsIcon className="size-4" />
            </Button>
          }
        />
      </div>
    </WorkspacePageHeader>
  );
}

function WorkbenchInstallModal({
  environments,
  writableEnvIds,
  initialEnvironmentId,
  onClose,
}: {
  readonly environments: ReadonlyArray<SkillWorkbenchEnvironment>;
  readonly writableEnvIds: ReadonlySet<EnvironmentId>;
  readonly initialEnvironmentId: EnvironmentId | null;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const actions = overrides?.actions ?? liveActions;
  const [targetEnvId, setTargetEnvId] = useState<EnvironmentId | null>(
    () =>
      initialEnvironmentId ??
      environments.find((env) => writableEnvIds.has(env.environmentId))?.environmentId ??
      environments[0]?.environmentId ??
      null,
  );
  const activeEnv =
    environments.find((env) => env.environmentId === targetEnvId) ?? environments[0] ?? null;

  if (activeEnv === null) {
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`Install skill`}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <p className="text-sm text-muted-foreground">
              {gt`Connect an environment with skill sync enabled before installing a skill.`}
            </p>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              {gt`Close`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    );
  }

  const canInstallOnTarget = activeEnv.connected && writableEnvIds.has(activeEnv.environmentId);

  return (
    <WorkbenchInstallForEnvironment
      key={activeEnv.environmentId}
      environment={activeEnv}
      environments={environments}
      canInstallOnTarget={canInstallOnTarget}
      onSelectEnvironment={setTargetEnvId}
      onClose={onClose}
      mutate={async (input) => {
        if (!canInstallOnTarget) return false;
        const result = await actions.mutate({ environmentId: activeEnv.environmentId, input });
        if (result._tag === "Success") return true;
        const detail = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
        toastManager.add({
          type: "error",
          title: gt`Could not install skill`,
          description: detail ?? undefined,
        });
        return false;
      }}
    />
  );
}

function WorkbenchInstallForEnvironment({
  environment,
  environments,
  canInstallOnTarget,
  onSelectEnvironment,
  mutate,
  onClose,
}: {
  readonly environment: SkillWorkbenchEnvironment;
  readonly environments: ReadonlyArray<SkillWorkbenchEnvironment>;
  readonly canInstallOnTarget: boolean;
  readonly onSelectEnvironment: (environmentId: EnvironmentId) => void;
  readonly mutate: (input: SkillMutation) => Promise<boolean>;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const overrides = useSkillsWorkbenchOverrides();
  const query = useEnvironmentQuery(
    overrides?.legacySnapshots === undefined
      ? serverEnvironment.skills({ environmentId: environment.environmentId, input: {} })
      : null,
  );
  const snapshotData =
    overrides?.legacySnapshots !== undefined
      ? overrides.legacySnapshots.get(environment.environmentId)
      : query.data;
  const meituanEnabled = useEnvironmentSettings(
    environment.environmentId,
    (settings) => settings.meituanIntegrationEnabled,
  );

  const environmentSelector =
    environments.length > 1 || !canInstallOnTarget ? (
      <div className="flex flex-col gap-2">
        {environments.length > 1 ? (
          <div className="flex flex-col gap-2">
            <span className="text-sm font-medium text-foreground">{gt`Target environment`}</span>
            <Select
              value={environment.environmentId}
              onValueChange={(next) => {
                if (next) onSelectEnvironment(next as EnvironmentId);
              }}
            >
              <SelectTrigger aria-label={gt`Target environment`} data-privacy="project">
                <SelectValue>{environment.label}</SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {environments.map((env) => (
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
        {!canInstallOnTarget ? (
          <p role="alert" className="text-xs text-warning-foreground">
            <T>
              Provider management permission is required to install skills on{" "}
              <span data-privacy="project">
                <Var>{environment.label}</Var>
              </span>
              .
            </T>
          </p>
        ) : null}
      </div>
    ) : null;

  if (!snapshotData) {
    return (
      <Dialog open onOpenChange={(open) => !open && onClose()}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>{gt`Install skill`}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              {environmentSelector}
              <p role="status" className="text-sm text-muted-foreground">
                <T>
                  Loading sources for{" "}
                  <span data-privacy="project">
                    <Var>{environment.label}</Var>
                  </span>
                  ...
                </T>
              </p>
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              {gt`Cancel`}
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    );
  }

  const normalizedData = {
    ...snapshotData,
    sources: snapshotData.sources.map((source) =>
      source.kind === "mtskills" && !meituanEnabled ? { ...source, enabled: false } : source,
    ),
  };

  return (
    <InstallDialog
      data={normalizedData}
      mutate={mutate}
      onClose={onClose}
      topContent={environmentSelector}
      submitDisabled={!canInstallOnTarget}
    />
  );
}

export function SkillsPage(props?: { readonly overrides?: SkillsWorkbenchOverrides }) {
  const overrides = props?.overrides ?? null;
  if (overrides !== null) {
    return (
      <SkillsWorkbenchOverridesContext value={overrides}>
        <SkillsPageContent />
      </SkillsWorkbenchOverridesContext>
    );
  }
  return <SkillsPageContent />;
}

function SkillsPageContent() {
  const gt = useGT();
  const overrides = useSkillsWorkbenchOverrides();
  const isCompactViewport = useMediaQuery("max-lg");
  const { environments } = useEnvironments();
  const liveRegistry = useMergedSkillsRegistry();
  const liveBridgeStatus = useSkillSyncBridgeStatus();
  const liveTagRegistry = useMergedTagRegistry();
  const liveActions = useSkillActions();

  const registry = overrides?.registry ?? liveRegistry;
  const bridgeStatus = overrides?.bridgeStatus ?? liveBridgeStatus;
  const tagRegistry = overrides?.tagRegistry ?? liveTagRegistry;
  const actions = overrides?.actions ?? liveActions;

  const [activeTab, setActiveTab] = useState<SkillsWorkbenchTab>("installed");
  const [search, setSearch] = useState("");
  const [sort, setSort] = useState<WorkbenchSkillSort>("name");
  const [environmentFilter, setEnvironmentFilter] = useState<EnvironmentId | null>(null);
  const [tagFilter, setTagFilter] = useState<TagId | null>(null);
  const [scopeKindFilter, setScopeKindFilter] = useState<"all" | "synced" | "local">("all");
  const [onlyAttention, setOnlyAttention] = useState(false);
  const [selectedSkillKey, setSelectedSkillKey] = useState<string | null>(null);
  const [desktopPanelOpen, setDesktopPanelOpen] = useState(true);
  const [desktopPanelMaximized, setDesktopPanelMaximized] = useState(false);
  const [mobileDetailOpen, setMobileDetailOpen] = useState(false);
  const [installOpen, setInstallOpen] = useState(false);

  const environmentLabels =
    overrides?.environmentLabels ??
    new Map<EnvironmentId, string>(
      environments.map((env) => [env.environmentId, env.label] as const),
    );
  const allConnectedSkillSyncEnvironments: ReadonlyArray<SkillWorkbenchEnvironment> =
    overrides?.environments ??
    environments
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
  const allFallbackRegistryEnvironments: ReadonlyArray<SkillWorkbenchEnvironment> =
    allConnectedSkillSyncEnvironments.length > 0
      ? allConnectedSkillSyncEnvironments
      : registry.connectedEnvironmentIds.map((environmentId) => ({
          environmentId,
          label: environmentLabels.get(environmentId) ?? environmentId,
          connected: true,
        }));
  const knownSkillEnvironmentIds = [
    ...new Set([
      ...environments.map((env) => env.environmentId),
      ...allFallbackRegistryEnvironments.map((env) => env.environmentId),
      ...registry.connectedEnvironmentIds,
    ]),
  ];
  const {
    excludedEnvironmentIds: globalExcludedEnvironmentIds,
    hasActiveFilter: hasGlobalEnvironmentFilter,
    clearEnvironmentFilter: clearGlobalEnvironmentFilter,
  } = useGlobalEnvironmentFilter(knownSkillEnvironmentIds);
  const fallbackRegistryEnvironments = filterVisibleEnvironments(
    allFallbackRegistryEnvironments,
    globalExcludedEnvironmentIds,
  );
  const allowedEnvironmentIds = hasGlobalEnvironmentFilter
    ? new Set(fallbackRegistryEnvironments.map((env) => env.environmentId))
    : null;
  const effectiveEnvironmentFilter =
    environmentFilter !== null &&
    (allowedEnvironmentIds === null || allowedEnvironmentIds.has(environmentFilter))
      ? environmentFilter
      : null;

  const legacyEnvironmentLabels = Array.from(registry.legacyEnvironmentIds)
    .filter((environmentId) => !globalExcludedEnvironmentIds.has(environmentId))
    .map((environmentId) => environmentLabels.get(environmentId) ?? environmentId);

  const fallbackEnvIds = fallbackRegistryEnvironments.map((env) => env.environmentId);
  const allItems = buildWorkbenchSkillItems(registry);
  const allGroups = groupWorkbenchSkillItems(allItems, {
    connectedEnvironmentIds: fallbackEnvIds,
    tagRegistry,
  });
  const globallyScopedGroups =
    allowedEnvironmentIds !== null
      ? filterWorkbenchSkillGroups(
          allGroups,
          {
            search: "",
            environmentId: null,
            allowedEnvironmentIds,
            tagId: null,
            onlyAttention: false,
          },
          { environmentLabels, tagRegistry },
        )
      : allGroups;
  const attentionCount = globallyScopedGroups.filter((group) => group.status.needsAttention).length;
  const filteredGroups = sortWorkbenchSkillGroups(
    filterWorkbenchSkillGroups(
      globallyScopedGroups,
      {
        search,
        environmentId: effectiveEnvironmentFilter,
        tagId: tagFilter,
        onlyAttention,
        scopeKind: scopeKindFilter,
      },
      { environmentLabels, tagRegistry },
    ),
    sort,
  );
  const {
    attention: visibleAttention,
    synced: visibleSynced,
    local: visibleLocal,
  } = partitionWorkbenchSkillGroups(filteredGroups);
  const orderedFilteredGroups = [...visibleAttention, ...visibleSynced, ...visibleLocal];

  const effectiveSelectedGroup =
    (selectedSkillKey !== null
      ? orderedFilteredGroups.find(
          (group) => group.key === selectedSkillKey || group.variantKeys.has(selectedSkillKey),
        )
      : undefined) ??
    orderedFilteredGroups[0] ??
    null;

  const useLiveMutatePermissions =
    overrides?.permissions?.canManage === undefined &&
    overrides?.permissions?.canManageByEnvironment === undefined;
  const liveMutatePermissions = useAtomValue(
    skillMutatePermissionsAtom(useLiveMutatePermissions ? environmentIdsKey(fallbackEnvIds) : ""),
  );
  const writableInstallEnvIds = new Set<EnvironmentId>();
  for (let index = 0; index < fallbackRegistryEnvironments.length; index += 1) {
    const env = fallbackRegistryEnvironments[index]!;
    if (!env.connected) continue;
    const allowed =
      overrides?.permissions?.canManageByEnvironment?.get(env.environmentId) ??
      overrides?.permissions?.canManage ??
      liveMutatePermissions[index] === true;
    if (allowed) writableInstallEnvIds.add(env.environmentId);
  }
  const canInstallAnywhere =
    fallbackRegistryEnvironments.length > 0 && writableInstallEnvIds.size > 0;

  const activeMenuFilterCount = [
    onlyAttention,
    tagFilter !== null,
    scopeKindFilter !== "all",
  ].filter(Boolean).length;
  const hasActiveFilters =
    search.trim().length > 0 ||
    effectiveEnvironmentFilter !== null ||
    hasGlobalEnvironmentFilter ||
    activeMenuFilterCount > 0;

  const clearFilters = () => {
    setSearch("");
    setEnvironmentFilter(null);
    setTagFilter(null);
    setScopeKindFilter("all");
    setOnlyAttention(false);
    if (hasGlobalEnvironmentFilter) {
      clearGlobalEnvironmentFilter();
    }
  };

  const showDesktopDetailPanel =
    !isCompactViewport && desktopPanelOpen && effectiveSelectedGroup !== null;
  const listMaximizedAway = showDesktopDetailPanel && desktopPanelMaximized;

  const selectedTagName =
    tagFilter !== null ? `#${tagRegistry.activeTagsById.get(tagFilter)?.name ?? tagFilter}` : null;
  const selectedScopeLabel =
    scopeKindFilter === "synced"
      ? gt`Synced`
      : scopeKindFilter === "local"
        ? gt`Local only`
        : gt`All`;

  return (
    <SidebarInset className="h-(--app-viewport-height) min-h-0 overflow-hidden overscroll-y-none">
      {activeTab === "discover" ? (
        <SkillsDiscoverView
          registry={registry}
          tagRegistry={tagRegistry}
          environments={fallbackRegistryEnvironments}
          environmentLabels={environmentLabels}
          isCompactViewport={isCompactViewport}
          canInstall={canInstallAnywhere}
          onSelectTab={setActiveTab}
          onOpenInstall={() => setInstallOpen(true)}
          onInstalledSkill={(skillKey) => {
            clearFilters();
            setSelectedSkillKey(skillKey);
            if (isCompactViewport) {
              setMobileDetailOpen(true);
            } else {
              setDesktopPanelOpen(true);
              setDesktopPanelMaximized(false);
            }
            setActiveTab("installed");
          }}
        />
      ) : (
        <div className="relative flex min-h-0 flex-1">
          <div
            inert={listMaximizedAway}
            className={cn(
              "@container/skills-list flex min-h-0 min-w-0 flex-col overflow-x-hidden bg-background",
              listMaximizedAway ? "w-0 flex-none" : "flex-1",
            )}
          >
            <SkillsHeaderBar
              countLabel={globallyScopedGroups.length > 0 ? globallyScopedGroups.length : null}
              activeTab={activeTab}
              onSelectTab={(tab) => {
                setDesktopPanelMaximized(false);
                setActiveTab(tab);
              }}
              canInstall={canInstallAnywhere}
              onOpenInstall={() => setInstallOpen(true)}
              rightPanelOpen={showDesktopDetailPanel}
            />

            <div className="topbar-scroll-fade scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
              <WorkspacePageContainer width="expanded" className="min-h-full gap-4">
                {legacyEnvironmentLabels.length > 0 ? (
                  <Alert variant="info">
                    <AlertTriangleIcon aria-hidden="true" />
                    <AlertDescription>
                      <T>
                        Upgrade server on{" "}
                        <span data-privacy="project">
                          <Var>{legacyEnvironmentLabels.join(", ")}</Var>
                        </span>{" "}
                        to enable cross-environment skill sync.
                      </T>
                    </AlertDescription>
                    <AlertAction>
                      <Button size="xs" variant="outline" render={<Link to="/settings/skills" />}>
                        {gt`Open legacy settings`}
                      </Button>
                    </AlertAction>
                  </Alert>
                ) : null}

                <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center">
                  <div className="min-w-40 flex-1">
                    <InputGroup className="min-w-0 flex-1 **:[input]:h-9 sm:**:[input]:h-8">
                      <InputGroupAddon>
                        <SearchIcon aria-hidden="true" />
                      </InputGroupAddon>
                      <InputGroupInput
                        type="text"
                        role="textbox"
                        aria-label={gt`Search skills`}
                        placeholder={gt`Search skills, or enter #tag`}
                        value={search}
                        onChange={(event) => setSearch(event.target.value)}
                      />
                      {search.length > 0 ? (
                        <InputGroupAddon align="inline-end">
                          <Button
                            size="icon-xs"
                            variant="ghost"
                            aria-label={gt`Clear search`}
                            onClick={() => setSearch("")}
                          >
                            <XIcon />
                          </Button>
                        </InputGroupAddon>
                      ) : null}
                    </InputGroup>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <Menu>
                      <MenuTrigger
                        render={<Button variant="outline" aria-label={gt`Sort skills`} />}
                      >
                        <ArrowDownUpIcon className="size-4" />
                        <span>{gt({ context: "verb, sort a list" })`Sort`}</span>
                      </MenuTrigger>
                      <MenuPopup align="end" side="bottom">
                        <MenuRadioGroup
                          value={sort}
                          onValueChange={(next) => {
                            if (next === "name" || next === "updated") setSort(next);
                          }}
                        >
                          <MenuGroupLabel>{gt`Sort by`}</MenuGroupLabel>
                          <MenuRadioItem value="name">{gt`Name`}</MenuRadioItem>
                          <MenuRadioItem value="updated">{gt`Recently updated`}</MenuRadioItem>
                        </MenuRadioGroup>
                      </MenuPopup>
                    </Menu>

                    <Menu>
                      <MenuTrigger
                        render={<Button variant="outline" aria-label={gt`Filter skills`} />}
                      >
                        <ListFilterIcon className="size-4" />
                        <span>{gt`Filters`}</span>
                        {activeMenuFilterCount > 0 ? (
                          <span className="rounded-full bg-muted px-1.5 text-xs tabular-nums text-muted-foreground">
                            {activeMenuFilterCount}
                          </span>
                        ) : null}
                      </MenuTrigger>
                      <MenuPopup align="end" side="bottom">
                        <MenuCheckboxItem
                          checked={onlyAttention}
                          onCheckedChange={(checked) => setOnlyAttention(checked === true)}
                        >
                          <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
                            <span>{gt`Needs attention`}</span>
                            {attentionCount > 0 ? (
                              <Badge variant="warning" size="sm">
                                {attentionCount}
                              </Badge>
                            ) : null}
                          </span>
                        </MenuCheckboxItem>
                        <MenuSeparator />
                        <MenuSub>
                          <MenuSubTrigger>
                            <LayersIcon aria-hidden="true" className="size-3.5" />
                            <span className="flex-1">{gt`Scope`}</span>
                            <span className="max-w-28 truncate text-xs text-muted-foreground">
                              {selectedScopeLabel}
                            </span>
                          </MenuSubTrigger>
                          <MenuSubPopup>
                            <MenuRadioGroup
                              value={scopeKindFilter}
                              onValueChange={(next) => {
                                if (next === "all" || next === "synced" || next === "local") {
                                  setScopeKindFilter(next);
                                }
                              }}
                            >
                              <MenuRadioItem value="all">{gt`All`}</MenuRadioItem>
                              <MenuRadioItem value="synced">
                                <span className="inline-flex items-center gap-2">
                                  <LayersIcon aria-hidden="true" className="size-3.5" />
                                  <span>{gt`Synced across environments`}</span>
                                </span>
                              </MenuRadioItem>
                              <MenuRadioItem value="local">
                                <span className="inline-flex items-center gap-2">
                                  <LockIcon aria-hidden="true" className="size-3.5" />
                                  <span>{gt`Local only`}</span>
                                </span>
                              </MenuRadioItem>
                            </MenuRadioGroup>
                          </MenuSubPopup>
                        </MenuSub>

                        <MenuSub>
                          <MenuSubTrigger>
                            <TagIcon aria-hidden="true" className="size-3.5" />
                            <span className="flex-1">{gt`Tag group`}</span>
                            <span className="max-w-28 truncate text-xs text-muted-foreground">
                              {selectedTagName ?? gt`All tags`}
                            </span>
                          </MenuSubTrigger>
                          <MenuSubPopup>
                            <MenuRadioGroup
                              value={tagFilter ?? "__all__"}
                              onValueChange={(next) =>
                                setTagFilter(!next || next === "__all__" ? null : (next as TagId))
                              }
                            >
                              <MenuRadioItem value="__all__">{gt`All tags`}</MenuRadioItem>
                              {tagRegistry.tags.map((tag) => (
                                <MenuRadioItem key={tag.id} value={tag.id}>
                                  <span className="flex min-w-0 items-center gap-2">
                                    <TagGlyph
                                      icon={tag.icon}
                                      color={tag.color}
                                      neutralClassName="text-muted-foreground"
                                      className="size-3"
                                    />
                                    <span className="truncate">{tag.name}</span>
                                  </span>
                                </MenuRadioItem>
                              ))}
                            </MenuRadioGroup>
                          </MenuSubPopup>
                        </MenuSub>

                        {hasActiveFilters ? (
                          <>
                            <MenuSeparator />
                            <MenuItem onClick={clearFilters}>{gt`Clear filters`}</MenuItem>
                          </>
                        ) : null}
                      </MenuPopup>
                    </Menu>

                    <Menu>
                      <MenuTrigger
                        render={
                          <Button
                            variant="outline"
                            aria-label={gt`Filter by environment`}
                            data-privacy={
                              effectiveEnvironmentFilter !== null ? "project" : undefined
                            }
                          />
                        }
                      >
                        <GlobeIcon className="size-4" />
                        <span className="max-w-28 truncate">
                          {effectiveEnvironmentFilter === null
                            ? gt`All`
                            : (environmentLabels.get(effectiveEnvironmentFilter) ??
                              effectiveEnvironmentFilter)}
                        </span>
                      </MenuTrigger>
                      <MenuPopup align="end" side="bottom">
                        <MenuRadioGroup
                          value={effectiveEnvironmentFilter ?? "__all__"}
                          onValueChange={(next) =>
                            setEnvironmentFilter(
                              !next || next === "__all__" ? null : (next as EnvironmentId),
                            )
                          }
                        >
                          <MenuGroupLabel>{gt`Environment`}</MenuGroupLabel>
                          <MenuRadioItem value="__all__">{gt`All environments`}</MenuRadioItem>
                          {fallbackRegistryEnvironments.map((env) => (
                            <MenuRadioItem
                              key={env.environmentId}
                              value={env.environmentId}
                              data-privacy="project"
                            >
                              {env.label}
                            </MenuRadioItem>
                          ))}
                        </MenuRadioGroup>
                      </MenuPopup>
                    </Menu>

                    <SharedTooltipTrigger
                      side="bottom"
                      label={gt`Sync skills`}
                      render={
                        <Button
                          size="icon"
                          variant="outline"
                          aria-label={gt`Sync`}
                          disabled={bridgeStatus.running}
                          onClick={() => void actions.reconcileNow(undefined)}
                        >
                          <RefreshIcon size="md" refreshing={bridgeStatus.running} />
                        </Button>
                      }
                    />
                  </div>
                </div>

                <SkillsList
                  groups={filteredGroups}
                  totalCount={allGroups.length}
                  selectedKey={
                    showDesktopDetailPanel || (isCompactViewport && mobileDetailOpen)
                      ? (effectiveSelectedGroup?.key ?? null)
                      : null
                  }
                  environmentLabels={environmentLabels}
                  tagRegistry={tagRegistry}
                  hasActiveFilters={hasActiveFilters}
                  canInstall={canInstallAnywhere}
                  onSelect={(groupKey) => {
                    setSelectedSkillKey(groupKey);
                    if (isCompactViewport) {
                      setMobileDetailOpen(true);
                    } else {
                      setDesktopPanelOpen(true);
                    }
                  }}
                  onClearFilters={clearFilters}
                  onOpenInstall={() => setInstallOpen(true)}
                />
              </WorkspacePageContainer>
            </div>
          </div>

          {showDesktopDetailPanel ? (
            <PreviewPanelShell
              mode="inline"
              open={desktopPanelOpen}
              maximized={desktopPanelMaximized}
              widthStorageKey="t3code:skills-panel-width"
              defaultWidth={typeof window === "undefined" ? 640 : Math.floor(window.innerWidth / 2)}
              workspaceLabel={gt`Skill details`}
            >
              <SkillDetailDrawer
                key={effectiveSelectedGroup.key}
                group={effectiveSelectedGroup}
                connectedEnvironments={fallbackRegistryEnvironments}
                environmentLabels={environmentLabels}
                tagRegistry={tagRegistry}
                maximized={desktopPanelMaximized}
                onToggleMaximize={() => setDesktopPanelMaximized((current) => !current)}
                onClose={() => {
                  setDesktopPanelOpen(false);
                  setDesktopPanelMaximized(false);
                }}
              />
            </PreviewPanelShell>
          ) : null}

          {isCompactViewport ? (
            <Sheet
              open={mobileDetailOpen && effectiveSelectedGroup !== null}
              onOpenChange={(open) => setMobileDetailOpen(open)}
            >
              <SheetPopup side="right">
                {effectiveSelectedGroup !== null ? (
                  <>
                    <SheetHeader>
                      <SheetTitle>{effectiveSelectedGroup.name}</SheetTitle>
                    </SheetHeader>
                    <div className="min-h-0 flex-1 overflow-hidden">
                      <SkillDetailDrawer
                        key={effectiveSelectedGroup.key}
                        group={effectiveSelectedGroup}
                        connectedEnvironments={fallbackRegistryEnvironments}
                        environmentLabels={environmentLabels}
                        tagRegistry={tagRegistry}
                        hideTitle
                      />
                    </div>
                  </>
                ) : null}
              </SheetPopup>
            </Sheet>
          ) : null}
        </div>
      )}

      {installOpen ? (
        <WorkbenchInstallModal
          environments={fallbackRegistryEnvironments}
          writableEnvIds={writableInstallEnvIds}
          initialEnvironmentId={effectiveEnvironmentFilter}
          onClose={() => setInstallOpen(false)}
        />
      ) : null}
    </SidebarInset>
  );
}
