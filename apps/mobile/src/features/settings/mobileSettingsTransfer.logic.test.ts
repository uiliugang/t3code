import { EnvironmentId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  decodeMobileTransferPreferences,
  exportMobileTransferPreferences,
  mobileClientSettingsForExport,
  mobilePreferencesFromClientSettings,
} from "./mobileSettingsTransfer.logic";

it("transfers presentation preferences without including device state", () => {
  const preferences = {
    showRepositoryIcons: false,
    capitalizeProjectNames: false,
    uiLanguage: "zh-CN" as const,
    mathRenderingEnabled: true,
    showPredictedMessages: true,
    toolCallVisibility: "hideSuccessful" as const,
    branchIssuesVisible: false,
    branchIssuesExpanded: true,
    branchIssuesShowEmpty: false,
    boringSidebarMultilineRows: false,
  };
  const devicePreferences = {
    ...preferences,
    planModeEnabled: true,
    collapsedProjectGroups: ["local-group"],
    lastThreadProject: { projectId: "local-project", environmentId: "local-environment" },
    connectOnboardingOptOutAccounts: ["local-account"],
    microphones: [{ kind: "wired" as const, uid: "local-microphone", name: "Local microphone" }],
    dictationEnabled: false,
  };
  const exported = exportMobileTransferPreferences(devicePreferences);
  expect(exported).toEqual(preferences);
  expect(decodeMobileTransferPreferences(JSON.parse(JSON.stringify(exported)))).toEqual(
    preferences,
  );
  expect(decodeMobileTransferPreferences({ ...exported, showGroupIcons: false })).toEqual(
    preferences,
  );
  expect(decodeMobileTransferPreferences({})).toEqual({});
  expect(() => decodeMobileTransferPreferences({ showRepositoryIcons: "false" })).toThrow();
  const common = mobileClientSettingsForExport({
    ...devicePreferences,
    workingShelfEnabled: false,
    projectGroupingMode: "separate",
    modelFavorites: [],
  });
  expect(common).toEqual({
    showRepositoryIcons: false,
    capitalizeProjectNames: false,
    uiLanguage: "zh-CN",
    mathRenderingEnabled: true,
    showPredictedMessages: true,
    toolCallVisibility: "hideSuccessful",
    branchIssuesExpanded: true,
    branchIssuesShowEmpty: false,
    boringSidebarMultilineRows: false,
    sidebarWorkingShelfEnabled: false,
    sidebarProjectGroupingMode: "separate",
    favorites: [],
  });
  expect(
    mobilePreferencesFromClientSettings({
      ...common,
      threadDetailsItems: { issues: false, changes: false },
    }),
  ).toEqual({
    ...preferences,
    workingShelfEnabled: false,
    projectGroupingMode: "separate",
    projectGroupingEnabled: false,
    modelFavorites: [],
  });
  expect(mobilePreferencesFromClientSettings({})).toEqual({});
});

it("preserves system language in the mobile backup and omits it from shared client settings", () => {
  const preferences = { uiLanguage: "system" } as const;
  expect(decodeMobileTransferPreferences(exportMobileTransferPreferences(preferences))).toEqual(
    preferences,
  );
  expect(mobileClientSettingsForExport(preferences)).not.toHaveProperty("uiLanguage");
});

it("preserves custom threadContextMenuLayout in the mobile backup and rejects invalid layouts", () => {
  const preferences = {
    threadContextMenuLayout: {
      quick: ["pin", "rename"],
      primary: ["snooze", "select"],
      secondary: ["settle"],
      hidden: ["bot"],
    },
  };
  const exported = exportMobileTransferPreferences(preferences);
  expect(exported).toEqual(preferences);
  expect(
    decodeMobileTransferPreferences(JSON.parse(JSON.stringify(exported)), {
      onExcessProperty: "error",
    }),
  ).toEqual(preferences);
  expect(decodeMobileTransferPreferences({ threadContextMenuLayout: {} })).toEqual({
    threadContextMenuLayout: {},
  });
  expect(mobileClientSettingsForExport(preferences)).not.toHaveProperty("threadContextMenuLayout");
  expect(() =>
    decodeMobileTransferPreferences({ threadContextMenuLayout: { quick: "pin" } }),
  ).toThrow();
  expect(() =>
    decodeMobileTransferPreferences({ threadContextMenuLayout: { quick: [123] } }),
  ).toThrow();
});

it("preserves notificationsOnlyWhenNeeded in the mobile backup and omits it from shared client settings", () => {
  const preferences = { notificationsOnlyWhenNeeded: true };
  expect(decodeMobileTransferPreferences(exportMobileTransferPreferences(preferences))).toEqual(
    preferences,
  );
  expect(() => decodeMobileTransferPreferences({ notificationsOnlyWhenNeeded: "true" })).toThrow();
  expect(mobileClientSettingsForExport(preferences)).not.toHaveProperty(
    "notificationsOnlyWhenNeeded",
  );
});

it("transfers botPetStyleOverride and per-environment overrides in mobile backup and shared client settings", () => {
  const envA = EnvironmentId.make("env-a");
  const envB = EnvironmentId.make("env-b");
  const preferences = {
    botPetStyleOverride: "custom:mochi" as const,
    botPetStyleOverridesByEnv: { [envA]: "pixel_cat" as const, [envB]: "custom:yuzu" as const },
  };
  expect(decodeMobileTransferPreferences(exportMobileTransferPreferences(preferences))).toEqual(
    preferences,
  );
  expect(mobileClientSettingsForExport(preferences)).toEqual({
    botPetStyleOverride: "custom:mochi",
    botPetStyleOverridesByEnv: { [envA]: "pixel_cat", [envB]: "custom:yuzu" },
    favorites: [],
  });
  expect(
    mobilePreferencesFromClientSettings({
      botPetStyleOverride: "dewey",
      botPetStyleOverridesByEnv: { [envA]: "custom:mochi" },
    }),
  ).toEqual({
    botPetStyleOverride: "dewey",
    botPetStyleOverridesByEnv: { [envA]: "custom:mochi" },
  });
  expect(mobilePreferencesFromClientSettings({ botPetStyleOverride: null })).toEqual({
    botPetStyleOverride: null,
  });
});
