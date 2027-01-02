import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  BOT_ACTIVITY_WINDOWS,
  BOT_ENTRY_PLACEMENTS,
  BOT_MEMORY_EMBEDDING_MODES,
  BOT_THREAD_MEMORY_HANDOFF_MODES,
  DEFAULT_BOT_ACTIVITY_WINDOW,
  DEFAULT_BOT_ENTRY_PLACEMENT,
  DEFAULT_BOT_MEMORY_API_EMBEDDING_BASE_URL,
  DEFAULT_BOT_MEMORY_API_EMBEDDING_MODEL,
  DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
  DEFAULT_BOT_MEMORY_LOCAL_EMBEDDING_MODEL,
  DEFAULT_BOT_NAME,
  DEFAULT_BOT_PET_STYLE,
  DEFAULT_BOT_THREAD_MEMORY_HANDOFF,
  customBotPetStyle,
  effectiveBotName,
  isBotPetStyle,
  isDefaultBotName,
  isSecretReference,
  normalizeBotEntryPlacement,
  normalizeBotNameForStorage,
  parseCustomBotPetId,
  resolveBotMemoryEmbeddingModelId,
  type BotActivityWindow,
  type BotMemoryEmbeddingMode,
  type BotPetPackManifest,
  type BotPetStyle,
  type BotThreadMemoryHandoffMode,
  type CanonicalBotEntryPlacement,
  type CustomBotPetId,
  type EnvironmentId,
  type ModelSelection,
  type SelectProviderOptionDescriptor,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsPatch,
  type SettingsSecretValue,
  type ThreadId,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { useId, useState } from "react";

