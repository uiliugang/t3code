import { DEFAULT_UNIFIED_SETTINGS, ProviderInstanceId } from "@t3tools/contracts";
import { translateUi } from "@t3tools/shared/uiLocale";
import { virtualModelReference } from "@t3tools/shared/virtualModels";
import * as Duration from "effect/Duration";
import { describe, expect, it } from "vite-plus/test";
import {
  autoSettleDaysField,
  type AutoSettleDaysField,
  backgroundActivitySharedPolicySettings,
  cancelAutoSettleDaysField,
  commitAutoSettleDaysField,
  defaultTextGenerationModelSelection,
  editAutoSettleDaysField,
  failAutoSettleDaysField,
  getChangedBrowserSettingLabels,
  getChangedUnifiedSettingLabels,
  hasChangedBackgroundActivitySettings,
  syncAutoSettleDaysField,
  textGenerationResetOnProviderDisable,
} from "./SettingsPanels.logic";

describe("background activity settings restore", () => {
  it("detects legacy interval values even when the structured setting is at its default", () => {
    expect(
      hasChangedBackgroundActivitySettings({
        backgroundActivity: DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
        backgroundActivityProfile: DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile,
        automaticGitFetchInterval: Duration.seconds(45),
        providerHealthRefreshInterval: DEFAULT_UNIFIED_SETTINGS.providerHealthRefreshInterval,
      }),
    ).toBe(true);
    expect(
      hasChangedBackgroundActivitySettings({
        backgroundActivity: DEFAULT_UNIFIED_SETTINGS.backgroundActivity,
        backgroundActivityProfile: DEFAULT_UNIFIED_SETTINGS.backgroundActivityProfile,
        automaticGitFetchInterval: DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
        providerHealthRefreshInterval: Duration.minutes(7),
      }),
    ).toBe(true);
    expect(hasChangedBackgroundActivitySettings(DEFAULT_UNIFIED_SETTINGS)).toBe(false);
  });

  it("preserves advanced overrides when the shared policy changes", () => {
    const automaticGitFetchInterval = Duration.seconds(42);
    expect(
      backgroundActivitySharedPolicySettings(
        {
          ...DEFAULT_UNIFIED_SETTINGS,
          backgroundActivity: {
            schemaVersion: 1,
            profile: "custom",
            baseProfile: "balanced",
            overrides: {
              automaticGitFetchInterval,
              pauseWhenOnBattery: true,
            },
          },
        },
        "performance",
      ),
    ).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "performance",
      overrides: {
        automaticGitFetchInterval,
        pauseWhenOnBattery: true,
      },
    });
  });

  it("materializes legacy advanced overrides before changing the shared policy", () => {
    const automaticGitFetchInterval = Duration.seconds(42);
    expect(
      backgroundActivitySharedPolicySettings(
        {
          ...DEFAULT_UNIFIED_SETTINGS,
          automaticGitFetchInterval,
        },
        "battery-saver",
      ),
    ).toEqual({
      schemaVersion: 1,
      profile: "custom",
      baseProfile: "battery-saver",
      overrides: {
        automaticGitFetchInterval,
      },
    });
  });
});

describe("getChangedBrowserSettingLabels", () => {
  it("counts a retained custom search URL so restore clears it", () => {
    expect(
      getChangedBrowserSettingLabels({
        ...DEFAULT_UNIFIED_SETTINGS,
        browserCustomSearchUrl: "https://search.example/?q=%s",
      }),
    ).toEqual(["Search engine"]);
  });
});

describe("getChangedUnifiedSettingLabels", () => {
  it("lists each changed setting once and translates fork setting labels", () => {
    const labels = getChangedUnifiedSettingLabels(
      {
        settings: {
          ...DEFAULT_UNIFIED_SETTINGS,
          glassOpacity: 0.5,
          sendShortcut: "mod-enter",
          sideThreadOpenTarget: "main",
          contextWindowMeterEnabled: !DEFAULT_UNIFIED_SETTINGS.contextWindowMeterEnabled,
          newWorktreesMainBranchOnly: !DEFAULT_UNIFIED_SETTINGS.newWorktreesMainBranchOnly,
          childWorktreesMainBranchOnly: !DEFAULT_UNIFIED_SETTINGS.childWorktreesMainBranchOnly,
          remoteBranchDisplayDays: DEFAULT_UNIFIED_SETTINGS.remoteBranchDisplayDays + 7,
          hideMergedRemoteBranches: !DEFAULT_UNIFIED_SETTINGS.hideMergedRemoteBranches,
          autoDeleteMergedBranches: !DEFAULT_UNIFIED_SETTINGS.autoDeleteMergedBranches,
        },
        theme: "system",
        followSystem: true,
        hasThemeHalves: false,
      },
      undefined,
      translateUi.bind(null, "zh-CN"),
    );

    expect(labels).toEqual([
      "Glass opacity",
      "Send shortcut",
      "Subagents and side chats",
      "上下文窗口指示器",
      "普通会话的工作树仅限 main/master",
      "子代理与侧边对话的工作树仅限 main/master",
      "远程分支展示天数",
      "隐藏已合并的远程分支",
      "自动清理已合并的分支和工作树",
    ]);
  });

  it("treats the built-in text generation virtual model reference as clean when virtualModels is present", () => {
    const virtualRef = virtualModelReference("textGenerationModelSelection");
    const labels = getChangedUnifiedSettingLabels({
      settings: {
        ...DEFAULT_UNIFIED_SETTINGS,
        virtualModels: {
          textGenerationModelSelection: {
            binding: DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
          },
        },
        textGenerationModelSelection: virtualRef,
      },
      theme: "system",
      followSystem: true,
      hasThemeHalves: false,
    });

    expect(labels).not.toContain("Text generation model");
  });

  it("resets text generation to the virtual model reference when virtualModels is present", () => {
    const virtualRef = virtualModelReference("textGenerationModelSelection");
    const claude = ProviderInstanceId.make("claudeAgent");
    const withVirtual = {
      virtualModels: {
        textGenerationModelSelection: {
          binding: { instanceId: ProviderInstanceId.make("custom"), model: "fast-flash" },
        },
      },
      textGenerationModelSelection: { instanceId: claude, model: "claude-haiku-5-5" },
    };

    expect(defaultTextGenerationModelSelection(withVirtual)).toEqual(virtualRef);
    expect(defaultTextGenerationModelSelection({ virtualModels: null })).toEqual(
      DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
    );
    expect(
      textGenerationResetOnProviderDisable({
        settings: withVirtual,
        resolvedInstanceId: claude,
        disabledInstanceId: claude,
      }),
    ).toEqual(virtualRef);
    expect(
      textGenerationResetOnProviderDisable({
        settings: { ...withVirtual, textGenerationModelSelection: virtualRef },
        resolvedInstanceId: claude,
        disabledInstanceId: claude,
      }),
    ).toBeUndefined();
    expect(
      textGenerationResetOnProviderDisable({
        settings: {
          virtualModels: null,
          textGenerationModelSelection: { instanceId: claude, model: "claude-haiku-5-5" },
        },
        resolvedInstanceId: claude,
        disabledInstanceId: claude,
      }),
    ).toEqual(DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection);
  });
});

