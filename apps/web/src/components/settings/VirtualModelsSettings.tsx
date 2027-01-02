import {
  DEFAULT_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS,
  MAX_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS,
  type AgentModelTarget,
  type EnvironmentId,
  type ServerProvider,
  type UnifiedSettings,
  type VirtualModel,
  type VirtualModelStrategy,
} from "@t3tools/contracts";
import {
  virtualModelName,
  virtualModelRoles,
  virtualModelTargets,
} from "@t3tools/shared/virtualModels";
import { useGT } from "gt-react";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  CornerDownRight,
  Cpu,
  LayersIcon,
  Link2,
  MoreVertical,
  Plus,
  Trash2Icon,
  Unlink,
  X,
} from "lucide-react";
import { useState } from "react";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { randomUUID } from "../../lib/utils";
import { useLinkedEnvironments, usePeerModelCatalog } from "../../state/peerLinks";
import { useTextGenerationTargets } from "../../textGenerators";
import {
  getCustomModelOptionsByInstance,
  getTextGenerationModelOptionsByInstance,
} from "../../modelSelection";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import {
  Dialog,
  DialogPopup,
  DialogHeader,
  DialogTitle,
  DialogPanel,
  DialogFooter,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsSection, SettingsRow, SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settingsLayout";
import {
  bindingEditError,
  physicalModelSelectionEquals,
  settingModelLabel,
  virtualModelBindingEquals,
  virtualModelDescription,
  virtualModelEdit,
  virtualModelEditorParent,
  virtualModelUsage,
} from "@t3tools/shared/virtualModelEditor";
import { Toggle, ToggleGroup } from "../ui/toggle-group";

function formatPoolTargetsEqual(
  left: readonly AgentModelTarget[] | undefined,
  right: readonly AgentModelTarget[] | undefined,
): boolean {
  const a = left ?? [];
  const b = right ?? [];
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index];
    if (!other) return false;
    return (
      (item.environmentId ?? undefined) === (other.environmentId ?? undefined) &&
      item.instanceId === other.instanceId &&
      item.model === other.model &&
      (item.weight ?? 1) === (other.weight ?? 1) &&
      physicalModelSelectionEquals(
        {
          instanceId: item.instanceId,
          model: item.model,
          ...(item.options ? { options: item.options } : {}),
        },
        {
          instanceId: other.instanceId,
          model: other.model,
          ...(other.options ? { options: other.options } : {}),
        },
      )
    );
  });
}

