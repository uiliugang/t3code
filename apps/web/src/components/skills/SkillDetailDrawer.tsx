import { Tabs } from "@base-ui/react/tabs";
import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  buildTagScopeOptions,
  normalizeCanonicalTagIds,
} from "@t3tools/client-runtime/state/skills";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import {
  type EnvironmentId,
  type SkillDigest,
  type SkillInstallation,
  type SkillPropagationPolicy,
  type SkillScope,
  type SkillUpdatePolicy,
  type TagId,
} from "@t3tools/contracts";
import { skillPolicies, skillTargetGroups } from "@t3tools/shared/skillsUi";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react";
import {
  AlertTriangleIcon,
  BookOpenIcon,
  CheckIcon,
  CircleCheckIcon,
  FileTextIcon,
  HistoryIcon,
  MonitorIcon,
  PackageIcon,
  RefreshCwIcon,
  RotateCcwIcon,
  Share2Icon,
  SlidersHorizontalIcon,
  TagsIcon,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { useUiTranslation } from "../../hooks/useUiTranslation";
import { cn } from "../../lib/utils";
import { environmentIdsKey } from "../../state/environmentAtomList";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  skillAtoms,
  skillReadPackageFilePermissionsAtom,
  skillUpdatePolicyPermissionsAtom,
  useSkillActions,
} from "../../state/skills";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import {
  isCliExportBlockedByTagScope,
  pickPreferredSkillEnvironmentId,
  type WorkbenchSkillItem,
} from "./skillsWorkbench.logic";
import {
  useSkillsWorkbenchOverrides,
  type SkillWorkbenchEnvironment,
} from "./skillsWorkbenchOverrides";

export type { SkillWorkbenchEnvironment };

const NO_PERMISSION_ATOM = Atom.make(false);
const ALLOW_PERMISSION_ATOM = Atom.make(true);
const NO_SETTINGS_ATOM = Atom.make(null);
const SKILL_SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

function buildDefaultCopySkillName(rawName: string): string {
  const sanitized = rawName
    .trim()
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+/, "");
  const base = sanitized.length > 0 ? sanitized.slice(0, 121) : "skill";
  return `${base}-local`;
}

function mergeEnvironmentChipOptions(
  connectedEnvironments: ReadonlyArray<SkillWorkbenchEnvironment>,
  extraIds: ReadonlyArray<EnvironmentId>,
  environmentLabels: ReadonlyMap<EnvironmentId, string> | undefined,
): ReadonlyArray<{
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly offline: boolean;
}> {
  const options: Array<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly offline: boolean;
  }> = [];
  const seen = new Set<EnvironmentId>();
  for (const env of connectedEnvironments) {
    seen.add(env.environmentId);
    options.push({ environmentId: env.environmentId, label: env.label, offline: false });
  }
  for (const envId of extraIds) {
    if (seen.has(envId)) continue;
    seen.add(envId);
    options.push({
      environmentId: envId,
      label: environmentLabels?.get(envId) ?? envId,
      offline: true,
    });
  }
  return options;
}

function shortDigest(digest: string | null | undefined): string {
  if (!digest) return "-";
  return digest.slice(0, 8);
}

function toggleIdInList<T extends string>(list: ReadonlyArray<T>, value: T): T[] {
  return list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value];
}

function sameStringSet(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length !== right.length) return false;
  const set = new Set(left);
  return right.every((value) => set.has(value));
}

function propagationDraftEquals(
  saved: SkillPropagationPolicy,
  mode: SkillPropagationPolicy["mode"],
  selectedEnvIds: ReadonlyArray<EnvironmentId>,
  originEnvId: EnvironmentId | null,
): boolean {
  if (saved.mode !== mode) return false;
  if (saved.mode === "local-only") {
    return originEnvId === null || saved.originEnvironmentId === originEnvId;
  }
  if (saved.mode === "selected-environments") {
    return sameStringSet(saved.environmentIds, selectedEnvIds);
  }
  return true;
}

function scopeDraftEquals(
  saved: SkillScope,
  envMode: "all" | "selected",
  envIds: ReadonlyArray<EnvironmentId>,
  tagMode: "all" | "selected",
  tagIds: ReadonlyArray<TagId>,
  tagRegistry: Pick<MergedTagRegistry, "tagsById">,
): boolean {
  const envsEqual =
    saved.environments.mode === envMode &&
    (saved.environments.mode === "all" || sameStringSet(saved.environments.ids, envIds));
  const savedTagIds =
    saved.tags.mode === "selected" ? normalizeCanonicalTagIds(saved.tags.ids, tagRegistry) : [];
  const draftTagIds = tagMode === "selected" ? normalizeCanonicalTagIds(tagIds, tagRegistry) : [];
  const tagsEqual =
    saved.tags.mode === tagMode &&
    (saved.tags.mode === "all" || sameStringSet(savedTagIds, draftTagIds));
  return envsEqual && tagsEqual;
}

function ScopeSetting({
  icon: Icon,
  title,
  description,
  children,
}: {
  readonly icon: LucideIcon;
  readonly title: string;
  readonly description: string;
  readonly children: ReactNode;
}) {
  return (
    <section className="grid gap-3 py-4 @min-[34rem]:py-5 @min-[34rem]:grid-cols-[minmax(0,1fr)_minmax(0,1.8fr)] @min-[34rem]:gap-6">
      <div className="flex flex-col gap-1">
        <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
          <Icon className="size-4 text-muted-foreground" aria-hidden="true" />
          {title}
        </h3>
        <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>
      </div>
      <div className="flex min-w-0 flex-col gap-2">{children}</div>
    </section>
  );
}

function ScopeOption({
  selected,
  disabled,
  onClick,
  children,
  environment = false,
  radio = false,
}: {
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onClick: () => void;
  readonly children: string;
  readonly environment?: boolean;
  readonly radio?: boolean;
}) {
  return (
    <Button
      size="sm-multiline"
      variant={selected ? "selected-outline" : "outline"}
      role={radio ? "radio" : undefined}
      aria-checked={radio ? selected : undefined}
      aria-pressed={radio ? undefined : selected}
      disabled={disabled}
      onClick={onClick}
      className="max-w-full"
    >
      {selected ? <CheckIcon aria-hidden="true" className="size-3.5 text-primary" /> : null}
      <span className="wrap-anywhere" data-privacy={environment ? "project" : undefined}>
        {children}
      </span>
    </Button>
  );
}

