import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthSettingsWriteScope,
  BOT_ACTIVITY_WINDOWS,
  BOT_ICON_IDS,
  DEFAULT_BOT_ICON,
  DEFAULT_BOT_NAME,
  effectiveBotName,
  type BotActivityWindow,
  type BotIconId,
  type EnvironmentId,
  type ModelSelection,
  type ServerConfig as T3ServerConfig,
  type ServerSettings,
  type ServerSettingsPatch,
  type ThreadId,
} from "@t3tools/contracts";
import { LegendList } from "@legendapp/list/react-native";
import { useNavigation } from "@react-navigation/native";
import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { Sheet } from "../../components/ui/Sheet";
import { cn } from "../../lib/cn";
import { buildModelOptions } from "../../lib/modelOptions";
import { useUiTranslation } from "../../lib/useUiTranslation";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope, useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { BotPetIcon } from "../bot/BotPetIcon";
import { useAppearancePreferences } from "./appearance/AppearancePreferencesProvider";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  managedSettingReason,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
  type ScopedMobileSettingsTarget,
} from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

const BOT_ICON_LABELS: Readonly<Record<BotIconId, string | Msg>> = {
  cat: msg({ context: "pet bot icon" })`Cat`,
  paw: msg({ context: "pet bot icon" })`Cat paw`,
  dog: msg({ context: "pet bot icon" })`Dog`,
  rabbit: msg({ context: "pet bot icon" })`Rabbit`,
  bird: msg({ context: "pet bot icon" })`Bird`,
  squirrel: msg({ context: "pet bot icon" })`Squirrel`,
  turtle: msg({ context: "pet bot icon" })`Turtle`,
  fish: msg({ context: "pet bot icon" })`Fish`,
  bot: msg({ context: "pet bot icon" })`Robot`,
};

/** Three fixed rows of three keep the picker from wrapping under Android's Yoga layout. */
const BOT_ICON_ROWS = [
  BOT_ICON_IDS.slice(0, 3),
  BOT_ICON_IDS.slice(3, 6),
  BOT_ICON_IDS.slice(6, 9),
] as const;

const BOT_ACTIVITY_WINDOW_LABELS: Readonly<Record<BotActivityWindow, string | Msg>> = {
  "1h": msg`Last hour`,
  "6h": msg`Last 6 hours`,
  "24h": msg`Last 24 hours`,
  "7d": msg`Last 7 days`,
  all: msg`All history`,
};