type Props = {
  environmentId: EnvironmentId;
  providers: readonly ServerProvider[];
  readOnly: boolean;
};
export function VirtualModelsSettings({ environmentId, providers, readOnly }: Props) {
  const t = useUiTranslation();
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const update = useUpdateEnvironmentSettings(environmentId);
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  if (!settings.virtualModels) return null;
  const rows = Object.entries(settings.virtualModels).map(([id, entry]) => {
    const name = entry.name ?? virtualModelName(id, t);
    const description =
      entry.targets && entry.targets.length > 0
        ? (() => {
            const strategy = entry.strategy === "balanced" ? gt`Balanced` : gt`Failover`;
            const preview = entry.targets
              .slice(0, 3)
              .map((target) => {
                const envLabel =
                  target.environmentId && target.environmentId !== environmentId
                    ? (linkedEnvironments.get(target.environmentId) ?? target.environmentId)
                    : null;
                return envLabel ? `${envLabel} / ${target.model}` : target.model;
              })
              .join(" · ");
            const count = entry.targets.length;
            return gt`Pool (${{ strategy }}, ${{ count }}): ${{ preview }}`;
          })()
        : virtualModelDescription(settings, id, providers, t);
    return { id, name, description };
  });
  const removingRow = rows.find((row) => row.id === removing);
  return (
    <SettingsSection
      title={t("Virtual models")}
      icon={<Link2 />}
      headerAction={
        !readOnly ? (
          <Button size="sm" variant="outline" onClick={() => setEditing(randomUUID())}>
            <Plus />
            {t("Add")}
          </Button>
        ) : null
      }
    >
      {rows.map((row) => (
        <SettingsRow
          key={row.id}
          title={row.name}
          description={row.description}
          control={
            readOnly ? null : (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      variant="ghost-muted"
                      size="icon-sm"
                      aria-label={t("More actions for {name}", { name: row.name })}
                      title={t("More actions for {name}", { name: row.name })}
                    />
                  }
                >
                  <MoreVertical />
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuItem onClick={() => setEditing(row.id)}>{t("Edit")}</MenuItem>
                  <MenuItem variant="destructive" onClick={() => setRemoving(row.id)}>
                    {t("Remove")}
                  </MenuItem>
                </MenuPopup>
              </Menu>
            )
          }
        />
      ))}
      {!rows.length ? (
        <p className="px-3 py-2 text-sm text-muted-foreground">{t("No models found")}</p>
      ) : null}
      {editing !== null && !readOnly ? (
        <BindingEditor
          key={editing}
          id={editing}
          environmentId={environmentId}
          settings={settings}
          providers={providers}
          onClose={() => setEditing(null)}
        />
      ) : null}
      <AlertDialog
        open={removingRow !== undefined && !readOnly}
        onOpenChange={(open) => {
          if (!open && !deleting) setRemoving(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t("Remove {name}?", { name: removingRow?.name ?? "" })}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t(
                "This removes the virtual model without changing existing references. Requests using those references will fail.",
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={deleting} />}>
              {t("Cancel")}
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={deleting}
              onClick={() => {
                if (readOnly || removing === null) return;
                setDeleting(true);
                update(
                  { virtualModels: { [removing]: null } },
                  {
                    onSaved: () => {
                      setRemoving(null);
                      setDeleting(false);
                    },
                    onFailed: () => setDeleting(false),
                  },
                );
              }}
            >
              {t("Remove")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}

function BindingEditor({
  id,
  environmentId,
  settings,
  providers,
  onClose,
}: Omit<Props, "readOnly"> & { id: string; settings: UnifiedSettings; onClose: () => void }) {
  const t = useUiTranslation();
  const gt = useGT();
  const update = useUpdateEnvironmentSettings(environmentId);
  const existing = settings.virtualModels?.[id];
  const [initial] = useState(existing);
  const [initialName] = useState(existing?.name ?? (existing ? virtualModelName(id, t) : ""));
  const [name, setName] = useState(initialName);
  const [selected, setBinding] = useState(
    typeof existing?.binding === "object" ? existing.binding : null,
  );
  const [fallbackSelected, setFallbackBinding] = useState(existing?.fallbackBinding ?? null);
  const initialCooldown =
    initial?.errorCooldownSeconds ?? DEFAULT_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS;
  const [cooldownSeconds, setCooldownSeconds] = useState<number | null>(initialCooldown);
  const [inherit, setInherit] = useState(typeof existing?.binding === "string");
  const initialIsPool = initial?.targets !== undefined && initial.targets.length > 0;
  const [poolMode, setPoolMode] = useState(initialIsPool);
  const [strategy, setStrategy] = useState<VirtualModelStrategy>(initial?.strategy ?? "failover");
  const [poolRows, setPoolRows] = useState<
    readonly { readonly key: string; readonly target: AgentModelTarget }[]
  >(() => {
    if (initial?.targets && initial.targets.length > 0) {
      return initial.targets.map((target) => ({ key: randomUUID(), target }));
    }
    if (initial) {
      return virtualModelTargets(initial, environmentId).map((target) => ({
        key: randomUUID(),
        target: {
          ...(target.environmentId !== environmentId
            ? { environmentId: target.environmentId }
            : {}),
          instanceId: target.instanceId,
          model: target.model,
          ...(target.options ? { options: target.options } : {}),
          weight: target.weight,
        },
      }));
    }
    return [];
  });
  const poolTargets = poolRows.map((row) => row.target);
  const [confirm, setConfirm] = useState<"discard" | "unbind" | null>(null);
  const [saving, setSaving] = useState(false);
  const parent = virtualModelEditorParent(id, initial?.binding);
  const binding = inherit && parent ? parent : selected;
  const targets = useTextGenerationTargets({
    environmentId,
    providers,
    settings,
    projectId: null,
    selections: [selected, fallbackSelected],
  });
  const { agent, review } = virtualModelUsage(settings, id);
  const isSystemRole = virtualModelRoles.some((role) => role === id);
  const canUsePoolMode = !parent && (!agent || !isSystemRole || initialIsPool);
  const linkedEnvironments = useLinkedEnvironments(environmentId);
  const peerCatalog = usePeerModelCatalog(environmentId, linkedEnvironments.size > 0 && poolMode);
  const selectablePeers = peerCatalog.environments.filter(
    (peer) => peer.access !== "read-only" && peer.providers.length > 0,
  );
  const supportsFallback = !agent && !(inherit && parent) && !poolMode;
  const fallbackConfig = supportsFallback
    ? {
        fallbackBinding: fallbackSelected,
        errorCooldownSeconds: cooldownSeconds,
      }
    : undefined;
  const entries = targets.entries.filter(
    (e) =>
      (!agent || !settings.textGenerators[e.instanceId]) &&
      (!review || e.driverKind === "codex" || e.driverKind === "claudeAgent"),
  );
  const options = (
    agent ? getCustomModelOptionsByInstance : getTextGenerationModelOptionsByInstance
  )(settings, agent ? providers : targets.providers, selected?.instanceId, selected?.model);
  const fallbackModelOptions = getTextGenerationModelOptionsByInstance(
    settings,
    targets.providers,
    fallbackSelected?.instanceId,
    fallbackSelected?.model,
  );
  const active = entries.find((e) => e.instanceId === selected?.instanceId);
  const fallbackActive = entries.find((e) => e.instanceId === fallbackSelected?.instanceId);
  const poolNameError = !name.trim()
    ? gt`Enter a virtual model name.`
    : Object.entries(settings.virtualModels ?? {}).some(
          ([key, entry]) => key !== id && (entry.name ?? virtualModelName(key, t)) === name.trim(),
        )
      ? gt`This virtual model name is already in use.`
      : null;
  const poolCooldownError =
    cooldownSeconds === null ||
    !Number.isInteger(cooldownSeconds) ||
    cooldownSeconds < 0 ||
    cooldownSeconds > MAX_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS
      ? gt`Enter a whole number of seconds between 0 and ${{ max: MAX_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS }}.`
      : null;
  const poolTargetError =
    poolTargets.length === 0
      ? gt`Add at least one candidate model.`
      : poolTargets.some((target) => !target.model.trim())
        ? gt`Choose a model for every candidate.`
        : poolTargets.some(
              (target) =>
                target.weight !== undefined &&
                (!Number.isFinite(target.weight) || target.weight <= 0),
            )
          ? gt`Candidate weight must be greater than 0.`
          : null;
  const error = poolMode
    ? (poolNameError ?? poolTargetError ?? poolCooldownError)
    : bindingEditError(settings, id, name, binding, t, fallbackConfig);
  const dirty =
    name !== initialName ||
    poolMode !== initialIsPool ||
    (poolMode
      ? strategy !== (initial?.strategy ?? "failover") ||
        !formatPoolTargetsEqual(poolTargets, initial?.targets) ||
        cooldownSeconds !== initialCooldown
      : !virtualModelBindingEquals(binding, initial?.binding ?? null) ||
        (supportsFallback &&
          (!physicalModelSelectionEquals(fallbackSelected, initial?.fallbackBinding ?? null) ||
            cooldownSeconds !== initialCooldown)));
  const close = () => {
    if (saving) return;
    if (dirty) setConfirm("discard");
    else onClose();
  };
  const persist = (entry: ReturnType<typeof virtualModelEdit> | "unbind") => {
    if (saving || (initial && !existing)) return;
    setSaving(true);
    update(
      { virtualModels: { [id]: entry } },
      { onSaved: onClose, onFailed: () => setSaving(false) },
    );
  };
  const addPoolCandidate = () => {
    const firstEntry = entries[0];
    if (!firstEntry) return;
    const firstModel =
      options.get(firstEntry.instanceId)?.find((m) => !m.isUnavailable)?.slug ??
      firstEntry.models[0]?.slug ??
      "";
    setPoolRows([
      ...poolRows,
      {
        key: randomUUID(),
        target: {
          instanceId: firstEntry.instanceId,
          model: firstModel,
          weight: 1,
        },
      },
    ]);
  };
  const updatePoolCandidate = (index: number, next: AgentModelTarget) => {
    setPoolRows(poolRows.map((row, i) => (i === index ? { ...row, target: next } : row)));
  };
  const movePoolCandidate = (index: number, delta: -1 | 1) => {
    const targetIndex = index + delta;
    if (targetIndex < 0 || targetIndex >= poolRows.length) return;
    const next = [...poolRows];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(targetIndex, 0, moved);
    setPoolRows(next);
  };
  const removePoolCandidate = (index: number) => {
    setPoolRows(poolRows.filter((_, i) => i !== index));
  };
  const buildPoolEdit = () => {
    const firstTarget = poolTargets[0];
    const primaryLocal =
      poolTargets.find(
        (target) => !target.environmentId || target.environmentId === environmentId,
      ) ?? firstTarget;
    const label = name.trim();
    const save: VirtualModel = {
      ...(isSystemRole && label === virtualModelName(id, t) ? {} : { name: label }),
      binding: primaryLocal
        ? {
            instanceId: primaryLocal.instanceId,
            model: primaryLocal.model,
            ...(primaryLocal.options ? { options: primaryLocal.options } : {}),
          }
        : null,
      strategy,
      targets: poolTargets.map((target) => ({
        ...(target.environmentId && target.environmentId !== environmentId
          ? { environmentId: target.environmentId }
          : {}),
        instanceId: target.instanceId,
        model: target.model,
        ...(target.options ? { options: target.options } : {}),
        ...(strategy === "balanced" ? { weight: target.weight ?? 1 } : {}),
      })),
      ...(cooldownSeconds !== null &&
      cooldownSeconds !== DEFAULT_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS
        ? { errorCooldownSeconds: cooldownSeconds }
        : {}),
    };
    return initial ? { expected: initial, save } : save;
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>{t(existing ? "Edit binding" : "Add virtual model")}</DialogTitle>
        </DialogHeader>
        <DialogPanel>
          <div className="grid gap-4">
            <label className="grid gap-1.5 text-sm">
              {t("Virtual model name")}
              <Input value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
            </label>
            {canUsePoolMode ? (
              <div className="grid gap-1.5">
                <span className="text-sm">{gt`Configuration mode`}</span>
                <ToggleGroup
                  aria-label={gt`Configuration mode`}
                  value={[poolMode ? "pool" : "single"]}
                  onValueChange={(values) => {
                    if (!values.length) return;
                    const nextPool = values[0] === "pool";
                    setPoolMode(nextPool);
                    if (nextPool && poolRows.length === 0 && selected) {
                      setPoolRows([
                        {
                          key: randomUUID(),
                          target: {
                            instanceId: selected.instanceId,
                            model: selected.model,
                            ...(selected.options ? { options: selected.options } : {}),
                            weight: 1,
                          },
                        },
                      ]);
                    }
                  }}
                >
                  <Toggle value="single">
                    <Cpu />
                    {gt`Single binding`}
                  </Toggle>
                  <Toggle value="pool">
                    <LayersIcon />
                    {gt`Model pool`}
                  </Toggle>
                </ToggleGroup>
              </div>
            ) : null}
            {parent && !poolMode ? (
              <div className="grid gap-1.5">
                <span className="text-sm">{t("Binding mode")}</span>
                <ToggleGroup
                  aria-label={t("Binding mode")}
                  value={[inherit ? "inherit" : "direct"]}
                  onValueChange={(values) => {
                    if (values.length) setInherit(values[0] === "inherit");
                  }}
                >
                  <Toggle value="direct">
                    <Cpu />
                    {t("Specific model")}
                  </Toggle>
                  <Toggle value="inherit">
                    <CornerDownRight />
                    {t("Inherit")}
                  </Toggle>
                </ToggleGroup>
              </div>
            ) : null}
            {existing?.binding === null ? (
              <span className="text-sm text-muted-foreground">{t("Not bound")}</span>
            ) : null}
            {poolMode ? (
              <div className="grid gap-4">
                <div className="grid gap-1.5">
                  <span className="text-sm">{gt`Routing strategy`}</span>
                  <ToggleGroup
                    aria-label={gt`Routing strategy`}
                    value={[strategy]}
                    onValueChange={(values) => {
                      const next = values[0];
                      if (next === "failover" || next === "balanced") setStrategy(next);
                    }}
                  >
                    <Toggle value="failover">{gt`Failover (ordered)`}</Toggle>
                    <Toggle value="balanced">{gt`Balanced (weighted)`}</Toggle>
                  </ToggleGroup>
                </div>

                <div className="grid gap-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm">{gt`Candidates`}</span>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={saving || entries.length === 0}
                      onClick={addPoolCandidate}
                    >
                      <Plus />
                      {gt`Add candidate`}
                    </Button>
                  </div>
                  {poolTargets.length === 0 ? (
                    <p className="text-xs text-muted-foreground">
                      {gt`No candidate models yet. Add one or more local or linked models.`}
                    </p>
                  ) : (
                    <div className="grid gap-2.5">
                      {poolRows.map((row, index) => {
                        const target = row.target;
                        const isRemote =
                          target.environmentId !== undefined &&
                          target.environmentId !== environmentId;
                        const peer = isRemote
                          ? (peerCatalog.environments.find(
                              (entry) => entry.environmentId === target.environmentId,
                            ) ?? null)
                          : null;
                        const peerModels =
                          peer?.providers.flatMap((provider) => {
                            const providerLabel =
                              provider.displayName?.trim() || provider.providerInstanceId;
                            return provider.models.map((item) => ({
                              key: `${provider.providerInstanceId}\u0000${item.slug}`,
                              instanceId: provider.providerInstanceId,
                              model: item.slug,
                              label: `${providerLabel} · ${item.name}`,
                            }));
                          }) ?? [];
                        const localActive = isRemote
                          ? undefined
                          : entries.find((e) => e.instanceId === target.instanceId);
                        const candidateOptions = getCustomModelOptionsByInstance(
                          settings,
                          providers,
                          target.instanceId,
                          target.model,
                        );
                        return (
                          <div
                            key={row.key}
                            className="grid gap-2 rounded-lg border border-border p-3"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-xs font-medium text-muted-foreground">
                                {gt`Candidate #${{ order: index + 1 }}`}
                              </span>
                              <div className="flex items-center gap-1">
                                <Button
                                  size="icon-xs"
                                  variant="ghost-muted"
                                  disabled={saving || index === 0}
                                  aria-label={gt`Move candidate up`}
                                  onClick={() => movePoolCandidate(index, -1)}
                                >
                                  <ArrowUpIcon className="size-3.5" />
                                </Button>
                                <Button
                                  size="icon-xs"
                                  variant="ghost-muted"
                                  disabled={saving || index === poolTargets.length - 1}
                                  aria-label={gt`Move candidate down`}
                                  onClick={() => movePoolCandidate(index, 1)}
                                >
                                  <ArrowDownIcon className="size-3.5" />
                                </Button>
                                <Button
                                  size="icon-xs"
                                  variant="ghost-muted"
                                  disabled={saving}
                                  aria-label={gt`Remove candidate`}
                                  onClick={() => removePoolCandidate(index)}
                                >
                                  <Trash2Icon className="size-3.5" />
                                </Button>
                              </div>
                            </div>

                            {selectablePeers.length > 0 || isRemote ? (
                              <Select
                                value={target.environmentId ?? environmentId}
                                disabled={saving}
                                onValueChange={(value) => {
                                  if (value === null) return;
                                  const nextEnvId =
                                    value === environmentId ? undefined : (value as EnvironmentId);
                                  updatePoolCandidate(index, {
                                    ...(nextEnvId ? { environmentId: nextEnvId } : {}),
                                    instanceId: nextEnvId
                                      ? (peerCatalog.environments.find(
                                          (entry) => entry.environmentId === nextEnvId,
                                        )?.providers[0]?.providerInstanceId ?? target.instanceId)
                                      : (entries[0]?.instanceId ?? target.instanceId),
                                    model: "",
                                    weight: target.weight ?? 1,
                                  });
                                }}
                              >
                                <SelectTrigger aria-label={gt`Candidate machine`}>
                                  <SelectValue>
                                    {isRemote
                                      ? (peer?.label ??
                                        linkedEnvironments.get(target.environmentId!) ??
                                        target.environmentId)
                                      : gt`This machine`}
                                  </SelectValue>
                                </SelectTrigger>
                                <SelectPopup>
                                  <SelectItem value={environmentId}>{gt`This machine`}</SelectItem>
                                  {selectablePeers.map((entry) => (
                                    <SelectItem
                                      key={entry.environmentId}
                                      value={entry.environmentId}
                                    >
                                      {entry.label}
                                    </SelectItem>
                                  ))}
                                </SelectPopup>
                              </Select>
                            ) : null}

                            {isRemote ? (
                              peerModels.length === 0 ? (
                                <p className="text-xs text-muted-foreground">
                                  {peerCatalog.isPending
                                    ? gt`Loading models from linked machine…`
                                    : gt`No runnable models found on this linked machine.`}
                                </p>
                              ) : (
                                <Select
                                  value={
                                    target.model ? `${target.instanceId}\u0000${target.model}` : ""
                                  }
                                  disabled={saving}
                                  onValueChange={(value) => {
                                    if (!value) return;
                                    const matched = peerModels.find(
                                      (choice) => choice.key === value,
                                    );
                                    if (!matched) return;
                                    updatePoolCandidate(index, {
                                      ...(target.environmentId
                                        ? { environmentId: target.environmentId }
                                        : {}),
                                      instanceId: matched.instanceId,
                                      model: matched.model,
                                      weight: target.weight ?? 1,
                                    });
                                  }}
                                >
                                  <SelectTrigger aria-label={gt`Candidate remote model`}>
                                    <SelectValue>
                                      {target.model
                                        ? (peerModels.find(
                                            (choice) =>
                                              choice.instanceId === target.instanceId &&
                                              choice.model === target.model,
                                          )?.label ?? `${target.instanceId} · ${target.model}`)
                                        : gt`Choose model`}
                                    </SelectValue>
                                  </SelectTrigger>
                                  <SelectPopup>
                                    {peerModels.map((choice) => (
                                      <SelectItem key={choice.key} value={choice.key}>
                                        {choice.label}
                                      </SelectItem>
                                    ))}
                                  </SelectPopup>
                                </Select>
                              )
                            ) : entries.length > 0 ? (
                              <div className="grid justify-items-start gap-2">
                                <ProviderModelPicker
                                  environmentId={environmentId}
                                  activeInstanceId={target.instanceId}
                                  model={target.model}
                                  lockedProvider={null}
                                  instanceEntries={entries}
                                  modelOptionsByInstance={candidateOptions}
                                  {...(target.model
                                    ? {}
                                    : { triggerLabel: t("Choose real model") })}
                                  onInstanceModelChange={(instanceId, model) =>
                                    updatePoolCandidate(index, {
                                      instanceId,
                                      model,
                                      weight: target.weight ?? 1,
                                    })
                                  }
                                />
                                {localActive && target.model ? (
                                  <TraitsPicker
                                    provider={localActive.driverKind}
                                    models={localActive.models}
                                    model={target.model}
                                    modelOptions={target.options ?? []}
                                    allowPromptInjectedEffort={false}
                                    triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                                    onModelOptionsChange={(nextOptions) =>
                                      updatePoolCandidate(index, {
                                        instanceId: target.instanceId,
                                        model: target.model,
                                        ...(nextOptions ? { options: nextOptions } : {}),
                                        weight: target.weight ?? 1,
                                      })
                                    }
                                  />
                                ) : null}
                              </div>
                            ) : (
                              <p className="text-xs text-muted-foreground">
                                {t("No models found")}
                              </p>
                            )}

                            {strategy === "balanced" ? (
                              <div className="flex items-center gap-2">
                                <label
                                  htmlFor={`pool-weight-${index}`}
                                  className="text-xs text-muted-foreground"
                                >
                                  {gt`Weight`}
                                </label>
                                <NumberField
                                  id={`pool-weight-${index}`}
                                  value={target.weight ?? 1}
                                  min={1}
                                  max={100}
                                  step={1}
                                  size="sm"
                                  className="w-28"
                                  onValueChange={(nextWeight) =>
                                    updatePoolCandidate(index, {
                                      ...target,
                                      weight: nextWeight ?? 1,
                                    })
                                  }
                                >
                                  <NumberFieldGroup>
                                    <NumberFieldDecrement aria-label={gt`Decrease weight`} />
                                    <NumberFieldInput aria-label={gt`Weight`} />
                                    <NumberFieldIncrement aria-label={gt`Increase weight`} />
                                  </NumberFieldGroup>
                                </NumberField>
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="grid justify-items-start gap-2">
                  <label htmlFor="virtual-model-error-cooldown" className="text-sm">
                    {t("Primary error cooldown (seconds)")}
                  </label>
                  <NumberField
                    id="virtual-model-error-cooldown"
                    value={cooldownSeconds}
                    min={0}
                    max={MAX_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS}
                    step={10}
                    size="sm"
                    className="w-36"
                    onValueChange={(next) => setCooldownSeconds(next)}
                  >
                    <NumberFieldGroup>
                      <NumberFieldDecrement aria-label={t("Decrease primary error cooldown")} />
                      <NumberFieldInput aria-label={t("Primary error cooldown (seconds)")} />
                      <NumberFieldIncrement aria-label={t("Increase primary error cooldown")} />
                    </NumberFieldGroup>
                  </NumberField>
                </div>
              </div>
            ) : inherit && parent ? (
              <p className="text-sm">{settingModelLabel(settings, parent, providers, t, true)}</p>
            ) : (
              <div className="grid gap-4">
                <div className="grid justify-items-start gap-2">
                  {supportsFallback ? <span className="text-sm">{t("Primary model")}</span> : null}
                  {entries.length ? (
                    <ProviderModelPicker
                      environmentId={environmentId}
                      activeInstanceId={selected?.instanceId ?? entries[0]!.instanceId}
                      model={selected?.model ?? ""}
                      lockedProvider={null}
                      instanceEntries={entries}
                      modelOptionsByInstance={options}
                      {...(selected ? {} : { triggerLabel: t("Choose real model") })}
                      onInstanceModelChange={(instanceId, model) =>
                        setBinding({ instanceId, model })
                      }
                    />
                  ) : (
                    <p className="text-sm text-muted-foreground">{t("No models found")}</p>
                  )}
                  {active && selected ? (
                    <div className="hidden gap-1.5 has-[button]:grid">
                      <span className="text-sm">{t("Model parameters")}</span>
                      <TraitsPicker
                        provider={active.driverKind}
                        models={active.models}
                        model={selected.model}
                        modelOptions={selected.options ?? []}
                        allowPromptInjectedEffort={false}
                        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                        onModelOptionsChange={(options) =>
                          setBinding({
                            instanceId: selected.instanceId,
                            model: selected.model,
                            ...(options ? { options } : {}),
                          })
                        }
                      />
                    </div>
                  ) : null}
                </div>
                {supportsFallback ? (
                  <>
                    <div className="grid justify-items-start gap-2">
                      <span className="text-sm">{t("Fallback model")}</span>
                      <div className="flex flex-wrap items-center gap-2">
                        {entries.length ? (
                          <ProviderModelPicker
                            environmentId={environmentId}
                            activeInstanceId={
                              fallbackSelected?.instanceId ?? entries[0]!.instanceId
                            }
                            model={fallbackSelected?.model ?? ""}
                            lockedProvider={null}
                            instanceEntries={entries}
                            modelOptionsByInstance={fallbackModelOptions}
                            {...(fallbackSelected
                              ? {}
                              : { triggerLabel: t("Current session model") })}
                            onInstanceModelChange={(instanceId, model) =>
                              setFallbackBinding({ instanceId, model })
                            }
                          />
                        ) : (
                          <p className="text-sm text-muted-foreground">{t("No models found")}</p>
                        )}
                        {fallbackSelected ? (
                          <Button
                            variant="ghost-muted"
                            size="icon-sm"
                            aria-label={t("Clear fallback model")}
                            title={t("Clear fallback model")}
                            onClick={() => setFallbackBinding(null)}
                          >
                            <X />
                          </Button>
                        ) : null}
                      </div>
                      {fallbackActive && fallbackSelected ? (
                        <div className="hidden gap-1.5 has-[button]:grid">
                          <span className="text-sm">{t("Model parameters")}</span>
                          <TraitsPicker
                            provider={fallbackActive.driverKind}
                            models={fallbackActive.models}
                            model={fallbackSelected.model}
                            modelOptions={fallbackSelected.options ?? []}
                            allowPromptInjectedEffort={false}
                            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                            onModelOptionsChange={(options) =>
                              setFallbackBinding({
                                instanceId: fallbackSelected.instanceId,
                                model: fallbackSelected.model,
                                ...(options ? { options } : {}),
                              })
                            }
                          />
                        </div>
                      ) : null}
                    </div>
                    <div className="grid justify-items-start gap-2">
                      <label htmlFor="virtual-model-error-cooldown" className="text-sm">
                        {t("Primary error cooldown (seconds)")}
                      </label>
                      <NumberField
                        id="virtual-model-error-cooldown"
                        value={cooldownSeconds}
                        min={0}
                        max={MAX_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS}
                        step={10}
                        size="sm"
                        className="w-36"
                        onValueChange={(next) => setCooldownSeconds(next)}
                      >
                        <NumberFieldGroup>
                          <NumberFieldDecrement aria-label={t("Decrease primary error cooldown")} />
                          <NumberFieldInput aria-label={t("Primary error cooldown (seconds)")} />
                          <NumberFieldIncrement aria-label={t("Increase primary error cooldown")} />
                        </NumberFieldGroup>
                      </NumberField>
                    </div>
                  </>
                ) : null}
              </div>
            )}
            {error && name ? (
              <p role="alert" className="text-sm text-destructive-foreground">
                {error}
              </p>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter className="flex-row items-center justify-end">
          {existing?.binding != null ? (
            <Button
              className="mr-auto"
              variant="ghost-destructive"
              disabled={saving}
              onClick={() => setConfirm("unbind")}
            >
              <Unlink />
              {t("Unbind model")}
            </Button>
          ) : null}
          <Button variant="ghost" disabled={saving} onClick={close}>
            {t("Cancel")}
          </Button>
          <Button
            disabled={
              saving ||
              !!error ||
              (initial != null && !existing) ||
              (!poolMode && existing?.binding != null && !binding)
            }
            onClick={() =>
              persist(
                poolMode
                  ? buildPoolEdit()
                  : virtualModelEdit(initial, id, name, binding, t, fallbackConfig),
              )
            }
          >
            {t(existing ? "Save binding" : "Add")}
          </Button>
        </DialogFooter>
        <AlertDialog
          open={confirm !== null}
          onOpenChange={(open) => {
            if (!open && !saving) setConfirm(null);
          }}
        >
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle>
                {confirm === "unbind"
                  ? t("Unbind {name}?", { name: existing?.name ?? virtualModelName(id, t) })
                  : t("Discard unsaved changes?")}
              </AlertDialogTitle>
              {confirm === "unbind" ? (
                <AlertDialogDescription>
                  {t(
                    "Existing references are kept. Conversations using them will fail until this model is bound again.",
                  )}
                </AlertDialogDescription>
              ) : null}
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" disabled={saving} />}>
                {confirm === "unbind" ? t("Cancel") : t("Keep editing")}
              </AlertDialogClose>
              <Button
                variant="destructive"
                disabled={saving}
                onClick={() => (confirm === "unbind" ? persist("unbind") : onClose())}
              >
                {confirm === "unbind" ? t("Unbind model") : t("Discard changes")}
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      </DialogPopup>
    </Dialog>
  );
}
