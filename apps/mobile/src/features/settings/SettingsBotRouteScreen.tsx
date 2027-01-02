import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  BOT_ACTIVITY_WINDOWS,
  BOT_ENTRY_PLACEMENTS,
  BOT_MEMORY_EMBEDDING_MODES,
  BOT_PET_STYLES,
  BOT_THREAD_MEMORY_HANDOFF_MODES,
  DEFAULT_BOT_ENTRY_PLACEMENT,
  DEFAULT_BOT_MEMORY_API_EMBEDDING_BASE_URL,
  DEFAULT_BOT_MEMORY_API_EMBEDDING_MODEL,
  DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS,
  DEFAULT_BOT_MEMORY_LOCAL_EMBEDDING_MODEL,
  DEFAULT_BOT_PET_STYLE,
  customBotPetStyle,
  effectiveBotName,
  isSecretReference,
  normalizeBotEntryPlacement,
  normalizeBotNameForStorage,
  resolveBotMemoryEmbeddingModelId,
  type BotActivityWindow,
  type BotMemoryEmbeddingMode,
  type BotPetPackManifest,
  type BotPetStyle,
  type BotThreadMemoryHandoffMode,
  type BuiltInBotPetStyle,
  type CanonicalBotEntryPlacement,
  type CustomBotPetId,
  type EnvironmentId,
  type ModelSelection,
  type ServerConfig as T3ServerConfig,
  type ServerSettings,
  type ServerSettingsPatch,
  type ThreadId,
} from "@t3tools/contracts";
import { LegendList } from "@legendapp/list/react-native";
import { type StaticScreenProps } from "@react-navigation/native";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import type { AppBarMenu } from "../../components/ui/AppBar.types";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import { buildModelOptions } from "../../lib/modelOptions";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import {
  botPreferencesSaveCommand,
  useBotPetStyleOverride,
  useBotPetStyleOverridesByEnv,
} from "../../state/bot";
import {
  useBotPetActions,
  useCustomBotPetSyncCounts,
  useEnvironmentBotPetIds,
  useEnvironmentSupportsBotPets,
  useMergedBotPetCatalog,
} from "../../state/botPets";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotMemorySheet } from "../bot/BotMemorySheet";
import { BotPetIcon } from "../bot/BotPetIcon";
import {
  DEFAULT_BOT_NAME_MSG,
  localizedBotName,
  resolveEffectiveBotPetStyle,
} from "../bot/bot.logic";
import { BotPetCreatorSheet } from "./BotPetCreatorSheet";
import { WechatSettingsSection } from "./WechatSettingsSection";
import { useAppearancePreferences } from "./appearance/AppearancePreferencesProvider";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import {
  managedSettingReason,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
} from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

const BOT_PET_STYLE_LABELS: Readonly<Record<BuiltInBotPetStyle, string | Msg>> = {
  hakimi: msg({ context: "bot pet style" })`Hakimi`,
  dewey: msg({ context: "bot pet style" })`Dewey`,
  pixel_cat: msg({ context: "bot pet style" })`Pixel cat`,
};

const BOT_PET_STYLE_SUBTITLES: Readonly<Record<BuiltInBotPetStyle, string | Msg>> = {
  hakimi: msg({ context: "bot pet style subtitle" })`Animated kangaroo`,
  dewey: msg({ context: "bot pet style subtitle" })`Mochi cat`,
  pixel_cat: msg({ context: "bot pet style subtitle" })`Pixel art cat`,
};

const BOT_ENTRY_PLACEMENT_ORDER: readonly CanonicalBotEntryPlacement[] = [
  "composer_pet",
  ...BOT_ENTRY_PLACEMENTS.filter((placement) => placement !== "composer_pet"),
];

const BOT_ENTRY_PLACEMENT_META: Readonly<
  Record<
    CanonicalBotEntryPlacement,
    { readonly label: string | Msg; readonly description: string | Msg }
  >
> = {
  composer_pet: {
    label: msg({ context: "bot entry placement" })`Above composer`,
    description: msg`Rest the pet on the top edge of the chat composer.`,
  },
  topbar_capsule: {
    label: msg({ context: "bot entry placement" })`Top bar capsule`,
    description: msg`Show a compact status capsule in the top bar.`,
  },
  corner_pet: {
    label: msg({ context: "bot entry placement" })`Corner pet`,
    description: msg`Pin the pet to the bottom-right corner of the workspace.`,
  },
};

const BOT_ACTIVITY_WINDOW_LABELS: Readonly<Record<BotActivityWindow, string | Msg>> = {
  "1h": msg`Last hour`,
  "6h": msg`Last 6 hours`,
  "24h": msg`Last 24 hours`,
  "7d": msg`Last 7 days`,
  all: msg`All history`,
};

const BOT_HANDOFF_MODE_LABELS: Readonly<Record<BotThreadMemoryHandoffMode, string | Msg>> = {
  off: msg({ context: "bot memory handoff mode" })`Off`,
  router_decides: msg({ context: "bot memory handoff mode" })`Router decides`,
  auto: msg({ context: "bot memory handoff mode" })`Automatic`,
};

const BOT_EMBEDDING_MODE_LABELS: Readonly<Record<BotMemoryEmbeddingMode, string | Msg>> = {
  off: msg({ context: "bot memory embedding mode" })`Off`,
  local_onnx: msg({ context: "bot memory embedding mode" })`Local offline`,
  openai_compatible: msg({ context: "bot memory embedding mode" })`API / Ollama`,
};