function BotNameField(props: {
  readonly value: string | null;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  const draft = useRef<{ text: string; over: string | null } | null>(null);
  const save = useEffectEvent(() => {
    const edit = draft.current;
    draft.current = null;
    if (edit === null || edit.over !== props.value) return;
    const next = effectiveBotName(edit.text);
    if (next !== props.value) props.onChange(next);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves an unsent name edit when Android Back unmounts the field without ending editing
  useEffect(() => () => save(), []);
  return (
    <AppTextInput
      key={props.value ?? "__mixed__"}
      accessibilityLabel={gt`Assistant name`}
      defaultValue={props.value ?? ""}
      placeholder={props.value === null ? gt`Mixed` : DEFAULT_BOT_NAME}
      editable={!props.disabled}
      maxLength={80}
      returnKeyType="done"
      className="min-h-14 rounded-xl border border-border px-3 py-2.5 text-base text-foreground"
      onChangeText={(text) => {
        draft.current = { text, over: props.value };
      }}
      onEndEditing={() => save()}
      onSubmitEditing={() => save()}
    />
  );
}

function BotCustomInstructionsField(props: {
  readonly value: string | null;
  readonly disabled: boolean;
  readonly onChange: (value: string) => void;
}) {
  const gt = useGT();
  const draft = useRef<{ text: string; over: string | null } | null>(null);
  const save = useEffectEvent(() => {
    const edit = draft.current;
    draft.current = null;
    if (edit === null || edit.over !== props.value) return;
    if (edit.text !== props.value) props.onChange(edit.text);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- saves an unsent instructions edit when Android Back unmounts the field without ending editing
  useEffect(() => () => save(), []);
  return (
    <AppTextInput
      key={props.value ?? "__mixed__"}
      accessibilityLabel={gt`Custom instructions`}
      defaultValue={props.value ?? ""}
      placeholder={
        props.value === null
          ? gt`Mixed`
          : gt`Add personality, preferences, or standing instructions…`
      }
      editable={!props.disabled}
      multiline
      numberOfLines={4}
      maxLength={16000}
      textAlignVertical="top"
      className="min-h-28 rounded-xl border border-border px-3 py-2.5 text-base text-foreground"
      onChangeText={(text) => {
        draft.current = { text, over: props.value };
      }}
      onEndEditing={() => save()}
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
  readonly wechatEnabled: boolean | null;
  readonly switchDisabled: boolean;
  readonly onEnabledChange: (value: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const canMutateWechat = useAtomValue(
    serverEnvironment.mutateWechat.permissionAtom(props.environmentId),
  );
  const canEnsureBot = useAtomValue(
    serverEnvironment.ensureBot.permissionAtom(props.environmentId),
  );
  const query = useEnvironmentQuery(
    canMutateWechat && props.wechatEnabled === true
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

  const openWechatSettings = () => {
    navigation.navigate("SettingsSharingAccess", { environmentId: props.environmentId });
  };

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
    <SettingsSection title={gt`WeChat`}>
      <SettingsSwitchRow
        icon="bubble.left.and.bubble.right"
        label={gt`Enable WeChat connection`}
        subtitle={gt`Connect WeChat to chat with ${{ name: props.botName }} and receive updates remotely.`}
        value={props.wechatEnabled}
        disabled={props.switchDisabled}
        onValueChange={props.onEnabledChange}
      />
      {props.wechatEnabled === true ? (
        <View className="gap-3 p-4">
          <Text className="text-sm text-foreground-muted">
            {!canMutateWechat
              ? gt`Access management permission required to configure WeChat.`
              : !state
                ? gt`Checking WeChat connection…`
                : !isPaired
                  ? gt`Connect WeChat to chat with ${{ name: props.botName }} and receive updates remotely.`
                  : isBoundToBot
                    ? gt`WeChat is bound to ${{ name: props.botName }}. Messages and summaries will be delivered there.`
                    : gt`WeChat is connected. Bind it directly to ${{ name: props.botName }} to chat from WeChat.`}
          </Text>
          <View className="flex-row flex-wrap gap-2">
            {isPaired && !isBoundToBot ? (
              <Button
                label={gt`Bind WeChat to ${{ name: props.botName }}`}
                loading={binding}
                disabled={!canMutateWechat}
                onPress={() => void handleBindToBot()}
              />
            ) : null}
            <Button
              label={isPaired ? gt`Manage WeChat` : gt`Connect WeChat`}
              tone={isPaired && !isBoundToBot ? "secondary" : "primary"}
              onPress={openWechatSettings}
            />
          </View>
        </View>
      ) : null}
    </SettingsSection>
  );
}

function BotModelPickerSheet(props: {
  readonly serverConfig: T3ServerConfig;
  readonly selectedModel: ModelSelection | null;
  readonly mixed: boolean;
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
        data={rows}
        estimatedItemSize={64}
        className="flex-1"
        contentInsetAdjustmentBehavior="never"
        keyExtractor={(row) => row.key}
        renderItem={({ item: row }) =>
          row.kind === "auto" ? (
            <SelectionRow
              title={gt`Automatic`}
              subtitle={gt`Use the environment's default ready model`}
              selected={!props.mixed && props.selectedModel === null}
              onPress={() => {
                props.onSelect(null);
                props.onClose();
              }}
            />
          ) : (
            <SelectionRow
              title={row.option.label}
              subtitle={row.option.providerLabel}
              selected={
                !props.mixed && sameModelSelection(props.selectedModel, row.option.selection)
              }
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

export function SettingsBotRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const t = useUiTranslation();
  const insets = useSafeAreaInsets();
  const { themeVariables } = useAppearancePreferences();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const targets = resolveMobileSettingsTargets(selectedTargets, null);
  const [pendingWrites, setPendingWrites] = useState(0);
  const writeInFlight = useRef(false);
  const queuedPatch = useRef<{ key: string; patch: ServerSettingsPatch } | null>(null);
  const targetsKey = targets.map((target) => target.environment.environmentId).join(",");
  const [pendingTargets, setPendingTargets] = useState<
    readonly ScopedMobileSettingsTarget[] | null
  >(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [activityPickerOpen, setActivityPickerOpen] = useState(false);

  const canWriteSettings =
    targets.length > 0 &&
    targets.every((target) => writableEnvironments.has(target.environment.environmentId));
  const displayTargets = pendingWrites > 0 && pendingTargets !== null ? pendingTargets : targets;
  const hasConnectedSelection = targets.length > 0;
  const reference = displayTargets[0] ?? null;

  const uniform = <K extends keyof ServerSettings>(key: K) =>
    uniformMobileSetting(displayTargets, key);
  const modelMixed =
    reference === null ||
    displayTargets.some(
      (entry) =>
        !sameModelSelection(entry.settings.botModelSelection, reference.settings.botModelSelection),
    );
  const currentModel = modelMixed ? null : (reference?.settings.botModelSelection ?? null);
  const referenceServerConfig = useEnvironmentServerConfig(
    reference?.environment.environmentId ?? null,
  );
  const modelOptions = referenceServerConfig
    ? buildModelOptions(referenceServerConfig, currentModel, undefined, null)
    : [];
  const currentModelLabel = modelMixed
    ? t("Mixed")
    : currentModel === null
      ? gt`Automatic`
      : (() => {
          const match = modelOptions.find((option) =>
            sameModelSelection(option.selection, currentModel),
          );
          return match ? `${match.label} · ${match.providerLabel}` : currentModel.model;
        })();

  const writeSettings = useSettingsWriter();
  const write = (patch: ServerSettingsPatch) => {
    if (writeInFlight.current) {
      const queued = queuedPatch.current;
      queuedPatch.current = {
        key: targetsKey,
        patch: queued?.key === targetsKey ? { ...queued.patch, ...patch } : patch,
      };
      return;
    }
    if (
      !hasConnectedSelection ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      )
    ) {
      return;
    }
    const writes = planMobileScopedSettingsPatch(targets, false, patch);
    if (writes.length === 0) return;
    writeInFlight.current = true;
    setPendingTargets(targets);
    setPendingWrites((count) => count + 1);
    void writeSettings(targets, writes).finally(() => {
      writeInFlight.current = false;
      setPendingTargets(null);
      setPendingWrites((count) => count - 1);
      const queued = queuedPatch.current;
      queuedPatch.current = null;
      if (queued?.key === targetsKey) write({ ...patch, ...queued.patch });
    });
  };

  const disabled = !canWriteSettings || pendingWrites > 0 || !hasConnectedSelection;
  const managed = (...keys: string[]) => managedSettingReason(targets, keys, m);
  const managedSubtitle = (key: string, subtitle: string) => {
    const reason = managed(key);
    return reason === undefined ? subtitle : gt`${{ subtitle }} ${{ reason }}`;
  };
  const disabledFor = (key: string) => disabled || managed(key) !== undefined;
  const selectedIcon = uniform("botIcon");
  const activityWindow = uniform("botActivityWindow");
  const displayBotName = effectiveBotName(reference?.settings.botName);

  return (
    <SettingsScreen title={displayBotName} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!hasConnectedSelection || reference === null ? (
          <Text className="px-2 text-base text-foreground-muted">
            {gt`Use the filter above to select a connected environment.`}
          </Text>
        ) : (
          <>
            <SettingsSection title={gt`Identity`} footer={managed("botName", "botIcon")}>
              <View className="gap-3 p-4">
                <View className="gap-1.5">
                  <Text className="text-sm font-t3-medium text-foreground-muted">{gt`Name`}</Text>
                  <BotNameField
                    key={targetsKey}
                    value={uniform("botName")}
                    disabled={disabledFor("botName")}
                    onChange={(botName) => write({ botName })}
                  />
                </View>
                <View className="gap-2 pt-1">
                  <Text className="text-sm font-t3-medium text-foreground-muted">{gt`Icon`}</Text>
                  {/* Explicit 3x3 rows: flex-wrap lets Android Yoga stretch the first row and
                      clip the rest inside this card. */}
                  <View className="gap-2">
                    {BOT_ICON_ROWS.map((row) => (
                      <View key={row[0]} className="flex-row gap-2">
                        {row.map((iconId) => {
                          const selected = selectedIcon === iconId;
                          const label = m(BOT_ICON_LABELS[iconId]);
                          return (
                            <Pressable
                              key={iconId}
                              accessibilityRole="button"
                              accessibilityLabel={label}
                              accessibilityState={{ selected, disabled: disabledFor("botIcon") }}
                              disabled={disabledFor("botIcon")}
                              onPress={() => write({ botIcon: iconId })}
                              className={cn(
                                "flex-1 items-center justify-center gap-1.5 rounded-2xl border px-2 py-2.5",
                                selected
                                  ? "border-primary bg-primary/10"
                                  : "border-border-subtle bg-surface",
                                disabledFor("botIcon") && "opacity-50",
                              )}
                            >
                              <BotPetIcon
                                icon={iconId}
                                size={20}
                                color={
                                  selected
                                    ? themeVariables["--color-primary"]
                                    : themeVariables["--color-icon"]
                                }
                              />
                              <Text
                                numberOfLines={1}
                                className={cn(
                                  "text-xs",
                                  selected
                                    ? "font-t3-semibold text-primary"
                                    : "text-foreground-muted",
                                )}
                              >
                                {label}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                    ))}
                  </View>
                </View>
              </View>
            </SettingsSection>

            <SettingsSection title={gt`Model`} footer={managed("botModelSelection")}>
              <ListRow
                leading={
                  <BotPetIcon
                    icon={selectedIcon ?? DEFAULT_BOT_ICON}
                    size={20}
                    color={themeVariables["--color-icon"]}
                  />
                }
                label={gt`Model`}
                description={currentModelLabel}
                disabled={disabledFor("botModelSelection")}
                onPress={() => setModelPickerOpen(true)}
              />
            </SettingsSection>

            <SettingsSection title={gt`Supervision`} footer={managed("botGlobalSupervision")}>
              <ListChoiceRow
                label={gt`Supervise all active threads`}
                description={gt`Automatically supervise all active top-level threads unless paused per thread.`}
                selected={uniform("botGlobalSupervision") === true}
                disabled={disabledFor("botGlobalSupervision")}
                onPress={() => write({ botGlobalSupervision: true })}
              />
              <ListChoiceRow
                label={gt`Only threads I @-mention`}
                description={gt`Only supervise threads where you @-mention this assistant or resume supervision manually.`}
                selected={uniform("botGlobalSupervision") === false}
                separated
                disabled={disabledFor("botGlobalSupervision")}
                onPress={() => write({ botGlobalSupervision: false })}
              />
            </SettingsSection>

            <SettingsSection
              title={gt`Subagent & background history`}
              footer={managed("botActivityWindow")}
            >
              <ListRow
                icon="clock"
                label={gt`History window`}
                description={
                  activityWindow === null
                    ? t("Mixed")
                    : m(BOT_ACTIVITY_WINDOW_LABELS[activityWindow])
                }
                disabled={disabledFor("botActivityWindow")}
                onPress={() => setActivityPickerOpen(true)}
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
                value={uniform("botAutoRemediate")}
                disabled={disabledFor("botAutoRemediate")}
                onValueChange={(value) => write({ botAutoRemediate: value })}
              />
            </SettingsSection>

            <SettingsSection
              title={gt`Custom instructions`}
              footer={managed("botCustomInstructions")}
            >
              <View className="p-4">
                <BotCustomInstructionsField
                  key={targetsKey}
                  value={uniform("botCustomInstructions")}
                  disabled={disabledFor("botCustomInstructions")}
                  onChange={(botCustomInstructions) => write({ botCustomInstructions })}
                />
              </View>
            </SettingsSection>

            <BotWechatBindingSection
              environmentId={reference.environment.environmentId}
              botName={displayBotName}
              botThreadId={reference.settings.botThreadId}
              wechatEnabled={uniform("botWechatEnabled")}
              switchDisabled={disabledFor("botWechatEnabled")}
              onEnabledChange={(botWechatEnabled) => write({ botWechatEnabled })}
            />
          </>
        )}
      </ScrollView>
      {modelPickerOpen && referenceServerConfig !== null ? (
        <BotModelPickerSheet
          serverConfig={referenceServerConfig}
          selectedModel={currentModel}
          mixed={modelMixed}
          onSelect={(botModelSelection) => write({ botModelSelection })}
          onClose={() => setModelPickerOpen(false)}
        />
      ) : null}
      {activityPickerOpen ? (
        <Sheet
          title={gt`Subagent & background history`}
          onClose={() => setActivityPickerOpen(false)}
        >
          <View className="px-5 pb-6 pt-2">
            {BOT_ACTIVITY_WINDOWS.map((window, index) => (
              <SelectionRow
                key={window}
                title={m(BOT_ACTIVITY_WINDOW_LABELS[window])}
                selected={activityWindow === window}
                isFirst={index === 0}
                isLast={index === BOT_ACTIVITY_WINDOWS.length - 1}
                onPress={() => {
                  write({ botActivityWindow: window });
                  setActivityPickerOpen(false);
                }}
              />
            ))}
          </View>
        </Sheet>
      ) : null}
    </SettingsScreen>
  );
}
