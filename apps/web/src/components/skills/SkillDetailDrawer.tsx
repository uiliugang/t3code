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
  CheckIcon,
  CopyIcon,
  FileTextIcon,
  RefreshCwIcon,
  RotateCcwIcon,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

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
  SKILL_SEGMENT_TRACK_CLASS,
  SkillPropertyRow,
  SkillTagChipContent,
  skillChoiceChipClass,
  skillSegmentClass,
} from "./SkillWorkbenchControls";
import {
  classifyWorkbenchSkillStatus,
  isCliExportBlockedByTagScope,
  pickPreferredSkillEnvironmentId,
  type WorkbenchSkillItem,
} from "./skillsWorkbench.logic";
import {
  useSkillsWorkbenchOverrides,
  type SkillWorkbenchEnvironment,
} from "./skillsWorkbenchOverrides";

export type { SkillWorkbenchEnvironment };

type DetailTab = "scope" | "sync" | "content";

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

  const initialPropagationEnvIds: ReadonlyArray<EnvironmentId> =
    initialPropagation.mode === "selected-environments"
      ? [...initialPropagation.environmentIds]
      : initialPropagation.mode === "local-only"
        ? [initialPropagation.originEnvironmentId]
        : connectedEnvironments.map((env) => env.environmentId);
  const initialEnvScopeIds: ReadonlyArray<EnvironmentId> =
    initialScope.environments.mode === "selected" ? [...initialScope.environments.ids] : [];
  const initialTagScopeIds: ReadonlyArray<TagId> =
    initialScope.tags.mode === "selected"
      ? normalizeCanonicalTagIds(initialScope.tags.ids, tagRegistry)
      : [];

  const [propagationMode, setPropagationMode] = useState<SkillPropagationPolicy["mode"]>(
    initialPropagation.mode,
  );
  const [propagationEnvIds, setPropagationEnvIds] =
    useState<ReadonlyArray<EnvironmentId>>(initialPropagationEnvIds);
  const [localOnlyOriginEnvId, setLocalOnlyOriginEnvId] = useState<EnvironmentId | null>(
    defaultLocalOnlyOriginEnvId,
  );
  const [envScopeMode, setEnvScopeMode] = useState<"all" | "selected">(
    initialScope.environments.mode,
  );
  const [envScopeIds, setEnvScopeIds] = useState<ReadonlyArray<EnvironmentId>>(initialEnvScopeIds);
  const [tagScopeMode, setTagScopeMode] = useState<"all" | "selected">(initialScope.tags.mode);
  const [tagScopeIds, setTagScopeIds] = useState<ReadonlyArray<TagId>>(initialTagScopeIds);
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

  const handleReset = () => {
    setPropagationMode(initialPropagation.mode);
    setPropagationEnvIds(initialPropagationEnvIds);
    setLocalOnlyOriginEnvId(defaultLocalOnlyOriginEnvId);
    setEnvScopeMode(initialScope.environments.mode);
    setEnvScopeIds(initialEnvScopeIds);
    setTagScopeMode(initialScope.tags.mode);
    setTagScopeIds(initialTagScopeIds);
    setPolicy(initialPolicy);
  };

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
    <div className="flex flex-col">
      <div className="divide-y divide-border/60">
        <SkillPropertyRow label={gt`Propagation policy`}>
          <div className={SKILL_SEGMENT_TRACK_CLASS}>
            {(
              [
                { value: "local-only", label: gt`Local only` },
                { value: "selected-environments", label: gt`Selected environments` },
                { value: "trusted-all", label: gt`All trusted` },
              ] as const
            ).map((option) => {
              const active = propagationMode === option.value;
              return (
                <button
                  key={option.value}
                  type="button"
                  aria-pressed={active}
                  disabled={!canUpdatePolicy || saving}
                  onClick={() => setPropagationMode(option.value)}
                  className={skillSegmentClass(active)}
                >
                  {option.label}
                </button>
              );
            })}
          </div>

          {propagationMode === "selected-environments" ? (
            <div className="flex flex-col gap-2 pt-1">
              <div className="flex flex-wrap gap-2">
                {propagationEnvOptions.map((env) => {
                  const selected = propagationEnvIds.includes(env.environmentId);
                  return (
                    <button
                      key={env.environmentId}
                      type="button"
                      aria-pressed={selected}
                      disabled={!canUpdatePolicy || saving}
                      data-privacy="project"
                      onClick={() =>
                        setPropagationEnvIds((current) =>
                          toggleIdInList(current, env.environmentId),
                        )
                      }
                      className={skillChoiceChipClass(selected)}
                    >
                      {selected ? (
                        <CheckIcon
                          className="size-3 shrink-0 text-foreground/75"
                          aria-hidden="true"
                        />
                      ) : null}
                      <span>
                        {env.offline ? gt`${{ environment: env.label }} (offline)` : env.label}
                      </span>
                    </button>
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
                      <button
                        key={env.environmentId}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={!canUpdatePolicy || saving || !selectable}
                        data-privacy="project"
                        onClick={() => setLocalOnlyOriginEnvId(env.environmentId)}
                        className={skillChoiceChipClass(selected)}
                      >
                        {selected ? (
                          <CheckIcon
                            className="size-3 shrink-0 text-foreground/75"
                            aria-hidden="true"
                          />
                        ) : null}
                        <span>
                          {env.offline ? gt`${{ environment: env.label }} (offline)` : env.label}
                        </span>
                      </button>
                    );
                  })}
                </div>
                {hasInvalidLocalOnlyOrigin ? (
                  <p role="alert" className="text-xs text-warning-foreground">
                    {gt`Select an online environment with write access that already has this skill.`}
                  </p>
                ) : (
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {gt`This skill will only remain on the selected environment; copies on other environments will be revoked.`}
                  </p>
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-1 pt-0.5">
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
                  <p className="text-xs leading-relaxed text-muted-foreground">
                    {gt`This skill will only remain on the selected environment; copies on other environments will be revoked.`}
                  </p>
                ) : null}
              </div>
            )
          ) : null}
        </SkillPropertyRow>

        <SkillPropertyRow label={gt`Environment scope`}>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              aria-pressed={envScopeMode === "all"}
              disabled={!canUpdatePolicy || saving}
              onClick={() => setEnvScopeMode("all")}
              className={skillChoiceChipClass(envScopeMode === "all")}
            >
              {envScopeMode === "all" ? (
                <CheckIcon className="size-3 shrink-0 text-foreground/75" aria-hidden="true" />
              ) : null}
              <span>{gt`All environments`}</span>
            </button>
            {envScopeOptions.map((env) => {
              const selected =
                envScopeMode === "selected" && envScopeIds.includes(env.environmentId);
              return (
                <button
                  key={env.environmentId}
                  type="button"
                  aria-pressed={selected}
                  disabled={!canUpdatePolicy || saving}
                  data-privacy="project"
                  onClick={() => {
                    if (envScopeMode === "all") {
                      setEnvScopeMode("selected");
                      setEnvScopeIds([env.environmentId]);
                      return;
                    }
                    setEnvScopeIds((current) => toggleIdInList(current, env.environmentId));
                  }}
                  className={skillChoiceChipClass(selected)}
                >
                  {selected ? (
                    <CheckIcon className="size-3 shrink-0 text-foreground/75" aria-hidden="true" />
                  ) : null}
                  <span>
                    {env.offline ? gt`${{ environment: env.label }} (offline)` : env.label}
                  </span>
                </button>
              );
            })}
          </div>
          {envScopeMode === "selected" && envScopeIds.length === 0 ? (
            <p className="text-xs text-warning-foreground">
              {gt`No environments selected; this skill will stay inactive until at least one environment is chosen.`}
            </p>
          ) : null}
        </SkillPropertyRow>

        <SkillPropertyRow label={gt`Tag group scope`}>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              aria-pressed={tagScopeMode === "all"}
              disabled={!canUpdatePolicy || saving}
              onClick={() => setTagScopeMode("all")}
              className={skillChoiceChipClass(tagScopeMode === "all")}
            >
              {tagScopeMode === "all" ? (
                <CheckIcon className="size-3 shrink-0 text-foreground/75" aria-hidden="true" />
              ) : null}
              <span>{gt`All tags`}</span>
            </button>
            {tagOptions.map((tag) => {
              const selected =
                tagScopeMode === "selected" && normalizedTagScopeIds.includes(tag.id);
              const tagEntity = tagRegistry.activeTagsById.get(tag.id);
              return (
                <button
                  key={tag.id}
                  type="button"
                  aria-pressed={selected}
                  disabled={!canUpdatePolicy || saving}
                  onClick={() => {
                    if (tagScopeMode === "all") {
                      setTagScopeMode("selected");
                      setTagScopeIds([tag.id]);
                      return;
                    }
                    setTagScopeIds(toggleIdInList(normalizedTagScopeIds, tag.id));
                  }}
                  className={skillChoiceChipClass(selected)}
                >
                  {selected ? (
                    <CheckIcon className="size-3 shrink-0 text-foreground/75" aria-hidden="true" />
                  ) : null}
                  <SkillTagChipContent label={tag.label} icon={tagEntity?.icon} />
                </button>
              );
            })}
          </div>
          {tagScopeMode === "selected" && normalizedTagScopeIds.length === 0 ? (
            <p className="text-xs text-warning-foreground">
              {gt`No tag groups selected; this skill fails closed and will not activate in any session.`}
            </p>
          ) : null}
        </SkillPropertyRow>

        <SkillPropertyRow label={gt`Update policy`}>
          <div className="w-52">
            <Select
              value={policy === "manual" ? "pinned" : policy}
              disabled={!canUpdatePolicy || saving}
              onValueChange={(next) => {
                if (next === "automatic" || next === "notify" || next === "pinned") {
                  setPolicy(next);
                }
              }}
            >
              <SelectTrigger size="sm" aria-label={gt`Update policy`}>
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
        </SkillPropertyRow>
      </div>

      <div className="mt-1 flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-5">
        {!canUpdatePolicy ? (
          <p className="text-xs text-muted-foreground">
            {gt`Full provider management access is required to change scope or propagation.`}
          </p>
        ) : isDirty ? (
          <span className="inline-flex items-center gap-2 text-xs font-medium text-foreground">
            <span aria-hidden="true" className="size-1.5 rounded-full bg-primary" />
            <span>{gt`Unsaved changes`}</span>
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">{gt`Scope is up to date`}</span>
        )}
        <div className="flex items-center gap-2">
          {isDirty && canUpdatePolicy && !saving ? (
            <Button size="sm" variant="ghost" onClick={handleReset}>
              {gt`Reset`}
            </Button>
          ) : null}
          <Button
            size="sm"
            variant={isDirty ? "default" : "secondary"}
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
      return (
        <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <span aria-hidden="true" className="size-1.5 rounded-full bg-success" />
          <span>{gt`Installed`}</span>
        </span>
      );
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
    <div data-sync-env={environment.environmentId} className="flex flex-col gap-4 py-5 first:pt-2">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-2.5">
          <span data-privacy="project" className="truncate text-sm font-medium text-foreground">
            {environment.label}
          </span>
          <EnvironmentInstallationStatus installation={installation} />
        </div>
        <span className="font-mono text-xs tabular-nums text-muted-foreground">
          {gt`Installed ${{ installed: shortDigest(installedDigest) }} · Desired ${{ desired: shortDigest(desiredDigest) }}`}
        </span>
      </div>

      {hasConflict ? (
        <div className="flex flex-col gap-3 rounded-xl border border-warning/30 bg-warning-surface px-4 py-3.5">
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
            <div className="flex flex-col gap-2 border-t border-warning/20 pt-3">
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

      <div className="flex flex-col divide-y divide-border/50">
        <div className="flex items-center justify-between gap-4 pb-3.5">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">{gt`Client-bridge sync opt-in`}</p>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {gt`Include this environment in trusted-all sync across non-peered hosts.`}
            </p>
          </div>
          <Switch
            size="sm"
            aria-label={gt`Participate in client-bridge sync on ${{ environment: environment.label }}`}
            checked={bridgeOptIn}
            disabled={!canSetBridgeOptIn || !environment.connected || busyAction !== null}
            onCheckedChange={(checked) => void handleBridgeOptIn(checked)}
          />
        </div>

        <div className="flex flex-col gap-3 pt-3.5">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <p className="text-sm font-medium text-foreground">{gt`Local CLI export`}</p>
              <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
                {cliExportDescription}
              </p>
            </div>
            {tagScoped || (cliExportDisabledByStatus && exportTargets.length === 0) ? (
              <Switch
                size="sm"
                aria-label={gt`CLI export disabled on ${{ environment: environment.label }}`}
                checked={false}
                disabled
              />
            ) : null}
          </div>

          {!tagScoped && exportTargets.length > 0 ? (
            <div className="flex flex-col divide-y divide-border/40">
              {exportTargets.map((target) => (
                <div
                  key={target.targetId}
                  className="flex items-center justify-between gap-4 py-2 first:pt-0.5 last:pb-0 text-xs"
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
                    <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground">
                      {target.directory}
                    </p>
                  </div>
                  <Switch
                    size="sm"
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
  const [copiedFile, setCopiedFile] = useState(false);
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
    setCopiedFile(false);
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

  const handleCopyFile = async () => {
    if (text === null || !navigator.clipboard) return;
    await navigator.clipboard.writeText(text);
    setCopiedFile(true);
    toastManager.add({
      type: "success",
      title: gt`Copied ${{ file: selectedFile }}`,
    });
  };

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
    <div className="flex flex-col divide-y divide-border/60">
      <SkillPropertyRow label={gt`Capabilities`}>
        <div className="flex flex-wrap items-center gap-2 sm:pt-1">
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
      </SkillPropertyRow>

      <section className="flex flex-col gap-3 py-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-foreground">{gt`Package files`}</h3>
          {previewEnvId !== null && canReadFile ? (
            <div className="flex items-center gap-1">
              {text !== null ? (
                <Button size="xs" variant="ghost" onClick={() => void handleCopyFile()}>
                  {copiedFile ? <CheckIcon /> : <CopyIcon />}
                  <span>{gt`Copy`}</span>
                </Button>
              ) : null}
              <Button
                size="xs"
                variant="ghost"
                disabled={loading}
                onClick={() => void fetchFile(selectedFile)}
              >
                <RefreshCwIcon />
                <span>{gt`Reload`}</span>
              </Button>
            </div>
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
              <div role="listbox" aria-label={gt`Package files`} className="flex flex-wrap gap-1.5">
                {files.map((fileName) => {
                  const active = fileName === selectedFile;
                  return (
                    <button
                      key={fileName}
                      type="button"
                      role="option"
                      aria-selected={active}
                      onClick={() => void fetchFile(fileName)}
                      className={cn(skillChoiceChipClass(active), "h-7 px-2.5 font-mono")}
                    >
                      <FileTextIcon className="size-3.5 shrink-0 opacity-75" aria-hidden="true" />
                      <span>{fileName}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            {loading ? (
              <p role="status" className="py-4 text-xs text-muted-foreground">
                {gt`Loading package file...`}
              </p>
            ) : loadError !== null ? (
              <p role="alert" className="text-xs text-destructive">
                {loadError}
              </p>
            ) : text !== null ? (
              <div className="flex flex-col gap-2">
                <pre className="max-h-112 overflow-auto rounded-xl border border-border/80 bg-muted/30 p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-foreground">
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

      <section className="flex flex-col gap-3 py-5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-foreground">{gt`Local versions`}</h3>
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
          <div className="divide-y divide-border/60 border-t border-border/60">
            {localVersions.map((digest) => {
              const isCurrent = digest === previewInstallation?.installedDigest;
              return (
                <div
                  key={digest}
                  className="flex items-center justify-between gap-3 py-2.5 text-xs"
                >
                  <div className="flex items-center gap-2">
                    <span className="font-mono tabular-nums text-foreground">
                      {shortDigest(digest)}
                    </span>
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
  const tabsId = useId();
  const [activeTab, setActiveTab] = useState<DetailTab>("scope");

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
  const status = classifyWorkbenchSkillStatus(item);
  const hasSyncAlert = status.conflictCount + status.localModifiedCount + status.failedCount > 0;

  const visibleSyncEnvironments =
    item.kind === "local-only"
      ? connectedEnvironments.filter((env) => env.environmentId === item.originEnvironmentId)
      : connectedEnvironments;

  const scopeDraftKey = `${item.key}:${item.definition.propagation.clock.physicalMs}:${item.definition.propagation.clock.logical}:${item.definition.scope.clock.physicalMs}:${item.definition.scope.clock.logical}:${item.definition.meta.clock.physicalMs}:${item.definition.meta.clock.logical}`;

  const tabs: ReadonlyArray<{ readonly id: DetailTab; readonly label: string }> = [
    { id: "scope", label: gt`Scope & Propagation` },
    { id: "sync", label: gt`Environment Sync & CLI Export` },
    { id: "content", label: gt`Content & Versions` },
  ];

  return (
    <div
      className={cn(
        "flex min-h-0 flex-1 flex-col",
        hideTitle ? "px-5 pt-2 pb-6 sm:px-6" : "px-6 py-6 sm:px-8 sm:py-7",
      )}
    >
      <div className="mx-auto flex w-full max-w-3xl flex-col gap-6">
        <header className="flex flex-col gap-2.5">
          {!hideTitle ? (
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-lg leading-snug font-semibold tracking-tight text-foreground wrap-anywhere">
                {item.definition.meta.value.name}
              </h2>
              <span className="shrink-0 rounded-md bg-secondary/75 px-2 py-1 font-mono text-xs leading-none tabular-nums text-muted-foreground">
                {shortDigest(item.definition.desiredRelease.value.digest)}
              </span>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            {hideTitle ? (
              <span className="shrink-0 rounded-md bg-secondary/75 px-2 py-0.5 font-mono text-xs leading-none tabular-nums text-muted-foreground">
                {shortDigest(item.definition.desiredRelease.value.digest)}
              </span>
            ) : null}
            <span>{item.definition.meta.value.source.sourceId}</span>
            {item.definition.meta.value.source.locator ? (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono wrap-anywhere">
                  {item.definition.meta.value.source.locator}
                </span>
              </>
            ) : null}
          </div>

          {item.definition.meta.value.description ? (
            <p className="max-w-[68ch] text-sm leading-relaxed text-muted-foreground">
              {item.definition.meta.value.description}
            </p>
          ) : null}
        </header>

        <div
          role="tablist"
          aria-label={gt`Skill details`}
          className="flex shrink-0 items-center gap-4 overflow-x-auto border-b border-border/70 [scrollbar-width:none] sm:gap-6 [&::-webkit-scrollbar]:hidden"
        >
          {tabs.map((tab, index) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`${tabsId}-${tab.id}`}
                aria-selected={selected}
                aria-controls={`${tabsId}-${tab.id}-panel`}
                tabIndex={selected ? 0 : -1}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={(event) => {
                  const offset =
                    event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
                  if (!offset) return;
                  event.preventDefault();
                  const next = tabs[(index + offset + tabs.length) % tabs.length]!;
                  setActiveTab(next.id);
                  (
                    event.currentTarget.parentElement?.children[
                      (index + offset + tabs.length) % tabs.length
                    ] as HTMLElement | undefined
                  )?.focus();
                }}
                className={cn(
                  "-mb-px inline-flex shrink-0 cursor-pointer items-center gap-1.5 border-b-2 pt-1 pb-3 text-sm font-medium whitespace-nowrap transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                  selected
                    ? "border-foreground text-foreground"
                    : "border-transparent text-muted-foreground hover:text-foreground",
                )}
              >
                <span>{tab.label}</span>
                {tab.id === "sync" && hasSyncAlert ? (
                  <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
                ) : null}
              </button>
            );
          })}
        </div>

        {activeTab === "scope" ? (
          <div
            role="tabpanel"
            id={`${tabsId}-scope-panel`}
            aria-labelledby={`${tabsId}-scope`}
            className="min-w-0"
          >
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
          </div>
        ) : null}

        {activeTab === "sync" ? (
          <div
            role="tabpanel"
            id={`${tabsId}-sync-panel`}
            aria-labelledby={`${tabsId}-sync`}
            className="flex min-w-0 flex-col"
          >
            {item.kind === "local-only" ? (
              <p className="pb-3 text-xs leading-relaxed text-muted-foreground">
                {gt`This skill is set to local-only and stays isolated on its origin environment.`}
              </p>
            ) : null}
            {visibleSyncEnvironments.length === 0 ? (
              <p className="py-4 text-xs text-muted-foreground">
                {gt`No skill-sync capable environments are currently connected.`}
              </p>
            ) : (
              <div className="divide-y divide-border/70">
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
          </div>
        ) : null}

        {activeTab === "content" ? (
          <div
            role="tabpanel"
            id={`${tabsId}-content-panel`}
            aria-labelledby={`${tabsId}-content`}
            className="min-w-0"
          >
            <SkillContentVersionsSection
              key={`${item.key}:${previewEnvId ?? ""}:${previewActiveDigest}`}
              item={item}
              previewEnvId={previewEnvId}
              previewEnvLabel={previewEnv?.label ?? null}
              previewInstallation={previewInstallation}
              canReadFile={canReadPreviewFile}
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
