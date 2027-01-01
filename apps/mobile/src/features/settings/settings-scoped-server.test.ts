import { virtualModelReference } from "@t3tools/shared/virtualModels";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderInstanceId,
  WorkspaceRootId,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type ProjectId,
  type ServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  mergedWorktreeCleanupState,
  resolveWorktreeCleanup,
} from "@t3tools/shared/projectSettings";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import type { SettingsTarget } from "./settings-environment-filter";
import {
  managedSettingReason,
  planMobileScopedSettingsClear,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
} from "./settings-scoped-server";
import { threadDefaultCatalog } from "./thread-default-models";

const firstId = "first" as EnvironmentId;
const secondId = "second" as EnvironmentId;
const firstProject = "first-project" as ProjectId;
const secondProject = "second-project" as ProjectId;

describe("mobile usage-limit settings across environments", () => {
  it.each(["autoResumeLimitedThreads"] as const)(
    "shows %s as mixed and can enable it everywhere without changing other settings",
    (key) => {
      const targets = resolveMobileSettingsTargets(
        [
          environment(firstId, { ...DEFAULT_SERVER_SETTINGS, [key]: true }),
          environment(secondId, { ...DEFAULT_SERVER_SETTINGS, [key]: false }),
        ],
        null,
      );

      expect(uniformMobileSetting(targets, key)).toBeNull();
      const writes = planMobileScopedSettingsPatch(targets, false, { [key]: true });
      expect(writes).toEqual([
        { environmentId: firstId, patch: { [key]: true } },
        { environmentId: secondId, patch: { [key]: true } },
      ]);
      const updatedTargets = targets.map((target) => ({
        ...target,
        settings: {
          ...target.settings,
          [key]:
            writes.find((write) => write.environmentId === target.environment.environmentId)?.patch[
              key
            ] ?? target.settings[key],
        },
      }));
      expect(uniformMobileSetting(updatedTargets, key)).toBe(true);
      expect(uniformMobileSetting(targets.slice(0, 1), key)).toBe(true);
      expect(uniformMobileSetting(targets.slice(1), key)).toBe(false);
      expect(uniformMobileSetting([], key)).toBeNull();
    },
  );
});

function environment(
  environmentId: EnvironmentId,
  settings: ServerSettings,
  capabilities: Partial<ExecutionEnvironmentCapabilities> = {},
): SettingsTarget {
  return {
    environmentId,
    serverConfig: {
      settings,
      environment: { capabilities: { projectSettingsOverrides: true, ...capabilities } },
    },
  } as SettingsTarget;
}

it("keeps automatic cleanup off when changing which local files protect a worktree", () => {
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    autoDeleteMergedBranches: true,
    worktreeCleanup: { mode: "off" },
    storageCleanup: {
      ...DEFAULT_SERVER_SETTINGS.storageCleanup,
      worktreeKeepWhen: "tracked-changes",
    },
  };
  const targets = resolveMobileSettingsTargets(
    [environment(firstId, settings, { storageCleanup: true, storageCleanupRun: true })],
    null,
  );
  const writes = planMobileScopedSettingsPatch(targets, false, {
    storageCleanup: { worktreeKeepWhen: "any-local-files" },
  });
  expect(writes).toHaveLength(1);
  const saved = applyServerSettingsPatch(settings, writes[0]!.patch);
  expect(saved.worktreeCleanup).toEqual({ mode: "off" });
  expect(saved.autoDeleteMergedBranches).toBe(true);
  expect(mergedWorktreeCleanupState(saved)).toEqual({ checked: false, mixed: false });
  expect(resolveWorktreeCleanup(saved, null)).toEqual({
    ...resolveWorktreeCleanup(settings, null),
    worktreeKeepWhen: "any-local-files",
  });
});

