import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  NativeSubagentPolicy,
  SelectProviderOptionDescriptor,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import { useId, useState } from "react";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { deriveProviderInstanceEntries, type ProviderInstanceEntry } from "../../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import {
  ComposerEffortColumn,
  ComposerEffortHeader,
  ComposerPickerFooter,
  describeComposerEffort,
} from "../chat/ComposerModelEffort";
import type { TraitsSelectionInput } from "../chat/TraitsPicker";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { Badge } from "../ui/badge";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsSection, SETTINGS_PICKER_TRIGGER_CLASSNAME } from "./settingsLayout";

function normalizeNativeSubagentPolicy(
  policy: NativeSubagentPolicy,
  driverKind: ProviderInstanceEntry["driverKind"],
): NativeSubagentPolicy {
  const mode = policy.mode;
  const model = mode === "override" ? policy.model?.trim() : undefined;
  const options =
    mode === "override" && driverKind === "codex" && policy.options?.length
      ? policy.options
      : undefined;
  const forceAll =
    mode === "override" && driverKind === "claudeAgent" && policy.forceAll === true
      ? true
      : undefined;
  const enabled = driverKind === "codex" && policy.enabled === false ? false : undefined;
  const maxConcurrent =
    driverKind === "codex" && policy.maxConcurrent !== undefined ? policy.maxConcurrent : undefined;
  return {
    mode,
    ...(model ? { model } : {}),
    ...(options ? { options } : {}),
    ...(forceAll !== undefined ? { forceAll } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
  };
}

export function NativeSubagentDefaultsSettings({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const settings = useEnvironmentSettings(environmentId);
  const entries = deriveProviderInstanceEntries(providers).filter(
    (entry) =>
      entry.snapshot.enabled &&
      (entry.driverKind === "codex" || entry.driverKind === "claudeAgent"),
  );
  return (
    <SettingsSection
      id="native-subagent-defaults"
      variant="plain"
      title={gt("Native subagent defaults")}
    >
      <div className="divide-y divide-border px-4">
        {entries.length === 0 ? (
          <p className="py-6 text-sm text-muted-foreground">
            {gt("Enable a Codex or Claude provider to configure native subagents.")}
          </p>
        ) : (
          entries.map((entry) => (
            <NativeSubagentRow
              key={
                entry.instanceId +
                JSON.stringify(settings.nativeSubagentDefaults?.[entry.instanceId])
              }
              environmentId={environmentId}
              entry={entry}
              policy={settings.nativeSubagentDefaults?.[entry.instanceId] ?? { mode: "inherit" }}
            />
          ))
        )}
      </div>
    </SettingsSection>
  );
}

function NativeSubagentRow({
  environmentId,
  entry,
  policy,
}: {
  readonly environmentId: EnvironmentId;
  readonly entry: ProviderInstanceEntry;
  readonly policy: NativeSubagentPolicy;
}) {
  const gt = useGT();
  const messages = useMessages();
  const id = useId();
  const settings = useEnvironmentSettings(environmentId);
  const [draft, setDraft] = useState(policy);
  const [saving, setSaving] = useState(false);
  const update = useAtomCommand(serverEnvironment.updateSettings, "native subagent defaults");
  const permitted = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const model = entry.models.find((candidate) => candidate.slug === draft.model);
  // Only Codex exposes a dedicated native subagent reasoning override (`agents.default_subagent_reasoning_effort`).
  const descriptors =
    entry.driverKind === "codex"
      ? (model?.capabilities?.optionDescriptors?.filter(
          (descriptor): descriptor is SelectProviderOptionDescriptor =>
            descriptor.type === "select" && descriptor.id === "reasoningEffort",
        ) ?? [])
      : [];
  const traits: TraitsSelectionInput | null =
    model && descriptors.length > 0
      ? {
          provider: entry.driverKind,
          instanceId: entry.instanceId,
          models: [
            { ...model, capabilities: { ...model.capabilities, optionDescriptors: descriptors } },
          ],
          model: model.slug,
          modelOptions: draft.options,
          allowPromptInjectedEffort: false,
          onModelOptionsChange: (options) => {
            const { options: _options, ...rest } = draft;
            setDraft({ ...rest, ...(options ? { options } : {}) });
          },
        }
      : null;
  const effort = describeComposerEffort(traits, "label", "sm", messages);
  const modelOptions = new Map(
    getCustomModelOptionsByInstance(settings, [entry.snapshot], entry.instanceId, draft.model),
  );
  if (model) {
    const options = modelOptions.get(entry.instanceId) ?? [];
    if (!options.some((option) => option.slug === model.slug)) {
      modelOptions.set(entry.instanceId, [model, ...options]);
    }
  }
  const normalizedDraft = normalizeNativeSubagentPolicy(draft, entry.driverKind);
  const normalizedPolicy = normalizeNativeSubagentPolicy(policy, entry.driverKind);
  const isDirty = JSON.stringify(normalizedDraft) !== JSON.stringify(normalizedPolicy);
  const isDefault =
    normalizedPolicy.mode === "inherit" &&
    normalizedPolicy.enabled === undefined &&
    normalizedPolicy.maxConcurrent === undefined &&
    normalizedPolicy.forceAll === undefined;
  // A saved model can be missing from entry.models while its CLI is offline or refreshing; the
  // other runtime controls must stay saveable without clearing it.
  const keepsUnavailableSavedModel = Boolean(draft.model?.trim()) && draft.model === policy.model;
  const valid = draft.mode === "inherit" || model !== undefined || keepsUnavailableSavedModel;
  const maxConcurrentInvalid =
    draft.maxConcurrent !== undefined &&
    (!Number.isInteger(draft.maxConcurrent) || draft.maxConcurrent < 1 || draft.maxConcurrent > 32);
  const savedModelName =
    entry.models.find((candidate) => candidate.slug === policy.model)?.name ?? policy.model;
  const driverLabel = entry.driverKind === "codex" ? "Codex" : "Claude";
  const showDriverBadge =
    entry.snapshot.customModelsOnly ||
    entry.displayName.trim().toLowerCase() !== driverLabel.toLowerCase();
  return (
    <div className="grid gap-4 py-6">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <ProviderInstanceIcon driverKind={entry.driverKind} displayName={entry.displayName} />
        <span className="font-medium">{entry.displayName}</span>
        {showDriverBadge ? (
          <Badge variant="outline">{entry.snapshot.customModelsOnly ? "BYOK" : driverLabel}</Badge>
        ) : null}
        <Badge variant="outline" className="max-w-full">
          <span className="truncate">
            {[
              policy.mode === "override"
                ? [
                    savedModelName,
                    ...(entry.driverKind === "codex"
                      ? (policy.options?.map((option) => option.value) ?? [])
                      : []),
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : gt("Inherit parent model"),
              ...(entry.driverKind === "codex" && policy.enabled === false ? [gt("Disabled")] : []),
              ...(entry.driverKind === "codex" && policy.maxConcurrent !== undefined
                ? [gt("Max {count}", { count: policy.maxConcurrent })]
                : []),
            ]
              .filter(Boolean)
              .join(" · ")}
          </span>
        </Badge>
      </div>
      <div className="grid items-center gap-4 sm:grid-cols-2">
        <Select
          value={draft.mode}
          onValueChange={(mode) => {
            if (mode === "inherit" || mode === "override") setDraft({ ...draft, mode });
          }}
          disabled={saving || !permitted}
        >
          <SelectTrigger
            aria-label={gt("Native subagent model for {name}", { name: entry.displayName })}
          >
            <SelectValue>
              {draft.mode === "inherit" ? gt("Inherit parent model") : gt("Custom model")}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup>
            <SelectItem value="inherit">{gt("Inherit parent model")}</SelectItem>
            <SelectItem value="override">{gt("Custom model")}</SelectItem>
          </SelectPopup>
        </Select>
        {draft.mode === "override" ? (
          <ProviderModelPicker
            environmentId={environmentId}
            activeInstanceId={entry.instanceId}
            model={draft.model ?? ""}
            triggerAriaLabel={gt("Native subagent model")}
            {...(draft.model
              ? model === undefined
                ? { triggerLabel: draft.model }
                : {}
              : { triggerLabel: gt("Choose model") })}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME + " h-8 w-full sm:max-w-none"}
            lockedProvider={entry.driverKind}
            instanceEntries={[entry]}
            modelOptionsByInstance={modelOptions}
            isComposerOwned={false}
            triggerSuffix={effort.suffix}
            triggerDetail={effort.detail}
            effortColumn={<ComposerEffortColumn traits={traits} />}
            effortHeader={<ComposerEffortHeader traits={traits} />}
            footer={<ComposerPickerFooter traits={traits} />}
            disabled={saving || !permitted}
            onInstanceModelChange={(_instanceId, model) => {
              const { options: _options, ...rest } = draft;
              setDraft({ ...rest, model });
            }}
          />
        ) : null}
      </div>
      {entry.driverKind === "claudeAgent" ? (
        <>
          {entry.snapshot.customModelsOnly ? (
            <p className="text-sm text-muted-foreground">
              {gt("Inherit uses the main model. Custom overrides CLAUDE_CODE_SUBAGENT_MODEL.")}
            </p>
          ) : null}
          {draft.mode === "override" ? (
            <Label className="flex items-center">
              <Checkbox
                checked={draft.forceAll ?? false}
                disabled={saving || !permitted}
                onCheckedChange={(forceAll) => setDraft({ ...draft, forceAll })}
              />
              {gt("Force override built-in subagents (Explore/Plan)")}
            </Label>
          ) : null}
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-4">
            <Label className="flex items-center">
              <Checkbox
                checked={draft.enabled ?? true}
                disabled={saving || !permitted}
                onCheckedChange={(enabled) => setDraft({ ...draft, enabled })}
              />
              {gt("Enable native subagents")}
            </Label>
            <div className="flex items-center gap-2">
              <Label htmlFor={id}>{gt("Max concurrent threads")}</Label>
              <div className="w-20">
                <Input
                  id={id}
                  type="number"
                  min={1}
                  max={32}
                  placeholder="1-32"
                  value={draft.maxConcurrent ?? ""}
                  disabled={saving || !permitted}
                  onChange={(event) => {
                    const { maxConcurrent: _max, ...rest } = draft;
                    const value = event.target.value;
                    setDraft({
                      ...rest,
                      ...(value === "" ? {} : { maxConcurrent: Number(value) }),
                    });
                  }}
                />
              </div>
            </div>
          </div>
          {maxConcurrentInvalid ? (
            <p role="alert" className="text-sm text-destructive">
              {gt("Max concurrent threads must be a whole number between 1 and 32.")}
            </p>
          ) : null}
        </>
      )}
      <div className="flex gap-2">
        <Button
          size="sm"
          disabled={saving || !permitted || !valid || !isDirty || maxConcurrentInvalid}
          onClick={async () => {
            setSaving(true);
            await update({
              environmentId,
              input: {
                patch: { nativeSubagentDefaults: { [entry.instanceId]: normalizedDraft } },
              },
            });
            setSaving(false);
          }}
        >
          {saving ? gt("Saving…") : gt("Save changes")}
        </Button>
        <Button
          size="sm"
          variant="ghost-muted"
          disabled={saving || !permitted || (isDefault && !isDirty)}
          onClick={async () => {
            // The server already stores the default; only the draft needs resetting.
            if (isDefault) {
              setDraft(policy);
              return;
            }
            setSaving(true);
            const result = await update({
              environmentId,
              input: { patch: { nativeSubagentDefaults: { [entry.instanceId]: null } } },
            });
            if (result._tag === "Success") setDraft({ mode: "inherit" });
            setSaving(false);
          }}
        >
          {gt("Reset")}
        </Button>
      </div>
    </div>
  );
}
