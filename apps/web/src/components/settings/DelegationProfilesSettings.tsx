import { useAtomValue } from "@effect/atom-react";
import { isReasoningSelect } from "@t3tools/client-runtime/model-traits";
import type {
  EnvironmentId,
  ModelSelection,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { useState } from "react";
import { useGT } from "gt-react";

import { randomUUID } from "../../lib/utils";
import {
  deriveProviderInstanceEntries,
  isProviderInstancePickerReady,
} from "../../providerInstances";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsRow } from "./settingsLayout";
import { useSettingsScope } from "./SettingsScopeContext";

export function DelegationProfilesSettings() {
  const { environment, scope } = useSettingsScope();
  const config = environment?.serverConfig;
  if (
    environment == null ||
    config == null ||
    config.environment.capabilities.queuedRunDelegation !== true ||
    scope.kind === "project" ||
    scope.kind === "checkout"
  )
    return null;
  return (
    <DelegationProfilesEditor
      key={environment.environmentId}
      environmentId={environment.environmentId}
      label={environment.label}
      profiles={config.settings.delegationProfiles}
    />
  );
}

function DelegationProfilesEditor(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly profiles: ServerSettings["delegationProfiles"];
}) {
  const gt = useGT();
  const [draft, setDraft] = useState<{
    id: string;
    name: string;
    modelSelection: ModelSelection | null;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const update = useAtomCommand(serverEnvironment.updateSettings, "agent profiles");
  const permitted = useAtomValue(
    serverEnvironment.updateSettings.permissionAtom(props.environmentId),
  );
  const profiles = props.profiles;
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(props.environmentId)) ??
    EMPTY_SERVER_PROVIDERS;
  const entries = deriveProviderInstanceEntries(providers);
  const selectedProvider = providers.find(
    (provider) => provider.instanceId === draft?.modelSelection?.instanceId,
  );
  const model = selectedProvider?.models.find(
    (model) => model.slug === draft?.modelSelection?.model,
  );
  const reasoning = model?.capabilities?.optionDescriptors?.find(isReasoningSelect);
  const value = draft?.modelSelection?.options?.find(
    (option) => option.id === reasoning?.id,
  )?.value;
  const modelOptions = new Map(entries.map((entry) => [entry.instanceId, entry.models]));
  const first = entries.find(
    (entry) => isProviderInstancePickerReady(entry) && entry.models.length > 0,
  );
  const activeInstanceId = draft?.modelSelection?.instanceId ?? first?.instanceId;
  const write = async (change: NonNullable<ServerSettingsPatch["updateDelegationProfile"]>) => {
    setSaving(true);
    const result = await update({
      environmentId: props.environmentId,
      input: { patch: { updateDelegationProfile: change } },
    }).finally(() => {
      setSaving(false);
    });
    if (result._tag === "Success") setDraft(null);
  };
  return (
    <>
      <SettingsRow
        id="delegation-profiles"
        title={gt("Agent profiles")}
        description={props.label}
        control={
          <Button
            size="sm"
            variant="outline"
            disabled={!permitted || saving || draft !== null}
            onClick={() => setDraft({ id: randomUUID(), name: "", modelSelection: null })}
          >
            {gt("Add agent profile")}
          </Button>
        }
      />
      {profiles.map((profile) => (
        <SettingsRow
          key={profile.id}
          title={profile.name}
          description={[
            providers.find((provider) => provider.instanceId === profile.modelSelection.instanceId)
              ?.displayName ?? profile.modelSelection.instanceId,
            profile.modelSelection.model,
            ...(profile.modelSelection.options?.map((option) => option.value) ?? []),
          ].join(" · ")}
          control={
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="ghost"
                disabled={!permitted || saving}
                onClick={() => setDraft(profile)}
              >
                {gt("Edit")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={!permitted || saving}
                onClick={() => void write({ type: "remove", id: profile.id })}
              >
                {gt("Delete")}
              </Button>
            </div>
          }
        />
      ))}
      {draft === null ? null : (
        <form
          className="flex flex-wrap items-center gap-2 p-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (
              !permitted ||
              saving ||
              !draft.name.trim() ||
              draft.modelSelection === null ||
              model === undefined
            )
              return;
            const profile = {
              id: draft.id,
              name: draft.name.trim(),
              modelSelection: draft.modelSelection,
            };
            void write({ type: "save", profile });
          }}
        >
          <Input
            size="sm"
            aria-label={gt("Agent profile name")}
            placeholder={gt("Agent profile name")}
            value={draft.name}
            maxLength={80}
            disabled={saving}
            onChange={(event) => setDraft({ ...draft, name: event.target.value })}
          />
          {activeInstanceId === undefined ? null : (
            <ProviderModelPicker
              environmentId={props.environmentId}
              activeInstanceId={activeInstanceId}
              model={draft.modelSelection?.model ?? ""}
              {...(draft.modelSelection === null ? { triggerLabel: gt("Choose model") } : {})}
              lockedProvider={null}
              instanceEntries={entries}
              modelOptionsByInstance={modelOptions}
              disabled={saving}
              onInstanceModelChange={(instanceId, model) =>
                setDraft({ ...draft, modelSelection: { instanceId, model } })
              }
            />
          )}
          {reasoning === undefined || draft.modelSelection === null ? null : (
            <Select
              value={typeof value === "string" ? `effort:${value}` : "default"}
              onValueChange={(next) => {
                if (typeof next !== "string" || draft.modelSelection === null) return;
                const { instanceId, model } = draft.modelSelection;
                setDraft({
                  ...draft,
                  modelSelection: {
                    instanceId,
                    model,
                    ...(next === "default"
                      ? {}
                      : {
                          options: [{ id: reasoning.id, value: next.slice("effort:".length) }],
                        }),
                  },
                });
              }}
            >
              <SelectTrigger size="sm" aria-label={gt("Reasoning effort")}>
                <SelectValue>
                  {reasoning.options.find((option) => option.id === value)?.label ?? gt("Default")}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="default">{gt("Default")}</SelectItem>
                {reasoning.options.map((option) => (
                  <SelectItem key={option.id} value={`effort:${option.id}`}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          )}
          <Button
            type="submit"
            size="sm"
            disabled={saving || !permitted || !draft.name.trim() || model === undefined}
          >
            {gt("Save")}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => setDraft(null)}
          >
            {gt("Cancel")}
          </Button>
        </form>
      )}
    </>
  );
}