function SkillScopePropagationSection({
  item,
  connectedEnvironments,
  environmentLabels,
  tagRegistry,
  primaryActionEnvId,
  writablePolicyEnvIds,
  canUpdatePolicy,
}: {
  readonly item: WorkbenchSkillItem;
  readonly connectedEnvironments: ReadonlyArray<SkillWorkbenchEnvironment>;
  readonly environmentLabels?: ReadonlyMap<EnvironmentId, string> | undefined;
  readonly tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">;
  readonly primaryActionEnvId: EnvironmentId | null;
  readonly writablePolicyEnvIds: ReadonlySet<EnvironmentId>;
  readonly canUpdatePolicy: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const t = useUiTranslation();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const actions = overrides?.actions ?? liveActions;

  const initialPropagation = item.definition.propagation.value;
  const initialScope = item.definition.scope.value;
  const initialPolicy = item.definition.meta.value.policy;
  const connectedEnvIdSet = new Set(
    connectedEnvironments.filter((env) => env.connected).map((env) => env.environmentId),
  );
  const isEligibleLocalOnlyOrigin = (envId: EnvironmentId): boolean =>
    connectedEnvIdSet.has(envId) &&
    writablePolicyEnvIds.has(envId) &&
    (item.definitionEnvironmentIds.has(envId) || item.installations.has(envId));
  const defaultLocalOnlyOriginEnvId =
    initialPropagation.mode === "local-only"
      ? initialPropagation.originEnvironmentId
      : primaryActionEnvId !== null && isEligibleLocalOnlyOrigin(primaryActionEnvId)
        ? primaryActionEnvId
        : (connectedEnvironments.find((env) => isEligibleLocalOnlyOrigin(env.environmentId))
            ?.environmentId ?? null);

  const [propagationMode, setPropagationMode] = useState<SkillPropagationPolicy["mode"]>(
    initialPropagation.mode,
  );
  const [propagationEnvIds, setPropagationEnvIds] = useState<ReadonlyArray<EnvironmentId>>(() =>
    initialPropagation.mode === "selected-environments"
      ? [...initialPropagation.environmentIds]
      : initialPropagation.mode === "local-only"
        ? [initialPropagation.originEnvironmentId]
        : connectedEnvironments.map((env) => env.environmentId),
  );
  const [localOnlyOriginEnvId, setLocalOnlyOriginEnvId] = useState<EnvironmentId | null>(
    defaultLocalOnlyOriginEnvId,
  );
  const [envScopeMode, setEnvScopeMode] = useState<"all" | "selected">(
    initialScope.environments.mode,
  );
  const [envScopeIds, setEnvScopeIds] = useState<ReadonlyArray<EnvironmentId>>(() =>
    initialScope.environments.mode === "selected" ? [...initialScope.environments.ids] : [],
  );
  const [tagScopeMode, setTagScopeMode] = useState<"all" | "selected">(initialScope.tags.mode);
  const [tagScopeIds, setTagScopeIds] = useState<ReadonlyArray<TagId>>(() =>
    initialScope.tags.mode === "selected"
      ? normalizeCanonicalTagIds(initialScope.tags.ids, tagRegistry)
      : [],
  );
  const [policy, setPolicy] = useState<SkillUpdatePolicy>(initialPolicy);
  const [saving, setSaving] = useState(false);

  const normalizedTagScopeIds = normalizeCanonicalTagIds(tagScopeIds, tagRegistry);
  const effectiveLocalOnlyOriginEnvId = localOnlyOriginEnvId ?? defaultLocalOnlyOriginEnvId;

  const propagationEnvOptions = mergeEnvironmentChipOptions(
    connectedEnvironments,
    [
      ...propagationEnvIds,
      ...(initialPropagation.mode === "selected-environments"
        ? initialPropagation.environmentIds
        : []),
    ],
    environmentLabels,
  );
  const localOnlyEnvOptions = mergeEnvironmentChipOptions(
    connectedEnvironments,
    [
      ...(effectiveLocalOnlyOriginEnvId !== null ? [effectiveLocalOnlyOriginEnvId] : []),
      ...(initialPropagation.mode === "selected-environments"
        ? initialPropagation.environmentIds
        : []),
      ...Array.from(item.definitionEnvironmentIds),
      ...Array.from(item.installations.keys()),
    ],
    environmentLabels,
  );
  const envScopeOptions = mergeEnvironmentChipOptions(
    connectedEnvironments,
    [
      ...envScopeIds,
      ...(initialScope.environments.mode === "selected" ? initialScope.environments.ids : []),
    ],
    environmentLabels,
  );
  const tagOptions = buildTagScopeOptions(tagRegistry, [
    ...normalizedTagScopeIds,
    ...(initialScope.tags.mode === "selected" ? initialScope.tags.ids : []),
  ]);

  const originEnvOption =
    effectiveLocalOnlyOriginEnvId !== null
      ? localOnlyEnvOptions.find((env) => env.environmentId === effectiveLocalOnlyOriginEnvId)
      : undefined;
  const originEnvName =
    originEnvOption !== undefined
      ? originEnvOption.offline
        ? gt`${{ environment: originEnvOption.label }} (offline)`
        : originEnvOption.label
      : effectiveLocalOnlyOriginEnvId !== null
        ? (environmentLabels?.get(effectiveLocalOnlyOriginEnvId) ?? effectiveLocalOnlyOriginEnvId)
        : null;

  const hasEmptySelectedPropagation =
    propagationMode === "selected-environments" && propagationEnvIds.length === 0;
  const saveEnvironmentId =
    propagationMode === "local-only"
      ? effectiveLocalOnlyOriginEnvId !== null &&
        isEligibleLocalOnlyOrigin(effectiveLocalOnlyOriginEnvId)
        ? effectiveLocalOnlyOriginEnvId
        : null
      : primaryActionEnvId;
  const hasInvalidLocalOnlyOrigin = propagationMode === "local-only" && saveEnvironmentId === null;

  const isDirty =
    !propagationDraftEquals(
      initialPropagation,
      propagationMode,
      propagationEnvIds,
      effectiveLocalOnlyOriginEnvId,
    ) ||
    !scopeDraftEquals(
      initialScope,
      envScopeMode,
      envScopeIds,
      tagScopeMode,
      normalizedTagScopeIds,
      tagRegistry,
    ) ||
    policy !== initialPolicy;

  const handleSave = async () => {
    if (saveEnvironmentId === null || !canUpdatePolicy || saving || hasEmptySelectedPropagation) {
      return;
    }
    const nextPropagation: SkillPropagationPolicy =
      propagationMode === "local-only"
        ? {
            mode: "local-only",
            originEnvironmentId: saveEnvironmentId,
          }
        : propagationMode === "selected-environments"
          ? {
              mode: "selected-environments",
              environmentIds: [...propagationEnvIds],
            }
          : { mode: "trusted-all" };
    const nextScope: SkillScope = {
      environments:
        envScopeMode === "all" ? { mode: "all" } : { mode: "selected", ids: [...envScopeIds] },
      tags:
        tagScopeMode === "all"
          ? { mode: "all" }
          : { mode: "selected", ids: [...normalizedTagScopeIds] },
    };

    setSaving(true);
    const result = await actions.updatePolicyOrScope({
      environmentId: saveEnvironmentId,
      input: {
        skillId: item.skillId,
        propagation: nextPropagation,
        scope: nextScope,
        policy,
      },
    });
    setSaving(false);

    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Scope updated`,
      });
      return;
    }
    const detail = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
    toastManager.add({
      type: "error",
      title: gt`Could not update skill scope`,
      description: detail ?? undefined,
    });
  };

  return (
    <div className="@container divide-y divide-border">
      <ScopeSetting
        icon={Share2Icon}
        title={gt`Propagation policy`}
        description={gt`Choose which environments can receive a copy of this skill.`}
      >
        <div className="flex flex-wrap gap-2">
          {(
            [
              { value: "local-only", label: gt`Local only` },
              { value: "selected-environments", label: gt`Selected environments` },
              { value: "trusted-all", label: gt`All trusted` },
            ] as const
          ).map((option) => {
            const active = propagationMode === option.value;
            return (
              <ScopeOption
                key={option.value}
                selected={active}
                disabled={!canUpdatePolicy || saving}
                onClick={() => setPropagationMode(option.value)}
              >
                {option.label}
              </ScopeOption>
            );
          })}
        </div>
        {propagationMode === "selected-environments" ? (
          <div className="flex flex-col gap-2 pt-1">
            <div className="flex flex-wrap gap-2">
              {propagationEnvOptions.map((env) => {
                const selected = propagationEnvIds.includes(env.environmentId);
                return (
                  <ScopeOption
                    key={env.environmentId}
                    selected={selected}
                    disabled={!canUpdatePolicy || saving}
                    environment
                    onClick={() =>
                      setPropagationEnvIds((current) => toggleIdInList(current, env.environmentId))
                    }
                  >
                    {env.offline ? gt`${{ environment: env.label }} (offline)` : env.label}
                  </ScopeOption>
                );
              })}
            </div>
            {hasEmptySelectedPropagation ? (
              <p role="alert" className="text-xs text-warning-foreground">
                {gt`Select at least one environment for selected-environments propagation.`}
              </p>
            ) : null}
          </div>
        ) : null}
        {propagationMode === "local-only" ? (
          item.kind === "shared" && localOnlyEnvOptions.length > 1 ? (
            <div className="flex flex-col gap-2 pt-1">
              <span className="text-xs font-medium text-muted-foreground">
                {gt`Origin environment`}
              </span>
              <div
                role="radiogroup"
                aria-label={gt`Origin environment`}
                className="flex flex-wrap gap-2"
              >
                {localOnlyEnvOptions.map((env) => {
                  const selected = effectiveLocalOnlyOriginEnvId === env.environmentId;
                  const selectable = isEligibleLocalOnlyOrigin(env.environmentId);
                  return (
                    <ScopeOption
                      key={env.environmentId}
                      radio
                      selected={selected}
                      disabled={!canUpdatePolicy || saving || !selectable}
                      environment
                      onClick={() => setLocalOnlyOriginEnvId(env.environmentId)}
                    >
                      {env.offline ? gt`${{ environment: env.label }} (offline)` : env.label}
                    </ScopeOption>
                  );
                })}
              </div>
              {hasInvalidLocalOnlyOrigin ? (
                <p role="alert" className="text-xs text-warning-foreground">
                  {gt`Select an online environment with write access that already has this skill.`}
                </p>
              ) : (
                <p className="text-xs text-muted-foreground">
                  {gt`This skill will only remain on the selected environment; copies on other environments will be revoked.`}
                </p>
              )}
            </div>
          ) : (
            <div className="flex flex-col gap-1 pt-1">
              {originEnvName !== null ? (
                <p data-privacy="project" className="text-xs text-muted-foreground">
                  {gt`Origin environment: ${{ environment: originEnvName }}`}
                </p>
              ) : null}
              {hasInvalidLocalOnlyOrigin ? (
                <p role="alert" className="text-xs text-warning-foreground">
                  {gt`Select an online environment with write access that already has this skill.`}
                </p>
              ) : item.kind === "shared" ? (
                <p className="text-xs text-muted-foreground">
                  {gt`This skill will only remain on the selected environment; copies on other environments will be revoked.`}
                </p>
              ) : null}
            </div>
          )
        ) : null}
      </ScopeSetting>

      <ScopeSetting
        icon={MonitorIcon}
        title={gt`Environment scope`}
        description={gt`Choose where agents can use this skill.`}
      >
        <div className="flex flex-wrap gap-2">
          <ScopeOption
            selected={envScopeMode === "all"}
            disabled={!canUpdatePolicy || saving}
            onClick={() => setEnvScopeMode("all")}
          >
            {gt`All environments`}
          </ScopeOption>
          {envScopeOptions.map((env) => {
            const selected = envScopeMode === "selected" && envScopeIds.includes(env.environmentId);
            return (
              <ScopeOption
                key={env.environmentId}
                selected={selected}
                disabled={!canUpdatePolicy || saving}
                environment
                onClick={() => {
                  if (envScopeMode === "all") {
                    setEnvScopeMode("selected");
                    setEnvScopeIds([env.environmentId]);
                    return;
                  }
                  setEnvScopeIds((current) => toggleIdInList(current, env.environmentId));
                }}
              >
                {env.offline ? gt`${{ environment: env.label }} (offline)` : env.label}
              </ScopeOption>
            );
          })}
        </div>
        {envScopeMode === "selected" && envScopeIds.length === 0 ? (
          <p className="text-xs text-warning-foreground">
            {gt`No environments selected; this skill will stay inactive until at least one environment is chosen.`}
          </p>
        ) : null}
      </ScopeSetting>

      <ScopeSetting
        icon={TagsIcon}
        title={gt`Tag group scope`}
        description={gt`Limit this skill to sessions with matching tags.`}
      >
        <div className="flex flex-wrap gap-2">
          <ScopeOption
            selected={tagScopeMode === "all"}
            disabled={!canUpdatePolicy || saving}
            onClick={() => setTagScopeMode("all")}
          >
            {gt`All tags`}
          </ScopeOption>
          {tagOptions.map((tag) => {
            const selected = tagScopeMode === "selected" && normalizedTagScopeIds.includes(tag.id);
            return (
              <ScopeOption
                key={tag.id}
                selected={selected}
                disabled={!canUpdatePolicy || saving}
                onClick={() => {
                  if (tagScopeMode === "all") {
                    setTagScopeMode("selected");
                    setTagScopeIds([tag.id]);
                    return;
                  }
                  setTagScopeIds(toggleIdInList(normalizedTagScopeIds, tag.id));
                }}
              >
                {tag.label}
              </ScopeOption>
            );
          })}
        </div>
        {tagScopeMode === "selected" && normalizedTagScopeIds.length === 0 ? (
          <p className="text-xs text-warning-foreground">
            {gt`No tag groups selected; this skill fails closed and will not activate in any session.`}
          </p>
        ) : null}
      </ScopeSetting>

      <ScopeSetting
        icon={HistoryIcon}
        title={gt`Update policy`}
        description={gt`Choose how to handle new versions.`}
      >
        <div className="w-48 max-w-full">
          <Select
            value={policy === "manual" ? "pinned" : policy}
            disabled={!canUpdatePolicy || saving}
            onValueChange={(next) => {
              if (next === "automatic" || next === "notify" || next === "pinned") {
                setPolicy(next);
              }
            }}
          >
            <SelectTrigger aria-label={gt`Update policy`}>
              <SelectValue>{t(skillPolicies[policy])}</SelectValue>
            </SelectTrigger>
            <SelectPopup alignItemWithTrigger={false}>
              {(["automatic", "notify", "pinned"] as const).map((option) => (
                <SelectItem key={option} value={option}>
                  {t(skillPolicies[option])}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      </ScopeSetting>

      <div className="flex flex-wrap items-center justify-between gap-3 pt-4">
        {!canUpdatePolicy ? (
          <p className="min-w-36 flex-1 text-xs text-muted-foreground">
            {gt`Full provider management access is required to change scope or propagation.`}
          </p>
        ) : (
          <span className="flex items-center gap-1.5 text-xs text-muted-foreground" role="status">
            {isDirty ? (
              <span className="size-2 rounded-full bg-warning" />
            ) : (
              <CircleCheckIcon className="size-4 text-success" aria-hidden="true" />
            )}
            {isDirty ? gt`Unsaved changes` : gt`Scope is up to date`}
          </span>
        )}
        <Button
          size="sm"
          variant="default"
          disabled={
            !canUpdatePolicy ||
            !isDirty ||
            saving ||
            saveEnvironmentId === null ||
            hasEmptySelectedPropagation
          }
          onClick={() => void handleSave()}
        >
          {saving ? gt`Saving...` : gt`Save scope`}
        </Button>
      </div>
    </div>
  );
}

function EnvironmentInstallationStatus({
  installation,
}: {
  readonly installation: SkillInstallation | undefined;
}) {
  const gt = useGT();
  if (installation === undefined) {
    return <span className="text-xs text-muted-foreground">{gt`Not materialized`}</span>;
  }
  switch (installation.status) {
    case "installed":
      return <span className="text-xs text-muted-foreground">{gt`Installed`}</span>;
    case "not-in-scope":
      return <span className="text-xs text-muted-foreground">{gt`Not in scope`}</span>;
    case "metadata-only":
      return <span className="text-xs text-muted-foreground">{gt`Metadata only`}</span>;
    case "version-conflict":
      return (
        <Badge variant="warning" size="sm">
          {gt`Version conflict`}
        </Badge>
      );
    case "local-modified":
      return (
        <Badge variant="warning" size="sm">
          {gt`Local modified`}
        </Badge>
      );
    case "pending-tags":
      return (
        <Badge variant="warning" size="sm">
          {gt`Pending tags`}
        </Badge>
      );
    case "waiting-transfer":
      return (
        <Badge variant="secondary" size="sm">
          {gt`Waiting transfer`}
        </Badge>
      );
    case "downloading":
      return (
        <Badge variant="secondary" size="sm">
          {gt`Syncing`}
        </Badge>
      );
    case "source-unreachable":
      return (
        <Badge variant="error" size="sm">
          {gt`Source unreachable`}
        </Badge>
      );
    case "failed":
      return (
        <Badge variant="error" size="sm">
          {gt`Failed`}
        </Badge>
      );
  }
}

function SkillEnvironmentSyncRow({
  item,
  environment,
  installation,
  tagScoped,
}: {
  readonly item: WorkbenchSkillItem;
  readonly environment: SkillWorkbenchEnvironment;
  readonly installation: SkillInstallation | undefined;
  readonly tagScoped: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const actions = overrides?.actions ?? liveActions;
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [copyFormOpen, setCopyFormOpen] = useState(false);
  const [copyName, setCopyName] = useState(() =>
    buildDefaultCopySkillName(item.definition.meta.value.name),
  );

  const canResolve = useAtomValue(
    overrides?.permissions?.canResolveConflict !== undefined
      ? overrides.permissions.canResolveConflict
        ? ALLOW_PERMISSION_ATOM
        : NO_PERMISSION_ATOM
      : skillAtoms.resolveConflict.permissionAtom(environment.environmentId),
  );
  const canSetCliExport = useAtomValue(
    overrides?.permissions?.canSetCliExport !== undefined
      ? overrides.permissions.canSetCliExport
        ? ALLOW_PERMISSION_ATOM
        : NO_PERMISSION_ATOM
      : skillAtoms.setCliExport.permissionAtom(environment.environmentId),
  );
  const canSetBridgeOptIn = useAtomValue(
    overrides?.permissions?.canSetBridgeOptIn !== undefined
      ? overrides.permissions.canSetBridgeOptIn
        ? ALLOW_PERMISSION_ATOM
        : NO_PERMISSION_ATOM
      : skillAtoms.setBridgeOptIn.permissionAtom(environment.environmentId),
  );
  const envSettings = useAtomValue(
    overrides?.bridgeOptInByEnvironment !== undefined
      ? NO_SETTINGS_ATOM
      : serverEnvironment.settingsValueAtom(environment.environmentId),
  );
  const bridgeOptIn =
    overrides?.bridgeOptInByEnvironment !== undefined
      ? overrides.bridgeOptInByEnvironment.get(environment.environmentId) === true
      : envSettings?.skillSyncBridgeOptIn === true;

  const legacySnapshotQuery = useEnvironmentQuery(
    overrides?.legacySnapshots === undefined && environment.connected
      ? serverEnvironment.skills({ environmentId: environment.environmentId, input: {} })
      : null,
  );
  const legacySnapshot =
    overrides?.legacySnapshots !== undefined
      ? overrides.legacySnapshots.get(environment.environmentId)
      : legacySnapshotQuery.data;

  const desiredDigest = item.definition.desiredRelease.value.digest;
  const installedDigest = installation?.installedDigest ?? null;
  const hasConflict =
    installation?.status === "version-conflict" || installation?.status === "local-modified";
  const cliExportDisabledByStatus =
    installation?.status === "not-in-scope" || installation?.status === "metadata-only";
  const trimmedCopyName = copyName.trim();
  const copyNameError =
    trimmedCopyName.length === 0
      ? gt`Enter a name for the local copy.`
      : !SKILL_SAFE_SEGMENT_PATTERN.test(trimmedCopyName)
        ? gt`Use 1–128 letters, digits, ".", "_", or "-", starting with a letter or digit.`
        : null;

  const exportTargets = (() => {
    const byTargetId = new Map<
      string,
      {
        readonly targetId: string;
        readonly label: string;
        readonly directory: string;
        readonly exported: boolean;
        readonly conflict: boolean;
      }
    >();
    const existingByDir = new Map(
      (installation?.cliExports ?? []).map((entry) => [entry.directory, entry] as const),
    );
    const existingById = new Map(
      (installation?.cliExports ?? []).map((entry) => [entry.targetId, entry] as const),
    );
    for (const group of skillTargetGroups(legacySnapshot?.targets ?? [])) {
      if (!group.enabled) continue;
      const primaryTarget = group.targets[0];
      if (!primaryTarget) continue;
      const existing = existingById.get(primaryTarget.id) ?? existingByDir.get(group.directory);
      const label = group.targets
        .map((target) => (target.id === "directory:shared" ? gt`Shared skills` : target.label))
        .join(" · ");
      byTargetId.set(primaryTarget.id, {
        targetId: primaryTarget.id,
        label,
        directory: group.directory,
        exported: existing?.status === "exported",
        conflict: existing?.status === "conflict",
      });
    }
    for (const entry of installation?.cliExports ?? []) {
      if (byTargetId.has(entry.targetId)) continue;
      byTargetId.set(entry.targetId, {
        targetId: entry.targetId,
        label: entry.targetId === "directory:shared" ? gt`Shared skills` : entry.targetId,
        directory: entry.directory,
        exported: entry.status === "exported",
        conflict: entry.status === "conflict",
      });
    }
    return Array.from(byTargetId.values());
  })();

  const handleResolveConflict = async (
    mode: "publish-local" | "accept-remote" | "save-as-copy",
    newName?: string,
  ) => {
    if (!canResolve || !environment.connected || busyAction !== null) return;
    if (mode === "save-as-copy") {
      const candidate = newName?.trim() ?? "";
      if (candidate.length === 0 || !SKILL_SAFE_SEGMENT_PATTERN.test(candidate)) return;
    }
    setBusyAction(mode);
    const result = await actions.resolveConflict({
      environmentId: environment.environmentId,
      input: {
        skillId: item.skillId,
        resolution:
          mode === "save-as-copy" ? { mode: "save-as-copy", newName: newName!.trim() } : { mode },
      },
    });
    setBusyAction(null);
    if (result._tag === "Success") {
      if (mode === "save-as-copy") {
        setCopyFormOpen(false);
      }
      toastManager.add({
        type: "success",
        title:
          mode === "publish-local"
            ? gt`Published local changes`
            : mode === "accept-remote"
              ? gt`Accepted remote version`
              : gt`Saved local copy`,
      });
      return;
    }
    const detail = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
    toastManager.add({
      type: "error",
      title: gt`Could not resolve conflict`,
      description: detail ?? undefined,
    });
  };

  const handleBridgeOptIn = async (checked: boolean) => {
    if (!canSetBridgeOptIn || !environment.connected || busyAction !== null) return;
    setBusyAction("bridge-opt-in");
    const result = await actions.setBridgeOptIn({
      environmentId: environment.environmentId,
      input: { skillSyncBridgeOptIn: checked },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      const detail = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
      toastManager.add({
        type: "error",
        title: gt`Could not update sync participation`,
        description: detail ?? undefined,
      });
    }
  };

  const handleCliExportToggle = async (targetId: string, enabled: boolean) => {
    if (
      tagScoped ||
      cliExportDisabledByStatus ||
      !canSetCliExport ||
      !environment.connected ||
      busyAction !== null
    ) {
      return;
    }
    setBusyAction(`cli:${targetId}`);
    const result = await actions.setCliExport({
      environmentId: environment.environmentId,
      input: {
        skillId: item.skillId,
        targetId,
        enabled,
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure") {
      const detail = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
      toastManager.add({
        type: "error",
        title: gt`Could not update CLI export`,
        description: detail ?? undefined,
      });
    }
  };

  const cliExportDescription = tagScoped
    ? gt`CLI export is disabled for tag-scoped skills because external CLIs cannot enforce tag group isolation.`
    : installation?.status === "not-in-scope"
      ? gt`CLI export is disabled because this skill is not in scope on this environment.`
      : installation?.status === "metadata-only"
        ? gt`CLI export is disabled because this environment holds metadata only without a materialized package.`
        : gt`Copy this skill to external terminal CLI directories while keeping T3 sessions deduplicated.`;

  return (
    <div
      data-sync-env={environment.environmentId}
      className="flex flex-col gap-3 border-b border-border py-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <span data-privacy="project" className="truncate text-sm font-medium text-foreground">
            {environment.label}
          </span>
          <span className="font-mono text-xs text-muted-foreground">
            {gt`Installed ${{ installed: shortDigest(installedDigest) }} · Desired ${{ desired: shortDigest(desiredDigest) }}`}
          </span>
        </div>
        <EnvironmentInstallationStatus installation={installation} />
      </div>

      {hasConflict ? (
        <div className="flex flex-col gap-2 rounded-lg bg-warning/8 px-3 py-3">
          <div className="flex items-center gap-2 text-xs font-medium text-warning-foreground">
            <AlertTriangleIcon className="size-4 shrink-0" aria-hidden="true" />
            <span>
              {installation?.status === "local-modified"
                ? gt`Local edits differ from the synced release.`
                : gt`Concurrent releases diverged across environments.`}
            </span>
          </div>
          <div className="flex flex-wrap gap-2">
            <Button
              size="xs"
              variant="default"
              disabled={!canResolve || !environment.connected || busyAction !== null}
              onClick={() => void handleResolveConflict("publish-local")}
            >
              {gt`Publish local`}
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={!canResolve || !environment.connected || busyAction !== null}
              onClick={() => void handleResolveConflict("accept-remote")}
            >
              {gt`Accept remote`}
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={!canResolve || !environment.connected || busyAction !== null}
              onClick={() => {
                setCopyName(buildDefaultCopySkillName(item.definition.meta.value.name));
                setCopyFormOpen((open) => !open);
              }}
            >
              {gt`Save as copy`}
            </Button>
          </div>
          {copyFormOpen ? (
            <div className="flex flex-col gap-2 border-t border-border/60 pt-2">
              <div className="flex flex-wrap items-center gap-2">
                <div className="min-w-44 flex-1">
                  <Input
                    size="sm"
                    aria-label={gt`Local copy name`}
                    placeholder={buildDefaultCopySkillName(item.definition.meta.value.name)}
                    value={copyName}
                    disabled={!canResolve || !environment.connected || busyAction !== null}
                    onChange={(event) => setCopyName(event.target.value)}
                  />
                </div>
                <Button
                  size="xs"
                  variant="default"
                  disabled={
                    !canResolve ||
                    !environment.connected ||
                    busyAction !== null ||
                    copyNameError !== null
                  }
                  onClick={() => void handleResolveConflict("save-as-copy", trimmedCopyName)}
                >
                  {gt`Create local copy`}
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busyAction !== null}
                  onClick={() => setCopyFormOpen(false)}
                >
                  {gt`Cancel`}
                </Button>
              </div>
              {copyNameError !== null ? (
                <p role="alert" className="text-xs text-destructive">
                  {copyNameError}
                </p>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-xs font-medium text-foreground">{gt`Client-bridge sync opt-in`}</p>
          <p className="text-xs text-muted-foreground">
            {gt`Include this environment in trusted-all sync across non-peered hosts.`}
          </p>
        </div>
        <Switch
          aria-label={gt`Participate in client-bridge sync on ${{ environment: environment.label }}`}
          checked={bridgeOptIn}
          disabled={!canSetBridgeOptIn || !environment.connected || busyAction !== null}
          onCheckedChange={(checked) => void handleBridgeOptIn(checked)}
        />
      </div>

      <div className="flex flex-col gap-2 border-t border-border/60 pt-3">
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-xs font-medium text-foreground">{gt`Local CLI export`}</p>
            <p className="text-xs text-muted-foreground">{cliExportDescription}</p>
          </div>
          {tagScoped || (cliExportDisabledByStatus && exportTargets.length === 0) ? (
            <Switch
              aria-label={gt`CLI export disabled on ${{ environment: environment.label }}`}
              checked={false}
              disabled
            />
          ) : null}
        </div>

        {!tagScoped && exportTargets.length > 0 ? (
          <div className="flex flex-col gap-2 pt-1">
            {exportTargets.map((target) => (
              <div
                key={target.targetId}
                className="flex items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-medium text-foreground">{target.label}</span>
                    {target.conflict ? (
                      <Badge variant="warning" size="sm">
                        {gt`Conflict`}
                      </Badge>
                    ) : null}
                  </div>
                  <p className="truncate font-mono text-muted-foreground">{target.directory}</p>
                </div>
                <Switch
                  aria-label={gt`Export to ${{ target: target.label }} on ${{ environment: environment.label }}`}
                  checked={target.exported}
                  disabled={
                    cliExportDisabledByStatus ||
                    !canSetCliExport ||
                    !environment.connected ||
                    installedDigest === null ||
                    busyAction !== null
                  }
                  onCheckedChange={(checked) =>
                    void handleCliExportToggle(target.targetId, checked)
                  }
                />
              </div>
            ))}
          </div>
        ) : !tagScoped && !cliExportDisabledByStatus ? (
          <p className="text-xs text-muted-foreground">
            {gt`No local CLI export targets configured on this environment.`}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function SkillContentVersionsSection({
  item,
  previewEnvId,
  previewEnvLabel,
  previewInstallation,
  canReadFile,
}: {
  readonly item: WorkbenchSkillItem;
  readonly previewEnvId: EnvironmentId | null;
  readonly previewEnvLabel: string | null;
  readonly previewInstallation: SkillInstallation | undefined;
  readonly canReadFile: boolean;
}) {
  const gt = useGT();
  const resolve = useMessages();
  const overrides = useSkillsWorkbenchOverrides();
  const liveActions = useSkillActions();
  const actions = overrides?.actions ?? liveActions;

  const [selectedFile, setSelectedFile] = useState("SKILL.md");
  const [loadedPreview, setLoadedPreview] = useState<{
    readonly file: string;
    readonly files: ReadonlyArray<string>;
    readonly text: string;
    readonly truncated: boolean;
  } | null>(null);
  const [loadingFile, setLoadingFile] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [rollingBackDigest, setRollingBackDigest] = useState<SkillDigest | null>(null);
  const requestSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const canRollback = useAtomValue(
    overrides?.permissions?.canResolveConflict !== undefined
      ? overrides.permissions.canResolveConflict
        ? ALLOW_PERMISSION_ATOM
        : NO_PERMISSION_ATOM
      : previewEnvId !== null
        ? skillAtoms.resolveConflict.permissionAtom(previewEnvId)
        : NO_PERMISSION_ATOM,
  );

  const desiredDigest = item.definition.desiredRelease.value.digest;
  const localVersions = previewInstallation?.localVersions ?? [];
  const activeDigest =
    previewInstallation?.installedDigest ??
    (localVersions.includes(desiredDigest) ? desiredDigest : localVersions.at(-1)) ??
    desiredDigest;
  const capabilities = item.latestRelease?.capabilities;
  const files = loadedPreview?.files ?? [];
  const text = loadedPreview?.text ?? null;
  const truncated = loadedPreview?.truncated ?? false;
  const loading =
    loadingFile !== null ||
    (previewEnvId !== null && canReadFile && loadedPreview === null && loadError === null);

  const fetchFile = async (fileName: string) => {
    if (previewEnvId === null || !canReadFile) return;
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    setSelectedFile(fileName);
    setLoadingFile(fileName);
    setLoadError(null);
    const result = await actions.readPackageFile(
      {
        environmentId: previewEnvId,
        input: {
          skillId: item.skillId,
          digest: activeDigest,
          file: fileName,
        },
      },
      { signal: controller.signal },
    );
    if (requestSeqRef.current !== seq || controller.signal.aborted) return;
    setLoadingFile(null);
    if (result._tag === "Success") {
      setSelectedFile(result.value.file);
      setLoadedPreview({
        file: result.value.file,
        files: result.value.files,
        text: result.value.text,
        truncated: result.value.truncated,
      });
      return;
    }
    setSelectedFile(loadedPreview?.file ?? "SKILL.md");
    setLoadError(
      thrownErrorMessage(squashAtomCommandFailure(result), resolve) ??
        gt`Unable to read package file from this environment.`,
    );
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches initial SKILL.md preview via skills.readPackageFile on mount with abort and sequence guard
  useEffect(() => {
    if (previewEnvId === null || !canReadFile) return;
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    void actions
      .readPackageFile(
        {
          environmentId: previewEnvId,
          input: {
            skillId: item.skillId,
            digest: activeDigest,
            file: "SKILL.md",
          },
        },
        { signal: controller.signal },
      )
      .then((result) => {
        if (requestSeqRef.current !== seq || controller.signal.aborted) return;
        setLoadingFile(null);
        if (result._tag === "Success") {
          setSelectedFile(result.value.file);
          setLoadedPreview({
            file: result.value.file,
            files: result.value.files,
            text: result.value.text,
            truncated: result.value.truncated,
          });
          setLoadError(null);
          return;
        }
        setLoadError(
          thrownErrorMessage(squashAtomCommandFailure(result), resolve) ??
            gt`Unable to read package file from this environment.`,
        );
      });
    return () => {
      requestSeqRef.current += 1;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, [actions, activeDigest, canReadFile, gt, item.skillId, previewEnvId, resolve]);

  const handleRollback = async (digest: SkillDigest) => {
    if (previewEnvId === null || !canRollback || rollingBackDigest !== null) return;
    setRollingBackDigest(digest);
    const result = await actions.resolveConflict({
      environmentId: previewEnvId,
      input: {
        skillId: item.skillId,
        resolution: { mode: "rollback", digest },
      },
    });
    setRollingBackDigest(null);
    if (result._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Rolled back to ${{ digest: shortDigest(digest) }}`,
      });
      return;
    }
    const detail = thrownErrorMessage(squashAtomCommandFailure(result), resolve);
    toastManager.add({
      type: "error",
      title: gt`Could not roll back skill version`,
      description: detail ?? undefined,
    });
  };

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-2">
        <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
          {gt`Capabilities`}
        </h3>
        <div className="flex flex-wrap gap-2">
          {capabilities?.hasScripts ? (
            <Badge variant="warning" size="sm">
              {gt`Scripts`}
            </Badge>
          ) : null}
          {capabilities?.hasReferences ? (
            <Badge variant="secondary" size="sm">
              {gt`References`}
            </Badge>
          ) : null}
          {capabilities?.hasHooks ? (
            <Badge variant="warning" size="sm">
              {gt`Hooks`}
            </Badge>
          ) : null}
          {capabilities?.disableModelInvocation ? (
            <Badge variant="outline" size="sm">
              {gt`Manual invocation only`}
            </Badge>
          ) : null}
          {capabilities?.userInvocable === false ? (
            <Badge variant="outline" size="sm">
              {gt`Agent only`}
            </Badge>
          ) : null}
          {!capabilities ||
          (!capabilities.hasScripts &&
            !capabilities.hasReferences &&
            !capabilities.hasHooks &&
            !capabilities.disableModelInvocation &&
            capabilities.userInvocable !== false) ? (
            <span className="text-xs text-muted-foreground">{gt`Standard prompt instructions`}</span>
          ) : null}
        </div>
      </section>

      <section className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            {gt`Package files`}
          </h3>
          {previewEnvId !== null && canReadFile ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={loading}
              onClick={() => void fetchFile(selectedFile)}
            >
              <RefreshCwIcon />
              {gt`Reload`}
            </Button>
          ) : null}
        </div>

        {previewEnvId === null ? (
          <p className="text-xs text-muted-foreground">
            {gt`No online environment holds a materialized package for preview.`}
          </p>
        ) : !canReadFile ? (
          <p className="text-xs text-muted-foreground">
            {gt`Provider management permission is required to read package files.`}
          </p>
        ) : (
          <>
            {files.length > 0 ? (
              <div role="listbox" aria-label={gt`Package files`} className="flex flex-wrap gap-2">
                {files.map((fileName) => {
                  const active = fileName === selectedFile;
                  return (
                    <button
                      key={fileName}
                      type="button"
                      role="option"
                      aria-selected={active}
                      onClick={() => void fetchFile(fileName)}
                      className={cn(
                        "inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-1 font-mono text-xs transition-colors",
                        active
                          ? "border-foreground bg-foreground text-background"
                          : "border-border text-muted-foreground hover:bg-secondary hover:text-foreground",
                      )}
                    >
                      <FileTextIcon className="size-3 shrink-0" aria-hidden="true" />
                      <span>{fileName}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {loading ? (
              <p role="status" className="text-xs text-muted-foreground">
                {gt`Loading package file...`}
              </p>
            ) : loadError !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {loadError}
              </p>
            ) : text !== null ? (
              <div className="flex flex-col gap-2">
                <pre className="max-h-80 overflow-auto rounded-lg border border-border bg-muted/40 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground">
                  {text}
                </pre>
                {truncated ? (
                  <p className="text-xs text-muted-foreground">
                    {gt`Preview truncated for large file.`}
                  </p>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </section>

      <section className="flex flex-col gap-2 border-t border-border pt-4">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
            {gt`Local versions`}
          </h3>
          {previewEnvLabel ? (
            <span data-privacy="project" className="text-xs text-muted-foreground">
              {previewEnvLabel}
            </span>
          ) : null}
        </div>

        {localVersions.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {gt`No local version history recorded yet.`}
          </p>
        ) : (
          <div className="divide-y divide-border border-t border-border">
            {localVersions.map((digest) => {
              const isCurrent = digest === previewInstallation?.installedDigest;
              return (
                <div key={digest} className="flex items-center justify-between gap-3 py-2 text-xs">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-foreground">{shortDigest(digest)}</span>
                    {isCurrent ? (
                      <Badge variant="secondary" size="sm">
                        {gt`Current`}
                      </Badge>
                    ) : null}
                  </div>
                  {!isCurrent ? (
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canRollback || rollingBackDigest !== null}
                      onClick={() => void handleRollback(digest)}
                    >
                      <RotateCcwIcon />
                      {gt`Roll back`}
                    </Button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}

export function SkillDetailDrawer({
  item,
  connectedEnvironments,
  environmentLabels,
  tagRegistry,
  hideTitle = false,
}: {
  readonly item: WorkbenchSkillItem;
  readonly connectedEnvironments: ReadonlyArray<SkillWorkbenchEnvironment>;
  readonly environmentLabels?: ReadonlyMap<EnvironmentId, string> | undefined;
  readonly tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">;
  readonly hideTitle?: boolean | undefined;
}) {
  const gt = useGT();
  const overrides = useSkillsWorkbenchOverrides();

  const connectedEnvIds = connectedEnvironments.map((env) => env.environmentId);
  const envIdsKey = environmentIdsKey(connectedEnvIds);
  const useLivePolicyPermissions =
    overrides?.permissions?.canUpdatePolicy === undefined &&
    overrides?.permissions?.canUpdatePolicyByEnvironment === undefined;
  const useLiveReadPermissions =
    overrides?.permissions?.canReadPackageFile === undefined &&
    overrides?.permissions?.canReadPackageFileByEnvironment === undefined;

  const livePolicyPermissions = useAtomValue(
    skillUpdatePolicyPermissionsAtom(useLivePolicyPermissions ? envIdsKey : ""),
  );
  const liveReadPermissions = useAtomValue(
    skillReadPackageFilePermissionsAtom(useLiveReadPermissions ? envIdsKey : ""),
  );

  const writablePolicyEnvIds = new Set<EnvironmentId>();
  const readableFileEnvIds = new Set<EnvironmentId>();
  for (let index = 0; index < connectedEnvironments.length; index += 1) {
    const env = connectedEnvironments[index]!;
    if (!env.connected) continue;
    const canWritePolicy =
      overrides?.permissions?.canUpdatePolicyByEnvironment?.get(env.environmentId) ??
      overrides?.permissions?.canUpdatePolicy ??
      livePolicyPermissions[index] === true;
    if (canWritePolicy) {
      writablePolicyEnvIds.add(env.environmentId);
    }
    const canRead =
      overrides?.permissions?.canReadPackageFileByEnvironment?.get(env.environmentId) ??
      overrides?.permissions?.canReadPackageFile ??
      liveReadPermissions[index] === true;
    if (canRead) {
      readableFileEnvIds.add(env.environmentId);
    }
  }

  const policyActionEnvId = pickPreferredSkillEnvironmentId(item, connectedEnvIds, {
    writableEnvironmentIds: writablePolicyEnvIds,
    definitionEnvironmentIds: item.definitionEnvironmentIds,
  });
  const canUpdatePolicy = policyActionEnvId !== null && writablePolicyEnvIds.has(policyActionEnvId);

  const previewEnvId = pickPreferredSkillEnvironmentId(item, connectedEnvIds, {
    writableEnvironmentIds: readableFileEnvIds,
    definitionEnvironmentIds: item.definitionEnvironmentIds,
    requireMaterializedPackage: true,
  });
  const canReadPreviewFile = previewEnvId !== null && readableFileEnvIds.has(previewEnvId);
  const previewEnv =
    connectedEnvironments.find((env) => env.environmentId === previewEnvId) ?? null;
  const previewInstallation =
    previewEnvId !== null ? item.installations.get(previewEnvId) : undefined;
  const previewDesiredDigest = item.definition.desiredRelease.value.digest;
  const previewLocalVersions = previewInstallation?.localVersions ?? [];
  const previewActiveDigest =
    previewInstallation?.installedDigest ??
    (previewLocalVersions.includes(previewDesiredDigest)
      ? previewDesiredDigest
      : previewLocalVersions.at(-1)) ??
    previewDesiredDigest;
  const tagScoped = isCliExportBlockedByTagScope(item.definition);

  const visibleSyncEnvironments =
    item.kind === "local-only"
      ? connectedEnvironments.filter((env) => env.environmentId === item.originEnvironmentId)
      : connectedEnvironments;

  const scopeDraftKey = `${item.key}:${item.definition.propagation.clock.physicalMs}:${item.definition.propagation.clock.logical}:${item.definition.scope.clock.physicalMs}:${item.definition.scope.clock.logical}:${item.definition.meta.clock.physicalMs}:${item.definition.meta.clock.logical}`;

  const { name, description, source } = item.definition.meta.value;
  const tabs = [
    { id: "scope", label: gt`Scope & Propagation`, short: gt`Scope`, icon: SlidersHorizontalIcon },
    {
      id: "sync",
      label: gt`Environment Sync & CLI Export`,
      short: gt`Sync & CLI`,
      icon: RefreshCwIcon,
    },
    {
      id: "content",
      label: gt`Content & Versions`,
      short: gt`Files & versions`,
      icon: FileTextIcon,
    },
  ];

  return (
    <div
      className={cn(
        "mx-auto flex w-full max-w-5xl min-w-0 flex-col gap-4",
        hideTitle ? "px-4 pt-1 pb-6 sm:px-6" : "px-6 pt-6 pb-4 xl:px-8 xl:pt-8",
      )}
    >
      <header className="flex flex-col gap-3">
        <div className="flex items-center gap-3">
          {!hideTitle ? (
            <div className="rounded-xl bg-primary/10 p-3 text-primary">
              <BookOpenIcon className="size-6" aria-hidden="true" />
            </div>
          ) : null}
          <div className="flex min-w-0 flex-col gap-1">
            {!hideTitle ? (
              <h2 className="text-xl font-semibold tracking-tight text-foreground wrap-anywhere">
                {name}
              </h2>
            ) : null}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <span className="inline-flex min-w-0 items-center gap-1.5 wrap-anywhere">
                <PackageIcon aria-hidden="true" className="size-3.5 shrink-0" />
                {source.sourceId}
              </span>
              <Badge variant="outline" size="sm">
                <span className="font-mono">{shortDigest(previewDesiredDigest)}</span>
              </Badge>
              {source.locator ? (
                <span className="font-mono wrap-anywhere" data-privacy="project">
                  {source.locator}
                </span>
              ) : null}
            </div>
          </div>
        </div>
        {description ? (
          <p className="text-sm leading-relaxed text-foreground/85 wrap-anywhere">{description}</p>
        ) : null}
      </header>

      <Tabs.Root defaultValue="scope" className="@container">
        <Tabs.List
          activateOnFocus
          aria-label={gt`Skill details`}
          className="flex items-stretch gap-4 border-b border-border @lg:gap-6"
        >
          {tabs.map(({ id, label, short, icon: Icon }) => (
            <Tabs.Tab
              key={id}
              value={id}
              aria-label={label}
              className="flex cursor-pointer items-center justify-center gap-2 border-b-2 border-transparent py-3 text-sm font-medium text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-active:border-primary data-active:text-foreground"
            >
              <Icon className="hidden size-4 shrink-0 @sm:block" aria-hidden="true" />
              <span className="@min-[35rem]:hidden">{short}</span>
              <span className="hidden @min-[35rem]:inline">{label}</span>
            </Tabs.Tab>
          ))}
        </Tabs.List>

        <Tabs.Panel value="scope" keepMounted>
          <SkillScopePropagationSection
            key={scopeDraftKey}
            item={item}
            connectedEnvironments={connectedEnvironments}
            environmentLabels={environmentLabels}
            tagRegistry={tagRegistry}
            primaryActionEnvId={policyActionEnvId}
            writablePolicyEnvIds={writablePolicyEnvIds}
            canUpdatePolicy={canUpdatePolicy}
          />
        </Tabs.Panel>
        <Tabs.Panel value="sync" className="min-w-0 pt-4">
          {item.kind === "local-only" ? (
            <p className="pb-2 text-xs text-muted-foreground">
              {gt`This skill is set to local-only and stays isolated on its origin environment.`}
            </p>
          ) : null}
          {visibleSyncEnvironments.length === 0 ? (
            <p className="py-4 text-xs text-muted-foreground">
              {gt`No skill-sync capable environments are currently connected.`}
            </p>
          ) : (
            <div className="border-t border-border">
              {visibleSyncEnvironments.map((environment) => (
                <SkillEnvironmentSyncRow
                  key={environment.environmentId}
                  item={item}
                  environment={environment}
                  installation={item.installations.get(environment.environmentId)}
                  tagScoped={tagScoped}
                />
              ))}
            </div>
          )}
        </Tabs.Panel>
        <Tabs.Panel value="content" className="min-w-0 pt-4">
          <SkillContentVersionsSection
            key={`${item.key}:${previewEnvId ?? ""}:${previewActiveDigest}`}
            item={item}
            previewEnvId={previewEnvId}
            previewEnvLabel={previewEnv?.label ?? null}
            previewInstallation={previewInstallation}
            canReadFile={canReadPreviewFile}
          />
        </Tabs.Panel>
      </Tabs.Root>
    </div>
  );
}