import {
  updateClientSettings,
  useClientSettings,
  useEnvironmentSettings,
} from "../../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import {
  deriveProviderInstanceEntries,
  isProviderInstancePickerReady,
} from "../../providerInstances";
import {
  useBotPetActions,
  useBotPetDeletePermissions,
  useCustomBotPetSyncCounts,
  useEnvironmentCustomBotPetIds,
  useEnvironmentSupportsBotPets,
  useMergedBotPetCatalog,
} from "../../state/botPets";
import { useEnvironmentQuery } from "../../state/query";
import { EMPTY_SERVER_PROVIDERS, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { DEFAULT_BOT_NAME_MSG, localizedBotName } from "../../lib/bot";
import { BotPetIcon } from "../bot/BotPetIcon";
import {
  ComposerEffortColumn,
  ComposerPickerFooter,
  describeComposerEffort,
} from "../chat/ComposerModelEffort";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import type { TraitsSelectionInput } from "../chat/TraitsPicker";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { AdvancedSettings } from "./AdvancedSettings";
import { BotDetailsItemsRow } from "./BotDetailsItemsRow";
import { BotMemoryPanel } from "../bot/BotMemoryPanel";
import { BotPetCreatorDialog } from "./BotPetCreatorDialog";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsPageContainer,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { WechatSettings } from "./WechatSettings";
import { useSearchableSetting, type SettingsSearchItemId } from "./settingsSearch";

const ADVANCED_BOT_SETTING_IDS: ReadonlyArray<SettingsSearchItemId> = [
  "bot-thread-memory-handoff",
  "bot-auto-memory-capture",
  "bot-memory-sync-enabled",
  "bot-memory-embedding",
  "bot-watchdog-semantic-inspection",
  "bot-auto-triage-new-issues",
  "bot-activity-window",
  "bot-details-items",
];

function isCanonicalBotEntryPlacement(
  value: string | null | undefined,
): value is CanonicalBotEntryPlacement {
  return value != null && (BOT_ENTRY_PLACEMENTS as readonly string[]).includes(value);
}

function isBotActivityWindow(value: string | null): value is BotActivityWindow {
  return value !== null && (BOT_ACTIVITY_WINDOWS as readonly string[]).includes(value);
}

function isBotThreadMemoryHandoffMode(value: string | null): value is BotThreadMemoryHandoffMode {
  return value !== null && (BOT_THREAD_MEMORY_HANDOFF_MODES as readonly string[]).includes(value);
}

function isBotMemoryEmbeddingMode(value: string | null): value is BotMemoryEmbeddingMode {
  return value !== null && (BOT_MEMORY_EMBEDDING_MODES as readonly string[]).includes(value);
}

function BotMemoryEmbeddingRow({
  environmentId,
  embedding,
  saving,
  permitted,
  onPatch,
}: {
  readonly environmentId: EnvironmentId;
  readonly embedding: ServerSettings["botMemoryEmbedding"];
  readonly saving: boolean;
  readonly permitted: boolean;
  readonly onPatch: (patch: NonNullable<ServerSettingsPatch["botMemoryEmbedding"]>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const formId = useId();
  const secretSources = useSecretSources(environmentId);
  const memoryListQuery = useEnvironmentQuery(
    embedding.mode !== "off" && typeof serverEnvironment.botMemoryList === "function"
      ? serverEnvironment.botMemoryList({ environmentId, input: { limit: 1 } })
      : null,
  );
  const canMutateMemory = useAtomValue(
    (serverEnvironment.botMemoryMutate ?? serverEnvironment.botMemoryUpdate).permissionAtom(
      environmentId,
    ),
  );
  const mutateMemory = useAtomCommand(
    serverEnvironment.botMemoryMutate ?? serverEnvironment.botMemoryUpdate,
    { reportFailure: false },
  );
  const [reindexing, setReindexing] = useState(false);

  const [localModelDraft, setLocalModelDraft] = useState(embedding.localModelId);
  const [syncedLocalModel, setSyncedLocalModel] = useState(embedding.localModelId);
  if (syncedLocalModel !== embedding.localModelId) {
    setSyncedLocalModel(embedding.localModelId);
    setLocalModelDraft(embedding.localModelId);
  }

  const [baseUrlDraft, setBaseUrlDraft] = useState(embedding.apiBaseUrl);
  const [syncedBaseUrl, setSyncedBaseUrl] = useState(embedding.apiBaseUrl);
  if (syncedBaseUrl !== embedding.apiBaseUrl) {
    setSyncedBaseUrl(embedding.apiBaseUrl);
    setBaseUrlDraft(embedding.apiBaseUrl);
  }

  const [apiModelDraft, setApiModelDraft] = useState(embedding.apiModel);
  const [syncedApiModel, setSyncedApiModel] = useState(embedding.apiModel);
  if (syncedApiModel !== embedding.apiModel) {
    setSyncedApiModel(embedding.apiModel);
    setApiModelDraft(embedding.apiModel);
  }

  const [apiKeyDraft, setApiKeyDraft] = useState<
    | { readonly kind: "saved" }
    | { readonly kind: "new"; readonly value: SettingsSecretValue }
    | { readonly kind: "cleared" }
  >({ kind: "saved" });
  const [apiKeyValid, setApiKeyValid] = useState(true);
  const [apiKeyInputKey, setApiKeyInputKey] = useState(0);

  const modeLabel = (mode: BotMemoryEmbeddingMode) => {
    switch (mode) {
      case "off":
        return gt`Off (keyword + synonym)`;
      case "local_onnx":
        return gt`Local offline (~118 MB on demand)`;
      case "openai_compatible":
        return gt`OpenAI-compatible / Ollama API`;
    }
  };

  const normalizedLocalModel = localModelDraft.trim() || DEFAULT_BOT_MEMORY_LOCAL_EMBEDDING_MODEL;
  const localDirty = normalizedLocalModel !== embedding.localModelId;

  const trimmedBaseUrl = baseUrlDraft.trim();
  const trimmedApiModel = apiModelDraft.trim();
  const hasSavedLiteralKey = typeof embedding.apiKey === "string" && embedding.apiKey.length > 0;
  const hasSavedReferenceKey = isSecretReference(embedding.apiKey);
  const apiDirty =
    trimmedBaseUrl !== embedding.apiBaseUrl ||
    trimmedApiModel !== embedding.apiModel ||
    apiKeyDraft.kind !== "saved";

  const commitLocalModel = () => {
    setLocalModelDraft(normalizedLocalModel);
    if (!localDirty || saving || !permitted) return;
    onPatch({ localModelId: normalizedLocalModel });
  };

  const discardApiDraft = () => {
    setBaseUrlDraft(embedding.apiBaseUrl);
    setApiModelDraft(embedding.apiModel);
    setApiKeyDraft({ kind: "saved" });
    setApiKeyValid(true);
    setApiKeyInputKey((count) => count + 1);
  };

  const commitApiConfig = () => {
    if (!apiDirty || !apiKeyValid || saving || !permitted) return;
    const patch: {
      apiBaseUrl?: string;
      apiModel?: string;
      apiKey?: SettingsSecretValue;
    } = {};
    if (trimmedBaseUrl !== embedding.apiBaseUrl) {
      patch.apiBaseUrl = trimmedBaseUrl;
    }
    if (trimmedApiModel !== embedding.apiModel) {
      patch.apiModel = trimmedApiModel;
    }
    if (apiKeyDraft.kind === "new") {
      patch.apiKey = apiKeyDraft.value;
    } else if (apiKeyDraft.kind === "cleared") {
      patch.apiKey = "";
    }
    setApiKeyDraft({ kind: "saved" });
    setApiKeyInputKey((count) => count + 1);
    onPatch(patch);
  };

  const embeddingStatus = memoryListQuery.data?.embeddingStatus;
  const hasMutateCommand = serverEnvironment.botMemoryMutate !== undefined;
  const configDirty =
    (embedding.mode === "local_onnx" && localDirty) ||
    (embedding.mode === "openai_compatible" && apiDirty);
  const expectedModelId = resolveBotMemoryEmbeddingModelId(embedding);
  const statusMatchesConfig =
    embeddingStatus !== undefined &&
    embeddingStatus.mode === embedding.mode &&
    expectedModelId !== null &&
    embeddingStatus.modelId === expectedModelId;
  const indexDisabled =
    reindexing ||
    saving ||
    configDirty ||
    !hasMutateCommand ||
    !canMutateMemory ||
    !statusMatchesConfig ||
    embeddingStatus.state === "downloading" ||
    embeddingStatus.state === "indexing";

  const handleTriggerIndex = async () => {
    if (indexDisabled) return;
    setReindexing(true);
    const result = await mutateMemory({
      environmentId,
      input: { action: "reindex", force: false } as never,
    });
    setReindexing(false);
    if (result._tag === "Success") {
      memoryListQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not reindex memory`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  const indexStatusBar =
    embeddingStatus !== undefined && embeddingStatus.mode !== "off" ? (
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-xs text-muted-foreground">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="tabular-nums">
            {gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }}`}
          </span>
          {embeddingStatus.state === "downloading" ? (
            <>
              <span>·</span>
              <span className="inline-flex items-center gap-1">
                <Spinner size="xs" />
                {gt`Downloading…`}
              </span>
            </>
          ) : embeddingStatus.state === "indexing" ? (
            <>
              <span>·</span>
              <span className="inline-flex items-center gap-1">
                <Spinner size="xs" />
                {gt`Indexing…`}
              </span>
            </>
          ) : embeddingStatus.state === "ready" ? (
            <>
              <span>·</span>
              <span>{gt`Ready`}</span>
            </>
          ) : embeddingStatus.state === "idle" ? (
            <>
              <span>·</span>
              <span>{gt`Idle`}</span>
            </>
          ) : embeddingStatus.state === "error" ? (
            <>
              <span>·</span>
              <span className="min-w-0 break-words text-destructive-foreground">
                {embeddingStatus.lastError
                  ? gt`Error: ${{ error: embeddingStatus.lastError }}`
                  : gt`Error`}
              </span>
            </>
          ) : null}
        </div>
        <Button
          size="xs"
          variant="outline"
          disabled={indexDisabled}
          onClick={() => void handleTriggerIndex()}
        >
          {reindexing ? <Spinner size="xs" /> : null}
          {embedding.mode === "local_onnx" &&
          embeddingStatus.indexedCount === 0 &&
          embeddingStatus.state === "idle"
            ? gt`Download & index`
            : gt`Reindex`}
        </Button>
      </div>
    ) : null;

  return (
    <SettingsRow
      serverScoped
      {...searchableSetting("bot-memory-embedding")}
      title={gt`Semantic memory recall`}
      settingKeys={["botMemoryEmbedding"]}
      description={gt`Blend vector similarity with keyword recall when searching scoped memories.`}
      resetAction={
        embedding.mode !== DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS.mode ? (
          <SettingResetButton
            ariaLabel={gt`Reset semantic memory recall to default`}
            onClick={() => onPatch({ mode: DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS.mode })}
          />
        ) : null
      }
      control={
        <div className="w-full sm:w-64">
          <Select
            value={embedding.mode}
            disabled={saving || !permitted}
            onValueChange={(value) => {
              if (!isBotMemoryEmbeddingMode(value) || value === embedding.mode) return;
              onPatch({ mode: value });
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`Semantic memory recall`}>
              <SelectValue>{modeLabel(embedding.mode)}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              {BOT_MEMORY_EMBEDDING_MODES.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {modeLabel(mode)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
      }
    >
      {embedding.mode === "local_onnx" ? (
        <div className="mt-2 grid gap-2 rounded-lg border border-border/60 bg-muted/20 p-3">
          <div className="grid gap-1.5">
            <Label htmlFor={`${formId}-local-model`}>{gt`Local model ID`}</Label>
            <Input
              id={`${formId}-local-model`}
              size="sm"
              value={localModelDraft}
              maxLength={160}
              spellCheck={false}
              placeholder={DEFAULT_BOT_MEMORY_LOCAL_EMBEDDING_MODEL}
              disabled={saving || !permitted}
              onChange={(event) => setLocalModelDraft(event.target.value)}
              onBlur={commitLocalModel}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitLocalModel();
                } else if (event.key === "Escape") {
                  setLocalModelDraft(embedding.localModelId);
                }
              }}
            />
          </div>
          <p className="text-xs text-muted-foreground">
            {gt`Downloads ~118 MB of quantized ONNX weights on demand into local state.`}
          </p>
          {localDirty ? (
            <div className="flex items-center justify-end gap-2">
              <Button
                size="xs"
                variant="outline"
                disabled={saving}
                onClick={() => setLocalModelDraft(embedding.localModelId)}
              >
                {gt`Reset`}
              </Button>
              <Button size="xs" disabled={saving || !permitted} onClick={commitLocalModel}>
                {saving ? <Spinner /> : null}
                {gt`Save`}
              </Button>
            </div>
          ) : null}
          {indexStatusBar}
        </div>
      ) : embedding.mode === "openai_compatible" ? (
        <div className="mt-2 grid gap-2.5 rounded-lg border border-border/60 bg-muted/20 p-3">
          <div className="grid gap-1.5">
            <Label htmlFor={`${formId}-api-base-url`}>{gt`API base URL`}</Label>
            <Input
              id={`${formId}-api-base-url`}
              size="sm"
              value={baseUrlDraft}
              maxLength={512}
              spellCheck={false}
              placeholder={gt`${{ url: DEFAULT_BOT_MEMORY_API_EMBEDDING_BASE_URL }} or http://127.0.0.1:11434/v1`}
              disabled={saving || !permitted}
              onChange={(event) => setBaseUrlDraft(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${formId}-api-model`}>{gt`Embedding model`}</Label>
            <Input
              id={`${formId}-api-model`}
              size="sm"
              value={apiModelDraft}
              maxLength={160}
              spellCheck={false}
              placeholder={DEFAULT_BOT_MEMORY_API_EMBEDDING_MODEL}
              disabled={saving || !permitted}
              onChange={(event) => setApiModelDraft(event.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${formId}-api-key`}>{gt`API key (optional for local Ollama)`}</Label>
            <div className="flex items-center gap-2">
              <SecretSourceInput
                key={apiKeyInputKey}
                id={`${formId}-api-key`}
                aria-label={gt`API key`}
                className="min-w-0 flex-1"
                configured={apiKeyDraft.kind === "saved" && hasSavedLiteralKey}
                value={
                  apiKeyDraft.kind === "new"
                    ? apiKeyDraft.value
                    : apiKeyDraft.kind === "saved" && hasSavedReferenceKey
                      ? embedding.apiKey
                      : ""
                }
                sources={secretSources}
                environmentId={environmentId}
                disabled={saving || !permitted}
                placeholder={gt`Optional for local Ollama`}
                onValidityChange={setApiKeyValid}
                onSecretChange={(secret) =>
                  setApiKeyDraft(secret ? { kind: "new", value: secret } : { kind: "cleared" })
                }
                onChange={(event) => {
                  const value = event.target.value;
                  setApiKeyDraft(value ? { kind: "new", value } : { kind: "saved" });
                }}
              />
              {apiKeyDraft.kind === "saved" && (hasSavedLiteralKey || hasSavedReferenceKey) ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={saving || !permitted}
                  onClick={() => {
                    setApiKeyDraft({ kind: "cleared" });
                    setApiKeyValid(true);
                  }}
                >
                  {gt`Clear`}
                </Button>
              ) : null}
            </div>
          </div>
          {apiDirty ? (
            <div className="flex items-center justify-end gap-2">
              <Button size="xs" variant="outline" disabled={saving} onClick={discardApiDraft}>
                {gt`Discard`}
              </Button>
              <Button
                size="xs"
                disabled={saving || !permitted || !apiKeyValid}
                onClick={commitApiConfig}
              >
                {saving ? <Spinner /> : null}
                {gt`Save`}
              </Button>
            </div>
          ) : null}
          {indexStatusBar}
        </div>
      ) : null}
    </SettingsRow>
  );
}

export function BotSettingsPanel() {
  const gt = useGT();
  const { environment, connectedEnvironments } = useSettingsScope();
  const activeEnvironment =
    environment ??
    connectedEnvironments.find(
      (candidate) => candidate.serverConfig?.settings.botEnabled === true,
    ) ??
    connectedEnvironments[0] ??
    null;
  const settings = activeEnvironment?.serverConfig?.settings ?? null;
  if (activeEnvironment === null || settings === null) {
    return (
      <SettingsPageContainer>
        <p className="text-sm text-muted-foreground">
          {gt`Connect an environment to configure the assistant.`}
        </p>
      </SettingsPageContainer>
    );
  }
  if (!settings.botEnabled) {
    return (
      <SettingsPageContainer>
        <BotEnableCard
          key={`bot-enable:${activeEnvironment.environmentId}`}
          environmentId={activeEnvironment.environmentId}
          settings={settings}
        />
        <SettingsSection id="wechat" title={gt`WeChat`}>
          <WechatSettings
            key={activeEnvironment.environmentId}
            environmentId={activeEnvironment.environmentId}
            label={activeEnvironment.label}
          />
        </SettingsSection>
      </SettingsPageContainer>
    );
  }
  return (
    <SettingsPageContainer>
      <BotAgentSettingsSection
        key={`bot:${activeEnvironment.environmentId}`}
        environmentId={activeEnvironment.environmentId}
        environmentLabel={activeEnvironment.label}
        settings={settings}
      />
    </SettingsPageContainer>
  );
}

function BotEnableCard({
  environmentId,
  settings,
}: {
  readonly environmentId: EnvironmentId;
  readonly settings: ServerSettings;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const permitted = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const botName = localizedBotName(settings.botName, m);

  const enable = async () => {
    if (!permitted || busy) return;
    setBusy(true);
    const result = await updateSettings({
      environmentId,
      input: { patch: { botEnabled: true } },
    });
    setBusy(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not enable ${{ name: botName }}`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again.`,
        }),
      );
    }
  };

  return (
    <SettingsSection
      id="bot"
      title={botName}
      icon={<BotPetIcon environmentId={environmentId} />}
      description={gt`Turn on ${{ name: botName }} to configure its model, supervision scope, and instructions.`}
    >
      <SettingsRow
        serverScoped
        id={searchableSetting("bot-beta").id}
        title={gt`Enable ${{ name: botName }}`}
        settingKeys={["botEnabled"]}
        description={gt`Turn it on to save the setting immediately and start supervising threads.`}
        status={permitted ? undefined : gt`This connection cannot change settings.`}
        control={
          <Switch
            checked={false}
            disabled={!permitted || busy}
            aria-label={gt`Enable ${{ name: botName }}`}
            onCheckedChange={(checked) => {
              if (checked === true) void enable();
            }}
          />
        }
      />
    </SettingsSection>
  );
}

function BotModelRow({
  environmentId,
  settingId,
  settingKey,
  title,
  description,
  autoLabel,
  customLabel,
  resetCustomAriaLabel,
  value,
  saving,
  permitted,
  environmentSettings,
  providers,
  onChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly settingId: SettingsSearchItemId;
  readonly settingKey: "botModelSelection" | "botLaneModelSelection";
  readonly title: string;
  readonly description: string;
  readonly autoLabel: string;
  readonly customLabel: string;
  readonly resetCustomAriaLabel: string;
  readonly value: ModelSelection | null;
  readonly saving: boolean;
  readonly permitted: boolean;
  readonly environmentSettings: UnifiedSettings;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly onChange: (next: ModelSelection | null) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const [modeDraft, setModeDraft] = useState<"auto" | "custom">(value === null ? "auto" : "custom");
  const [syncedHasCustom, setSyncedHasCustom] = useState(value !== null);
  if (syncedHasCustom !== (value !== null)) {
    setSyncedHasCustom(value !== null);
    setModeDraft(value === null ? "auto" : "custom");
  }

  const entries = deriveProviderInstanceEntries(providers);
  const modelOptions = new Map(
    getCustomModelOptionsByInstance(
      environmentSettings,
      providers,
      value?.instanceId,
      value?.model,
    ),
  );
  const selectedProvider = entries.find((entry) => entry.instanceId === value?.instanceId);
  const selectedModel = selectedProvider?.models.find(
    (candidate) => candidate.slug === value?.model,
  );
  if (selectedProvider && selectedModel) {
    const options = modelOptions.get(selectedProvider.instanceId) ?? [];
    if (!options.some((option) => option.slug === selectedModel.slug)) {
      modelOptions.set(selectedProvider.instanceId, [selectedModel, ...options]);
    }
  }
  const optionDescriptors =
    selectedModel?.capabilities?.optionDescriptors?.filter(
      (descriptor): descriptor is SelectProviderOptionDescriptor =>
        descriptor.type === "select" && descriptor.role !== "mode",
    ) ?? [];
  const selectedOptions = value?.options?.filter((option) =>
    optionDescriptors.some(
      (descriptor) =>
        descriptor.id === option.id &&
        descriptor.options.some((choice) => choice.id === option.value),
    ),
  );
  const traits: TraitsSelectionInput | null =
    selectedProvider && selectedModel && value
      ? {
          provider: selectedProvider.driverKind,
          instanceId: selectedProvider.instanceId,
          models: [
            {
              ...selectedModel,
              capabilities: { ...selectedModel.capabilities, optionDescriptors },
            },
          ],
          model: value.model,
          modelOptions: selectedOptions,
          allowPromptInjectedEffort: false,
          onModelOptionsChange: (options) => {
            const { options: _previous, ...selection } = value;
            onChange({
              ...selection,
              ...(options ? { options } : {}),
            });
          },
        }
      : null;
  const effort = describeComposerEffort(traits, "label", "sm", m);
  const firstReadyEntry = entries.find(
    (entry) =>
      isProviderInstancePickerReady(entry) &&
      modelOptions.get(entry.instanceId)?.some((candidate) => !candidate.isUnavailable),
  );
  const activeInstanceId = value?.instanceId ?? firstReadyEntry?.instanceId;

  return (
    <SettingsRow
      serverScoped
      {...searchableSetting(settingId)}
      title={title}
      settingKeys={[settingKey]}
      description={description}
      resetAction={
        value !== null ? (
          <SettingResetButton
            ariaLabel={resetCustomAriaLabel}
            onClick={() => {
              setModeDraft("auto");
              onChange(null);
            }}
          />
        ) : null
      }
      control={
        <div className="flex w-full flex-col items-stretch gap-2 sm:w-64">
          <Select
            value={modeDraft}
            disabled={saving || !permitted}
            onValueChange={(next) => {
              if (next !== "auto" && next !== "custom") return;
              setModeDraft(next);
              if (next === "auto" && value !== null) {
                onChange(null);
                return;
              }
              if (next === "custom" && value === null) {
                const defaultModel = firstReadyEntry
                  ? modelOptions
                      .get(firstReadyEntry.instanceId)
                      ?.find((candidate) => !candidate.isUnavailable)
                  : undefined;
                if (firstReadyEntry && defaultModel) {
                  onChange({
                    instanceId: firstReadyEntry.instanceId,
                    model: defaultModel.slug,
                  });
                }
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={gt`${{ setting: title }} mode`}>
              <SelectValue>{modeDraft === "auto" ? autoLabel : customLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup>
              <SelectItem value="auto">{autoLabel}</SelectItem>
              <SelectItem value="custom">{customLabel}</SelectItem>
            </SelectPopup>
          </Select>
          {modeDraft === "custom" ? (
            activeInstanceId === undefined ? (
              <div className="flex flex-col gap-1">
                <p className="text-xs text-muted-foreground">
                  {gt`No available models. Set up a provider first.`}
                </p>
                <Link
                  to="/settings/providers"
                  search={{ machine: environmentId }}
                  className="w-fit text-xs underline underline-offset-2"
                >
                  {gt`Manage providers`}
                </Link>
              </div>
            ) : (
              <ProviderModelPicker
                environmentId={environmentId}
                activeInstanceId={activeInstanceId}
                model={value?.model ?? ""}
                {...(value === null ? { triggerLabel: gt`Choose model` } : {})}
                settingLabel={gt`Provider and model`}
                triggerClassName={`${SETTINGS_PICKER_TRIGGER_CLASSNAME} w-full sm:max-w-none`}
                lockedProvider={null}
                instanceEntries={entries}
                modelOptionsByInstance={modelOptions}
                isComposerOwned={false}
                triggerSuffix={effort.suffix}
                triggerDetail={effort.detail}
                effortColumn={<ComposerEffortColumn traits={traits} />}
                footer={<ComposerPickerFooter traits={traits} />}
                disabled={saving || !permitted}
                onInstanceModelChange={(instanceId, model) => {
                  if (value?.instanceId === instanceId && value.model === model) return;
                  onChange({ instanceId, model });
                }}
              />
            )
          ) : null}
        </div>
      }
    />
  );
}

function BotAgentSettingsSection({
  environmentId,
  environmentLabel,
  settings,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly settings: ServerSettings;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const { connectedEnvironments } = useSettingsScope();
  const supportsBotWorktreeReuse =
    connectedEnvironments.find((entry) => entry.environmentId === environmentId)?.serverConfig
      ?.environment.capabilities.botWorktreeReuse === true;
  const formId = useId();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, "bot settings");
  const permitted = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const providers =
    useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? EMPTY_SERVER_PROVIDERS;
  const environmentSettings = useEnvironmentSettings(environmentId);
  const [savingKeys, setSavingKeys] = useState<ReadonlySet<string>>(() => new Set());

  const defaultBotName = m(DEFAULT_BOT_NAME_MSG);
  const botDisplayName = effectiveBotName(settings.botName, defaultBotName);
  const [nameDraft, setNameDraft] = useState(botDisplayName);
  const [syncedName, setSyncedName] = useState(botDisplayName);
  if (syncedName !== botDisplayName) {
    setSyncedName(botDisplayName);
    setNameDraft(botDisplayName);
  }

  const [instructionsDraft, setInstructionsDraft] = useState(settings.botCustomInstructions);
  const [syncedInstructions, setSyncedInstructions] = useState(settings.botCustomInstructions);
  if (syncedInstructions !== settings.botCustomInstructions) {
    setSyncedInstructions(settings.botCustomInstructions);
    setInstructionsDraft(settings.botCustomInstructions);
  }

  const isSaving = (key: string) => savingKeys.has(key);

  const patchSettings = async (patch: ServerSettingsPatch) => {
    if (!permitted) return;
    const keys = Object.keys(patch);
    if (keys.length === 0 || keys.some((key) => savingKeys.has(key))) return;
    setSavingKeys((current) => new Set([...current, ...keys]));
    await updateSettings({
      environmentId,
      input: { patch },
    }).finally(() => {
      setSavingKeys((current) => {
        const next = new Set(current);
        for (const key of keys) next.delete(key);
        return next;
      });
    });
  };

  const commitName = () => {
    if (nameDraft === botDisplayName) return;
    const stored = normalizeBotNameForStorage(nameDraft, defaultBotName);
    setNameDraft(effectiveBotName(stored, defaultBotName));
    if (stored === settings.botName) return;
    void patchSettings({ botName: stored });
  };

  const commitInstructions = () => {
    if (instructionsDraft === settings.botCustomInstructions) return;
    void patchSettings({ botCustomInstructions: instructionsDraft });
  };

  const instructionsDirty = instructionsDraft !== settings.botCustomInstructions;
  const clientPetStyleOverride = useClientSettings((client) => client.botPetStyleOverride);
  const clientPetStyleOverridesByEnv = useClientSettings(
    (client) => client.botPetStyleOverridesByEnv,
  );
  const envClientOverride = clientPetStyleOverridesByEnv[environmentId] ?? null;
  const supportsBotPets = useEnvironmentSupportsBotPets(environmentId);
  const activeEnvPetIds = useEnvironmentCustomBotPetIds(environmentId);
  const botPetDeletePermissions = useBotPetDeletePermissions();
  const customPetCatalog = useMergedBotPetCatalog();
  const customPetSyncCounts = useCustomBotPetSyncCounts();
  const { remove: removeCustomPet, reconcileConnected: reconcileCustomPets } = useBotPetActions();
  const [creatorOpen, setCreatorOpen] = useState(false);
  const [editingPet, setEditingPet] = useState<BotPetPackManifest | null>(null);
  const [deletingPetId, setDeletingPetId] = useState<CustomBotPetId | null>(null);
  const entryPlacement = normalizeBotEntryPlacement(settings.botEntryPlacement);

  const resolveDeleteTargetEnvId = (pack: BotPetPackManifest): EnvironmentId =>
    activeEnvPetIds.has(pack.id)
      ? environmentId
      : (customPetCatalog.sourceEnvIdByPetId.get(pack.id) ??
        customPetCatalog.sourceEnvIdByDigest.get(pack.digest) ??
        environmentId);

  const labelForPetStyle = (style: BotPetStyle): string => {
    if (style === "hakimi") return gt`Hakimi`;
    if (style === "dewey") return gt`Dewey`;
    if (style === "pixel_cat") return gt`Pixel cat`;
    const customId = parseCustomBotPetId(style);
    if (customId !== null) {
      return customPetCatalog.activeById.get(customId)?.name ?? customId;
    }
    return gt`Hakimi`;
  };

  const envPetStyleLabel = labelForPetStyle(settings.botPetStyle);
  const clientOverrideSelectValue = clientPetStyleOverride ?? "follow";
  const envOverrideSelectValue = envClientOverride ?? "follow";

  const updateEnvClientOverride = (next: BotPetStyle | null) => {
    const nextMap = { ...clientPetStyleOverridesByEnv };
    if (next === null) {
      delete nextMap[environmentId];
    } else {
      nextMap[environmentId] = next;
    }
    void updateClientSettings({ botPetStyleOverridesByEnv: nextMap });
  };

  const handleDeleteCustomPet = async (pack: BotPetPackManifest) => {
    const targetEnvId = resolveDeleteTargetEnvId(pack);
    if (botPetDeletePermissions.get(targetEnvId) !== true) return;
    setDeletingPetId(pack.id);
    const result = await removeCustomPet({ environmentId: targetEnvId, input: { id: pack.id } });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: gt`Could not delete custom pet`,
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Please try again.`,
        });
      }
      setDeletingPetId(null);
      return;
    }
    const styleRef = customBotPetStyle(pack.id);
    if (settings.botPetStyle === styleRef && permitted) {
      void patchSettings({ botPetStyle: DEFAULT_BOT_PET_STYLE });
    }
    const nextOverridesByEnv: Record<string, BotPetStyle> = {};
    let overridesChanged = false;
    for (const [envKey, style] of Object.entries(clientPetStyleOverridesByEnv)) {
      if (style === styleRef) {
        overridesChanged = true;
      } else {
        nextOverridesByEnv[envKey] = style;
      }
    }
    const clearGlobalOverride = clientPetStyleOverride === styleRef;
    if (overridesChanged || clearGlobalOverride) {
      void updateClientSettings({
        ...(clearGlobalOverride ? { botPetStyleOverride: null } : {}),
        ...(overridesChanged ? { botPetStyleOverridesByEnv: nextOverridesByEnv } : {}),
      });
    }
    void reconcileCustomPets({}).catch(() => undefined);
    setDeletingPetId(null);
  };

  return (
    <>
      <SettingsSection
        id="bot"
        title={botDisplayName}
        icon={<BotPetIcon environmentId={environmentId} />}
        description={gt`Customize the assistant's name, pet style, entry position, model, supervision scope, and instructions.`}
      >
        <SettingsRow
          serverScoped
          id={searchableSetting("bot-beta").id}
          title={gt`Enable ${{ name: botDisplayName }}`}
          settingKeys={["botEnabled"]}
          description={gt`Keep ${{ name: botDisplayName }} active on this environment to coordinate threads and deliveries.`}
          control={
            <Switch
              checked={settings.botEnabled}
              disabled={isSaving("botEnabled") || !permitted}
              aria-label={gt`Enable ${{ name: botDisplayName }}`}
              onCheckedChange={(checked) => void patchSettings({ botEnabled: Boolean(checked) })}
            />
          }
        />

        <SettingsRow
          serverScoped
          {...searchableSetting("bot-name")}
          title={gt`Name`}
          settingKeys={["botName"]}
          description={gt`Display name shown in navigation shortcuts, headers, and @ mentions (for example, @${{ name: botDisplayName }}).`}
          resetAction={
            !isDefaultBotName(settings.botName) ? (
              <SettingResetButton
                ariaLabel={gt`Reset name to default`}
                onClick={() => {
                  setNameDraft(defaultBotName);
                  void patchSettings({ botName: DEFAULT_BOT_NAME });
                }}
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-56">
              <Input
                id={`${formId}-bot-name`}
                size="sm"
                value={nameDraft}
                maxLength={80}
                placeholder={defaultBotName}
                aria-label={gt`Assistant name`}
                disabled={isSaving("botName") || !permitted}
                onChange={(event) => setNameDraft(event.target.value)}
                onBlur={commitName}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    commitName();
                  } else if (event.key === "Escape") {
                    setNameDraft(botDisplayName);
                  }
                }}
              />
            </div>
          }
        />

        <SettingsRow
          serverScoped
          {...searchableSetting("bot-pet-style")}
          title={gt`Pet style`}
          settingKeys={["botPetStyle"]}
          description={gt`Choose the default pet style for ${{ name: botDisplayName }} on this environment. Custom pets sync automatically across connected machines.`}
          resetAction={
            settings.botPetStyle !== DEFAULT_BOT_PET_STYLE ? (
              <SettingResetButton
                ariaLabel={gt`Reset pet style to default`}
                onClick={() => void patchSettings({ botPetStyle: DEFAULT_BOT_PET_STYLE })}
              />
            ) : null
          }
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              <ToggleGroup
                variant="outline"
                size="sm"
                aria-label={gt`Pet style`}
                value={[settings.botPetStyle]}
                onValueChange={(next) => {
                  const selected = next[0];
                  if (isBotPetStyle(selected) && selected !== settings.botPetStyle) {
                    void patchSettings({ botPetStyle: selected });
                  }
                }}
              >
                <Toggle value="hakimi" disabled={isSaving("botPetStyle") || !permitted}>
                  <BotPetIcon petStyle="hakimi" iconClassName="size-4.5" />
                  {gt`Hakimi`}
                </Toggle>
                <Toggle value="dewey" disabled={isSaving("botPetStyle") || !permitted}>
                  <BotPetIcon petStyle="dewey" iconClassName="size-4.5" />
                  {gt`Dewey`}
                </Toggle>
                <Toggle value="pixel_cat" disabled={isSaving("botPetStyle") || !permitted}>
                  <BotPetIcon petStyle="pixel_cat" iconClassName="size-4.5" />
                  {gt`Pixel cat`}
                </Toggle>
                {customPetCatalog.activePacks.map((pack) => {
                  const styleRef = customBotPetStyle(pack.id);
                  return (
                    <Toggle
                      key={pack.id}
                      value={styleRef}
                      disabled={isSaving("botPetStyle") || !permitted}
                    >
                      <BotPetIcon petStyle={styleRef} iconClassName="size-4.5" />
                      <span className="max-w-24 truncate">{pack.name}</span>
                    </Toggle>
                  );
                })}
              </ToggleGroup>
              {supportsBotPets && permitted ? (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setEditingPet(null);
                    setCreatorOpen(true);
                  }}
                >
                  <PlusIcon aria-hidden strokeWidth={1.5} className="size-3.5" />
                  {gt`Create from photo`}
                </Button>
              ) : null}
            </div>
          }
        />

        {supportsBotPets && customPetCatalog.activePacks.length > 0 ? (
          <SettingsRow
            serverScoped
            title={gt`Custom pets`}
            description={gt`Synced across linked peers and connected machines.`}
            control={
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                {customPetCatalog.activePacks.map((pack) => {
                  const styleRef = customBotPetStyle(pack.id);
                  const syncStatus = customPetSyncCounts.get(pack.id);
                  const canDeletePack =
                    botPetDeletePermissions.get(resolveDeleteTargetEnvId(pack)) === true;
                  return (
                    <div
                      key={pack.id}
                      className="inline-flex items-center gap-1.5 rounded-lg border border-border/70 bg-muted/35 py-1 ps-2 pe-1 text-xs"
                    >
                      <BotPetIcon petStyle={styleRef} iconClassName="size-4" />
                      <span className="max-w-28 truncate text-foreground">{pack.name}</span>
                      {syncStatus !== undefined && syncStatus.totalCapableCount > 1 ? (
                        <SharedTooltipTrigger
                          label={gt`Synced on ${{ synced: syncStatus.syncedCount }} of ${{ total: syncStatus.totalCapableCount }} connected machines`}
                          render={
                            <span className="rounded bg-background/80 px-1 py-0.5 font-mono text-3xs tabular-nums text-muted-foreground" />
                          }
                        >
                          {syncStatus.syncedCount}/{syncStatus.totalCapableCount}
                        </SharedTooltipTrigger>
                      ) : null}
                      {permitted ? (
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost-muted"
                          aria-label={gt`Edit ${{ name: pack.name }}`}
                          onClick={() => {
                            setEditingPet(pack);
                            setCreatorOpen(true);
                          }}
                        >
                          <PencilIcon aria-hidden strokeWidth={1.5} className="size-3" />
                        </Button>
                      ) : null}
                      {canDeletePack ? (
                        <Button
                          type="button"
                          size="icon-xs"
                          variant="ghost-muted"
                          disabled={deletingPetId === pack.id}
                          aria-label={gt`Delete ${{ name: pack.name }}`}
                          onClick={() => void handleDeleteCustomPet(pack)}
                        >
                          {deletingPetId === pack.id ? (
                            <Spinner className="size-3" />
                          ) : (
                            <Trash2Icon aria-hidden strokeWidth={1.5} className="size-3" />
                          )}
                        </Button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            }
          />
        ) : null}

        <SettingsRow
          devicePreference
          {...searchableSetting("bot-pet-style-env-override")}
          title={gt`Pet style for this environment on this device`}
          description={gt`Show a different pet for this environment on this device without changing other devices.`}
          resetAction={
            envClientOverride !== null ? (
              <SettingResetButton
                ariaLabel={gt`Reset environment device pet override`}
                onClick={() => updateEnvClientOverride(null)}
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-64">
              <Select
                value={envOverrideSelectValue}
                onValueChange={(value) => {
                  if (value === "follow") {
                    if (envClientOverride !== null) updateEnvClientOverride(null);
                    return;
                  }
                  if (isBotPetStyle(value) && value !== envClientOverride) {
                    updateEnvClientOverride(value);
                  }
                }}
              >
                <SelectTrigger
                  size="sm"
                  aria-label={gt`Pet style for this environment on this device`}
                >
                  <SelectValue>
                    {envClientOverride === null ? (
                      gt`Follow device or environment`
                    ) : (
                      <span className="inline-flex items-center gap-2">
                        <BotPetIcon petStyle={envClientOverride} iconClassName="size-4" />
                        <span className="truncate">{labelForPetStyle(envClientOverride)}</span>
                      </span>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="follow">{gt`Follow device or environment`}</SelectItem>
                  <SelectItem value="hakimi">
                    <span className="inline-flex items-center gap-2">
                      <BotPetIcon petStyle="hakimi" iconClassName="size-4" />
                      <span>{gt`Hakimi`}</span>
                    </span>
                  </SelectItem>
                  <SelectItem value="dewey">
                    <span className="inline-flex items-center gap-2">
                      <BotPetIcon petStyle="dewey" iconClassName="size-4" />
                      <span>{gt`Dewey`}</span>
                    </span>
                  </SelectItem>
                  <SelectItem value="pixel_cat">
                    <span className="inline-flex items-center gap-2">
                      <BotPetIcon petStyle="pixel_cat" iconClassName="size-4" />
                      <span>{gt`Pixel cat`}</span>
                    </span>
                  </SelectItem>
                  {customPetCatalog.activePacks.map((pack) => {
                    const styleRef = customBotPetStyle(pack.id);
                    return (
                      <SelectItem key={pack.id} value={styleRef}>
                        <span className="inline-flex items-center gap-2">
                          <BotPetIcon petStyle={styleRef} iconClassName="size-4" />
                          <span className="truncate">{pack.name}</span>
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectPopup>
              </Select>
            </div>
          }
        />

        <SettingsRow
          devicePreference
          {...searchableSetting("bot-pet-style-override")}
          title={gt`Pet style on this device`}
          description={gt`Override ${{ name: botDisplayName }}'s pet style across every environment on this client.`}
          resetAction={
            clientPetStyleOverride !== null ? (
              <SettingResetButton
                ariaLabel={gt`Reset device pet style to follow environment`}
                onClick={() => void updateClientSettings({ botPetStyleOverride: null })}
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-64">
              <Select
                value={clientOverrideSelectValue}
                onValueChange={(value) => {
                  if (value === "follow") {
                    if (clientPetStyleOverride !== null) {
                      void updateClientSettings({ botPetStyleOverride: null });
                    }
                    return;
                  }
                  if (isBotPetStyle(value) && value !== clientPetStyleOverride) {
                    void updateClientSettings({ botPetStyleOverride: value });
                  }
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Pet style on this device`}>
                  <SelectValue>
                    {clientPetStyleOverride === null ? (
                      gt`Follow environment (${{ style: envPetStyleLabel }})`
                    ) : (
                      <span className="inline-flex items-center gap-2">
                        <BotPetIcon petStyle={clientPetStyleOverride} iconClassName="size-4" />
                        <span className="truncate">{labelForPetStyle(clientPetStyleOverride)}</span>
                      </span>
                    )}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="follow">
                    {gt`Follow environment (${{ style: envPetStyleLabel }})`}
                  </SelectItem>
                  <SelectItem value="hakimi">
                    <span className="inline-flex items-center gap-2">
                      <BotPetIcon petStyle="hakimi" iconClassName="size-4" />
                      <span>{gt`Hakimi`}</span>
                    </span>
                  </SelectItem>
                  <SelectItem value="dewey">
                    <span className="inline-flex items-center gap-2">
                      <BotPetIcon petStyle="dewey" iconClassName="size-4" />
                      <span>{gt`Dewey`}</span>
                    </span>
                  </SelectItem>
                  <SelectItem value="pixel_cat">
                    <span className="inline-flex items-center gap-2">
                      <BotPetIcon petStyle="pixel_cat" iconClassName="size-4" />
                      <span>{gt`Pixel cat`}</span>
                    </span>
                  </SelectItem>
                  {customPetCatalog.activePacks.map((pack) => {
                    const styleRef = customBotPetStyle(pack.id);
                    return (
                      <SelectItem key={pack.id} value={styleRef}>
                        <span className="inline-flex items-center gap-2">
                          <BotPetIcon petStyle={styleRef} iconClassName="size-4" />
                          <span className="truncate">{pack.name}</span>
                        </span>
                      </SelectItem>
                    );
                  })}
                </SelectPopup>
              </Select>
            </div>
          }
        />

        <BotPetCreatorDialog
          open={creatorOpen}
          onOpenChange={(nextOpen) => {
            setCreatorOpen(nextOpen);
            if (!nextOpen) setEditingPet(null);
          }}
          environmentId={environmentId}
          editingPet={editingPet}
          onSaved={(style) => {
            if (editingPet === null && permitted) {
              void patchSettings({ botPetStyle: style });
            }
          }}
        />

        <SettingsRow
          serverScoped
          {...searchableSetting("bot-entry-placement")}
          title={gt`Entry position`}
          settingKeys={["botEntryPlacement"]}
          description={gt`Choose where ${{ name: botDisplayName }} appears in chat.`}
          resetAction={
            entryPlacement !== DEFAULT_BOT_ENTRY_PLACEMENT ? (
              <SettingResetButton
                ariaLabel={gt`Reset entry position to default`}
                onClick={() =>
                  void patchSettings({ botEntryPlacement: DEFAULT_BOT_ENTRY_PLACEMENT })
                }
              />
            ) : null
          }
          control={
            <div className="w-full sm:w-64">
              <Select
                value={entryPlacement}
                disabled={isSaving("botEntryPlacement") || !permitted}
                onValueChange={(value) => {
                  if (!isCanonicalBotEntryPlacement(value) || value === entryPlacement) return;
                  void patchSettings({ botEntryPlacement: value });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Entry position`}>
                  <SelectValue>
                    {entryPlacement === "topbar_capsule"
                      ? gt`Top bar capsule`
                      : entryPlacement === "corner_pet"
                        ? gt`Bottom-right corner pet`
                        : gt`Composer pet (default)`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="composer_pet">{gt`Composer pet (default)`}</SelectItem>
                  <SelectItem value="topbar_capsule">{gt`Top bar capsule`}</SelectItem>
                  <SelectItem value="corner_pet">{gt`Bottom-right corner pet`}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />

        <BotModelRow
          environmentId={environmentId}
          settingId="bot-model"
          settingKey="botModelSelection"
          title={gt`Model`}
          description={gt`Choose a dedicated model for ${{ name: botDisplayName }}, or let it follow your ready default provider automatically.`}
          autoLabel={gt`Automatic (ready default)`}
          customLabel={gt`Custom model`}
          resetCustomAriaLabel={gt`Reset model to automatic`}
          value={settings.botModelSelection}
          saving={isSaving("botModelSelection")}
          permitted={permitted}
          environmentSettings={environmentSettings}
          providers={providers}
          onChange={(next) => void patchSettings({ botModelSelection: next })}
        />

        <BotModelRow
          environmentId={environmentId}
          settingId="bot-supervision-model"
          settingKey="botLaneModelSelection"
          title={gt`Supervision model`}
          description={gt`Use a lightweight, fast model for background supervision and remediation, or reuse the same model as ${{ name: botDisplayName }}.`}
          autoLabel={gt`Same as ${{ name: botDisplayName }}`}
          customLabel={gt`Custom model`}
          resetCustomAriaLabel={gt`Reset supervision model to same as ${{ name: botDisplayName }}`}
          value={settings.botLaneModelSelection}
          saving={isSaving("botLaneModelSelection")}
          permitted={permitted}
          environmentSettings={environmentSettings}
          providers={providers}
          onChange={(next) => void patchSettings({ botLaneModelSelection: next })}
        />

        <SettingsRow
          serverScoped
          {...searchableSetting("bot-supervision-scope")}
          title={gt`Supervision`}
          settingKeys={["botGlobalSupervision"]}
          description={
            settings.botGlobalSupervision
              ? gt`Automatically supervise all active top-level threads on this environment unless paused per thread.`
              : gt`Supervise only threads where you @-mention ${{ name: botDisplayName }}, threads it starts, or threads manually resumed in the thread menu.`
          }
          control={
            <div className="w-full sm:w-64">
              <Select
                value={settings.botGlobalSupervision ? "all" : "mentions"}
                disabled={isSaving("botGlobalSupervision") || !permitted}
                onValueChange={(value) => {
                  if (value !== "all" && value !== "mentions") return;
                  const nextGlobal = value === "all";
                  if (nextGlobal === settings.botGlobalSupervision) return;
                  void patchSettings({ botGlobalSupervision: nextGlobal });
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Supervision scope`}>
                  <SelectValue>
                    {settings.botGlobalSupervision
                      ? gt`Supervise all active threads`
                      : gt`Only threads I @-mention`}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  <SelectItem value="all">{gt`Supervise all active threads`}</SelectItem>
                  <SelectItem value="mentions">{gt`Only threads I @-mention`}</SelectItem>
                </SelectPopup>
              </Select>
            </div>
          }
        />

        <SettingsRow
          serverScoped
          {...searchableSetting("bot-auto-remediate")}
          title={gt`Automatically fix issues before reporting`}
          settingKeys={["botAutoRemediate"]}
          description={gt`Wake coding threads to fix failing checks, merge conflicts, or clear review feedback before reporting back. Permission approvals still require you.`}
          control={
            <Switch
              checked={settings.botAutoRemediate}
              disabled={isSaving("botAutoRemediate") || !permitted}
              onCheckedChange={(checked) =>
                void patchSettings({ botAutoRemediate: Boolean(checked) })
              }
              aria-label={gt`Automatically fix issues before reporting`}
            />
          }
        />

        <SettingsRow
          serverScoped
          {...searchableSetting("bot-custom-instructions")}
          title={gt`Custom instructions`}
          settingKeys={["botCustomInstructions"]}
          description={gt`Additional persona, workflow, or repository guidelines synced to ${{ name: botDisplayName }}'s AGENTS.md.`}
        >
          <div className="mt-2 grid gap-2">
            <Textarea
              id={`${formId}-bot-instructions`}
              value={instructionsDraft}
              maxLength={16000}
              rows={4}
              placeholder={gt`Add custom instructions for ${{ name: botDisplayName }}…`}
              aria-label={gt`Custom instructions`}
              disabled={isSaving("botCustomInstructions") || !permitted}
              onChange={(event) => setInstructionsDraft(event.target.value)}
              onBlur={commitInstructions}
            />
            {instructionsDirty ? (
              <div className="flex items-center justify-end gap-2">
                <Button
                  size="xs"
                  variant="outline"
                  disabled={isSaving("botCustomInstructions")}
                  onClick={() => setInstructionsDraft(settings.botCustomInstructions)}
                >
                  {gt`Discard`}
                </Button>
                <Button
                  size="xs"
                  disabled={isSaving("botCustomInstructions") || !permitted}
                  onClick={commitInstructions}
                >
                  {isSaving("botCustomInstructions") ? <Spinner /> : null}
                  {gt`Save`}
                </Button>
              </div>
            ) : null}
          </div>
        </SettingsRow>

        <SettingsRow
          {...searchableSetting("bot-memory")}
          title={gt({ context: "bot details item: persistent MEMORY.md notes" })`Memory`}
          description={gt`Manage persistent notes, repository lessons, and preferences remembered by ${{ name: botDisplayName }}.`}
        >
          <BotMemoryPanel environmentId={environmentId} />
        </SettingsRow>

        <AdvancedSettings
          targetIds={ADVANCED_BOT_SETTING_IDS.map((id) => searchableSetting(id).id)}
        >
          <SettingsRow
            serverScoped
            {...searchableSetting("bot-thread-memory-handoff")}
            title={gt`Thread memory handoff`}
            settingKeys={["botThreadMemoryHandoff"]}
            description={gt`Control whether scoped memories are passed to threads launched by ${{ name: botDisplayName }}. Router decides keeps context lean by attaching only selected items when relevant.`}
            resetAction={
              settings.botThreadMemoryHandoff !== DEFAULT_BOT_THREAD_MEMORY_HANDOFF ? (
                <SettingResetButton
                  ariaLabel={gt`Reset memory handoff mode to default`}
                  onClick={() =>
                    void patchSettings({
                      botThreadMemoryHandoff: DEFAULT_BOT_THREAD_MEMORY_HANDOFF,
                    })
                  }
                />
              ) : null
            }
            control={
              <div className="w-full sm:w-64">
                <Select
                  value={settings.botThreadMemoryHandoff}
                  disabled={isSaving("botThreadMemoryHandoff") || !permitted}
                  onValueChange={(value) => {
                    if (
                      !isBotThreadMemoryHandoffMode(value) ||
                      value === settings.botThreadMemoryHandoff
                    ) {
                      return;
                    }
                    void patchSettings({ botThreadMemoryHandoff: value });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Thread memory handoff`}>
                    <SelectValue>
                      {settings.botThreadMemoryHandoff === "off"
                        ? gt({ context: "bot memory handoff mode" })`Off`
                        : settings.botThreadMemoryHandoff === "auto"
                          ? gt({ context: "bot memory handoff mode" })`Automatic`
                          : gt({ context: "bot memory handoff mode" })`Router decides`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="off">
                      {gt({ context: "bot memory handoff mode" })`Off`}
                    </SelectItem>
                    <SelectItem value="router_decides">
                      {gt({ context: "bot memory handoff mode" })`Router decides`}
                    </SelectItem>
                    <SelectItem value="auto">
                      {gt({ context: "bot memory handoff mode" })`Automatic`}
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            }
          />

          <SettingsRow
            serverScoped
            {...searchableSetting("bot-auto-memory-capture")}
            title={gt`Auto-learn & consolidate memories`}
            settingKeys={["botAutoMemoryCapture"]}
            description={gt`Automatically extract durable preferences and repo lessons in the background, flush before compaction, and run periodic Dream consolidation.`}
            control={
              <Switch
                checked={settings.botAutoMemoryCapture}
                disabled={isSaving("botAutoMemoryCapture") || !permitted}
                onCheckedChange={(checked) =>
                  void patchSettings({ botAutoMemoryCapture: Boolean(checked) })
                }
                aria-label={gt`Auto-learn & consolidate memories`}
              />
            }
          />

          <SettingsRow
            serverScoped
            {...searchableSetting("bot-memory-sync-enabled")}
            title={gt`Cross-machine memory sync`}
            settingKeys={["botMemorySyncEnabled"]}
            description={gt`Opt-in sync for portable global, tag, and Git repository memories across trusted peers. Local environment notes and raw episodes always stay on this machine.`}
            control={
              <Switch
                checked={settings.botMemorySyncEnabled}
                disabled={isSaving("botMemorySyncEnabled") || !permitted}
                onCheckedChange={(checked) =>
                  void patchSettings({ botMemorySyncEnabled: Boolean(checked) })
                }
                aria-label={gt`Cross-machine memory sync`}
              />
            }
          />

          <BotMemoryEmbeddingRow
            environmentId={environmentId}
            embedding={settings.botMemoryEmbedding ?? DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS}
            saving={isSaving("botMemoryEmbedding")}
            permitted={permitted}
            onPatch={(next) => void patchSettings({ botMemoryEmbedding: next })}
          />

          <SettingsRow
            serverScoped
            {...searchableSetting("bot-watchdog-semantic-inspection")}
            title={gt`Semantic stall inspection`}
            settingKeys={["botWatchdogSemanticInspection"]}
            description={gt`Let the watchdog occasionally ask a lightweight text model whether a long-running watched thread is semantically stuck. Only runs when no tools have advanced and a lightweight model is configured.`}
            control={
              <Switch
                checked={settings.botWatchdogSemanticInspection}
                disabled={isSaving("botWatchdogSemanticInspection") || !permitted}
                onCheckedChange={(checked) =>
                  void patchSettings({ botWatchdogSemanticInspection: Boolean(checked) })
                }
                aria-label={gt`Semantic stall inspection`}
              />
            }
          />

          <SettingsRow
            serverScoped
            {...searchableSetting("bot-auto-triage-new-issues")}
            title={gt`Pre-triage newly assigned issues`}
            settingKeys={["botAutoTriageNewIssues"]}
            description={gt`When enabled, only the moment you turn it on is recorded as a watermark and existing issues are never replayed. After that, each newly opened or newly assigned requirement gets a read-only three-line pre-triage card in the Router inbox. It never edits code, posts tracker comments, or opens a pull request.`}
            control={
              <Switch
                checked={settings.botAutoTriageNewIssues}
                disabled={isSaving("botAutoTriageNewIssues") || !permitted}
                onCheckedChange={(checked) =>
                  void patchSettings({ botAutoTriageNewIssues: Boolean(checked) })
                }
                aria-label={gt`Pre-triage newly assigned issues`}
              />
            }
          />

          <SettingsRow
            serverScoped
            {...searchableSetting("bot-activity-window")}
            title={gt`Subagent and side chat history`}
            settingKeys={["botActivityWindow"]}
            description={gt`How far back ${{ name: botDisplayName }}'s panel shows finished subagents and side chats. Running work always stays visible.`}
            resetAction={
              settings.botActivityWindow !== DEFAULT_BOT_ACTIVITY_WINDOW ? (
                <SettingResetButton
                  ariaLabel={gt`Reset history range to default`}
                  onClick={() =>
                    void patchSettings({ botActivityWindow: DEFAULT_BOT_ACTIVITY_WINDOW })
                  }
                />
              ) : null
            }
            control={
              <div className="w-full sm:w-64">
                <Select
                  value={settings.botActivityWindow}
                  disabled={isSaving("botActivityWindow") || !permitted}
                  onValueChange={(value) => {
                    if (!isBotActivityWindow(value) || value === settings.botActivityWindow) return;
                    void patchSettings({ botActivityWindow: value });
                  }}
                >
                  <SelectTrigger size="sm" aria-label={gt`Subagent and side chat history`}>
                    <SelectValue>
                      {settings.botActivityWindow === "1h"
                        ? gt`Last hour`
                        : settings.botActivityWindow === "6h"
                          ? gt`Last 6 hours`
                          : settings.botActivityWindow === "7d"
                            ? gt`Last 7 days`
                            : settings.botActivityWindow === "all"
                              ? gt`All history`
                              : gt`Last 24 hours`}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    <SelectItem value="1h">{gt`Last hour`}</SelectItem>
                    <SelectItem value="6h">{gt`Last 6 hours`}</SelectItem>
                    <SelectItem value="24h">{gt`Last 24 hours`}</SelectItem>
                    <SelectItem value="7d">{gt`Last 7 days`}</SelectItem>
                    <SelectItem value="all">{gt`All history`}</SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            }
          />

          {supportsBotWorktreeReuse ? (
            <SettingsRow
              title={gt`Worktree reuse (experimental)`}
              description={
                settings.botWorktreeReuse
                  ? gt`Enabled in Labs. ${{ name: botDisplayName }} and scheduled tasks reuse eligible idle automation worktrees instead of creating new checkouts.`
                  : gt`Configure in Labs to reuse eligible idle automation worktrees and cut disk usage for ${{ name: botDisplayName }} fixes and log patrols.`
              }
              control={
                <Button size="xs" variant="outline" render={<Link to="/settings/labs" />}>
                  {gt`Open Labs`}
                </Button>
              }
            />
          ) : null}

          <BotDetailsItemsRow />
        </AdvancedSettings>
      </SettingsSection>
      <BotWechatSettingsSection
        environmentId={environmentId}
        environmentLabel={environmentLabel}
        botName={botDisplayName}
        botThreadId={settings.botThreadId}
        botWechatEnabled={settings.botWechatEnabled}
        disabled={isSaving("botWechatEnabled") || !permitted}
        enabledByPermission={permitted}
        onToggleWechatEnabled={(checked) => void patchSettings({ botWechatEnabled: checked })}
      />
    </>
  );
}

function BotWechatSettingsSection({
  environmentId,
  environmentLabel,
  botName,
  botThreadId,
  botWechatEnabled,
  disabled,
  enabledByPermission,
  onToggleWechatEnabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly botName: string;
  readonly botThreadId: ThreadId | null;
  readonly botWechatEnabled: boolean;
  readonly disabled: boolean;
  readonly enabledByPermission: boolean;
  readonly onToggleWechatEnabled: (checked: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const searchableSetting = useSearchableSetting();
  const canMutateWechat = useAtomValue(
    serverEnvironment.mutateWechat.permissionAtom(environmentId),
  );
  const canEnsureBot = useAtomValue(serverEnvironment.ensureBot.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    canMutateWechat && botWechatEnabled
      ? serverEnvironment.wechat({ environmentId, input: {} })
      : null,
  );
  const mutateWechat = useAtomCommand(serverEnvironment.mutateWechat, { reportFailure: false });
  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });
  const [binding, setBinding] = useState(false);

  const state = query.data;
  const isPaired = Boolean(state?.botId);
  const isBoundToBot =
    isPaired &&
    (state?.threadId === null || (botThreadId !== null && state?.threadId === botThreadId));

  const bindToBot = async () => {
    if (binding || !canMutateWechat || !state?.botId) return;
    setBinding(true);
    let targetThreadId = botThreadId;
    if (targetThreadId === null) {
      if (!canEnsureBot) {
        setBinding(false);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not bind WeChat`,
            description: gt`Permission required to start the assistant.`,
          }),
        );
        return;
      }
      const ensured = await ensureBot({ environmentId, input: {} });
      if (ensured._tag !== "Success") {
        setBinding(false);
        if (!isAtomCommandInterrupted(ensured)) {
          toastManager.add(
            stackedThreadToast({
              type: "error",
              title: gt`Could not bind WeChat`,
              description:
                thrownErrorMessage(squashAtomCommandFailure(ensured), m) ?? gt`An error occurred.`,
            }),
          );
        }
        return;
      }
      targetThreadId = ensured.value.threadId;
    }
    const result = await mutateWechat({
      environmentId,
      input: {
        type: "configure",
        threadId: targetThreadId,
        pushEnabled: state.pushEnabled,
        pushAllThreads: state.pushAllThreads,
      },
    });
    setBinding(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not bind WeChat`,
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`An error occurred.`,
        }),
      );
    }
  };

  const firstRowProps = searchableSetting("bot-wechat");
  return (
    <SettingsSection id="wechat" title={gt`WeChat`}>
      <SettingsRow
        serverScoped
        {...firstRowProps}
        title={gt`Enable WeChat connection`}
        settingKeys={["botWechatEnabled"]}
        description={gt`Let ${{ name: botName }} chat and send updates through WeChat. Connect it once, then manage the binding below.`}
        control={
          <Switch
            checked={botWechatEnabled}
            disabled={disabled || !enabledByPermission}
            onCheckedChange={(checked) => onToggleWechatEnabled(Boolean(checked))}
            aria-label={gt`Enable WeChat connection`}
          />
        }
      />
      {botWechatEnabled && isPaired && !isBoundToBot ? (
        <SettingsRow
          title={gt`Bind WeChat to ${{ name: botName }}`}
          description={gt`WeChat is connected. Bind it directly to ${{ name: botName }} to chat from WeChat.`}
          control={
            <Button
              size="sm"
              disabled={!canMutateWechat || binding}
              onClick={() => void bindToBot()}
            >
              {binding ? <Spinner /> : null}
              {gt`Bind WeChat to ${{ name: botName }}`}
            </Button>
          }
        />
      ) : null}
      {botWechatEnabled ? (
        <WechatSettings
          key={environmentId}
          environmentId={environmentId}
          label={environmentLabel}
        />
      ) : null}
    </SettingsSection>
  );
}
