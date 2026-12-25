import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  buildTagScopeOptions,
  normalizeCanonicalTagIds,
} from "@t3tools/client-runtime/state/skills";
import type { MergedTagRegistry } from "@t3tools/client-runtime/state/tags";
import type {
  EnvironmentId,
  SkillDigest,
  SkillId,
  SkillInstallation,
  SkillPropagationPolicy,
  SkillScope,
  SkillUpdatePolicy,
  TagId,
} from "@t3tools/contracts";
import { skillTargetGroups } from "@t3tools/shared/skillsUi";
import { Atom } from "effect/reactivity";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { View } from "react-native";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { ControlPill } from "../../components/ui/ControlPill";
import * as Dialog from "../../components/ui/Dialog";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { Menu } from "../../components/ui/Menu";
import { Notice } from "../../components/ui/Notice";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Sheet } from "../../components/ui/Sheet";
import { SheetScrollView } from "../../components/ui/SheetScrollView";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  skillAtoms,
  skillEnvironmentIdsKey,
  skillReadPackageFilePermissionsAtom,
  skillUpdatePolicyPermissionsAtom,
  useSkillActions,
} from "../../state/skills";
import {
  buildDefaultCopySkillName,
  canSelectLocalOnlyOriginEnvironment,
  getCliExportBlockReason,
  hasEmptySelectedPropagation,
  mergeEnvironmentChipOptions,
  pickPreferredSkillEnvironmentId,
  propagationDraftEquals,
  resolveLocalOnlyOriginOptions,
  resolvePolicyUpdateEnvironmentId,
  resolvePreviewPackageDigest,
  scopeDraftEquals,
  shortSkillDigest,
  toggleIdInList,
  validateCopySkillName,
  type MobileSkillEnvironmentSummary,
  type MobileSkillItem,
} from "./skillsMobile.logic";

type DetailTab = "scope" | "sync" | "content";

type ScopeFeedback = {
  readonly tone: "default" | "danger";
  readonly message: string;
};

const NO_PERMISSION_ATOM = Atom.make(false).pipe(Atom.withLabel("mobile-skill-detail:no-perm"));

function StatusPill(props: {
  readonly label: string;
  readonly tone: "warning" | "danger" | "muted";
}) {
  const containerClassName =
    props.tone === "danger" ? "bg-danger" : props.tone === "warning" ? "bg-warning" : "bg-subtle";
  const textClassName =
    props.tone === "danger"
      ? "text-danger-foreground"
      : props.tone === "warning"
        ? "text-warning-foreground"
        : "text-foreground-muted";
  return (
    <View className={`rounded-full px-2.5 py-0.5 ${containerClassName}`}>
      <Text className={`text-xs font-t3-medium ${textClassName}`}>{props.label}</Text>
    </View>
  );
}

function EnvironmentInstallationStatus(props: {
  readonly installation: SkillInstallation | undefined;
}) {
  const gt = useGT();
  const { installation } = props;
  if (installation === undefined) {
    return <Text className="text-xs text-foreground-muted">{gt`Not materialized`}</Text>;
  }
  switch (installation.status) {
    case "installed":
      return <Text className="text-xs text-foreground-muted">{gt`Installed`}</Text>;
    case "not-in-scope":
      return <Text className="text-xs text-foreground-muted">{gt`Not in scope`}</Text>;
    case "metadata-only":
      return <Text className="text-xs text-foreground-muted">{gt`Metadata only`}</Text>;
    case "version-conflict":
      return <StatusPill label={gt`Version conflict`} tone="warning" />;
    case "local-modified":
      return <StatusPill label={gt`Local modified`} tone="warning" />;
    case "pending-tags":
      return <StatusPill label={gt`Pending tags`} tone="warning" />;
    case "waiting-transfer":
      return <StatusPill label={gt`Waiting transfer`} tone="muted" />;
    case "downloading":
      return <StatusPill label={gt`Syncing`} tone="muted" />;
    case "source-unreachable":
      return <StatusPill label={gt`Source unreachable`} tone="danger" />;
    case "failed":
      return <StatusPill label={gt`Failed`} tone="danger" />;
  }
}

