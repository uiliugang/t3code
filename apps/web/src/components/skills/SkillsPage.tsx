import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, SkillMutation, TagId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  PlusIcon,
  SearchIcon,
  SlidersHorizontalIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";

import { isElectron } from "../../env";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import {
  filterVisibleEnvironments,
  useGlobalEnvironmentFilter,
} from "../../lib/globalEnvironmentFilter";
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
import { TagGlyph } from "../TagGlyph";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { InstallDialog } from "../settings/SkillsSettings";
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
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Sheet, SheetHeader, SheetPopup, SheetTitle } from "../ui/sheet";
import { SidebarInset } from "../ui/sidebar";
import { SkillDetailDrawer } from "./SkillDetailDrawer";
import { SKILL_SEGMENT_TRACK_CLASS, skillSegmentClass } from "./SkillWorkbenchControls";
import { SkillsDiscoverView } from "./SkillsDiscoverView";
import { SkillsList } from "./SkillsList";
import { SkillsManageView } from "./SkillsManageView";
import {
  buildWorkbenchSkillItems,
  classifyWorkbenchSkillStatus,
  filterWorkbenchSkillItems,
} from "./skillsWorkbench.logic";
import {
  SkillsWorkbenchOverridesContext,
  useSkillsWorkbenchOverrides,
  type SkillWorkbenchEnvironment,
  type SkillsWorkbenchOverrides,
} from "./skillsWorkbenchOverrides";