function BotEmbeddingConfigFields(props: {
  readonly environmentId: EnvironmentId;
  readonly embedding: ServerSettings["botMemoryEmbedding"];
  readonly disabled: boolean;
  readonly saving: boolean;
  readonly onSave: (patch: NonNullable<ServerSettingsPatch["botMemoryEmbedding"]>) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const memoryListQuery = useEnvironmentQuery(
    props.embedding.mode !== "off" && typeof serverEnvironment.botMemoryList === "function"
      ? serverEnvironment.botMemoryList({
          environmentId: props.environmentId,
          input: { limit: 1 },
        })
      : null,
  );
  const canMutateMemory = useAtomValue(
    (
      serverEnvironment.botMemoryMutate ??
      serverEnvironment.botMemoryUpdate ??
      serverEnvironment.mutateWechat
    ).permissionAtom(props.environmentId),
  );
  const mutateMemory = useAtomCommand(
    serverEnvironment.botMemoryMutate ??
      serverEnvironment.botMemoryUpdate ??
      serverEnvironment.mutateWechat,
    { reportFailure: false },
  );
  const [reindexing, setReindexing] = useState(false);
  const [localModelDraft, setLocalModelDraft] = useState(props.embedding.localModelId);
  const [syncedLocalModel, setSyncedLocalModel] = useState(props.embedding.localModelId);
  if (syncedLocalModel !== props.embedding.localModelId) {
    setSyncedLocalModel(props.embedding.localModelId);
    setLocalModelDraft(props.embedding.localModelId);
  }

  const [baseUrlDraft, setBaseUrlDraft] = useState(props.embedding.apiBaseUrl);
  const [syncedBaseUrl, setSyncedBaseUrl] = useState(props.embedding.apiBaseUrl);
  if (syncedBaseUrl !== props.embedding.apiBaseUrl) {
    setSyncedBaseUrl(props.embedding.apiBaseUrl);
    setBaseUrlDraft(props.embedding.apiBaseUrl);
  }

  const [apiModelDraft, setApiModelDraft] = useState(props.embedding.apiModel);
  const [syncedApiModel, setSyncedApiModel] = useState(props.embedding.apiModel);
  if (syncedApiModel !== props.embedding.apiModel) {
    setSyncedApiModel(props.embedding.apiModel);
    setApiModelDraft(props.embedding.apiModel);
  }

  const [apiKeyDraft, setApiKeyDraft] = useState<string | null>(null);
  const hasSavedKey =
    (typeof props.embedding.apiKey === "string" && props.embedding.apiKey.length > 0) ||
    isSecretReference(props.embedding.apiKey);

  const embeddingStatus = memoryListQuery.data?.embeddingStatus;
  const hasMutateCommand = serverEnvironment.botMemoryMutate !== undefined;
  const normalizedLocalModel = localModelDraft.trim() || DEFAULT_BOT_MEMORY_LOCAL_EMBEDDING_MODEL;
  const localConfigDirty =
    props.embedding.mode === "local_onnx" && normalizedLocalModel !== props.embedding.localModelId;
  const apiConfigDirty =
    props.embedding.mode === "openai_compatible" &&
    (baseUrlDraft.trim() !== props.embedding.apiBaseUrl ||
      apiModelDraft.trim() !== props.embedding.apiModel ||
      apiKeyDraft !== null);
  const configDirty = localConfigDirty || apiConfigDirty;
  const expectedModelId = resolveBotMemoryEmbeddingModelId(props.embedding);
  const statusMatchesConfig =
    embeddingStatus !== undefined &&
    embeddingStatus.mode === props.embedding.mode &&
    expectedModelId !== null &&
    embeddingStatus.modelId === expectedModelId;
  const indexDisabled =
    reindexing ||
    props.disabled ||
    props.saving ||
    configDirty ||
    !hasMutateCommand ||
    !canMutateMemory ||
    !statusMatchesConfig ||
    embeddingStatus.state === "downloading" ||
    embeddingStatus.state === "indexing";

  const triggerReindex = async () => {
    if (indexDisabled) return;
    setReindexing(true);
    const result = await mutateMemory({
      environmentId: props.environmentId,
      input: { action: "reindex", force: false } as never,
    });
    setReindexing(false);
    if (result._tag === "Success") {
      memoryListQuery.refresh();
      return;
    }
    if (!isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not reindex memory`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      );
    }
  };

  const indexStatusRow =
    embeddingStatus !== undefined && embeddingStatus.mode !== "off" ? (
      <View className="flex-row items-center justify-between gap-2 border-t border-border-subtle pt-2">
        <Text className="flex-1 text-xs text-foreground-muted">
          {embeddingStatus.state === "downloading"
            ? gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Downloading…`
            : embeddingStatus.state === "indexing"
              ? gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Indexing…`
              : embeddingStatus.state === "ready"
                ? gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Ready`
                : embeddingStatus.state === "error"
                  ? embeddingStatus.lastError
                    ? gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Error: ${{ error: embeddingStatus.lastError }}`
                    : gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }} · Error`
                  : gt`Semantic index: ${{ indexed: embeddingStatus.indexedCount }}/${{ total: embeddingStatus.totalActive }}`}
        </Text>
        <Button
          label={
            props.embedding.mode === "local_onnx" &&
            embeddingStatus.indexedCount === 0 &&
            embeddingStatus.state === "idle"
              ? gt`Download & index`
              : gt`Reindex`
          }
          size="inline"
          tone="text"
          loading={reindexing}
          disabled={indexDisabled}
          onPress={() => void triggerReindex()}
        />
      </View>
    ) : null;

  if (props.embedding.mode === "local_onnx") {
    const normalized = localModelDraft.trim() || DEFAULT_BOT_MEMORY_LOCAL_EMBEDDING_MODEL;
    const dirty = normalized !== props.embedding.localModelId;
    return (
      <View className="gap-2 border-t border-border-subtle px-4 py-3">
        <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Local model ID`}</Text>
        <AppTextInput
          accessibilityLabel={gt`Local model ID`}
          value={localModelDraft}
          onChangeText={setLocalModelDraft}
          editable={!props.disabled}
          maxLength={160}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={DEFAULT_BOT_MEMORY_LOCAL_EMBEDDING_MODEL}
          className="rounded-xl border border-border px-3 py-2 text-sm text-foreground"
        />
        <Text className="text-xs text-foreground-muted">
          {gt`Downloads ~118 MB of quantized ONNX weights on demand into local state.`}
        </Text>
        {dirty ? (
          <View className="flex-row justify-end gap-2">
            <Button
              label={gt`Discard`}
              size="inline"
              tone="secondary"
              disabled={props.disabled}
              onPress={() => setLocalModelDraft(props.embedding.localModelId)}
            />
            <Button
              label={gt`Save`}
              size="inline"
              tone="primary"
              disabled={props.disabled}
              onPress={() => {
                setLocalModelDraft(normalized);
                props.onSave({ localModelId: normalized });
              }}
            />
          </View>
        ) : null}
        {indexStatusRow}
      </View>
    );
  }

  if (props.embedding.mode === "openai_compatible") {
    const trimmedBaseUrl = baseUrlDraft.trim();
    const trimmedApiModel = apiModelDraft.trim();
    const dirty =
      trimmedBaseUrl !== props.embedding.apiBaseUrl ||
      trimmedApiModel !== props.embedding.apiModel ||
      apiKeyDraft !== null;
    return (
      <View className="gap-2.5 border-t border-border-subtle px-4 py-3">
        <View className="gap-1">
          <Text className="text-xs font-t3-medium text-foreground-muted">{gt`API base URL`}</Text>
          <AppTextInput
            accessibilityLabel={gt`API base URL`}
            value={baseUrlDraft}
            onChangeText={setBaseUrlDraft}
            editable={!props.disabled}
            maxLength={512}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={DEFAULT_BOT_MEMORY_API_EMBEDDING_BASE_URL}
            className="rounded-xl border border-border px-3 py-2 text-sm text-foreground"
          />
        </View>
        <View className="gap-1">
          <Text className="text-xs font-t3-medium text-foreground-muted">{gt`Embedding model`}</Text>
          <AppTextInput
            accessibilityLabel={gt`Embedding model`}
            value={apiModelDraft}
            onChangeText={setApiModelDraft}
            editable={!props.disabled}
            maxLength={160}
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={DEFAULT_BOT_MEMORY_API_EMBEDDING_MODEL}
            className="rounded-xl border border-border px-3 py-2 text-sm text-foreground"
          />
        </View>
        <View className="gap-1">
          <View className="flex-row items-center justify-between gap-2">
            <Text className="text-xs font-t3-medium text-foreground-muted">
              {gt`API key (optional for local Ollama)`}
            </Text>
            {hasSavedKey && apiKeyDraft === null ? (
              <Pressable
                accessibilityRole="button"
                disabled={props.disabled}
                onPress={() => setApiKeyDraft("")}
              >
                <Text className="text-xs text-foreground-muted">{gt`Clear`}</Text>
              </Pressable>
            ) : null}
          </View>
          <AppTextInput
            accessibilityLabel={gt`API key`}
            value={apiKeyDraft ?? ""}
            onChangeText={(text) => setApiKeyDraft(text.length > 0 ? text : null)}
            editable={!props.disabled}
            secureTextEntry
            autoCapitalize="none"
            autoCorrect={false}
            placeholder={
              hasSavedKey && apiKeyDraft !== ""
                ? gt`Saved key · enter a new one to replace`
                : gt`Optional for local Ollama`
            }
            className="rounded-xl border border-border px-3 py-2 text-sm text-foreground"
          />
        </View>
        {dirty ? (
          <View className="flex-row justify-end gap-2">
            <Button
              label={gt`Discard`}
              size="inline"
              tone="secondary"
              disabled={props.disabled}
              onPress={() => {
                setBaseUrlDraft(props.embedding.apiBaseUrl);
                setApiModelDraft(props.embedding.apiModel);
                setApiKeyDraft(null);
              }}
            />
            <Button
              label={gt`Save`}
              size="inline"
              tone="primary"
              disabled={props.disabled}
              onPress={() => {
                const patch: {
                  apiBaseUrl?: string;
                  apiModel?: string;
                  apiKey?: string;
                } = {};
                if (trimmedBaseUrl !== props.embedding.apiBaseUrl) {
                  patch.apiBaseUrl = trimmedBaseUrl;
                }
                if (trimmedApiModel !== props.embedding.apiModel) {
                  patch.apiModel = trimmedApiModel;
                }
                if (apiKeyDraft !== null) {
                  patch.apiKey = apiKeyDraft;
                }
                setApiKeyDraft(null);
                props.onSave(patch);
              }}
            />
          </View>
        ) : null}
        {indexStatusRow}
      </View>
    );
  }

  return null;
}

/**
 * Picks the one connected environment this page edits. A manual switch in the page wins, then the
 * environment the page was pushed for, then a single Settings filter selection, then the first
 * Bot-enabled environment inside the Settings filter (the row the list showed), then the first
 * Bot-enabled environment overall (as Web does), and finally the first connected environment.
 */
export function resolveBotSettingsTarget(input: {
  readonly availableTargets: readonly SettingsTarget[];
  readonly filterSelectedTargets: readonly SettingsTarget[];
  readonly selectedEnvironmentId: EnvironmentId | undefined;
  readonly routeEnvironmentId: EnvironmentId | undefined;
}): SettingsTarget | null {
  const { availableTargets, filterSelectedTargets, selectedEnvironmentId, routeEnvironmentId } =
    input;
  const byId = (environmentId: EnvironmentId | undefined) =>
    environmentId === undefined
      ? undefined
      : availableTargets.find((target) => target.environmentId === environmentId);

  const manuallySelected = byId(selectedEnvironmentId);
  if (manuallySelected !== undefined) return manuallySelected;
  const routed = byId(routeEnvironmentId);
  if (routed !== undefined) return routed;
  const filtered =
    filterSelectedTargets.length === 1 ? byId(filterSelectedTargets[0]?.environmentId) : undefined;
  if (filtered !== undefined) return filtered;
  // Stay inside the Settings filter: the list row showed the first Bot-enabled environment there,
  // so jumping to a global one would open a different environment than the tapped row.
  const filteredBotEnabled = filterSelectedTargets
    .map((target) => byId(target.environmentId))
    .find((target) => target?.serverConfig.settings.botEnabled === true);
  if (filteredBotEnabled !== undefined) return filteredBotEnabled;
  return (
    availableTargets.find((target) => target.serverConfig.settings.botEnabled === true) ??
    availableTargets[0] ??
    null
  );
}

function BotNameField(props: {
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const defaultBotName = m(DEFAULT_BOT_NAME_MSG);
  const displayValue = effectiveBotName(props.value, defaultBotName);
  const [resetRevision, setResetRevision] = useState(0);
  const draft = useRef<{ text: string; over: string } | null>(null);
  const save = useEffectEvent((unmounting: boolean) => {
    const edit = draft.current;
    draft.current = null;
    if (edit === null || edit.over !== displayValue) return;
    if (edit.text === displayValue) return;
    const next = normalizeBotNameForStorage(edit.text, defaultBotName);
    if (next !== props.value) {
      props.onChange(next);
      return;
    }
    if (!unmounting) {
      setResetRevision((revision) => revision + 1);
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves an unsent name edit when Android Back unmounts the field without ending editing
  useEffect(() => () => save(true), []);
  return (
    <AppTextInput
      key={`${displayValue}:${resetRevision}`}
      accessibilityLabel={gt`Assistant name`}
      defaultValue={displayValue}
      placeholder={defaultBotName}
      editable={!props.disabled}
      maxLength={80}
      returnKeyType="done"
      className="min-h-14 rounded-xl border border-border px-3 py-2.5 text-base text-foreground"
      onChangeText={(text) => {
        draft.current = { text, over: displayValue };
      }}
      onEndEditing={() => save(false)}
      onSubmitEditing={() => save(false)}
    />
  );
}

function BotCustomInstructionsField(props: {
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  return (
    <AppTextInput
      accessibilityLabel={gt`Custom instructions`}
      value={props.value}
      placeholder={gt`Add personality, preferences, or standing instructions…`}
      editable={!props.disabled}
      multiline
      numberOfLines={4}
      maxLength={16000}
      textAlignVertical="top"
      className="min-h-28 rounded-xl border border-border px-3 py-2.5 text-base text-foreground"
      onChangeText={props.onChange}
    />
  );
}

function sameModelSelection(a: ModelSelection | null, b: ModelSelection | null): boolean {
  if (a === b) return true;
  if (a === null || b === null) return false;
  return a.instanceId === b.instanceId && a.model === b.model;
}

function BotWechatBindingSection(props: {
  readonly environmentId: EnvironmentId;
  readonly botName: string;
  readonly botThreadId: ThreadId | null;
  readonly wechatEnabled: boolean;
  readonly switchDisabled: boolean;
  readonly onEnabledChange: (value: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const canMutateWechat = useAtomValue(
    serverEnvironment.mutateWechat.permissionAtom(props.environmentId),
  );
  const canEnsureBot = useAtomValue(
    serverEnvironment.ensureBot.permissionAtom(props.environmentId),
  );
  const query = useEnvironmentQuery(
    canMutateWechat && props.wechatEnabled
      ? serverEnvironment.wechat({ environmentId: props.environmentId, input: {} })
      : null,
  );
  const mutateWechat = useAtomCommand(serverEnvironment.mutateWechat, { reportFailure: false });
  const ensureBot = useAtomCommand(serverEnvironment.ensureBot, { reportFailure: false });
  const [binding, setBinding] = useState(false);

  const state = query.data;
  const isPaired = Boolean(state?.botId);
  const isBoundToBot =
    isPaired &&
    (state?.threadId === null ||
      (props.botThreadId !== null && state?.threadId === props.botThreadId));

  const handleBindToBot = async () => {
    if (binding || !canMutateWechat || !state?.botId) return;
    setBinding(true);
    let targetThreadId = props.botThreadId;
    if (targetThreadId === null) {
      if (!canEnsureBot) {
        setBinding(false);
        Dialog.alert(gt`Could not bind WeChat`, gt`Permission required to start the assistant.`);
        return;
      }
      const ensured = await ensureBot({ environmentId: props.environmentId, input: {} });
      if (ensured._tag !== "Success") {
        setBinding(false);
        if (!isAtomCommandInterrupted(ensured)) {
          Dialog.alert(
            gt`Could not bind WeChat`,
            errorDisplayMessage(squashAtomCommandFailure(ensured), m) ??
              m(msg("An error occurred.")),
          );
        }
        return;
      }
      targetThreadId = ensured.value.threadId;
    }
    const result = await mutateWechat({
      environmentId: props.environmentId,
      input: {
        type: "configure",
        threadId: targetThreadId,
        pushEnabled: true,
        pushAllThreads: state.pushAllThreads,
      },
    });
    setBinding(false);
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      Dialog.alert(
        gt`Could not bind WeChat`,
        errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      );
    }
  };

  return (
    <>
      <SettingsSection title={gt`WeChat`}>
        <SettingsSwitchRow
          icon="bubble.left.and.bubble.right"
          label={gt`Enable WeChat connection`}
          subtitle={gt`Connect WeChat to chat with ${{ name: props.botName }} and receive updates remotely.`}
          value={props.wechatEnabled}
          disabled={props.switchDisabled}
          onValueChange={props.onEnabledChange}
        />
        {props.wechatEnabled && isPaired && !isBoundToBot ? (
          <View className="gap-3 border-t border-border-subtle p-4">
            <Text className="text-sm text-foreground-muted">
              {gt`WeChat is connected. Bind it directly to ${{ name: props.botName }} to chat from WeChat.`}
            </Text>
            <Button
              label={gt`Bind WeChat to ${{ name: props.botName }}`}
              loading={binding}
              disabled={!canMutateWechat}
              onPress={() => void handleBindToBot()}
            />
          </View>
        ) : null}
      </SettingsSection>
      {props.wechatEnabled ? (
        <WechatSettingsSection environmentId={props.environmentId} hideTitle />
      ) : null}
    </>
  );
}

function BotModelPickerSheet(props: {
  readonly serverConfig: T3ServerConfig;
  readonly selectedModel: ModelSelection | null;
  readonly autoLabel?: string;
  readonly autoSubtitle?: string;
  readonly onSelect: (selection: ModelSelection | null) => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const options = buildModelOptions(
    props.serverConfig,
    props.selectedModel,
    undefined,
    null,
  ).filter((option) => !option.isUnavailable && !option.isHidden);
  type PickerRow =
    | { readonly kind: "auto"; readonly key: string }
    | { readonly kind: "model"; readonly key: string; readonly option: (typeof options)[number] };
  const rows: readonly PickerRow[] = [
    { kind: "auto", key: "__auto__" },
    ...options.map((option) => ({ kind: "model" as const, key: option.key, option })),
  ];
  return (
    <Sheet title={gt`Model`} onClose={props.onClose} expanded>
      <LegendList
        renderScrollComponent={NativeScrollView}
        nestedScrollEnabled
        data={rows}
        estimatedItemSize={64}
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        keyExtractor={(row) => row.key}
        renderItem={({ item: row }) =>
          row.kind === "auto" ? (
            <SelectionRow
              title={props.autoLabel ?? gt`Automatic`}
              subtitle={props.autoSubtitle ?? gt`Use the environment's default ready model`}
              selected={props.selectedModel === null}
              onPress={() => {
                props.onSelect(null);
                props.onClose();
              }}
            />
          ) : (
            <SelectionRow
              title={row.option.label}
              subtitle={row.option.providerLabel}
              selected={sameModelSelection(props.selectedModel, row.option.selection)}
              onPress={() => {
                props.onSelect(row.option.selection);
                props.onClose();
              }}
            />
          )
        }
      />
    </Sheet>
  );
}

