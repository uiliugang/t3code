import { msg, useGT, useMessages, type Msg } from "gt-react-native";
import {
  BranchNamingMode,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { isHostPath, isWindowsAbsolutePath } from "@t3tools/shared/path";
import { useEffect, useEffectEvent, useImperativeHandle, useRef, useState, type Ref } from "react";
import { View } from "react-native";

import { AppText as Text, AppTextInput } from "../../../components/ui/AppText";
import { ListChoiceRow as SettingsChoiceRow } from "../../../components/ui/ListChoiceRow";
import { SettingsSection } from "./SettingsSection";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import type { ScopedMobileSettingsTarget } from "../settings-scoped-server";

const MODES = {
  static: {
    label: msg("Static prefix"),
    description: msg("Add your prefix to the generated branch name."),
  },
  semantic: {
    label: msg("Semantic prefix"),
    description: msg`Let the model choose ${{ examples: "feat/, fix/, refactor/" }}, or another prefix.`,
  },
  custom: {
    label: msg("Custom instructions"),
    description: msg("Generate the complete name with no added prefix or suffix."),
  },
} satisfies Record<BranchNamingMode, { label: string; description: string | Msg }>;

type Field = "worktreesDirectory" | "branchNamePrefix" | "branchNameInstructions";
type Save = (patch: ServerSettingsPatch) => Promise<boolean> | void;
type Drafts = Partial<
  Record<
    Field,
    {
      text: string;
      over: readonly (string | null)[];
      saving: boolean;
    }
  >
>;

function useWorktreeTexts(
  saved: Partial<Record<Field, string | null>>,
  onChange: Save,
  valid: (text: string) => boolean = () => true,
) {
  // Native Back can unmount before the last keystroke renders or onEndEditing runs.
  const latest = useRef<Drafts>({});
  const lastSent = useRef<Drafts>({});
  const [drafts, setDrafts] = useState<Drafts>({});
  const update = (next: Drafts) => {
    latest.current = next;
    setDrafts(next);
  };
  const edit = (key: Field, text: string) => {
    const previous = latest.current[key];
    const current = saved[key] ?? null;
    const over = new Set(previous?.over).add(current);
    // The settings stream may echo our previous save after the request has already succeeded.
    const sent = lastSent.current[key];
    if (sent?.over.includes(current)) over.add(sent.text.trim());
    update({ ...latest.current, [key]: { text, over: [...over], saving: false } });
  };
  const save = () => {
    const next = { ...latest.current };
    const sent: Drafts = {};
    const patch: Partial<Record<Field, string>> = {};
    for (const key of Object.keys(next) as Field[]) {
      const draft = next[key];
      if (!draft || draft.saving) continue;
      const value = draft.text.trim();
      const current = saved[key];
      if (current === undefined || (current !== null && !draft.over.includes(current))) {
        delete next[key];
      } else if (valid(value)) {
        if (value === current && draft.over.length === 1) {
          delete next[key];
          continue;
        }
        patch[key] = value;
        const sending = { ...draft, saving: true };
        next[key] = sending;
        sent[key] = sending;
        lastSent.current[key] = sending;
      }
    }
    update(next);
    if (Object.keys(patch).length === 0) return;
    void Promise.resolve(onChange(patch)).then((success) => {
      const remaining = { ...latest.current };
      for (const key of Object.keys(sent) as Field[]) {
        const draft = sent[key];
        if (!draft || remaining[key] !== draft) continue;
        if (success === false) remaining[key] = { ...draft, saving: false };
        else delete remaining[key];
      }
      update(remaining);
    });
  };
  const saveOnLeave = useEffectEvent(save);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- flush edits to the outgoing environment and project even without a native blur
  useEffect(() => () => saveOnLeave(), []);
  const input = (key: Field) => {
    const draft = drafts[key];
    const current = saved[key] ?? null;
    return {
      value:
        draft && (current === null || draft.over.includes(current)) ? draft.text : (current ?? ""),
      onChangeText: (text: string) => edit(key, text),
      onEndEditing: save,
    };
  };
  return {
    input,
    edit,
    save,
    discard: () => {
      lastSent.current = {};
      update({});
    },
  };
}

export function WorktreeLocationSettings(props: {
  directory: string | null;
  targets: readonly ScopedMobileSettingsTarget[];
  disabled: boolean;
  managed: string | undefined;
  onChange: Save;
}) {
  const gt = useGT();
  const valid = (path: string) =>
    path === "" ||
    (isHostPath(path) &&
      !/^(?:[a-z]:)?[\\/]*$/i.test(path) &&
      !path.includes("\0") &&
      props.targets.every(({ environment }) => {
        const os = environment.serverConfig.environment.platform?.os;
        return (
          path.startsWith("~") ||
          os === "unknown" ||
          os === undefined ||
          (os === "windows" ? isWindowsAbsolutePath(path) : path.startsWith("/"))
        );
      }));
  const texts = useWorktreeTexts({ worktreesDirectory: props.directory }, props.onChange, valid);
  const input = texts.input("worktreesDirectory");
  return (
    <SettingsSection
      title={gt`Worktree location`}
      footer={
        props.managed ??
        gt`Use an absolute path on the selected machines, such as ${{ path: "~/worktrees" }}. Existing worktrees stay where they are.`
      }
      problem={
        valid(input.value.trim())
          ? undefined
          : gt`Enter an absolute folder path, not a drive root, or leave it empty for the default.`
      }
      trailing={
        !props.disabled && (props.directory !== "" || input.value !== "") ? (
          <Text
            accessibilityRole="button"
            className="py-2 text-sm text-primary-text"
            onPress={() => {
              texts.edit("worktreesDirectory", "");
              texts.save();
            }}
          >
            {gt`Use default`}
          </Text>
        ) : null
      }
    >
      <View className="px-4 py-3">
        <AppTextInput
          {...input}
          accessibilityLabel={gt`Worktree location`}
          placeholder={props.directory === null ? gt`Mixed` : gt`Default`}
          editable={!props.disabled}
          autoCapitalize="none"
          autoCorrect={false}
        />
      </View>
    </SettingsSection>
  );
}

export function BranchNamingSettings(props: {
  mode: BranchNamingMode | null;
  prefix: string | null;
  instructions: string | null;
  /** Per setting, since a policy can lock one and leave the others to the user. */
  disabled: Readonly<Record<"mode" | "prefix" | "instructions", boolean>>;
  projectSelected?: boolean;
  discardRef?: Ref<() => void>;
  onChange: Save;
}) {
  const t = useUiTranslation();
  const gt = useGT();
  const m = useMessages();
  const texts = useWorktreeTexts(
    { branchNamePrefix: props.prefix, branchNameInstructions: props.instructions },
    props.onChange,
  );
  useImperativeHandle(props.discardRef, () => texts.discard);
  const defaults = DEFAULT_SERVER_SETTINGS;
  const canReset =
    !props.projectSelected &&
    !Object.values(props.disabled).some(Boolean) &&
    (props.mode !== defaults.branchNamingMode ||
      props.prefix !== defaults.branchNamePrefix ||
      props.instructions !== defaults.branchNameInstructions);
  return (
    <SettingsSection
      title={gt`Worktree branch naming`}
      trailing={
        <View className="flex-row items-center gap-2">
          {props.mode === null ? (
            <Text className="text-xs text-foreground-muted">{t("Mixed")}</Text>
          ) : null}
          {canReset ? (
            <Text
              accessibilityRole="button"
              className="py-2 text-sm text-primary-text"
              onPress={() => {
                texts.discard();
                void props.onChange({
                  branchNamingMode: defaults.branchNamingMode,
                  branchNamePrefix: defaults.branchNamePrefix,
                  branchNameInstructions: defaults.branchNameInstructions,
                });
              }}
            >
              {gt`Use defaults`}
            </Text>
          ) : null}
        </View>
      }
    >
      {BranchNamingMode.literals.map((mode, index) => (
        <SettingsChoiceRow
          key={mode}
          label={m(MODES[mode].label)}
          description={m(MODES[mode].description)}
          selected={props.mode === mode}
          separated={index > 0}
          disabled={props.disabled.mode}
          onPress={() => props.onChange({ branchNamingMode: mode })}
        />
      ))}
      {props.mode === "static" ? (
        <View className="gap-2 px-4 py-3">
          <Text className="text-sm text-foreground-muted">
            {t("Use t3 or t3/ for t3/add-search. Leave empty for no prefix.")}
          </Text>
          <AppTextInput
            {...texts.input("branchNamePrefix")}
            accessibilityLabel={t("Branch prefix")}
            placeholder={t(props.prefix === null ? "Mixed" : "No prefix")}
            editable={!props.disabled.prefix}
            autoCapitalize="none"
            autoCorrect={false}
            className="min-h-10 rounded-xl px-3 py-2 text-base text-foreground"
          />
        </View>
      ) : null}
      {props.mode === "custom" ? (
        <View className="gap-2 px-4 py-3">
          <Text className="text-sm text-foreground-muted">
            {t("Append instructions to the naming prompt.")}
          </Text>
          <AppTextInput
            {...texts.input("branchNameInstructions")}
            accessibilityLabel={t("Branch naming instructions")}
            placeholder={t(
              props.instructions === null
                ? "Mixed. Enter instructions for all selected targets."
                : "Use julius/ followed by the issue ID and a short description.",
            )}
            editable={!props.disabled.instructions}
            multiline
            autoCapitalize="sentences"
            className="min-h-24 rounded-xl px-3 py-2 text-base text-foreground"
          />
        </View>
      ) : null}
    </SettingsSection>
  );
}