describe("auto-settle days field", () => {
  const type = (field: AutoSettleDaysField, ...drafts: string[]) =>
    drafts.reduce(editAutoSettleDaysField, field);

  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(autoSettleDaysField(14), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commitAutoSettleDaysField(typed);
    expect(committed.submit).toBe(30);
    expect(commitAutoSettleDaysField(committed.field).submit).toBeNull();

    const confirmed = syncAutoSettleDaysField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["", "0", "91", "1.5", "abc"])("restores the saved value for %j", (draft) => {
    const committed = commitAutoSettleDaysField(type(autoSettleDaysField(14), draft));
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });

  it("a rejected save falls back to the saved value and can be retried", () => {
    const submitted = commitAutoSettleDaysField(type(autoSettleDaysField(14), "30")).field;
    expect(failAutoSettleDaysField(submitted, submitted.revision).draft).toBe("14");

    const rejectedWhileCleared = failAutoSettleDaysField(type(submitted, ""), submitted.revision);
    expect(rejectedWhileCleared.draft).toBe("");
    expect(commitAutoSettleDaysField(rejectedWhileCleared).field.draft).toBe("14");
    expect(commitAutoSettleDaysField(type(rejectedWhileCleared, "30")).submit).toBe(30);
  });

  it("retyping a value that saved on only some environments sends it again", () => {
    const submitted = commitAutoSettleDaysField(type(autoSettleDaysField(14), "30")).field;
    const partlySaved = failAutoSettleDaysField(
      syncAutoSettleDaysField(submitted, 30),
      submitted.revision,
    );
    expect(commitAutoSettleDaysField(partlySaved).submit).toBeNull();
    expect(commitAutoSettleDaysField(type(partlySaved, "3", "30")).submit).toBe(30);
  });

  it("returning to the saved value while another save is in flight saves it again", () => {
    const submitted = commitAutoSettleDaysField(type(autoSettleDaysField(14), "30")).field;
    const back = commitAutoSettleDaysField(type(submitted, "14"));
    expect(back.submit).toBe(14);
    expect(failAutoSettleDaysField(back.field, submitted.revision)).toBe(back.field);

    const settled = syncAutoSettleDaysField(back.field, 14);
    expect(settled.pending).toBeNull();
    expect(syncAutoSettleDaysField(settled, 14)).toBe(settled);
    expect(syncAutoSettleDaysField(settled, 20).draft).toBe("20");
  });

  it("keeps a later save in flight when an earlier one is confirmed", () => {
    const first = commitAutoSettleDaysField(type(autoSettleDaysField(14), "30")).field;
    const second = commitAutoSettleDaysField(type(first, "60")).field;
    const firstConfirmed = syncAutoSettleDaysField(second, 30);
    expect(firstConfirmed).toMatchObject({ saved: 30, draft: "60", pending: 60 });
    expect(failAutoSettleDaysField(firstConfirmed, second.revision)).toMatchObject({
      draft: "30",
      pending: null,
    });
  });

  it("a cancelled edit restores the saved value and saves nothing", () => {
    const cancelled = cancelAutoSettleDaysField(type(autoSettleDaysField(14), "1"));
    expect(cancelled).toMatchObject({ draft: "14", dirty: false });
    expect(commitAutoSettleDaysField(cancelled).submit).toBeNull();
  });

  it("keeps a draft in progress when the saved value changes underneath it", () => {
    const typing = type(autoSettleDaysField(14), "4");
    expect(syncAutoSettleDaysField(typing, 30)).toMatchObject({ saved: 30, draft: "4" });
  });
});