type WorkbenchTab = "installed" | "discover";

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
        return result._tag === "Success";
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
              <SelectTrigger aria-label={gt`Target environment`}>
                <SelectValue>{environment.label}</SelectValue>
              </SelectTrigger>
              <SelectPopup alignItemWithTrigger={false}>
                {environments.map((env) => (
                  <SelectItem key={env.environmentId} value={env.environmentId}>
                    {env.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
        ) : null}
        {!canInstallOnTarget ? (
          <p role="alert" className="text-xs text-warning-foreground">
            {gt`Provider management permission is required to install skills on ${{ environment: environment.label }}.`}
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
                {gt`Loading sources for ${{ environment: environment.label }}...`}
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

function SkillsViewSwitcher({
  activeTab,
  onSelectTab,
}: {
  readonly activeTab: WorkbenchTab;
  readonly onSelectTab: (tab: WorkbenchTab) => void;
}) {
  const gt = useGT();
  return (
    <div role="tablist" aria-label={gt`Skills views`} className={SKILL_SEGMENT_TRACK_CLASS}>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "installed"}
        onClick={() => onSelectTab("installed")}
        className={skillSegmentClass(activeTab === "installed")}
      >
        {gt`My Skills`}
      </button>
      <button
        type="button"
        role="tab"
        aria-selected={activeTab === "discover"}
        onClick={() => onSelectTab("discover")}
        className={skillSegmentClass(activeTab === "discover")}
      >
        {gt`Discover`}
      </button>
    </div>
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
  const isNarrowViewport = useMediaQuery("max-sm");
  const { environments } = useEnvironments();
  const liveRegistry = useMergedSkillsRegistry();
  const liveBridgeStatus = useSkillSyncBridgeStatus();
  const liveTagRegistry = useMergedTagRegistry();
  const liveActions = useSkillActions();

  const registry = overrides?.registry ?? liveRegistry;
  const bridgeStatus = overrides?.bridgeStatus ?? liveBridgeStatus;
  const tagRegistry = overrides?.tagRegistry ?? liveTagRegistry;
  const actions = overrides?.actions ?? liveActions;

  const [mode, setMode] = useState<"workbench" | "manage">("workbench");
  const [activeTab, setActiveTab] = useState<WorkbenchTab>("installed");
  const [search, setSearch] = useState("");
  const [environmentFilter, setEnvironmentFilter] = useState<EnvironmentId | null>(null);
  const [tagFilter, setTagFilter] = useState<TagId | null>(null);
  const [onlyAttention, setOnlyAttention] = useState(false);
  const [selectedSkillKey, setSelectedSkillKey] = useState<string | null>(null);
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

  const allItems = buildWorkbenchSkillItems(registry);
  const globallyScopedItems =
    allowedEnvironmentIds !== null
      ? filterWorkbenchSkillItems(
          allItems,
          {
            search: "",
            environmentId: null,
            allowedEnvironmentIds,
            tagId: null,
            onlyAttention: false,
          },
          tagRegistry,
        )
      : allItems;
  const attentionCount = globallyScopedItems.filter(
    (item) => classifyWorkbenchSkillStatus(item).needsAttention,
  ).length;
  const filteredItems = filterWorkbenchSkillItems(
    globallyScopedItems,
    {
      search,
      environmentId: effectiveEnvironmentFilter,
      tagId: tagFilter,
      onlyAttention,
    },
    tagRegistry,
  );

  const effectiveSelectedItem =
    filteredItems.find((item) => item.key === selectedSkillKey) ?? filteredItems[0] ?? null;

  const fallbackEnvIds = fallbackRegistryEnvironments.map((env) => env.environmentId);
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
    if (allowed) {
      writableInstallEnvIds.add(env.environmentId);
    }
  }
  const canInstallAnywhere = writableInstallEnvIds.size > 0;

  const hasActiveFilters =
    search.trim().length > 0 ||
    effectiveEnvironmentFilter !== null ||
    hasGlobalEnvironmentFilter ||
    tagFilter !== null ||
    onlyAttention;

  const clearFilters = () => {
    setSearch("");
    setEnvironmentFilter(null);
    setTagFilter(null);
    setOnlyAttention(false);
    if (hasGlobalEnvironmentFilter) {
      clearGlobalEnvironmentFilter();
    }
  };

  const selectedTagEntity = tagFilter !== null ? tagRegistry.activeTagsById.get(tagFilter) : null;

  if (mode === "manage") {
    return (
      <SidebarInset className="flex h-(--app-viewport-height) min-w-0 flex-col overflow-hidden">
        <SkillsManageView
          environments={fallbackRegistryEnvironments}
          initialEnvironmentId={effectiveEnvironmentFilter}
          environmentLabels={environmentLabels}
          legacyEnvironmentLabels={legacyEnvironmentLabels}
          onBack={() => setMode("workbench")}
        />
      </SidebarInset>
    );
  }

  return (
    <SidebarInset className="flex h-(--app-viewport-height) min-w-0 flex-col overflow-hidden">
      <WorkspacePageHeader
        electron={isElectron}
        className="justify-between border-b border-border/70 bg-background"
      >
        <div className="flex min-w-0 items-center gap-3 sm:gap-5">
          <h1 className="truncate text-lg leading-tight font-semibold tracking-tight text-foreground">
            {gt`Skills`}
          </h1>
          {!isNarrowViewport ? (
            <SkillsViewSwitcher activeTab={activeTab} onSelectTab={setActiveTab} />
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          <Button
            size={isNarrowViewport ? "icon-sm" : "sm"}
            variant="ghost"
            aria-label={gt`Sync`}
            disabled={bridgeStatus.running}
            onClick={() => void actions.reconcileNow(undefined)}
          >
            <RefreshIcon refreshing={bridgeStatus.running} />
            {!isNarrowViewport ? <span>{gt`Sync`}</span> : null}
          </Button>
          <Button
            size={isNarrowViewport ? "icon-sm" : "sm"}
            variant="ghost"
            aria-label={gt`Manage`}
            onClick={() => setMode("manage")}
          >
            <SlidersHorizontalIcon />
            {!isNarrowViewport ? <span>{gt`Manage`}</span> : null}
          </Button>
          <Button
            size="sm"
            variant="default"
            disabled={fallbackRegistryEnvironments.length === 0 || !canInstallAnywhere}
            onClick={() => setInstallOpen(true)}
          >
            <PlusIcon />
            <span>{gt`Install`}</span>
          </Button>
        </div>
      </WorkspacePageHeader>

      {isNarrowViewport ? (
        <div className="flex shrink-0 items-center border-b border-border/70 bg-background px-4 py-2">
          <SkillsViewSwitcher activeTab={activeTab} onSelectTab={setActiveTab} />
        </div>
      ) : null}

      {legacyEnvironmentLabels.length > 0 ? (
        <div className="shrink-0 border-b border-border/70 bg-background px-4 py-2.5 sm:px-5">
          <Alert variant="info" size="compact">
            <AlertTriangleIcon aria-hidden="true" />
            <AlertDescription>
              {gt`Upgrade server on ${{ environments: legacyEnvironmentLabels.join(", ") }} to enable cross-environment skill sync.`}
            </AlertDescription>
            <AlertAction>
              <Button size="xs" variant="outline" render={<Link to="/settings/skills" />}>
                {gt`Open legacy settings`}
              </Button>
            </AlertAction>
          </Alert>
        </div>
      ) : null}

      {activeTab === "discover" ? (
        <SkillsDiscoverView
          registry={registry}
          tagRegistry={tagRegistry}
          environments={fallbackRegistryEnvironments}
          environmentLabels={environmentLabels}
          isCompactViewport={isCompactViewport}
          onInstalledSkill={(skillKey) => {
            clearFilters();
            setSelectedSkillKey(skillKey);
            setActiveTab("installed");
          }}
        />
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[360px_minmax(0,1fr)] xl:grid-cols-[392px_minmax(0,1fr)]">
          <div className="flex min-h-0 flex-col bg-sidebar/30 dark:bg-sidebar/20 lg:border-e lg:border-border/70">
            <div className="flex shrink-0 flex-col gap-2.5 border-b border-border/60 px-4 pt-4 pb-3">
              <InputGroup>
                <InputGroupAddon>
                  <SearchIcon aria-hidden="true" />
                </InputGroupAddon>
                <InputGroupInput
                  size="sm"
                  aria-label={gt`Search skills`}
                  placeholder={gt`Search skills`}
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

              <div className="grid grid-cols-2 gap-2">
                <div className="min-w-0">
                  <Select
                    value={effectiveEnvironmentFilter ?? "__all__"}
                    onValueChange={(value) =>
                      setEnvironmentFilter(
                        !value || value === "__all__" ? null : (value as EnvironmentId),
                      )
                    }
                  >
                    <SelectTrigger size="compact" aria-label={gt`Filter by environment`}>
                      <SelectValue>
                        {effectiveEnvironmentFilter === null
                          ? gt`All environments`
                          : (environmentLabels.get(effectiveEnvironmentFilter) ??
                            effectiveEnvironmentFilter)}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      <SelectItem value="__all__">{gt`All environments`}</SelectItem>
                      {fallbackRegistryEnvironments.map((env) => (
                        <SelectItem key={env.environmentId} value={env.environmentId}>
                          {env.label}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>

                <div className="min-w-0">
                  <Select
                    value={tagFilter ?? "__all__"}
                    onValueChange={(value) =>
                      setTagFilter(!value || value === "__all__" ? null : (value as TagId))
                    }
                  >
                    <SelectTrigger size="compact" aria-label={gt`Filter by tag group`}>
                      <SelectValue>
                        {tagFilter === null
                          ? gt`All tags`
                          : `#${selectedTagEntity?.name ?? tagFilter}`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup alignItemWithTrigger={false}>
                      <SelectItem value="__all__">{gt`All tags`}</SelectItem>
                      {tagRegistry.tags.map((tag) => (
                        <SelectItem key={tag.id} value={tag.id}>
                          <span className="inline-flex items-center gap-1.5">
                            <TagGlyph icon={tag.icon} className="size-3.5 opacity-75" />
                            <span>{tag.name}</span>
                          </span>
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              </div>

              <div className="flex items-center justify-between gap-2 pt-0.5">
                <div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                  <span className="tabular-nums">
                    {gt`${plural({ count: filteredItems.length }, { one: part`${{ count: filteredItems.length }} skill`, other: part`${{ count: filteredItems.length }} skills` })}`}
                  </span>
                  {hasActiveFilters && filteredItems.length > 0 ? (
                    <button
                      type="button"
                      onClick={clearFilters}
                      className="cursor-pointer text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
                    >
                      {gt`Clear filters`}
                    </button>
                  ) : null}
                </div>

                <Button
                  size="xs"
                  variant={onlyAttention ? "warning-outline" : "ghost-muted"}
                  aria-pressed={onlyAttention}
                  onClick={() => setOnlyAttention((current) => !current)}
                >
                  <span>{gt`Needs attention`}</span>
                  {attentionCount > 0 ? (
                    <Badge variant="warning" size="sm">
                      {attentionCount}
                    </Badge>
                  ) : null}
                </Button>
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto">
              <SkillsList
                items={filteredItems}
                totalCount={allItems.length}
                selectedKey={effectiveSelectedItem?.key ?? null}
                environmentLabels={environmentLabels}
                tagRegistry={tagRegistry}
                hasActiveFilters={hasActiveFilters}
                canInstall={fallbackRegistryEnvironments.length > 0 && canInstallAnywhere}
                onSelect={(key) => {
                  setSelectedSkillKey(key);
                  if (isCompactViewport) setMobileDetailOpen(true);
                }}
                onClearFilters={clearFilters}
                onOpenInstall={() => setInstallOpen(true)}
              />
            </div>
          </div>

          {!isCompactViewport ? (
            <div className="min-h-0 overflow-y-auto scrollbar-gutter-both bg-background">
              {effectiveSelectedItem !== null ? (
                <SkillDetailDrawer
                  key={effectiveSelectedItem.key}
                  item={effectiveSelectedItem}
                  connectedEnvironments={fallbackRegistryEnvironments}
                  environmentLabels={environmentLabels}
                  tagRegistry={tagRegistry}
                />
              ) : (
                <div className="flex h-full items-center justify-center p-8 text-sm text-muted-foreground">
                  {gt`Select a skill to inspect its scope, sync status, and files.`}
                </div>
              )}
            </div>
          ) : (
            <Sheet
              open={mobileDetailOpen && effectiveSelectedItem !== null}
              onOpenChange={(open) => setMobileDetailOpen(open)}
            >
              <SheetPopup side="right">
                {effectiveSelectedItem !== null ? (
                  <>
                    <SheetHeader>
                      <SheetTitle>{effectiveSelectedItem.definition.meta.value.name}</SheetTitle>
                    </SheetHeader>
                    <div className="min-h-0 flex-1 overflow-y-auto">
                      <SkillDetailDrawer
                        key={effectiveSelectedItem.key}
                        item={effectiveSelectedItem}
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
          )}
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