export function SettingsBotRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId?: EnvironmentId } | undefined>) {
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const { themeVariables } = useAppearancePreferences();
  const { availableTargets, selectedTargets } = useSettingsEnvironmentFilter();
  const writableEnvironments = useEnvironmentsWithScope(availableTargets, AuthSettingsWriteScope);

  const routeEnvironmentId = route.params?.environmentId;
  // A manual switch belongs to the route it was made on, so a new route parameter drops it.
  const [manualSelection, setManualSelection] = useState<{
    readonly forRouteEnvironmentId: EnvironmentId | undefined;
    readonly environmentId: EnvironmentId;
  } | null>(null);
  const selectedEnvironmentId =
    manualSelection !== null && manualSelection.forRouteEnvironmentId === routeEnvironmentId
      ? manualSelection.environmentId
      : undefined;
  const activeEnvironment = resolveBotSettingsTarget({
    availableTargets,
    filterSelectedTargets: selectedTargets,
    selectedEnvironmentId,
    routeEnvironmentId,
  });
  const activeEnvironmentId = activeEnvironment?.environmentId ?? null;
  const scopedTarget =
    activeEnvironment === null
      ? null
      : (resolveMobileSettingsTargets([activeEnvironment], null)[0] ?? null);

  // Each picker remembers the environment it was opened for. When the page moves to another
  // environment (a switch, or the current one disconnecting and falling back to another), the
  // picker closes instead of silently retargeting its next write. Resetting during render keeps
  // this in step with `activeEnvironmentId` without a state-sync effect.
  const [modelPickerEnvId, setModelPickerEnvId] = useState<EnvironmentId | null>(null);
  const [supervisionModelPickerEnvId, setSupervisionModelPickerEnvId] =
    useState<EnvironmentId | null>(null);
  const [activityPickerEnvId, setActivityPickerEnvId] = useState<EnvironmentId | null>(null);
  const [petCreatorSheet, setPetCreatorSheet] = useState<
    | { readonly mode: "create"; readonly environmentId: EnvironmentId }
    | {
        readonly mode: "edit";
        readonly environmentId: EnvironmentId;
        readonly pet: BotPetPackManifest;
      }
    | null
  >(null);
  const [handoffPickerEnvId, setHandoffPickerEnvId] = useState<EnvironmentId | null>(null);
  const [embeddingPickerEnvId, setEmbeddingPickerEnvId] = useState<EnvironmentId | null>(null);
  const [memorySheetEnvId, setMemorySheetEnvId] = useState<EnvironmentId | null>(null);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [instructionsDraft, setInstructionsDraft] = useState<{
    readonly environmentId: EnvironmentId;
    readonly text: string;
  } | null>(null);
  if (modelPickerEnvId !== null && modelPickerEnvId !== activeEnvironmentId) {
    setModelPickerEnvId(null);
  }
  if (supervisionModelPickerEnvId !== null && supervisionModelPickerEnvId !== activeEnvironmentId) {
    setSupervisionModelPickerEnvId(null);
  }
  if (activityPickerEnvId !== null && activityPickerEnvId !== activeEnvironmentId) {
    setActivityPickerEnvId(null);
  }
  if (petCreatorSheet !== null && petCreatorSheet.environmentId !== activeEnvironmentId) {
    setPetCreatorSheet(null);
  }
  if (handoffPickerEnvId !== null && handoffPickerEnvId !== activeEnvironmentId) {
    setHandoffPickerEnvId(null);
  }
  if (embeddingPickerEnvId !== null && embeddingPickerEnvId !== activeEnvironmentId) {
    setEmbeddingPickerEnvId(null);
  }
  if (memorySheetEnvId !== null && memorySheetEnvId !== activeEnvironmentId) {
    setMemorySheetEnvId(null);
  }
  const inFlightEnvironments = useRef<Set<EnvironmentId>>(new Set());
  const queuedPatches = useRef<Map<EnvironmentId, ServerSettingsPatch>>(new Map());
  const [pendingEmbeddingEnvs, setPendingEmbeddingEnvs] = useState<ReadonlySet<EnvironmentId>>(
    () => new Set(),
  );
  const writeSettings = useSettingsWriter();
  const devicePetStyleOverride = useBotPetStyleOverride();
  const devicePetStyleOverridesByEnv = useBotPetStyleOverridesByEnv();
  const savePreferences = useAtomCommand(botPreferencesSaveCommand, { reportFailure: false });
  const mergedBotPetCatalog = useMergedBotPetCatalog();
  const customPetSyncCounts = useCustomBotPetSyncCounts();
  const activeEnvPetIds = useEnvironmentBotPetIds(activeEnvironmentId);
  const supportsBotPets = useEnvironmentSupportsBotPets(activeEnvironmentId);
  const { remove: removeCustomPet, reconcileConnected: reconcileCustomPets } = useBotPetActions();
  const [deletingPetId, setDeletingPetId] = useState<CustomBotPetId | null>(null);
  // Switch toggles paint immediately instead of flickering back while the write is in flight.
  // `writeToTarget` already serializes and merges concurrent writes per environment.
  const [optimisticPatch, setOptimisticPatch] = useState<{
    readonly environmentId: EnvironmentId;
    readonly patch: ServerSettingsPatch;
  } | null>(null);

  const markEmbeddingWritePending = (environmentId: EnvironmentId) => {
    setPendingEmbeddingEnvs((current) => {
      if (current.has(environmentId)) return current;
      const next = new Set(current);
      next.add(environmentId);
      return next;
    });
  };

  const clearEmbeddingWritePending = (environmentId: EnvironmentId) => {
    setPendingEmbeddingEnvs((current) => {
      if (!current.has(environmentId)) return current;
      const next = new Set(current);
      next.delete(environmentId);
      return next;
    });
  };

  /** Returns true when this patch was actually started or queued for a write. */
  const writeToTarget = (target: SettingsTarget | null, patch: ServerSettingsPatch): boolean => {
    if (target === null) return false;
    const environmentId = target.environmentId;
    if (inFlightEnvironments.current.has(environmentId)) {
      const queued = queuedPatches.current.get(environmentId);
      queuedPatches.current.set(environmentId, { ...queued, ...patch });
      if (patch.botMemoryEmbedding !== undefined) {
        markEmbeddingWritePending(environmentId);
      }
      return true;
    }
    if (!readEnvironmentScope(environmentId, AuthSettingsWriteScope)) return false;
    const scoped = resolveMobileSettingsTargets([target], null);
    const writes = planMobileScopedSettingsPatch(scoped, false, patch);
    if (writes.length === 0) return false;
    inFlightEnvironments.current.add(environmentId);
    if (patch.botMemoryEmbedding !== undefined) {
      markEmbeddingWritePending(environmentId);
    }
    void writeSettings(scoped, writes).finally(() => {
      inFlightEnvironments.current.delete(environmentId);
      const queued = queuedPatches.current.get(environmentId);
      queuedPatches.current.delete(environmentId);
      if (queued !== undefined && writeToTarget(target, queued)) return;
      // The queue drained (or the queued patch could no longer be written). Roll the override
      // back whether the write succeeded, failed, or was dropped by the server.
      clearEmbeddingWritePending(environmentId);
      setOptimisticPatch((current) =>
        current !== null && current.environmentId === environmentId ? null : current,
      );
    });
    return true;
  };

  const selectEnvironment = (environmentId: EnvironmentId) => {
    if (instructionsDraft !== null) {
      const target = availableTargets.find(
        (entry) => entry.environmentId === instructionsDraft.environmentId,
      );
      if (
        target !== undefined &&
        instructionsDraft.text !== target.serverConfig.settings.botCustomInstructions
      ) {
        writeToTarget(target, { botCustomInstructions: instructionsDraft.text });
      }
      setInstructionsDraft(null);
    }
    setManualSelection({ forRouteEnvironmentId: routeEnvironmentId, environmentId });
    setModelPickerEnvId(null);
    setSupervisionModelPickerEnvId(null);
    setActivityPickerEnvId(null);
    setPetCreatorSheet(null);
    setHandoffPickerEnvId(null);
    setEmbeddingPickerEnvId(null);
    setMemorySheetEnvId(null);
  };

  const canWriteSettings =
    activeEnvironment !== null && writableEnvironments.has(activeEnvironment.environmentId);
  // A pending write must not flip fields between editable and read-only: on Android that makes
  // ScrollView jump to the first text field. Writes are serialized inside `writeToTarget`.
  const disabled = !canWriteSettings;
  const managed = (...keys: string[]) =>
    scopedTarget === null ? undefined : managedSettingReason([scopedTarget], keys, m);
  const managedSubtitle = (key: string, subtitle: string) => {
    const reason = managed(key);
    return reason === undefined ? subtitle : gt`${{ subtitle }} · ${{ reason }}`;
  };
  const disabledFor = (key: string) => disabled || managed(key) !== undefined;
  const botPetStyleDisabled = disabledFor("botPetStyle") || !supportsBotPets;
  const botEntryPlacementDisabled = disabledFor("botEntryPlacement") || !supportsBotPets;

  // Drop an override when the page switches environments. An override for the environment on
  // screen is cleared by the write queue itself, so a rapid toggle never flickers back to an older
  // value while the next patch is still waiting.
  if (optimisticPatch !== null && optimisticPatch.environmentId !== activeEnvironmentId) {
    setOptimisticPatch(null);
  }
  const optimisticValue = <K extends keyof ServerSettings>(key: K, value: ServerSettings[K]) => {
    if (
      optimisticPatch === null ||
      optimisticPatch.environmentId !== activeEnvironmentId ||
      !(key in optimisticPatch.patch)
    ) {
      return value;
    }
    return (
      ((optimisticPatch.patch as Record<string, unknown>)[key as string] as
        | ServerSettings[K]
        | undefined) ?? value
    );
  };
  const writeOptimistic = (patch: ServerSettingsPatch) => {
    if (activeEnvironment === null || activeEnvironmentId === null) return;
    // Only paint an override when the write will actually start or queue; a skipped write must
    // show the server value instead of a value that can never arrive.
    if (!writeToTarget(activeEnvironment, patch)) return;
    setOptimisticPatch((current) => ({
      environmentId: activeEnvironmentId,
      patch:
        current !== null && current.environmentId === activeEnvironmentId
          ? { ...current.patch, ...patch }
          : patch,
    }));
  };

  const displayBotName = localizedBotName(scopedTarget?.settings.botName, m);
  const envPetStyle = optimisticValue(
    "botPetStyle",
    scopedTarget?.settings.botPetStyle ?? DEFAULT_BOT_PET_STYLE,
  );
  const envDevicePetStyleOverride =
    activeEnvironmentId === null
      ? null
      : (devicePetStyleOverridesByEnv[activeEnvironmentId] ?? null);
  const effectivePetStyle = resolveEffectiveBotPetStyle(
    devicePetStyleOverride,
    envPetStyle,
    devicePetStyleOverridesByEnv,
    activeEnvironmentId,
  );

  const customPetOptions: ReadonlyArray<{
    readonly id: CustomBotPetId;
    readonly style: BotPetStyle;
    readonly name: string;
    readonly manifest: BotPetPackManifest;
  }> = mergedBotPetCatalog.activePacks.map((pack) => ({
    id: pack.id,
    style: customBotPetStyle(pack.id),
    name: pack.name,
    manifest: pack,
  }));

  const petStyleLabel = (style: BotPetStyle): string => {
    if (style === "hakimi" || style === "dewey" || style === "pixel_cat") {
      return m(BOT_PET_STYLE_LABELS[style]);
    }
    const found = customPetOptions.find((entry) => entry.style === style);
    return found?.name ?? style;
  };

  const updateEnvDevicePetStyleOverride = (next: BotPetStyle | null) => {
    if (activeEnvironmentId === null) return;
    const nextMap = { ...devicePetStyleOverridesByEnv };
    if (next === null) {
      delete nextMap[activeEnvironmentId];
    } else {
      nextMap[activeEnvironmentId] = next;
    }
    void savePreferences({ botPetStyleOverridesByEnv: nextMap });
  };

  const resolveDeleteTargetEnvId = (pet: BotPetPackManifest): EnvironmentId | null => {
    if (activeEnvironmentId === null) return null;
    if (activeEnvPetIds.has(pet.id)) return activeEnvironmentId;
    return (
      mergedBotPetCatalog.sourceEnvIdByPetId.get(pet.id) ??
      mergedBotPetCatalog.sourceEnvIdByDigest.get(pet.digest) ??
      activeEnvironmentId
    );
  };

  const handleDeleteCustomPet = async (pet: BotPetPackManifest) => {
    if (activeEnvironmentId === null || deletingPetId !== null) return;
    const targetEnvId = resolveDeleteTargetEnvId(pet);
    if (targetEnvId === null || !readEnvironmentScope(targetEnvId, AuthSettingsWriteScope)) return;
    setDeletingPetId(pet.id);
    const result = await removeCustomPet({
      environmentId: targetEnvId,
      input: { id: pet.id },
    });
    setDeletingPetId(null);
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(
          gt`Could not delete custom pet`,
          errorDisplayMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
        );
      }
      return;
    }
    const styleRef = customBotPetStyle(pet.id);
    if (envPetStyle === styleRef && !botPetStyleDisabled) {
      writeOptimistic({ botPetStyle: DEFAULT_BOT_PET_STYLE });
    }
    let overridesChanged = false;
    const nextOverridesByEnv: Record<string, BotPetStyle> = {};
    for (const [envKey, style] of Object.entries(devicePetStyleOverridesByEnv)) {
      if (style === styleRef) {
        overridesChanged = true;
        continue;
      }
      nextOverridesByEnv[envKey] = style;
    }
    const clearGlobalOverride = devicePetStyleOverride === styleRef;
    if (clearGlobalOverride || overridesChanged) {
      void savePreferences({
        ...(clearGlobalOverride ? { botPetStyleOverride: null } : {}),
        ...(overridesChanged ? { botPetStyleOverridesByEnv: nextOverridesByEnv } : {}),
      });
    }
    void reconcileCustomPets({}).catch(() => undefined);
  };

  const openBotPetCreator = () => {
    if (activeEnvironmentId === null || !canWriteSettings) return;
    setPetCreatorSheet({ mode: "create", environmentId: activeEnvironmentId });
  };
  const effectiveEntryPlacement = normalizeBotEntryPlacement(
    optimisticValue(
      "botEntryPlacement",
      scopedTarget?.settings.botEntryPlacement ?? DEFAULT_BOT_ENTRY_PLACEMENT,
    ),
  );
  const currentModel = scopedTarget?.settings.botModelSelection ?? null;
  const referenceServerConfig = useEnvironmentServerConfig(activeEnvironmentId);
  const modelOptions = referenceServerConfig
    ? buildModelOptions(referenceServerConfig, currentModel, undefined, null)
    : [];
  const currentModelLabel =
    currentModel === null
      ? gt`Automatic`
      : (() => {
          const match = modelOptions.find((option) =>
            sameModelSelection(option.selection, currentModel),
          );
          return match ? `${match.label} · ${match.providerLabel}` : currentModel.model;
        })();
  const currentLaneModel = scopedTarget?.settings.botLaneModelSelection ?? null;
  const laneModelOptions =
    referenceServerConfig && currentLaneModel !== null
      ? buildModelOptions(referenceServerConfig, currentLaneModel, undefined, null)
      : modelOptions;
  const currentLaneModelLabel =
    currentLaneModel === null
      ? gt`Same as ${{ name: displayBotName }}`
      : (() => {
          const match = laneModelOptions.find((option) =>
            sameModelSelection(option.selection, currentLaneModel),
          );
          return match ? `${match.label} · ${match.providerLabel}` : currentLaneModel.model;
        })();
  const savedInstructions = optimisticValue(
    "botCustomInstructions",
    scopedTarget?.settings.botCustomInstructions ?? "",
  );
  const activeInstructionsDraft =
    instructionsDraft !== null && instructionsDraft.environmentId === activeEnvironmentId
      ? instructionsDraft
      : null;
  const instructionsValue = activeInstructionsDraft?.text ?? savedInstructions;
  const instructionsDirty =
    activeInstructionsDraft !== null && activeInstructionsDraft.text !== savedInstructions;
  const flushInstructionDraft = useEffectEvent(() => {
    const draft = instructionsDraft;
    if (draft === null) return;
    const target = availableTargets.find((entry) => entry.environmentId === draft.environmentId);
    if (target === undefined) return;
    if (draft.text !== target.serverConfig.settings.botCustomInstructions) {
      writeToTarget(target, { botCustomInstructions: draft.text });
    }
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves an unsent instructions edit when the page unmounts or switches environments
  useEffect(
    () => () => {
      if (activeEnvironmentId !== null) flushInstructionDraft();
    },
    [activeEnvironmentId],
  );
  const saveInstructions = () => {
    if (activeEnvironment === null || activeInstructionsDraft === null || !instructionsDirty) {
      return;
    }
    writeOptimistic({ botCustomInstructions: activeInstructionsDraft.text });
    setInstructionsDraft(null);
  };

  const environmentMenu: AppBarMenu | null =
    availableTargets.length > 1 && activeEnvironment !== null
      ? {
          title: gt`Environments`,
          icon: "server.rack",
          items: availableTargets.map((entry) => ({
            id: entry.environmentId,
            title: entry.label,
            subtitle: localizedBotName(entry.serverConfig.settings.botName, m),
            selected: entry.environmentId === activeEnvironment.environmentId,
            onPress: () => selectEnvironment(entry.environmentId),
          })),
        }
      : null;

  return (
    <SettingsScreen
      title={displayBotName}
      subtitle={activeEnvironment?.label ?? null}
      menus={environmentMenu === null ? undefined : [environmentMenu]}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {scopedTarget === null ? (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`Connect an environment first.`}
          </Text>
        ) : (
          <>
            <SettingsSection title={displayBotName} footer={managed("botEnabled")}>
              <SettingsSwitchRow
                icon="cat"
                label={gt`Enable ${{ name: displayBotName }}`}
                subtitle={managedSubtitle(
                  "botEnabled",
                  gt`Turn ${{ name: displayBotName }} on for this environment to coordinate threads and deliveries.`,
                )}
                value={optimisticValue("botEnabled", scopedTarget.settings.botEnabled)}
                disabled={disabledFor("botEnabled")}
                onValueChange={(value) => writeOptimistic({ botEnabled: value })}
              />
            </SettingsSection>
            {optimisticValue("botEnabled", scopedTarget.settings.botEnabled) !== true ? (
              <WechatSettingsSection
                key={scopedTarget.environment.environmentId}
                environmentId={scopedTarget.environment.environmentId}
              />
            ) : (
              <>
                <SettingsSection title={gt`Identity`} footer={managed("botName", "botPetStyle")}>
                  <View className="gap-4 p-4">
                    <View className="gap-1.5">
                      <Text className="text-sm font-t3-medium text-foreground-muted">{gt`Name`}</Text>
                      <BotNameField
                        key={scopedTarget.environment.environmentId}
                        value={scopedTarget.settings.botName}
                        disabled={disabledFor("botName")}
                        onChange={(botName) => writeToTarget(scopedTarget.environment, { botName })}
                      />
                    </View>
                    <View className="gap-2">
                      <View className="flex-row items-center justify-between gap-2">
                        <Text className="text-sm font-t3-medium text-foreground-muted">{gt`Pet style`}</Text>
                        {supportsBotPets && canWriteSettings ? (
                          <Button
                            label={gt`Create from photo`}
                            size="inline"
                            tone="secondary"
                            onPress={openBotPetCreator}
                          />
                        ) : null}
                      </View>
                      <View className="flex-row gap-2">
                        {BOT_PET_STYLES.map((style) => {
                          const selected = envPetStyle === style;
                          const label = m(BOT_PET_STYLE_LABELS[style]);
                          const subtitle = m(BOT_PET_STYLE_SUBTITLES[style]);
                          return (
                            <Pressable
                              key={style}
                              accessibilityRole="button"
                              accessibilityLabel={label}
                              accessibilityState={{
                                selected,
                                disabled: botPetStyleDisabled,
                              }}
                              disabled={botPetStyleDisabled}
                              onPress={() => writeOptimistic({ botPetStyle: style })}
                              className={cn(
                                "flex-1 items-center justify-center gap-1.5 rounded-2xl border px-2 py-3.5",
                                selected
                                  ? "border-primary bg-primary/10"
                                  : "border-border-subtle bg-surface",
                                botPetStyleDisabled && "opacity-50",
                              )}
                            >
                              <BotPetIcon
                                petStyle={style}
                                size={28}
                                color={
                                  selected
                                    ? themeVariables["--color-primary"]
                                    : themeVariables["--color-icon"]
                                }
                              />
                              <Text
                                numberOfLines={1}
                                className={cn(
                                  "text-center text-sm",
                                  selected
                                    ? "font-t3-semibold text-primary"
                                    : "font-t3-medium text-foreground",
                                )}
                              >
                                {label}
                              </Text>
                              <Text
                                numberOfLines={2}
                                className="text-center text-xs text-foreground-muted"
                              >
                                {subtitle}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                      {customPetOptions.length > 0 ? (
                        <View className="gap-2">
                          {customPetOptions.map((pet) => {
                            const selected = envPetStyle === pet.style;
                            const deleting = deletingPetId === pet.id;
                            const syncCount = customPetSyncCounts.get(pet.id);
                            const deleteTargetEnvId = resolveDeleteTargetEnvId(pet.manifest);
                            const canDeletePet =
                              deleteTargetEnvId !== null &&
                              writableEnvironments.has(deleteTargetEnvId);
                            const canEditPet = supportsBotPets && canWriteSettings;
                            return (
                              <View
                                key={pet.style}
                                className={cn(
                                  "flex-row items-center gap-3 rounded-2xl border px-3.5 py-2.5",
                                  selected
                                    ? "border-primary bg-primary/10"
                                    : "border-border-subtle bg-surface",
                                  botPetStyleDisabled && "opacity-50",
                                )}
                              >
                                <Pressable
                                  accessibilityRole="button"
                                  accessibilityLabel={pet.name}
                                  accessibilityState={{
                                    selected,
                                    disabled: botPetStyleDisabled,
                                  }}
                                  disabled={botPetStyleDisabled}
                                  onPress={() => writeOptimistic({ botPetStyle: pet.style })}
                                  className="min-w-0 flex-1 flex-row items-center gap-3 py-0.5"
                                >
                                  <View className="size-10 shrink-0 items-center justify-center rounded-xl border border-border/50 bg-screen">
                                    <BotPetIcon
                                      petStyle={pet.style}
                                      size={28}
                                      color={
                                        selected
                                          ? themeVariables["--color-primary"]
                                          : themeVariables["--color-icon"]
                                      }
                                    />
                                  </View>
                                  <View className="min-w-0 flex-1 gap-0.5">
                                    <Text
                                      numberOfLines={1}
                                      className={cn(
                                        "text-sm",
                                        selected
                                          ? "font-t3-semibold text-primary"
                                          : "font-t3-medium text-foreground",
                                      )}
                                    >
                                      {pet.name}
                                    </Text>
                                    <Text
                                      numberOfLines={1}
                                      className="text-xs text-foreground-muted"
                                    >
                                      {syncCount !== undefined && syncCount.totalCapableCount > 1
                                        ? gt`Synced ${{ synced: syncCount.syncedCount }}/${{ total: syncCount.totalCapableCount }}`
                                        : gt`Custom`}
                                    </Text>
                                  </View>
                                </Pressable>
                                {(canEditPet || (supportsBotPets && canDeletePet)) &&
                                activeEnvironmentId !== null ? (
                                  <View className="shrink-0 flex-row items-center gap-1.5">
                                    {canEditPet ? (
                                      <Button
                                        label={gt`Edit`}
                                        accessibilityLabel={gt`Edit ${{ name: pet.name }}`}
                                        size="inline"
                                        tone="secondary"
                                        disabled={deletingPetId !== null}
                                        onPress={() =>
                                          setPetCreatorSheet({
                                            mode: "edit",
                                            environmentId: activeEnvironmentId,
                                            pet: pet.manifest,
                                          })
                                        }
                                      />
                                    ) : null}
                                    {supportsBotPets && canDeletePet ? (
                                      <Button
                                        label={deleting ? gt`Deleting…` : gt`Delete`}
                                        accessibilityLabel={gt`Delete ${{ name: pet.name }}`}
                                        size="inline"
                                        tone="secondary"
                                        disabled={deletingPetId !== null}
                                        onPress={() => {
                                          Dialog.confirm({
                                            title: gt`Delete custom pet?`,
                                            message: gt`Remove “${{ name: pet.name }}” from this environment and synced machines.`,
                                            confirmText: gt`Delete`,
                                            destructive: true,
                                            onConfirm: () => {
                                              void handleDeleteCustomPet(pet.manifest);
                                            },
                                          });
                                        }}
                                      />
                                    ) : null}
                                  </View>
                                ) : null}
                              </View>
                            );
                          })}
                        </View>
                      ) : null}
                    </View>
                    <View className="gap-2 border-t border-border-subtle pt-3">
                      <View className="gap-0.5">
                        <Text className="text-sm font-t3-medium text-foreground-muted">{gt`This environment on this device`}</Text>
                        <Text className="text-xs text-foreground-muted">
                          {gt`Override the pet shown for ${{ environment: activeEnvironment?.label ?? "" }} on this device only.`}
                        </Text>
                      </View>
                      <View className="flex-row flex-wrap gap-2">
                        {(
                          [
                            null,
                            ...BOT_PET_STYLES,
                            ...customPetOptions.map((p) => p.style),
                          ] as const
                        ).map((option) => {
                          const selected = envDevicePetStyleOverride === option;
                          const label =
                            option === null ? gt`Follow device default` : petStyleLabel(option);
                          const accessibilityLabel =
                            option === null
                              ? gt`This environment: Follow device default`
                              : gt`This environment: ${{ style: label }}`;
                          return (
                            <Pressable
                              key={`env-${option ?? "follow"}`}
                              accessibilityRole="button"
                              accessibilityLabel={accessibilityLabel}
                              accessibilityState={{ selected }}
                              onPress={() => updateEnvDevicePetStyleOverride(option)}
                              className={cn(
                                "min-h-11 items-center justify-center rounded-xl border px-3 py-2",
                                selected
                                  ? "border-primary bg-primary/10"
                                  : "border-border-subtle bg-surface",
                              )}
                            >
                              <Text
                                numberOfLines={1}
                                className={cn(
                                  "text-xs",
                                  selected
                                    ? "font-t3-semibold text-primary"
                                    : "font-t3-medium text-foreground-muted",
                                )}
                              >
                                {label}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>
                    <View className="gap-2 border-t border-border-subtle pt-3">
                      <View className="gap-0.5">
                        <Text className="text-sm font-t3-medium text-foreground-muted">{gt`This device`}</Text>
                        <Text className="text-xs text-foreground-muted">
                          {gt`Override the environment pet style on this device only.`}
                        </Text>
                      </View>
                      <View className="flex-row flex-wrap gap-2">
                        {(
                          [
                            null,
                            ...BOT_PET_STYLES,
                            ...customPetOptions.map((p) => p.style),
                          ] as const
                        ).map((option) => {
                          const selected = devicePetStyleOverride === option;
                          const label =
                            option === null ? gt`Follow environment` : petStyleLabel(option);
                          const accessibilityLabel =
                            option === null
                              ? gt`Follow environment`
                              : option === "hakimi"
                                ? gt`This device: Hakimi`
                                : option === "dewey"
                                  ? gt`This device: Dewey`
                                  : option === "pixel_cat"
                                    ? gt`This device: Pixel cat`
                                    : gt`This device: ${{ style: label }}`;
                          return (
                            <Pressable
                              key={`device-${option ?? "follow"}`}
                              accessibilityRole="button"
                              accessibilityLabel={accessibilityLabel}
                              accessibilityState={{ selected }}
                              onPress={() => {
                                void savePreferences({ botPetStyleOverride: option });
                              }}
                              className={cn(
                                "min-h-11 items-center justify-center rounded-xl border px-3 py-2",
                                selected
                                  ? "border-primary bg-primary/10"
                                  : "border-border-subtle bg-surface",
                              )}
                            >
                              <Text
                                numberOfLines={1}
                                className={cn(
                                  "text-xs",
                                  selected
                                    ? "font-t3-semibold text-primary"
                                    : "font-t3-medium text-foreground-muted",
                                )}
                              >
                                {label}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    </View>
                  </View>
                </SettingsSection>

                <SettingsSection title={gt`Entry position`} footer={managed("botEntryPlacement")}>
                  {BOT_ENTRY_PLACEMENT_ORDER.map((placement, index) => {
                    const meta = BOT_ENTRY_PLACEMENT_META[placement];
                    return (
                      <ListChoiceRow
                        key={placement}
                        label={m(meta.label)}
                        description={m(meta.description)}
                        selected={effectiveEntryPlacement === placement}
                        separated={index > 0}
                        disabled={botEntryPlacementDisabled}
                        onPress={() => writeOptimistic({ botEntryPlacement: placement })}
                      />
                    );
                  })}
                </SettingsSection>

                <SettingsSection title={gt`Model`} footer={managed("botModelSelection")}>
                  <ListRow
                    leading={
                      <BotPetIcon
                        petStyle={effectivePetStyle}
                        size={20}
                        color={themeVariables["--color-icon"]}
                      />
                    }
                    label={gt`Model`}
                    description={currentModelLabel}
                    disabled={disabledFor("botModelSelection")}
                    onPress={() => setModelPickerEnvId(scopedTarget.environment.environmentId)}
                  />
                </SettingsSection>

                <SettingsSection
                  title={gt`Supervision`}
                  footer={managed("botGlobalSupervision", "botLaneModelSelection")}
                >
                  <ListRow
                    icon="exclamationmark.shield"
                    label={gt`Supervision model`}
                    description={currentLaneModelLabel}
                    disabled={disabledFor("botLaneModelSelection")}
                    onPress={() =>
                      setSupervisionModelPickerEnvId(scopedTarget.environment.environmentId)
                    }
                  />
                  <ListChoiceRow
                    label={gt`Supervise all active threads`}
                    description={gt`Automatically supervise all active top-level threads unless paused per thread.`}
                    selected={scopedTarget.settings.botGlobalSupervision === true}
                    disabled={disabledFor("botGlobalSupervision")}
                    onPress={() =>
                      writeToTarget(scopedTarget.environment, { botGlobalSupervision: true })
                    }
                  />
                  <ListChoiceRow
                    label={gt`Only threads I @-mention`}
                    description={gt`Only supervise threads where you @-mention this assistant or resume supervision manually.`}
                    selected={scopedTarget.settings.botGlobalSupervision === false}
                    separated
                    disabled={disabledFor("botGlobalSupervision")}
                    onPress={() =>
                      writeToTarget(scopedTarget.environment, { botGlobalSupervision: false })
                    }
                  />
                </SettingsSection>

                <SettingsSection title={gt`Automation`}>
                  <SettingsSwitchRow
                    icon="wrench.and.screwdriver"
                    label={gt`Automatically fix issues before reporting`}
                    subtitle={managedSubtitle(
                      "botAutoRemediate",
                      gt`Wake coding threads to fix failing checks or review feedback before reporting back.`,
                    )}
                    value={optimisticValue(
                      "botAutoRemediate",
                      scopedTarget.settings.botAutoRemediate,
                    )}
                    disabled={disabledFor("botAutoRemediate")}
                    onValueChange={(value) => writeOptimistic({ botAutoRemediate: value })}
                  />
                </SettingsSection>

                <SettingsSection title={gt`Memory & instructions`} separated>
                  <View className="gap-3 p-4">
                    <View className="gap-1.5">
                      <Text className="text-sm font-t3-medium text-foreground-muted">
                        {gt`Custom instructions`}
                      </Text>
                      <BotCustomInstructionsField
                        value={instructionsValue}
                        disabled={disabledFor("botCustomInstructions")}
                        onChange={(text) =>
                          setInstructionsDraft({
                            environmentId: scopedTarget.environment.environmentId,
                            text,
                          })
                        }
                      />
                    </View>
                    {managed("botCustomInstructions") ? (
                      <Text className="text-xs text-foreground-muted">
                        {managed("botCustomInstructions")}
                      </Text>
                    ) : null}
                    {instructionsDirty ? (
                      <View className="flex-row justify-end gap-2">
                        <Button
                          label={gt`Discard`}
                          size="inline"
                          tone="secondary"
                          disabled={disabledFor("botCustomInstructions")}
                          onPress={() => setInstructionsDraft(null)}
                        />
                        <Button
                          label={gt`Save`}
                          size="inline"
                          tone="primary"
                          disabled={disabledFor("botCustomInstructions")}
                          onPress={saveInstructions}
                        />
                      </View>
                    ) : null}
                  </View>
                  <ListRow
                    icon="brain"
                    label={gt({ context: "bot details item: persistent MEMORY.md notes" })`Memory`}
                    description={gt`Manage persistent notes, repository lessons, and preferences remembered by ${{ name: displayBotName }}.`}
                    onPress={() => {
                      if (instructionsDirty && !disabledFor("botCustomInstructions")) {
                        saveInstructions();
                      }
                      setMemorySheetEnvId(scopedTarget.environment.environmentId);
                    }}
                  />
                </SettingsSection>

                <BotWechatBindingSection
                  key={scopedTarget.environment.environmentId}
                  environmentId={scopedTarget.environment.environmentId}
                  botName={displayBotName}
                  botThreadId={scopedTarget.settings.botThreadId}
                  wechatEnabled={scopedTarget.settings.botWechatEnabled}
                  switchDisabled={disabledFor("botWechatEnabled")}
                  onEnabledChange={(botWechatEnabled) =>
                    writeToTarget(scopedTarget.environment, { botWechatEnabled })
                  }
                />

                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: advancedOpen }}
                  onPress={() => setAdvancedOpen((value) => !value)}
                  className="min-h-11 flex-row items-center justify-between px-2 active:opacity-70"
                >
                  <Text className="text-xs font-t3-semibold text-foreground-muted">{gt`Advanced`}</Text>
                  <Text className="text-xs text-foreground-muted">
                    {advancedOpen ? gt`Hide` : gt`Show`}
                  </Text>
                </Pressable>

                {advancedOpen ? (
                  <>
                    <SettingsSection title={gt`Memory`}>
                      <ListRow
                        icon="brain"
                        label={gt`Thread memory handoff`}
                        description={m(
                          BOT_HANDOFF_MODE_LABELS[scopedTarget.settings.botThreadMemoryHandoff],
                        )}
                        disabled={disabledFor("botThreadMemoryHandoff")}
                        onPress={() =>
                          setHandoffPickerEnvId(scopedTarget.environment.environmentId)
                        }
                      />
                      <SettingsSwitchRow
                        icon="doc.text"
                        label={gt`Auto-learn & consolidate memories`}
                        subtitle={managedSubtitle(
                          "botAutoMemoryCapture",
                          gt`Automatically extract durable preferences and repo lessons in the background, flush before compaction, and run periodic Dream consolidation.`,
                        )}
                        value={optimisticValue(
                          "botAutoMemoryCapture",
                          scopedTarget.settings.botAutoMemoryCapture,
                        )}
                        disabled={disabledFor("botAutoMemoryCapture")}
                        onValueChange={(value) => writeOptimistic({ botAutoMemoryCapture: value })}
                      />
                      <SettingsSwitchRow
                        icon="arrow.triangle.2.circlepath"
                        label={gt`Cross-machine memory sync`}
                        subtitle={managedSubtitle(
                          "botMemorySyncEnabled",
                          gt`Opt-in sync for portable global, tag, and Git repository memories across trusted peers.`,
                        )}
                        value={optimisticValue(
                          "botMemorySyncEnabled",
                          scopedTarget.settings.botMemorySyncEnabled,
                        )}
                        disabled={disabledFor("botMemorySyncEnabled")}
                        onValueChange={(value) => writeOptimistic({ botMemorySyncEnabled: value })}
                      />
                      <ListRow
                        icon="magnifyingglass"
                        label={gt`Semantic memory recall`}
                        description={m(
                          BOT_EMBEDDING_MODE_LABELS[
                            (
                              scopedTarget.settings.botMemoryEmbedding ??
                              DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS
                            ).mode
                          ],
                        )}
                        disabled={disabledFor("botMemoryEmbedding")}
                        onPress={() =>
                          setEmbeddingPickerEnvId(scopedTarget.environment.environmentId)
                        }
                      />
                      <BotEmbeddingConfigFields
                        key={scopedTarget.environment.environmentId}
                        environmentId={scopedTarget.environment.environmentId}
                        embedding={
                          scopedTarget.settings.botMemoryEmbedding ??
                          DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS
                        }
                        disabled={disabledFor("botMemoryEmbedding")}
                        saving={pendingEmbeddingEnvs.has(scopedTarget.environment.environmentId)}
                        onSave={(botMemoryEmbedding) =>
                          writeToTarget(scopedTarget.environment, { botMemoryEmbedding })
                        }
                      />
                    </SettingsSection>

                    <SettingsSection title={gt`Automation`}>
                      <SettingsSwitchRow
                        icon="exclamationmark.shield"
                        label={gt`Semantic stall inspection`}
                        subtitle={managedSubtitle(
                          "botWatchdogSemanticInspection",
                          gt`Occasionally ask a lightweight text model whether a watched thread that stopped advancing is semantically stuck.`,
                        )}
                        value={optimisticValue(
                          "botWatchdogSemanticInspection",
                          scopedTarget.settings.botWatchdogSemanticInspection,
                        )}
                        disabled={disabledFor("botWatchdogSemanticInspection")}
                        onValueChange={(value) =>
                          writeOptimistic({ botWatchdogSemanticInspection: value })
                        }
                      />
                      <SettingsSwitchRow
                        icon="magnifyingglass"
                        label={gt`Pre-triage newly assigned issues`}
                        subtitle={managedSubtitle(
                          "botAutoTriageNewIssues",
                          gt`Record a watermark when enabled and never replay existing issues. Only newly opened or newly assigned requirements get a read-only three-line pre-triage card in the Router inbox. It never edits code or posts tracker comments.`,
                        )}
                        value={optimisticValue(
                          "botAutoTriageNewIssues",
                          scopedTarget.settings.botAutoTriageNewIssues,
                        )}
                        disabled={disabledFor("botAutoTriageNewIssues")}
                        onValueChange={(value) =>
                          writeOptimistic({ botAutoTriageNewIssues: value })
                        }
                      />
                    </SettingsSection>

                    <SettingsSection
                      title={gt`Subagent & background history`}
                      footer={managed("botActivityWindow")}
                    >
                      <ListRow
                        icon="clock"
                        label={gt`History window`}
                        description={m(
                          BOT_ACTIVITY_WINDOW_LABELS[scopedTarget.settings.botActivityWindow],
                        )}
                        disabled={disabledFor("botActivityWindow")}
                        onPress={() =>
                          setActivityPickerEnvId(scopedTarget.environment.environmentId)
                        }
                      />
                    </SettingsSection>
                  </>
                ) : null}
              </>
            )}
          </>
        )}
      </ScrollView>
      {modelPickerEnvId !== null &&
      modelPickerEnvId === activeEnvironmentId &&
      activeEnvironment !== null &&
      referenceServerConfig !== null ? (
        <BotModelPickerSheet
          serverConfig={referenceServerConfig}
          selectedModel={currentModel}
          onSelect={(botModelSelection) => writeToTarget(activeEnvironment, { botModelSelection })}
          onClose={() => setModelPickerEnvId(null)}
        />
      ) : null}
      {supervisionModelPickerEnvId !== null &&
      supervisionModelPickerEnvId === activeEnvironmentId &&
      activeEnvironment !== null &&
      referenceServerConfig !== null ? (
        <BotModelPickerSheet
          serverConfig={referenceServerConfig}
          selectedModel={currentLaneModel}
          autoLabel={gt`Same as ${{ name: displayBotName }}`}
          autoSubtitle={gt`Use the model selected for ${{ name: displayBotName }}`}
          onSelect={(botLaneModelSelection) =>
            writeToTarget(activeEnvironment, { botLaneModelSelection })
          }
          onClose={() => setSupervisionModelPickerEnvId(null)}
        />
      ) : null}
      {activityPickerEnvId !== null &&
      activityPickerEnvId === activeEnvironmentId &&
      scopedTarget !== null ? (
        <Sheet
          title={gt`Subagent & background history`}
          onClose={() => setActivityPickerEnvId(null)}
        >
          <View className="px-5 pb-6 pt-2">
            {BOT_ACTIVITY_WINDOWS.map((window, index) => (
              <SelectionRow
                key={window}
                title={m(BOT_ACTIVITY_WINDOW_LABELS[window])}
                selected={scopedTarget.settings.botActivityWindow === window}
                isFirst={index === 0}
                isLast={index === BOT_ACTIVITY_WINDOWS.length - 1}
                onPress={() => {
                  writeToTarget(activeEnvironment, { botActivityWindow: window });
                  setActivityPickerEnvId(null);
                }}
              />
            ))}
          </View>
        </Sheet>
      ) : null}
      {petCreatorSheet !== null &&
      petCreatorSheet.environmentId === activeEnvironmentId &&
      scopedTarget !== null ? (
        petCreatorSheet.mode === "create" ? (
          <BotPetCreatorSheet
            mode="create"
            environmentId={petCreatorSheet.environmentId}
            botThreadId={scopedTarget.settings.botThreadId}
            onSaved={(style) => {
              if (!disabledFor("botPetStyle")) {
                writeOptimistic({ botPetStyle: style });
              }
            }}
            onClose={() => setPetCreatorSheet(null)}
          />
        ) : (
          <BotPetCreatorSheet
            mode="edit"
            environmentId={petCreatorSheet.environmentId}
            botThreadId={scopedTarget.settings.botThreadId}
            pet={petCreatorSheet.pet}
            onSaved={() => {}}
            onClose={() => setPetCreatorSheet(null)}
          />
        )
      ) : null}
      {handoffPickerEnvId !== null &&
      handoffPickerEnvId === activeEnvironmentId &&
      scopedTarget !== null ? (
        <Sheet title={gt`Thread memory handoff`} onClose={() => setHandoffPickerEnvId(null)}>
          <View className="px-5 pb-6 pt-2">
            {BOT_THREAD_MEMORY_HANDOFF_MODES.map((mode, index) => (
              <SelectionRow
                key={mode}
                title={m(BOT_HANDOFF_MODE_LABELS[mode])}
                selected={scopedTarget.settings.botThreadMemoryHandoff === mode}
                isFirst={index === 0}
                isLast={index === BOT_THREAD_MEMORY_HANDOFF_MODES.length - 1}
                onPress={() => {
                  writeToTarget(activeEnvironment, { botThreadMemoryHandoff: mode });
                  setHandoffPickerEnvId(null);
                }}
              />
            ))}
          </View>
        </Sheet>
      ) : null}
      {embeddingPickerEnvId !== null &&
      embeddingPickerEnvId === activeEnvironmentId &&
      scopedTarget !== null ? (
        <Sheet title={gt`Semantic memory recall`} onClose={() => setEmbeddingPickerEnvId(null)}>
          <View className="px-5 pb-6 pt-2">
            {BOT_MEMORY_EMBEDDING_MODES.map((mode, index) => (
              <SelectionRow
                key={mode}
                title={m(BOT_EMBEDDING_MODE_LABELS[mode])}
                selected={
                  (
                    scopedTarget.settings.botMemoryEmbedding ??
                    DEFAULT_BOT_MEMORY_EMBEDDING_SETTINGS
                  ).mode === mode
                }
                isFirst={index === 0}
                isLast={index === BOT_MEMORY_EMBEDDING_MODES.length - 1}
                onPress={() => {
                  writeToTarget(activeEnvironment, { botMemoryEmbedding: { mode } });
                  setEmbeddingPickerEnvId(null);
                }}
              />
            ))}
          </View>
        </Sheet>
      ) : null}
      {memorySheetEnvId !== null &&
      memorySheetEnvId === activeEnvironmentId &&
      scopedTarget !== null ? (
        <BotMemorySheet
          environmentId={memorySheetEnvId}
          botCustomInstructions={savedInstructions}
          onClose={() => setMemorySheetEnvId(null)}
        />
      ) : null}
    </SettingsScreen>
  );
}
