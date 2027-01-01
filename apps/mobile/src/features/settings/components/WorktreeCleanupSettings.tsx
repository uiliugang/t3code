import type { ServerSettingsPatch, WorktreeCleanupRules } from "@t3tools/contracts";
import {
  mergedWorktreeCleanupState,
  resolveWorktreeCleanup,
} from "@t3tools/shared/projectSettings";
import { part, plural, useGT } from "gt-react-native";

import { AppText as Text } from "../../../components/ui/AppText";
import * as Dialog from "../../../components/ui/Dialog";
import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { useUiTranslation } from "../../../lib/useUiTranslation";
import { supportsWorktreeRule, type ScopedMobileSettingsTarget } from "../settings-scoped-server";
import { SettingsRow } from "./SettingsRow";
import { SettingsSection } from "./SettingsSection";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

type AgeRule =
  | "worktreeAfterDays"
  | "worktreeSettledAfterDays"
  | "worktreeSubagentSettledAfterDays";

function RetentionRow(props: {
  label: string;
  days: number | null | undefined;
  disabled: boolean;
  settled: boolean;
  onChange: (days: number | null) => void;
}) {
  const gt = useGT();
  const label = (days: number | null) => {
    if (days === null) return gt`Off`;
    if (days === 0) return gt`Next cleanup`;
    return gt`${plural(
      { count: days },
      {
        one: part`After ${{ count: days }} day`,
        other: part`After ${{ count: days }} days`,
      },
    )}`;
  };
  const other = () => {
    const minimum = props.settled ? 0 : 1;
    const message = gt`Enter a whole number of days from ${{ minimum }} to 3650.`;
    Dialog.prompt({
      title: props.label,
      message,
      initialValue: props.days == null ? "" : String(props.days),
      confirmText: gt`Save`,
      onConfirm: (text) => {
        const days = Number(text.trim());
        if (!/^\d+$/.test(text.trim()) || days < minimum || days > 3650) {
          Dialog.alert(message);
          return;
        }
        props.onChange(days);
      },
    });
  };
  const choices = props.settled ? [null, 0, 1, 3, 7, 14, 30] : [null, 3, 7, 14, 30, 90];
  return (
    <SettingsRow
      label={props.label}
      value={props.days === undefined ? gt`Mixed` : label(props.days)}
      disabled={props.disabled}
      onPress={() =>
        Dialog.choose(props.label, [
          ...choices.map((days) => ({ text: label(days), onPress: () => props.onChange(days) })),
          { text: gt`Other…`, onPress: other },
        ])
      }
    />
  );
}