function SkillScopeSection(props: {
  readonly item: MobileSkillItem;
  readonly connectedEnvironments: ReadonlyArray<MobileSkillEnvironmentSummary>;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">;
  readonly primaryActionEnvId: EnvironmentId | null;
  readonly writablePolicyEnvIds: ReadonlySet<EnvironmentId>;
  readonly canUpdatePolicy: boolean;
  readonly feedback: ScopeFeedback | null;
  readonly onFeedbackChange: (feedback: ScopeFeedback | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const actions = useSkillActions();
  const {
    item,
    connectedEnvironments,
    environmentLabels,
    tagRegistry,
    feedback,
    onFeedbackChange,
  } = props;

  const initialPropagation = item.definition.propagation.value;
  const initialScope = item.definition.scope.value;
  const initialPolicy = item.definition.meta.value.policy;
  const isEligibleLocalOnlyOrigin = (envId: EnvironmentId): boolean =>
    canSelectLocalOnlyOriginEnvironment({
      item,
      environmentId: envId,
      connectedEnvironments,
      writablePolicyEnvIds: props.writablePolicyEnvIds,
    });
  const defaultLocalOnlyOriginEnvId =
    initialPropagation.mode === "local-only"
      ? initialPropagation.originEnvironmentId
      : props.primaryActionEnvId !== null && isEligibleLocalOnlyOrigin(props.primaryActionEnvId)
        ? props.primaryActionEnvId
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
  const localOnlyEnvOptions = resolveLocalOnlyOriginOptions(
    item,
    connectedEnvironments,
    effectiveLocalOnlyOriginEnvId,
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
        ? (environmentLabels.get(effectiveLocalOnlyOriginEnvId) ?? effectiveLocalOnlyOriginEnvId)
        : null;

  const emptySelectedPropagation = hasEmptySelectedPropagation(propagationMode, propagationEnvIds);
  const saveEnvironmentId = resolvePolicyUpdateEnvironmentId({
    item,
    propagationMode,
    localOnlyOriginEnvId: effectiveLocalOnlyOriginEnvId,
    primaryActionEnvId: props.primaryActionEnvId,
    connectedEnvironments,
    writablePolicyEnvIds: props.writablePolicyEnvIds,
  });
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

  const policyLabel = (value: SkillUpdatePolicy): string => {
    switch (value) {
      case "automatic":
        return gt`Automatic updates`;
      case "notify":
        return gt`Manual updates`;
      case "manual":
      case "pinned":
        return gt`No updates`;
    }
  };

  const handleSave = async () => {
    if (
      saveEnvironmentId === null ||
      !props.canUpdatePolicy ||
      saving ||
      emptySelectedPropagation
    ) {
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
    onFeedbackChange(null);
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
      onFeedbackChange({ tone: "default", message: gt`Scope updated` });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      const detail = errorDisplayMessage(squashAtomCommandFailure(result), m);
      onFeedbackChange({
        tone: "danger",
        message: detail ?? gt`Could not update skill scope`,
      });
    }
  };

  const disabled = !props.canUpdatePolicy || saving;

  return (
    <View className="gap-5">
      {feedback !== null ? (
        feedback.tone === "danger" ? (
          <ErrorBanner message={feedback.message} />
        ) : (
          <Notice message={feedback.message} onDismiss={() => onFeedbackChange(null)} />
        )
      ) : null}

      <View className="gap-2">
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          {gt`Propagation policy`}
        </Text>
        <View className="flex-row flex-wrap gap-2">
          {(
            [
              { value: "local-only", label: gt`Local only` },
              { value: "selected-environments", label: gt`Selected environments` },
              { value: "trusted-all", label: gt`All trusted` },
            ] as const
          ).map((option) => (
            <Chip
              key={option.value}
              label={option.label}
              selected={propagationMode === option.value}
              disabled={disabled}
              onPress={() => {
                onFeedbackChange(null);
                setPropagationMode(option.value);
              }}
            />
          ))}
        </View>
        {propagationMode === "selected-environments" ? (
          <View className="gap-2 pt-1">
            <View className="flex-row flex-wrap gap-2">
              {propagationEnvOptions.map((env) => {
                const selected = propagationEnvIds.includes(env.environmentId);
                return (
                  <Chip
                    key={env.environmentId}
                    label={env.offline ? gt`${{ environment: env.label }} (offline)` : env.label}
                    selected={selected}
                    disabled={disabled}
                    onPress={() => {
                      onFeedbackChange(null);
                      setPropagationEnvIds((current) => toggleIdInList(current, env.environmentId));
                    }}
                  />
                );
              })}
            </View>
            {emptySelectedPropagation ? (
              <Notice
                tone="warning"
                icon="exclamationmark.triangle"
                message={gt`Select at least one environment for selected-environments propagation.`}
              />
            ) : null}
          </View>
        ) : null}
        {propagationMode === "local-only" ? (
          item.kind === "shared" && localOnlyEnvOptions.length > 1 ? (
            <View className="gap-2 pt-1">
              <Text className="text-xs font-t3-medium text-foreground-muted">
                {gt`Origin environment`}
              </Text>
              <View className="flex-row flex-wrap gap-2">
                {localOnlyEnvOptions.map((env) => {
                  const selected = effectiveLocalOnlyOriginEnvId === env.environmentId;
                  const selectable = isEligibleLocalOnlyOrigin(env.environmentId);
                  return (
                    <Chip
                      key={env.environmentId}
                      label={env.offline ? gt`${{ environment: env.label }} (offline)` : env.label}
                      selected={selected}
                      disabled={disabled || !selectable}
                      onPress={() => {
                        onFeedbackChange(null);
                        setLocalOnlyOriginEnvId(env.environmentId);
                      }}
                    />
                  );
                })}
              </View>
              {hasInvalidLocalOnlyOrigin ? (
                <Notice
                  tone="warning"
                  icon="exclamationmark.triangle"
                  message={gt`Select an online environment with write access that already has this skill.`}
                />
              ) : (
                <Text className="text-xs text-foreground-muted">
                  {gt`This skill will only remain on the selected environment; copies on other environments will be revoked.`}
                </Text>
              )}
            </View>
          ) : (
            <View className="gap-1 pt-1">
              {originEnvName !== null ? (
                <Text className="text-xs text-foreground-muted">
                  {gt`Origin environment: ${{ environment: originEnvName }}`}
                </Text>
              ) : null}
              {hasInvalidLocalOnlyOrigin ? (
                <Notice
                  tone="warning"
                  icon="exclamationmark.triangle"
                  message={gt`Select an online environment with write access that already has this skill.`}
                />
              ) : item.kind === "shared" ? (
                <Text className="text-xs text-foreground-muted">
                  {gt`This skill will only remain on the selected environment; copies on other environments will be revoked.`}
                </Text>
              ) : null}
            </View>
          )
        ) : null}
      </View>

      <View className="gap-2 border-t border-border-subtle pt-4">
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          {gt`Environment scope`}
        </Text>
        <View className="flex-row flex-wrap gap-2">
          <Chip
            label={gt`All environments`}
            selected={envScopeMode === "all"}
            disabled={disabled}
            onPress={() => {
              onFeedbackChange(null);
              setEnvScopeMode("all");
            }}
          />
          {envScopeOptions.map((env) => {
            const selected = envScopeMode === "selected" && envScopeIds.includes(env.environmentId);
            return (
              <Chip
                key={env.environmentId}
                label={env.offline ? gt`${{ environment: env.label }} (offline)` : env.label}
                selected={selected}
                disabled={disabled}
                onPress={() => {
                  onFeedbackChange(null);
                  if (envScopeMode === "all") {
                    setEnvScopeMode("selected");
                    setEnvScopeIds([env.environmentId]);
                    return;
                  }
                  setEnvScopeIds((current) => toggleIdInList(current, env.environmentId));
                }}
              />
            );
          })}
        </View>
        {envScopeMode === "selected" && envScopeIds.length === 0 ? (
          <Text className="text-xs text-warning-foreground">
            {gt`No environments selected; this skill will stay inactive until at least one environment is chosen.`}
          </Text>
        ) : null}
      </View>

      <View className="gap-2 border-t border-border-subtle pt-4">
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          {gt`Tag group scope`}
        </Text>
        <View className="flex-row flex-wrap gap-2">
          <Chip
            label={gt`All tags`}
            selected={tagScopeMode === "all"}
            disabled={disabled}
            onPress={() => {
              onFeedbackChange(null);
              setTagScopeMode("all");
            }}
          />
          {tagOptions.map((tag) => {
            const selected = tagScopeMode === "selected" && normalizedTagScopeIds.includes(tag.id);
            return (
              <Chip
                key={tag.id}
                label={tag.label}
                selected={selected}
                disabled={disabled}
                onPress={() => {
                  onFeedbackChange(null);
                  if (tagScopeMode === "all") {
                    setTagScopeMode("selected");
                    setTagScopeIds([tag.id]);
                    return;
                  }
                  setTagScopeIds(toggleIdInList(normalizedTagScopeIds, tag.id));
                }}
              />
            );
          })}
        </View>
        {tagScopeMode === "selected" && normalizedTagScopeIds.length === 0 ? (
          <Text className="text-xs text-warning-foreground">
            {gt`No tag groups selected; this skill fails closed and will not activate in any session.`}
          </Text>
        ) : null}
      </View>

      <View className="gap-2 border-t border-border-subtle pt-4">
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          {gt`Update policy`}
        </Text>
        <View className="self-start">
          <Menu
            actions={(["automatic", "notify", "pinned"] as const).map((option) => ({
              id: option,
              title: policyLabel(option),
              state: (policy === "manual" ? "pinned" : policy) === option ? "on" : "off",
              attributes: { disabled },
            }))}
            onPressAction={({ nativeEvent }) => {
              if (disabled) return;
              const next = nativeEvent.event;
              if (next === "automatic" || next === "notify" || next === "pinned") {
                onFeedbackChange(null);
                setPolicy(next);
              }
            }}
          >
            <ControlPill
              label={policyLabel(policy)}
              accessibilityLabel={gt`Update policy`}
              disabled={disabled}
            />
          </Menu>
        </View>
      </View>

      <View className="gap-3 border-t border-border-subtle pt-4">
        {!props.canUpdatePolicy ? (
          <Text className="text-xs text-foreground-muted">
            {gt`Full provider management access is required to change scope or propagation.`}
          </Text>
        ) : (
          <Text className="text-xs text-foreground-muted">
            {isDirty ? gt`Unsaved changes` : gt`Scope is up to date`}
          </Text>
        )}
        <Button
          label={saving ? gt`Saving…` : gt`Save scope`}
          tone="primary"
          fullWidth
          loading={saving}
          disabled={
            !props.canUpdatePolicy ||
            !isDirty ||
            saving ||
            saveEnvironmentId === null ||
            emptySelectedPropagation
          }
          onPress={() => void handleSave()}
        />
      </View>
    </View>
  );
}

function SkillEnvironmentSyncRow(props: {
  readonly item: MobileSkillItem;
  readonly environment: MobileSkillEnvironmentSummary;
  readonly installation: SkillInstallation | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const actions = useSkillActions();
  const { item, environment, installation } = props;

  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [copyFormOpen, setCopyFormOpen] = useState(false);
  const [copyName, setCopyName] = useState(() =>
    buildDefaultCopySkillName(item.definition.meta.value.name),
  );
  const [rowError, setRowError] = useState<string | null>(null);
  const [rowSuccess, setRowSuccess] = useState<string | null>(null);

  const canResolve = useAtomValue(
    skillAtoms.resolveConflict.permissionAtom(environment.environmentId),
  );
  const canSetCliExport = useAtomValue(
    skillAtoms.setCliExport.permissionAtom(environment.environmentId),
  );
  const canSetBridgeOptIn = useAtomValue(
    skillAtoms.setBridgeOptIn.permissionAtom(environment.environmentId),
  );
  const bridgeOptIn =
    useAtomValue(serverEnvironment.settingsValueAtom(environment.environmentId))
      ?.skillSyncBridgeOptIn === true;

  const legacySnapshotQuery = useEnvironmentQuery(
    environment.connected
      ? serverEnvironment.skills({ environmentId: environment.environmentId, input: {} })
      : null,
  );
  const legacySnapshot = legacySnapshotQuery.data;

  const desiredDigest = item.definition.desiredRelease.value.digest;
  const installedDigest = installation?.installedDigest ?? null;
  const hasConflict =
    installation?.status === "version-conflict" || installation?.status === "local-modified";
  const cliExportBlockReason = getCliExportBlockReason(item.definition, installation);
  const copyNameValidation = validateCopySkillName(copyName);
  const copyNameError =
    copyNameValidation === "empty"
      ? gt`Enter a name for the local copy.`
      : copyNameValidation === "invalid"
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
    if (mode === "save-as-copy" && validateCopySkillName(newName ?? "") !== null) {
      return;
    }
    setBusyAction(mode);
    setRowError(null);
    setRowSuccess(null);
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
      if (mode === "save-as-copy") setCopyFormOpen(false);
      setRowSuccess(
        mode === "publish-local"
          ? gt`Published local changes`
          : mode === "accept-remote"
            ? gt`Accepted remote version`
            : gt`Saved local copy`,
      );
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      setRowError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Could not resolve conflict`,
      );
    }
  };

  const handleBridgeOptIn = async (checked: boolean) => {
    if (!canSetBridgeOptIn || !environment.connected || busyAction !== null) return;
    setBusyAction("bridge-opt-in");
    setRowError(null);
    const result = await actions.setBridgeOptIn({
      environmentId: environment.environmentId,
      input: { skillSyncBridgeOptIn: checked },
    });
    setBusyAction(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setRowError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not update sync participation`,
      );
    }
  };

  const handleCliExportToggle = async (targetId: string, enabled: boolean) => {
    if (
      cliExportBlockReason !== null ||
      !canSetCliExport ||
      !environment.connected ||
      busyAction !== null
    ) {
      return;
    }
    setBusyAction(`cli:${targetId}`);
    setRowError(null);
    const result = await actions.setCliExport({
      environmentId: environment.environmentId,
      input: {
        skillId: item.skillId,
        targetId,
        enabled,
      },
    });
    setBusyAction(null);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      setRowError(
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? gt`Could not update CLI export`,
      );
    }
  };

  const cliExportDescription =
    cliExportBlockReason === "tag-scoped"
      ? gt`CLI export is disabled for tag-scoped skills because external CLIs cannot enforce tag group isolation.`
      : cliExportBlockReason === "not-in-scope"
        ? gt`CLI export is disabled because this skill is not in scope on this environment.`
        : cliExportBlockReason === "metadata-only"
          ? gt`CLI export is disabled because this environment holds metadata only without a materialized package.`
          : gt`Copy this skill to external terminal CLI directories while keeping T3 sessions deduplicated.`;

  return (
    <View className="gap-3 border-t border-border-subtle py-4">
      <View className="flex-row items-center justify-between gap-2">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-sm font-t3-bold text-foreground" numberOfLines={1}>
            {environment.label}
          </Text>
          <Text className="font-mono text-xs text-foreground-muted">
            {gt`Installed ${{ installed: shortSkillDigest(installedDigest) }} · Desired ${{ desired: shortSkillDigest(desiredDigest) }}`}
          </Text>
        </View>
        <EnvironmentInstallationStatus installation={installation} />
      </View>

      {rowError !== null ? <ErrorBanner message={rowError} /> : null}
      {rowSuccess !== null ? (
        <Notice message={rowSuccess} onDismiss={() => setRowSuccess(null)} />
      ) : null}

      {hasConflict ? (
        <View className="gap-3 rounded-2xl border border-warning-border bg-warning px-3.5 py-3">
          <View className="flex-row items-start gap-2">
            <View className="pt-0.5">
              <SymbolView
                name="exclamationmark.triangle"
                size={15}
                tintColorClassName="accent-warning-foreground"
              />
            </View>
            <Text className="min-w-0 flex-1 text-xs font-t3-medium text-warning-foreground">
              {installation?.status === "local-modified"
                ? gt`Local edits differ from the synced release.`
                : gt`Concurrent releases diverged across environments.`}
            </Text>
          </View>
          <View className="flex-row flex-wrap gap-2">
            <Button
              label={gt`Publish local`}
              tone="primary"
              size="compact"
              loading={busyAction === "publish-local"}
              disabled={!canResolve || !environment.connected || busyAction !== null}
              onPress={() => void handleResolveConflict("publish-local")}
            />
            <Button
              label={gt`Accept remote`}
              tone="secondary"
              size="compact"
              loading={busyAction === "accept-remote"}
              disabled={!canResolve || !environment.connected || busyAction !== null}
              onPress={() => void handleResolveConflict("accept-remote")}
            />
            <Button
              label={gt`Save as copy`}
              tone="secondary"
              size="compact"
              disabled={!canResolve || !environment.connected || busyAction !== null}
              onPress={() => {
                setCopyName(buildDefaultCopySkillName(item.definition.meta.value.name));
                setCopyFormOpen((open) => !open);
              }}
            />
          </View>
          {copyFormOpen ? (
            <View className="gap-2 border-t border-warning-border pt-3">
              <AppTextInput
                accessibilityLabel={gt`Local copy name`}
                placeholder={buildDefaultCopySkillName(item.definition.meta.value.name)}
                value={copyName}
                editable={canResolve && environment.connected && busyAction === null}
                autoCapitalize="none"
                autoCorrect={false}
                onChangeText={setCopyName}
              />
              {copyNameError !== null ? (
                <Text accessibilityRole="alert" className="text-xs text-danger-foreground">
                  {copyNameError}
                </Text>
              ) : null}
              <View className="flex-row flex-wrap gap-2">
                <Button
                  label={gt`Create local copy`}
                  tone="primary"
                  size="compact"
                  loading={busyAction === "save-as-copy"}
                  disabled={
                    !canResolve ||
                    !environment.connected ||
                    busyAction !== null ||
                    copyNameError !== null
                  }
                  onPress={() => void handleResolveConflict("save-as-copy", copyName)}
                />
                <Button
                  label={gt`Cancel`}
                  tone="secondary"
                  size="compact"
                  disabled={busyAction !== null}
                  onPress={() => setCopyFormOpen(false)}
                />
              </View>
            </View>
          ) : null}
        </View>
      ) : null}

      <View className="flex-row items-center justify-between gap-3">
        <View className="min-w-0 flex-1 gap-0.5">
          <Text className="text-xs font-t3-medium text-foreground">
            {gt`Client-bridge sync opt-in`}
          </Text>
          <Text className="text-xs text-foreground-muted">
            {gt`Include this environment in trusted-all sync across non-peered hosts.`}
          </Text>
        </View>
        <ThemedSwitch
          accessibilityLabel={gt`Participate in client-bridge sync on ${{ environment: environment.label }}`}
          value={bridgeOptIn}
          disabled={!canSetBridgeOptIn || !environment.connected || busyAction !== null}
          onValueChange={(checked) => void handleBridgeOptIn(checked)}
        />
      </View>

      <View className="gap-2 border-t border-border-subtle pt-3">
        <View className="flex-row items-center justify-between gap-3">
          <View className="min-w-0 flex-1 gap-0.5">
            <Text className="text-xs font-t3-medium text-foreground">{gt`Local CLI export`}</Text>
            <Text className="text-xs text-foreground-muted">{cliExportDescription}</Text>
          </View>
          {cliExportBlockReason !== null ? (
            <ThemedSwitch
              accessibilityLabel={gt`CLI export disabled on ${{ environment: environment.label }}`}
              value={false}
              disabled
            />
          ) : null}
        </View>

        {cliExportBlockReason === null && exportTargets.length > 0 ? (
          <View className="gap-2.5 pt-1">
            {exportTargets.map((target) => (
              <View key={target.targetId} className="flex-row items-center justify-between gap-3">
                <View className="min-w-0 flex-1 gap-0.5">
                  <View className="flex-row items-center gap-2">
                    <Text
                      className="min-w-0 shrink text-xs font-t3-medium text-foreground"
                      numberOfLines={1}
                    >
                      {target.label}
                    </Text>
                    {target.conflict ? <StatusPill label={gt`Conflict`} tone="warning" /> : null}
                  </View>
                  <Text className="font-mono text-xs text-foreground-muted" numberOfLines={1}>
                    {target.directory}
                  </Text>
                </View>
                <ThemedSwitch
                  accessibilityLabel={gt`Export to ${{ target: target.label }} on ${{ environment: environment.label }}`}
                  value={target.exported}
                  disabled={
                    !canSetCliExport ||
                    !environment.connected ||
                    installedDigest === null ||
                    busyAction !== null
                  }
                  onValueChange={(checked) => void handleCliExportToggle(target.targetId, checked)}
                />
              </View>
            ))}
          </View>
        ) : cliExportBlockReason === null ? (
          <Text className="text-xs text-foreground-muted">
            {gt`No local CLI export targets configured on this environment.`}
          </Text>
        ) : null}
      </View>
    </View>
  );
}