describe("mobile project settings scope", () => {
  it("checks physical and virtual defaults against the roots selected on each checkout", () => {
    const selection = { instanceId: ProviderInstanceId.make("codex"), model: "single" };
    const alias = virtualModelReference("agent");
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: alias,
      virtualModels: { agent: { binding: selection } },
    };
    const config = {
      settings,
      providers: [
        {
          instanceId: selection.instanceId,
          driver: "codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          supportsMultipleRoots: false,
          models: [{ slug: selection.model, name: "Single", isCustom: false, capabilities: null }],
        },
      ],
    } as unknown as ServerConfig;
    const workspaceConfig = (both: boolean) => ({
      version: 1,
      roots: ["app", "lib"].map((alias, index) => ({
        id: WorkspaceRootId.make(alias),
        alias,
        sourcePath: `/work/${alias}`,
        description: "",
        defaultSelected: index === 0 || both,
        accessIntent: "write" as const,
      })),
    });
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, settings), environment(secondId, settings)],
      [
        { environmentId: firstId, id: firstProject, workspaceConfig: workspaceConfig(false) },
        { environmentId: secondId, id: secondProject, workspaceConfig: workspaceConfig(true) },
      ],
    );
    const catalogs = targets.map((target) => threadDefaultCatalog(target, config));
    expect(catalogs.map((catalog) => catalog.unavailable)).toEqual([false, true]);
    expect(catalogs.map((catalog) => catalog.options().length)).toEqual([1, 0]);
    for (const pick of [selection, alias]) {
      expect(catalogs.map((catalog) => catalog.supportsRoots(pick))).toEqual([true, false]);
      expect(catalogs.map((catalog) => !!catalog.providerForPick(pick))).toEqual([true, false]);
    }
    const automatic = threadDefaultCatalog(
      { ...targets[1]!, settings: { ...settings, defaultModelSelection: null } },
      config,
    );
    expect(automatic.model.effective).toBeNull();
  });

  it("edits each checkout's own override without changing either environment default", () => {
    const firstSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      responseStreamingMode: "paragraph",
      projectSettingsOverrides: { [firstProject]: { defaultAutoPull: true } },
    };
    const secondSettings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      responseStreamingMode: "turn",
      projectSettingsOverrides: {},
    };
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, firstSettings), environment(secondId, secondSettings)],
      [
        { environmentId: firstId, id: firstProject },
        { environmentId: secondId, id: secondProject },
      ],
    );

    const writes = planMobileScopedSettingsPatch(targets, true, {
      responseStreamingMode: "turn",
    });
    expect(writes).toEqual([
      {
        environmentId: firstId,
        patch: {
          projectSettingsOverrides: {
            [firstProject]: { defaultAutoPull: true, responseStreamingMode: "turn" },
          },
        },
      },
      {
        environmentId: secondId,
        patch: { projectSettingsOverrides: { [secondProject]: { responseStreamingMode: "turn" } } },
      },
    ]);
    expect(firstSettings.responseStreamingMode).toBe("paragraph");
    expect(secondSettings.responseStreamingMode).toBe("turn");
  });

  it("resets only the selected page's override and rejects environment-wide writes", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [firstProject]: { defaultAutoPull: true, responseStreamingMode: "turn" },
      },
    };
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, settings)],
      [{ environmentId: firstId, id: firstProject }],
    );

    expect(planMobileScopedSettingsClear(targets, ["responseStreamingMode"])).toEqual([
      {
        environmentId: firstId,
        patch: { projectSettingsOverrides: { [firstProject]: { defaultAutoPull: true } } },
      },
    ]);
    expect(
      planMobileScopedSettingsPatch(targets, true, { enableProviderUpdateChecks: false }),
    ).toEqual([]);
  });
});

describe("managed settings across environments", () => {
  it("names the manager when any selected environment locks the setting", () => {
    const managed = {
      ...environment(secondId, DEFAULT_SERVER_SETTINGS),
      serverConfig: {
        ...environment(secondId, DEFAULT_SERVER_SETTINGS).serverConfig,
        managedPolicy: { organization: "Example Corp", lockedSettings: ["storageCleanup"] },
      },
    } as SettingsTarget;
    const targets = resolveMobileSettingsTargets(
      [environment(firstId, DEFAULT_SERVER_SETTINGS), managed],
      null,
    );

    expect(managedSettingReason(targets, ["storageCleanup.logsAfterDays"])).toBe(
      "Managed by Example Corp.",
    );
    expect(managedSettingReason(targets, ["defaultAutoPull", "storageCleanup"])).toBe(
      "Managed by Example Corp.",
    );
    expect(managedSettingReason(targets, ["defaultAutoPull"])).toBeUndefined();
    expect(managedSettingReason(targets.slice(0, 1), ["storageCleanup"])).toBeUndefined();
  });
});