export function WorktreeCleanupSettings(props: {
  targets: readonly ScopedMobileSettingsTarget[];
  projectSelected: boolean;
  disabled: boolean;
  managed: (...paths: string[]) => string | undefined;
  write: (patch: ServerSettingsPatch) => void;
}) {
  const { targets, projectSelected, managed, write } = props;
  const gt = useGT();
  const t = useUiTranslation();
  const supports = (rule: keyof WorktreeCleanupRules) =>
    targets.every((target) => supportsWorktreeRule(target, rule));
  if (!supports("worktreeOnMerge")) {
    return (
      <SettingsSection title={t("Cleanup")}>
        <Text className="px-4 py-3 text-sm text-foreground-muted">
          {t(
            "Update the selected environments to use storage cleanup, or choose a machine that supports it.",
          )}
        </Text>
      </SettingsSection>
    );
  }

  const rules = targets.map(({ settings }) => resolveWorktreeCleanup(settings, null));
  const uniform = <K extends keyof WorktreeCleanupRules>(rule: K) =>
    rules.every((entry) => entry[rule] === rules[0]?.[rule]) ? rules[0]?.[rule] : undefined;
  const modeOf = (target: ScopedMobileSettingsTarget) =>
    target.sources.worktreeCleanup === "project"
      ? (target.settings.worktreeCleanup?.mode ?? "inherit")
      : "inherit";
  const first = targets[0];
  if (!first) return null;
  const mode = targets.every((target) => modeOf(target) === modeOf(first)) ? modeOf(first) : null;
  const showRules = !projectSelected || mode === "custom";
  const merged = targets.map(({ settings }) => mergedWorktreeCleanupState(settings));
  const mergedValue = merged.every((state) => !state.mixed && state.checked === merged[0]?.checked)
    ? (merged[0]?.checked ?? false)
    : null;
  const lock = (rule: keyof WorktreeCleanupRules) =>
    projectSelected
      ? managed("worktreeCleanup")
      : managed("worktreeCleanup", `storageCleanup.${rule}`);
  const disabled = (rule: keyof WorktreeCleanupRules) => props.disabled || lock(rule) !== undefined;
  const save = (patch: Partial<WorktreeCleanupRules>) =>
    write(
      projectSelected
        ? { worktreeCleanup: { mode: "custom", rules: patch } }
        : { storageCleanup: patch },
    );
  const toggle = (
    rule: "worktreeOnDelete" | "worktreeOnMerge" | "worktreeUnchanged",
    label: string,
    subtitle?: string,
  ) => (
    <SettingsSwitchRow
      label={label}
      subtitle={lock(rule) ?? subtitle}
      value={uniform(rule) ?? null}
      disabled={disabled(rule)}
      onValueChange={(value) => save({ [rule]: value })}
    />
  );
  const age = (rule: AgeRule, label: string) =>
    supports(rule) ? (
      <RetentionRow
        label={label}
        days={uniform(rule)}
        settled={rule !== "worktreeAfterDays"}
        disabled={disabled(rule)}
        onChange={(days) => save({ [rule]: days })}
      />
    ) : null;
  const modes = { inherit: gt`Inherit`, off: gt`Off`, custom: gt`Custom` };
  const keep = uniform("worktreeKeepWhen");
  const keepOptions = [
    {
      value: "any-local-files",
      label: gt`Any local files`,
      description: gt`Includes ignored files, except node_modules.`,
    },
    {
      value: "uncommitted-changes",
      label: gt`Uncommitted changes`,
      description: gt`Keeps edits and untracked files. Deletes ignored files, including .env.`,
    },
    {
      value: "tracked-changes",
      label: gt`Edited tracked files`,
      description: gt`Deletes untracked and ignored files, including .env.`,
    },
  ] as const;
  return (
    <>
      <SettingsSection
        title={t("Cleanup")}
        separated
        footer={
          managed("worktreeCleanup") ??
          gt`Saving these rules doesn't start cleanup. The server applies them at the next cleanup.`
        }
      >
        {projectSelected ? (
          <SettingsRow
            label={gt`Automatic worktree cleanup`}
            value={mode === null ? gt`Mixed` : modes[mode]}
            disabled={
              props.disabled || managed("worktreeCleanup", "autoDeleteMergedBranches") !== undefined
            }
            onPress={() =>
              Dialog.choose(gt`Automatic worktree cleanup`, [
                { text: modes.inherit, onPress: () => write({ worktreeCleanup: null }) },
                { text: modes.off, onPress: () => write({ worktreeCleanup: { mode: "off" } }) },
                {
                  text: modes.custom,
                  onPress: () => write({ worktreeCleanup: { mode: "custom", rules: {} } }),
                },
              ])
            }
          />
        ) : null}
        {showRules ? (
          <SettingsSwitchRow
            icon="trash"
            label={t("Automatically delete merged branches and worktrees")}
            subtitle={
              managed("autoDeleteMergedBranches") ??
              lock("worktreeOnMerge") ??
              gt`Changes both merged branch and worktree cleanup. Remote branches are kept.`
            }
            value={mergedValue}
            disabled={
              disabled("worktreeOnMerge") || managed("autoDeleteMergedBranches") !== undefined
            }
            onValueChange={(autoDeleteMergedBranches) => write({ autoDeleteMergedBranches })}
          />
        ) : null}
        {showRules
          ? toggle(
              "worktreeOnDelete",
              gt`Delete worktrees with deleted threads`,
              gt`Also removes unused local branches and cleanup metadata.`,
            )
          : null}
        {showRules ? toggle("worktreeOnMerge", gt`Delete merged worktrees`) : null}
        {showRules
          ? toggle(
              "worktreeUnchanged",
              gt`Delete unchanged worktrees`,
              gt`Only for settled or archived threads with no commits beyond the default branch.`,
            )
          : null}
        {showRules ? age("worktreeAfterDays", gt`Delete inactive worktrees`) : null}
        {showRules ? age("worktreeSettledAfterDays", gt`Delete settled worktrees`) : null}
        {showRules
          ? age("worktreeSubagentSettledAfterDays", gt`Delete settled subagent worktrees`)
          : null}
      </SettingsSection>
      {showRules && supports("worktreeKeepWhen") ? (
        <SettingsSection
          title={gt`Keep worktrees with local changes`}
          footer={lock("worktreeKeepWhen")}
          trailing={
            keep === undefined ? (
              <Text className="text-sm text-foreground-muted">{gt`Mixed`}</Text>
            ) : null
          }
        >
          {keepOptions.map(({ value, label, description }, index) => (
            <ListChoiceRow
              key={value}
              label={label}
              description={description}
              selected={keep === value}
              separated={index > 0}
              disabled={disabled("worktreeKeepWhen")}
              onPress={() => save({ worktreeKeepWhen: value })}
            />
          ))}
        </SettingsSection>
      ) : null}
    </>
  );
}
