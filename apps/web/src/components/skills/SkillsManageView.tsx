import { useAtomValue } from "@effect/atom-react";
import type {
  DiscoveredSkill,
  EnvironmentId,
  SkillInspect,
  SkillInspection,
  SkillMutation,
} from "@t3tools/contracts";
import { skillTargetGroups } from "@t3tools/shared/skillsUi";
import { Link } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { useGT } from "gt-react";
import { AlertTriangleIcon, ArrowLeftIcon, BanIcon, RefreshCwIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "../../confirmDialog";
import { isElectron } from "../../env";
import { useClientSettings, useEnvironmentSettings } from "../../hooks/useSettings";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { cn } from "../../lib/utils";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { skillAtoms, useSkillActions, useSkillSyncBridgeStatus } from "../../state/skills";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import {
  AddSource,
  AdoptDialog,
  DiscoveredSkillRow,
  InstallDialog,
  OperationHistory,
  SourceEditor,
  TargetEditor,
  type AdoptionPreview,
  type InstallDraft,
} from "../settings/SkillsSettings";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { RefreshIcon } from "../ui/refresh-icon";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  useSkillsWorkbenchOverrides,
  type SkillWorkbenchEnvironment,
} from "./skillsWorkbenchOverrides";

type ManageSection = "sources" | "targets" | "discovered" | "logs";

const ALLOW_PERMISSION_ATOM = Atom.make(true);
const NO_PERMISSION_ATOM = Atom.make(false);

