import { Tabs } from "@base-ui/react/tabs";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, SkillMutation, TagId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import {
  AlertTriangleIcon,
  BookOpenIcon,
  CompassIcon,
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
  const matchingItems = filterWorkbenchSkillItems(
    allItems,
    {
      search,
      allowedEnvironmentIds,
      environmentId: effectiveEnvironmentFilter,
      tagId: tagFilter,
    },
    tagRegistry,
  );
  const attentionItems = matchingItems.filter(
    (item) => classifyWorkbenchSkillStatus(item).needsAttention,
  );
  const attentionCount = attentionItems.length;
  const filteredItems = onlyAttention ? attentionItems : matchingItems;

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

  const hasListFilters =
    search.trim().length > 0 ||
    effectiveEnvironmentFilter !== null ||
    tagFilter !== null ||
    onlyAttention;

  const clearListFilters = () => {
    setSearch("");
    setEnvironmentFilter(null);
    setTagFilter(null);
    setOnlyAttention(false);
  };
  const clearFilters = () => {
    clearListFilters();
    if (hasGlobalEnvironmentFilter) {
      clearGlobalEnvironmentFilter();
    }
  };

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

  const count = filteredItems.length;
  const views = (
    <Tabs.List
      aria-label={gt`Skills views`}
      className="flex items-center gap-1 rounded-lg bg-muted p-1"
    >
      {[
        { value: "installed", label: gt`My Skills`, icon: BookOpenIcon },
        { value: "discover", label: gt`Discover`, icon: CompassIcon },
      ].map(({ value, label, icon: Icon }) => (
        <Tabs.Tab
          key={value}
          value={value}
          className="flex min-h-8 flex-1 cursor-pointer items-center justify-center gap-2 rounded-md px-3 text-sm font-medium whitespace-nowrap text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-active:bg-background data-active:text-foreground data-active:shadow-xs data-active:[&_svg]:text-primary lg:min-h-7"
        >
          <Icon className="size-4" aria-hidden="true" />
          {label}
        </Tabs.Tab>
      ))}
    </Tabs.List>
  );

  return (
    <SidebarInset className="flex h-(--app-viewport-height) min-w-0 flex-col overflow-hidden">
      <Tabs.Root
        value={activeTab}
        onValueChange={(value) => {
          if (value === "installed" || value === "discover") setActiveTab(value);
        }}
        className="flex min-h-0 flex-1 flex-col"
      >
        <WorkspacePageHeader
          electron={isElectron}
          className="justify-between border-b border-border"
        >
          <div className="flex min-w-0 items-center gap-2 lg:gap-5">
            <h1 className="truncate text-base font-semibold tracking-tight text-foreground">
              {gt`Skills`}
            </h1>
            {!isCompactViewport ? views : null}
          </div>

          <div className="flex shrink-0 items-center gap-1 sm:gap-2">
            <Button
              size="sm"
              variant="ghost-muted"
              disabled={bridgeStatus.running}
              onClick={() => void actions.reconcileNow(undefined)}
            >
              <RefreshIcon refreshing={bridgeStatus.running} />
              <span className="max-sm:sr-only">{gt`Sync`}</span>
            </Button>
            <Button size="sm" variant="ghost-muted" onClick={() => setMode("manage")}>
              <SlidersHorizontalIcon />
              <span className="max-sm:sr-only">{gt`Manage`}</span>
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

        {isCompactViewport ? <div className="px-4 pt-3">{views}</div> : null}

        {legacyEnvironmentLabels.length > 0 ? (
          <div className="border-b border-border px-4 py-3">
            <Alert variant="info">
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

        <Tabs.Panel value="discover" className="flex min-h-0 flex-1 flex-col">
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
        </Tabs.Panel>
        <Tabs.Panel
          value="installed"
          className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[clamp(21rem,36%,29rem)_minmax(0,1fr)]"
        >
          <div className="flex min-h-0 min-w-0 flex-col lg:border-e lg:border-border lg:bg-muted/20">
            <div className="flex shrink-0 flex-col gap-2 border-b border-border px-4 pt-4 pb-2">
              <InputGroup>
                <InputGroupAddon>
                  <SearchIcon aria-hidden="true" />
                </InputGroupAddon>
                <InputGroupInput
                  aria-label={gt`Search skills`}
                  placeholder={gt`Search skills`}
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                />
                {search ? (
                  <InputGroupAddon align="inline-end">
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      aria-label={gt`Clear search`}
                      onClick={() => setSearch("")}
                    >
                      <XIcon />
                    </Button>
                  </InputGroupAddon>
                ) : null}
              </InputGroup>
              <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9rem),1fr))] gap-2">
                <Select
                  value={effectiveEnvironmentFilter ?? "__all__"}
                  onValueChange={(value) =>
                    setEnvironmentFilter(
                      !value || value === "__all__" ? null : (value as EnvironmentId),
                    )
                  }
                >
                  <SelectTrigger size="sm" aria-label={gt`Filter by environment`}>
                    <SelectValue data-privacy={effectiveEnvironmentFilter ? "project" : undefined}>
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
                        <span data-privacy="project">{env.label}</span>
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Select
                  value={tagFilter ?? "__all__"}
                  onValueChange={(value) =>
                    setTagFilter(!value || value === "__all__" ? null : (value as TagId))
                  }
                >
                  <SelectTrigger size="sm" aria-label={gt`Filter by tag group`}>
                    <SelectValue>
                      {tagFilter === null
                        ? gt`All tags`
                        : `#${tagRegistry.activeTagsById.get(tagFilter)?.name ?? tagFilter}`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    <SelectItem value="__all__">{gt`All tags`}</SelectItem>
                    {tagRegistry.tags.map((tag) => (
                      <SelectItem key={tag.id} value={tag.id}>
                        #{tag.name}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-1">
                <div className="flex items-center gap-1 text-xs text-muted-foreground tabular-nums">
                  <span role="status">
                    {gt`${plural({ count }, { one: part`${{ count }} skill`, other: part`${{ count }} skills` })}`}
                  </span>
                  {hasListFilters && count > 0 ? (
                    <Button
                      size="xs"
                      variant="link"
                      onClick={clearListFilters}
                    >{gt`Clear filters`}</Button>
                  ) : null}
                </div>
                <Button
                  size="xs"
                  variant={onlyAttention ? "selected-outline" : "ghost-muted"}
                  aria-pressed={onlyAttention}
                  onClick={() => setOnlyAttention((current) => !current)}
                >
                  <AlertTriangleIcon aria-hidden="true" />
                  <span>{gt`Needs attention`}</span>
                  {attentionCount > 0 ? (
                    <Badge variant="warning" size="sm">
                      {attentionCount}
                    </Badge>
                  ) : null}
                </Button>
              </div>
            </div>
            <SkillsList
              items={filteredItems}
              totalCount={allItems.length}
              selectedKey={
                isCompactViewport && !mobileDetailOpen ? null : (effectiveSelectedItem?.key ?? null)
              }
              environmentLabels={environmentLabels}
              tagRegistry={tagRegistry}
              hasActiveFilters={hasListFilters || hasGlobalEnvironmentFilter}
              canInstall={fallbackRegistryEnvironments.length > 0 && canInstallAnywhere}
              onSelect={(key) => {
                setSelectedSkillKey(key);
                if (isCompactViewport) setMobileDetailOpen(true);
              }}
              onClearFilters={clearFilters}
              onOpenInstall={() => setInstallOpen(true)}
            />
          </div>

          {!isCompactViewport ? (
            <div key={effectiveSelectedItem?.key} className="min-h-0 min-w-0 overflow-y-auto">
              {effectiveSelectedItem !== null ? (
                <SkillDetailDrawer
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
                      <SheetTitle>
                        <span className="block pe-6 wrap-anywhere">
                          {effectiveSelectedItem.definition.meta.value.name}
                        </span>
                      </SheetTitle>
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
        </Tabs.Panel>
      </Tabs.Root>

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
