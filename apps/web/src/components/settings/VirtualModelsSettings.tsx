import {
  DEFAULT_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS,
  MAX_VIRTUAL_MODEL_ERROR_COOLDOWN_SECONDS,
  type EnvironmentId,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { virtualModelName } from "@t3tools/shared/virtualModels";
import { CornerDownRight, Cpu, Link2, MoreVertical, Plus, Unlink, X } from "lucide-react";
import { useState } from "react";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import { randomUUID } from "../../lib/utils";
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

type Props = {
  environmentId: EnvironmentId;
  providers: readonly ServerProvider[];
  readOnly: boolean;
};
export function VirtualModelsSettings({ environmentId, providers, readOnly }: Props) {
  const t = useUiTranslation();
  const settings = useEnvironmentSettings(environmentId);
  const update = useUpdateEnvironmentSettings(environmentId);
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  if (!settings.virtualModels) return null;
  const rows = Object.entries(settings.virtualModels).map(([id, entry]) => {
    const name = entry.name ?? virtualModelName(id, t);
    const description = virtualModelDescription(settings, id, providers, t);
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
  const supportsFallback = !agent && !(inherit && parent);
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
  const error = bindingEditError(settings, id, name, binding, t, fallbackConfig);
  const dirty =
    name !== initialName ||
    !virtualModelBindingEquals(binding, initial?.binding ?? null) ||
    (supportsFallback &&
      (!physicalModelSelectionEquals(fallbackSelected, initial?.fallbackBinding ?? null) ||
        cooldownSeconds !== initialCooldown));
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
            {parent ? (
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
            {inherit && parent ? (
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
                        onValueChange={(next) =>
                          setCooldownSeconds(next === null ? null : Math.trunc(next))
                        }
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
              (existing?.binding != null && !binding)
            }
            onClick={() => persist(virtualModelEdit(initial, id, name, binding, t, fallbackConfig))}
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