export function SkillsManageView({
  environments,
  initialEnvironmentId,
  environmentLabels,
  legacyEnvironmentLabels = [],
  onBack,
}: {
  readonly environments: ReadonlyArray<SkillWorkbenchEnvironment>;
  readonly initialEnvironmentId: EnvironmentId | null;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly legacyEnvironmentLabels?: ReadonlyArray<string>;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const t = useUiTranslation();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const liveBridgeStatus = useSkillSyncBridgeStatus();
  const actions = overrides?.actions ?? liveActions;
  const bridgeStatus = overrides?.bridgeStatus ?? liveBridgeStatus;
  const language = useClientSettings((settings) => settings.uiLanguage);

  const [section, setSection] = useState<ManageSection>("sources");
  const [selectedEnvId, setSelectedEnvId] = useState<EnvironmentId | null>(
    () => initialEnvironmentId ?? environments[0]?.environmentId ?? null,
  );
  const activeEnvironment =
    environments.find((env) => env.environmentId === selectedEnvId) ?? environments[0] ?? null;

  const navItems: ReadonlyArray<{ readonly id: ManageSection; readonly label: string }> = [
    { id: "sources", label: gt`Installation sources` },
    { id: "targets", label: gt`CLI targets` },
    { id: "discovered", label: gt`Local discovery` },
    { id: "logs", label: gt`Sync & logs` },
  ];

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <WorkspacePageHeader electron={isElectron} className="justify-between border-b border-border">
        <div className="flex min-w-0 items-center gap-3">
          <Button size="sm" variant="ghost" onClick={onBack}>
            <ArrowLeftIcon />
            <span>{gt`Back`}</span>
          </Button>
          <h1 className="truncate text-base font-semibold tracking-tight text-foreground">
            {gt`Manage skills`}
          </h1>
        </div>
        {environments.length > 0 && activeEnvironment !== null ? (
          <div className="w-48 shrink-0">
            <Select
              value={activeEnvironment.environmentId}
              onValueChange={(next) => {
                if (next) setSelectedEnvId(next as EnvironmentId);
              }}
            >
              <SelectTrigger aria-label={gt`Target environment`}>
                <SelectValue>{activeEnvironment.label}</SelectValue>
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
      </WorkspacePageHeader>

      <div className="flex min-h-0 flex-1 flex-col">
        <nav
          aria-label={gt`Skill management sections`}
          className="flex shrink-0 items-center gap-2 overflow-x-auto border-b border-border px-4 py-2"
        >
          {navItems.map((item) => {
            const active = section === item.id;
            return (
              <button
                key={item.id}
                type="button"
                aria-current={active ? "page" : undefined}
                onClick={() => setSection(item.id)}
                className={cn(
                  "shrink-0 cursor-pointer rounded-lg px-3 py-2 text-left text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  active
                    ? "bg-secondary text-foreground"
                    : "text-muted-foreground hover:bg-secondary/60 hover:text-foreground",
                )}
              >
                {item.label}
              </button>
            );
          })}
        </nav>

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

        <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
          {section === "logs" ? (
            <div className="mb-6 flex flex-col gap-3 border-b border-border pb-6">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-foreground">
                  {gt`Cross-environment client bridge`}
                </h2>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={bridgeStatus.running}
                  onClick={() => void actions.reconcileNow(undefined)}
                >
                  <RefreshIcon refreshing={bridgeStatus.running} />
                  {bridgeStatus.running ? gt`Syncing...` : gt`Sync now`}
                </Button>
              </div>
              <div className="grid gap-2 text-xs text-muted-foreground sm:grid-cols-2">
                <div>
                  <span className="font-medium text-foreground">{gt`Last reconciled:`}</span>{" "}
                  {bridgeStatus.lastReconciledAt
                    ? new Date(bridgeStatus.lastReconciledAt).toLocaleString(language)
                    : gt`Not reconciled yet`}
                </div>
                <div>
                  <span className="font-medium text-foreground">{gt`Pending environments:`}</span>{" "}
                  {bridgeStatus.pendingEnvironmentIds.length > 0
                    ? bridgeStatus.pendingEnvironmentIds
                        .map((id) => environmentLabels.get(id) ?? id)
                        .join(", ")
                    : gt`None`}
                </div>
              </div>
              {bridgeStatus.activeTransfer !== null ? (
                <p role="status" className="text-xs text-foreground">
                  {gt`Transferring ${{ skillId: bridgeStatus.activeTransfer.skillId }} (${{ completed: bridgeStatus.activeTransfer.completedChunks }}/${{ total: bridgeStatus.activeTransfer.totalChunks }} chunks)`}
                </p>
              ) : null}
              {bridgeStatus.lastError !== null ? (
                <p role="alert" className="text-xs text-destructive">
                  {bridgeStatus.lastError}
                </p>
              ) : null}
            </div>
          ) : null}

          {activeEnvironment === null ? (
            <div className="flex max-w-xl flex-col items-start gap-3">
              <p className="text-sm text-muted-foreground">
                {gt`Connect an environment that supports skill sync to manage local sources, targets, and discoveries.`}
              </p>
              {legacyEnvironmentLabels.length > 0 ? (
                <Button size="sm" variant="outline" render={<Link to="/settings/skills" />}>
                  {gt`Open legacy settings`}
                </Button>
              ) : null}
            </div>
          ) : (
            <ManageEnvironmentBody
              key={activeEnvironment.environmentId}
              environment={activeEnvironment}
              section={section}
              t={t}
            />
          )}
        </div>
      </div>
    </div>
  );
}

function ManageEnvironmentBody({
  environment,
  section,
  t,
}: {
  readonly environment: SkillWorkbenchEnvironment;
  readonly section: ManageSection;
  readonly t: ReturnType<typeof useUiTranslation>;
}) {
  const gt = useGT();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const actions = overrides?.actions ?? liveActions;
  const query = useEnvironmentQuery(
    overrides?.legacySnapshots === undefined
      ? serverEnvironment.skills({ environmentId: environment.environmentId, input: {} })
      : null,
  );
  const canManage =
    useAtomValue(
      overrides?.permissions?.canManage !== undefined
        ? overrides.permissions.canManage
          ? ALLOW_PERMISSION_ATOM
          : NO_PERMISSION_ATOM
        : skillAtoms.mutate.permissionAtom(environment.environmentId),
    ) && environment.connected;
  const meituanEnabled = useEnvironmentSettings(
    environment.environmentId,
    (settings) => settings.meituanIntegrationEnabled,
  );

  const [selectedDiscoveredPaths, setSelectedDiscoveredPaths] = useState<ReadonlyArray<string>>([]);
  const [previews, setPreviews] = useState<AdoptionPreview[] | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const [installDraft, setInstallDraft] = useState<InstallDraft | null>(null);

  const mutate = async (input: SkillMutation): Promise<boolean> =>
    (await actions.mutate({ environmentId: environment.environmentId, input }))._tag === "Success";

  const inspect = async (input: SkillInspect): Promise<SkillInspection | null> => {
    const result = await actions.inspect({ environmentId: environment.environmentId, input });
    return result._tag === "Success" ? result.value : null;
  };

  const rawData =
    overrides?.legacySnapshots !== undefined
      ? overrides.legacySnapshots.get(environment.environmentId)
      : query.data;
  const data = rawData
    ? {
        ...rawData,
        sources: rawData.sources.map((source) =>
          source.kind === "mtskills" && !meituanEnabled ? { ...source, enabled: false } : source,
        ),
      }
    : null;

  if (!data) {
    return (
      <p role={query.error ? "alert" : "status"} className="text-sm text-muted-foreground">
        {!environment.connected
          ? gt`Environment disconnected.`
          : query.error
            ? gt`Skills could not be loaded for this environment.`
            : gt`Loading environment skills...`}
      </p>
    );
  }

  const visibleSources = data.sources.filter(
    (source) => source.kind !== "mtskills" || source.enabled,
  );
  const skillsEnabled = visibleSources.some((source) => source.kind === "mtskills");
  const unmanagedDiscovered = data.discovered.filter((skill) => !skill.external);
  const selectedDiscovered = unmanagedDiscovered.filter((skill) =>
    selectedDiscoveredPaths.includes(skill.path),
  );

  const handleAdopt = async (skills: ReadonlyArray<DiscoveredSkill>) => {
    if (!canManage || previewing || skills.length === 0) return;
    setPreviewing(true);
    setPreviewError(false);
    const items: AdoptionPreview[] = [];
    for (const skill of skills) {
      const preview = await inspect({ type: "adopt", path: skill.path });
      if (preview) items.push({ skill, preview });
      else setPreviewError(true);
    }
    setPreviewing(false);
    if (items.length > 0) setPreviews(items);
  };

  return (
    <div className="flex max-w-3xl flex-col gap-6">
      {section === "sources" ? (
        <div className="flex flex-col gap-4">
          <h2 className="text-sm font-semibold text-foreground">{gt`Installation sources`}</h2>
          <div>
            {visibleSources.map((source) => (
              <SourceEditor
                key={`${source.id}:${source.enabled}:${source.label}:${source.executable}:${source.registry}`}
                source={source}
                mutate={mutate}
                disabled={!canManage}
              />
            ))}
          </div>
          <details className="py-2">
            <summary className="cursor-pointer text-sm font-medium">{gt`Add source`}</summary>
            <AddSource mutate={mutate} disabled={!canManage} meituanEnabled={skillsEnabled} />
          </details>
        </div>
      ) : null}

      {section === "targets" ? (
        <div className="flex flex-col gap-4">
          <h2 className="text-sm font-semibold text-foreground">{gt`Local CLI targets`}</h2>
          <div className="divide-y divide-border border-t border-border">
            {skillTargetGroups(data.targets).map((group) => {
              const name = group.targets
                .map((target) =>
                  target.id === "directory:shared" ? t("Shared skills") : target.label,
                )
                .join(" · ");
              return (
                <div
                  key={group.directory}
                  className="flex flex-wrap items-center justify-between gap-3 py-3"
                >
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-sm font-medium text-foreground">{name}</span>
                      {!group.enabled ? (
                        <Badge variant="secondary" size="sm">
                          <BanIcon />
                          {gt`Disabled`}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="mt-1 font-mono text-xs text-muted-foreground wrap-anywhere">
                      {group.directory}
                    </p>
                  </div>
                  <div className="flex items-center gap-2">
                    {!group.shared && !group.hasSkills ? (
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label={gt`Remove target ${{ name }}`}
                        disabled={!canManage}
                        onClick={() =>
                          void mutate({ type: "target.remove", targetId: group.targets[0]!.id })
                        }
                      >
                        <Trash2Icon />
                      </Button>
                    ) : null}
                    <Switch
                      aria-label={gt`Enable target ${{ name }}`}
                      checked={group.enabled}
                      disabled={!canManage}
                      onCheckedChange={(enabled) =>
                        void mutate({
                          type: "target.configure",
                          targetId: group.targets[0]!.id,
                          enabled,
                        })
                      }
                    />
                  </div>
                </div>
              );
            })}
          </div>
          <details className="py-2">
            <summary className="cursor-pointer text-sm font-medium">{gt`Add CLI target`}</summary>
            <TargetEditor mutate={mutate} disabled={!canManage} />
          </details>
        </div>
      ) : null}

      {section === "discovered" ? (
        <div className="flex flex-col gap-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">{gt`Unmanaged local skills`}</h2>
            <div className="flex items-center gap-2">
              {selectedDiscovered.length > 0 ? (
                <Button
                  size="sm"
                  variant="default"
                  disabled={!canManage || previewing}
                  onClick={() => void handleAdopt(selectedDiscovered)}
                >
                  {gt`Adopt selected (${{ count: selectedDiscovered.length }})`}
                </Button>
              ) : null}
              <Button
                size="sm"
                variant="outline"
                disabled={!canManage}
                onClick={() => void mutate({ type: "refresh" })}
              >
                <RefreshCwIcon />
                {gt`Refresh`}
              </Button>
            </div>
          </div>

          {previewError ? (
            <p role="alert" className="text-xs text-destructive">
              {gt`Some previews failed. Only reviewed skills can be adopted.`}
            </p>
          ) : null}

          {data.discovered.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              {gt`No unmanaged skills discovered on this environment.`}
            </p>
          ) : (
            <div>
              {data.discovered.map((skill) => (
                <DiscoveredSkillRow
                  key={skill.identity ?? skill.path}
                  skill={skill}
                  name={skill.name}
                  inspect={inspect}
                  fileManager={null}
                  canManage={canManage}
                  selected={selectedDiscoveredPaths.includes(skill.path)}
                  onSelect={(checked) =>
                    setSelectedDiscoveredPaths((current) =>
                      checked
                        ? [...new Set([...current, skill.path])]
                        : current.filter((path) => path !== skill.path),
                    )
                  }
                />
              ))}
            </div>
          )}

          {data.skills.length > 0 ? (
            <div className="flex flex-col gap-2 border-t border-border pt-4">
              <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                {gt`Managed skills on this environment`}
              </h3>
              <div className="divide-y divide-border">
                {data.skills.map((skill) => (
                  <div
                    key={skill.id}
                    className="flex flex-wrap items-center justify-between gap-3 py-3"
                  >
                    <div className="min-w-0">
                      <p className="font-mono text-sm font-medium text-foreground">{skill.name}</p>
                      <p className="truncate text-xs text-muted-foreground">{skill.description}</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={!canManage}
                        onClick={async () => {
                          const confirmed = await requestConfirmDialog(
                            gt`Stop managing ${{ name: skill.name }} and keep its files at the linked locations?`,
                          );
                          if (confirmed) {
                            await mutate({ type: "unmanage", id: skill.id, restore: false });
                          }
                        }}
                      >
                        {gt`Stop managing`}
                      </Button>
                      {(skill.backups?.length ?? 0) > 0 ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={!canManage}
                          onClick={async () => {
                            const confirmed = await requestConfirmDialog(
                              gt`Restore the original locations of ${{ name: skill.name }} and stop managing it?`,
                            );
                            if (confirmed) {
                              await mutate({ type: "unmanage", id: skill.id, restore: true });
                            }
                          }}
                        >
                          {gt`Restore original locations`}
                        </Button>
                      ) : null}
                      <Button
                        size="xs"
                        variant="destructive-outline"
                        disabled={!canManage}
                        onClick={async () => {
                          const confirmed = await requestConfirmDialog(
                            gt`Uninstall ${{ name: skill.name }} across synced environments and remove its managed links? Original adoption backups will be restored.`,
                            { variant: "destructive" },
                          );
                          if (confirmed) {
                            await mutate({ type: "remove", id: skill.id });
                          }
                        }}
                      >
                        {gt`Uninstall`}
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {section === "logs" ? (
        <div className="flex flex-col gap-3">
          <h2 className="text-sm font-semibold text-foreground">{gt`Environment operations`}</h2>
          <OperationHistory
            data={data}
            mutate={mutate}
            canManage={canManage}
            onEditInstall={(draft) => setInstallDraft(draft)}
          />
        </div>
      ) : null}

      {previews !== null ? (
        <AdoptDialog
          items={previews}
          data={data}
          mutate={mutate}
          onClose={() => {
            setPreviews(null);
            setSelectedDiscoveredPaths([]);
          }}
        />
      ) : null}

      {installDraft !== null ? (
        <InstallDialog
          data={data}
          mutate={mutate}
          initialDraft={installDraft}
          onClose={() => setInstallDraft(null)}
        />
      ) : null}
    </div>
  );
}