function SkillContentPreviewSection(props: {
  readonly item: MobileSkillItem;
  readonly previewEnvId: EnvironmentId | null;
  readonly previewEnvLabel: string | null;
  readonly previewInstallation: SkillInstallation | undefined;
  readonly activeDigest: SkillDigest;
  readonly canReadFile: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const actions = useSkillActions();
  const { item, previewEnvId, previewEnvLabel, previewInstallation, activeDigest, canReadFile } =
    props;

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
  const [rollbackNotice, setRollbackNotice] = useState<{
    readonly tone: "default" | "danger";
    readonly message: string;
  } | null>(null);

  const requestSeqRef = useRef(0);
  const abortControllerRef = useRef<AbortController | null>(null);

  const canRollback = useAtomValue(
    previewEnvId !== null
      ? skillAtoms.resolveConflict.permissionAtom(previewEnvId)
      : NO_PERMISSION_ATOM,
  );

  const capabilities = item.latestRelease?.capabilities;
  const localVersions = previewInstallation?.localVersions ?? [];
  const files = loadedPreview?.files ?? [];
  const text = loadedPreview?.text ?? null;
  const truncated = loadedPreview?.truncated ?? false;
  const loading =
    loadingFile !== null ||
    (previewEnvId !== null && canReadFile && loadedPreview === null && loadError === null);

  const runReadPackageFile = useEffectEvent(
    (
      envId: EnvironmentId,
      skillId: SkillId,
      digest: SkillDigest,
      fileName: string,
      signal: AbortSignal,
    ) =>
      actions.readPackageFile(
        {
          environmentId: envId,
          input: { skillId, digest, file: fileName },
        },
        { signal },
      ),
  );

  const formatReadFailure = useEffectEvent((interrupted: boolean, cause: unknown): string =>
    interrupted
      ? gt`Package file request was interrupted. Tap Reload to try again.`
      : (errorDisplayMessage(cause, m) ?? gt`Unable to read package file from this environment.`),
  );

  const fetchFile = async (fileName: string) => {
    if (previewEnvId === null || !canReadFile) return;
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const fallbackFile = loadedPreview?.file ?? "SKILL.md";
    setSelectedFile(fileName);
    setLoadingFile(fileName);
    setLoadError(null);
    const result = await runReadPackageFile(
      previewEnvId,
      item.skillId,
      activeDigest,
      fileName,
      controller.signal,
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
    const interrupted = isAtomCommandInterrupted(result);
    setSelectedFile(fallbackFile);
    setLoadError(
      formatReadFailure(interrupted, interrupted ? null : squashAtomCommandFailure(result)),
    );
  };

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads initial SKILL.md preview via skills.readPackageFile with sequence and AbortController race guard
  useEffect(() => {
    if (previewEnvId === null || !canReadFile) return;
    requestSeqRef.current += 1;
    const seq = requestSeqRef.current;
    abortControllerRef.current?.abort();
    const controller = new AbortController();
    abortControllerRef.current = controller;

    void runReadPackageFile(
      previewEnvId,
      item.skillId,
      activeDigest,
      "SKILL.md",
      controller.signal,
    ).then((result) => {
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
      const interrupted = isAtomCommandInterrupted(result);
      setSelectedFile("SKILL.md");
      setLoadError(
        formatReadFailure(interrupted, interrupted ? null : squashAtomCommandFailure(result)),
      );
    });
    return () => {
      requestSeqRef.current += 1;
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, [activeDigest, canReadFile, item.skillId, previewEnvId]);

  const executeRollback = async (digest: SkillDigest) => {
    if (previewEnvId === null || !canRollback || rollingBackDigest !== null) return;
    setRollingBackDigest(digest);
    setRollbackNotice(null);
    const result = await actions.resolveConflict({
      environmentId: previewEnvId,
      input: {
        skillId: item.skillId,
        resolution: { mode: "rollback", digest },
      },
    });
    setRollingBackDigest(null);
    if (result._tag === "Success") {
      setRollbackNotice({
        tone: "default",
        message: gt`Rolled back to ${{ digest: shortSkillDigest(digest) }}`,
      });
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      setRollbackNotice({
        tone: "danger",
        message:
          errorDisplayMessage(squashAtomCommandFailure(result), m) ??
          gt`Could not roll back skill version`,
      });
    }
  };

  const confirmRollback = (digest: SkillDigest) => {
    Dialog.confirm({
      title: gt`Roll back to ${{ digest: shortSkillDigest(digest) }}?`,
      message: gt`This restores the selected local version as the desired release.`,
      confirmText: gt`Roll back`,
      cancelText: gt`Cancel`,
      onConfirm: () => {
        void executeRollback(digest);
      },
    });
  };

  const hasSpecialCapabilities = Boolean(
    capabilities &&
    (capabilities.hasScripts ||
      capabilities.hasReferences ||
      capabilities.hasHooks ||
      capabilities.disableModelInvocation ||
      capabilities.userInvocable === false),
  );

  return (
    <View className="gap-5">
      <View className="gap-2">
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          {gt`Capabilities`}
        </Text>
        <View className="flex-row flex-wrap gap-2">
          {capabilities?.hasScripts ? <StatusPill label={gt`Scripts`} tone="warning" /> : null}
          {capabilities?.hasReferences ? <StatusPill label={gt`References`} tone="muted" /> : null}
          {capabilities?.hasHooks ? <StatusPill label={gt`Hooks`} tone="warning" /> : null}
          {capabilities?.disableModelInvocation ? (
            <StatusPill label={gt`Manual invocation only`} tone="muted" />
          ) : null}
          {capabilities?.userInvocable === false ? (
            <StatusPill label={gt`Agent only`} tone="muted" />
          ) : null}
          {!hasSpecialCapabilities ? (
            <Text className="text-xs text-foreground-muted">{gt`Standard prompt instructions`}</Text>
          ) : null}
        </View>
      </View>

      <View className="gap-3 border-t border-border-subtle pt-4">
        <View className="flex-row items-center justify-between gap-2">
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            {gt`Package files`}
          </Text>
          {previewEnvId !== null && canReadFile ? (
            <ControlPill
              label={gt`Reload`}
              icon="arrow.clockwise"
              disabled={loading}
              onPress={() => void fetchFile(selectedFile)}
            />
          ) : null}
        </View>

        {previewEnvId === null ? (
          <Notice message={gt`No online environment holds a materialized package for preview.`} />
        ) : !canReadFile ? (
          <Notice message={gt`Provider management permission is required to read package files.`} />
        ) : (
          <View className="gap-3">
            {files.length > 0 ? (
              <View className="flex-row flex-wrap gap-2">
                {files.map((fileName) => (
                  <Chip
                    key={fileName}
                    size="small"
                    icon="doc.text"
                    label={fileName}
                    selected={fileName === selectedFile}
                    onPress={() => void fetchFile(fileName)}
                  />
                ))}
              </View>
            ) : null}

            {loading ? (
              <View className="flex-row items-center gap-2 py-4">
                <AppActivityIndicator size="small" />
                <Text className="text-xs text-foreground-muted">{gt`Loading package file…`}</Text>
              </View>
            ) : loadError !== null ? (
              <ErrorBanner message={loadError} />
            ) : text !== null ? (
              <View className="gap-2">
                <View className="rounded-xl border border-border-subtle bg-subtle p-3">
                  <Text selectable className="font-mono text-xs leading-relaxed text-foreground">
                    {text}
                  </Text>
                </View>
                {truncated ? (
                  <Text className="text-xs text-foreground-muted">
                    {gt`Preview truncated for large file.`}
                  </Text>
                ) : null}
              </View>
            ) : null}
          </View>
        )}
      </View>

      <View className="gap-3 border-t border-border-subtle pt-4">
        <View className="flex-row items-center justify-between gap-2">
          <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
            {gt`Local versions`}
          </Text>
          {previewEnvLabel ? (
            <Text className="text-xs text-foreground-muted">{previewEnvLabel}</Text>
          ) : null}
        </View>

        {rollbackNotice !== null ? (
          rollbackNotice.tone === "danger" ? (
            <ErrorBanner message={rollbackNotice.message} />
          ) : (
            <Notice message={rollbackNotice.message} onDismiss={() => setRollbackNotice(null)} />
          )
        ) : null}

        {localVersions.length === 0 ? (
          <Text className="text-xs text-foreground-muted">
            {gt`No local version history recorded yet.`}
          </Text>
        ) : (
          <View>
            {localVersions.map((digest, index) => {
              const isCurrent = digest === previewInstallation?.installedDigest;
              return (
                <View
                  key={digest}
                  className={`flex-row items-center justify-between gap-3 py-2.5 ${index > 0 ? "border-t border-border-subtle" : ""}`}
                >
                  <View className="flex-row items-center gap-2">
                    <Text className="font-mono text-xs text-foreground">
                      {shortSkillDigest(digest)}
                    </Text>
                    {isCurrent ? <StatusPill label={gt`Current`} tone="muted" /> : null}
                  </View>
                  {!isCurrent ? (
                    <Button
                      label={gt`Roll back`}
                      icon="arrow.uturn.backward"
                      tone="secondary"
                      size="compact"
                      loading={rollingBackDigest === digest}
                      disabled={!canRollback || rollingBackDigest !== null}
                      onPress={() => confirmRollback(digest)}
                    />
                  ) : null}
                </View>
              );
            })}
          </View>
        )}
      </View>
    </View>
  );
}

export function SkillDetailSheet(props: {
  readonly item: MobileSkillItem;
  readonly connectedEnvironments: ReadonlyArray<MobileSkillEnvironmentSummary>;
  readonly environmentLabels: ReadonlyMap<EnvironmentId, string>;
  readonly tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const { item, connectedEnvironments, environmentLabels, tagRegistry } = props;
  const [activeTab, setActiveTab] = useState<DetailTab>("scope");
  const [scopeFeedback, setScopeFeedback] = useState<ScopeFeedback | null>(null);

  const connectedEnvIds = connectedEnvironments.map((env) => env.environmentId);
  const envIdsKey = skillEnvironmentIdsKey(connectedEnvIds);
  const livePolicyPermissions = useAtomValue(skillUpdatePolicyPermissionsAtom(envIdsKey));
  const liveReadPermissions = useAtomValue(skillReadPackageFilePermissionsAtom(envIdsKey));

  const writablePolicyEnvIds = new Set<EnvironmentId>();
  const readableFileEnvIds = new Set<EnvironmentId>();
  for (let index = 0; index < connectedEnvironments.length; index += 1) {
    const env = connectedEnvironments[index]!;
    if (!env.connected) continue;
    if (livePolicyPermissions[index] === true) {
      writablePolicyEnvIds.add(env.environmentId);
    }
    if (liveReadPermissions[index] === true) {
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
  const previewActiveDigest = resolvePreviewPackageDigest(
    previewInstallation,
    item.definition.desiredRelease.value.digest,
  );

  const visibleSyncEnvironments =
    item.kind === "local-only"
      ? connectedEnvironments.filter((env) => env.environmentId === item.originEnvironmentId)
      : connectedEnvironments;

  const scopeDraftKey = [
    item.key,
    item.definition.propagation.clock.physicalMs,
    item.definition.propagation.clock.logical,
    item.definition.propagation.clock.environmentId,
    item.definition.scope.clock.physicalMs,
    item.definition.scope.clock.logical,
    item.definition.scope.clock.environmentId,
    item.definition.meta.clock.physicalMs,
    item.definition.meta.clock.logical,
    item.definition.meta.clock.environmentId,
  ].join(":");

  return (
    <Sheet title={item.definition.meta.value.name} onClose={props.onClose} fullHeight>
      <SheetScrollView
        className="flex-1"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 px-5 pt-4"
      >
        <View className="gap-2 border-b border-border-subtle pb-4">
          <View className="flex-row items-center justify-between gap-2">
            <Text
              className="min-w-0 flex-1 font-mono text-xs text-foreground-muted"
              numberOfLines={1}
            >
              {item.definition.meta.value.source.locator
                ? `${item.definition.meta.value.source.sourceId} · ${item.definition.meta.value.source.locator}`
                : item.definition.meta.value.source.sourceId}
            </Text>
            <StatusPill
              label={shortSkillDigest(item.definition.desiredRelease.value.digest)}
              tone="muted"
            />
          </View>
          {item.definition.meta.value.description ? (
            <Text className="text-sm text-foreground">
              {item.definition.meta.value.description}
            </Text>
          ) : null}
        </View>

        <SegmentedControl<DetailTab>
          selected={activeTab}
          onSelect={setActiveTab}
          options={[
            { value: "scope", label: gt`Scope` },
            { value: "sync", label: gt`Environment sync` },
            { value: "content", label: gt`Content preview` },
          ]}
        />

        {activeTab === "scope" ? (
          <SkillScopeSection
            key={scopeDraftKey}
            item={item}
            connectedEnvironments={connectedEnvironments}
            environmentLabels={environmentLabels}
            tagRegistry={tagRegistry}
            primaryActionEnvId={policyActionEnvId}
            writablePolicyEnvIds={writablePolicyEnvIds}
            canUpdatePolicy={canUpdatePolicy}
            feedback={scopeFeedback}
            onFeedbackChange={setScopeFeedback}
          />
        ) : null}

        {activeTab === "sync" ? (
          <View className="gap-2">
            {item.kind === "local-only" ? (
              <Text className="text-xs text-foreground-muted">
                {gt`This skill is set to local-only and stays isolated on its origin environment.`}
              </Text>
            ) : null}
            {visibleSyncEnvironments.length === 0 ? (
              <Text className="py-4 text-xs text-foreground-muted">
                {gt`No skill-sync capable environments are currently connected.`}
              </Text>
            ) : (
              <View>
                {visibleSyncEnvironments.map((environment) => (
                  <SkillEnvironmentSyncRow
                    key={environment.environmentId}
                    item={item}
                    environment={environment}
                    installation={item.installations.get(environment.environmentId)}
                  />
                ))}
              </View>
            )}
          </View>
        ) : null}

        {activeTab === "content" ? (
          <SkillContentPreviewSection
            key={`${item.key}:${previewEnvId ?? ""}:${previewActiveDigest}`}
            item={item}
            previewEnvId={previewEnvId}
            previewEnvLabel={previewEnv?.label ?? null}
            previewInstallation={previewInstallation}
            activeDigest={previewActiveDigest}
            canReadFile={canReadPreviewFile}
          />
        ) : null}
      </SheetScrollView>
    </Sheet>
  );
}
