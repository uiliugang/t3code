import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { type CommandId, ProjectId, WorkspaceRootId } from "./baseSchemas.ts";
import { ProjectMutation } from "./project.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  ClientSettingsSchema,
  ClientSettingsPatch,
  ClientServerSettingsPatch,
  ClaudeSettings,
  DEFAULT_SERVER_SETTINGS,
  globalIdleCompaction,
  idleCompactionPatch,
  PROJECT_SCOPED_SERVER_SETTING_KEYS,
  requiredScopesForProjectMutation,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  ServerSettings,
  ServerSettingsPatch,
  withIdleCompaction,
} from "./settings.ts";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const decodeClientSettingsPatch = Schema.decodeUnknownSync(ClientSettingsPatch);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);

describe("custom diff colors", () => {
  it("round trips all four colors and rejects invalid CSS values", () => {
    const diffCustomColors = {
      addition: "#16a34a",
      deletion: "#dc2626",
      modified: "#2563eb",
      conflict: "#d97706",
    };
    const input = { diffColorScheme: "custom", diffCustomColors };
    expect(decodeClientSettings(encodeClientSettings(decodeClientSettings(input)))).toMatchObject(
      input,
    );
    expect(decodeClientSettingsPatch(input)).toEqual(input);
    expect(() =>
      decodeClientSettingsPatch({
        diffCustomColors: { ...diffCustomColors, conflict: "url(https://example.com)" },
      }),
    ).toThrow();
  });
});
const decodeClientServerSettingsPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

describe("composer prediction settings", () => {
  it("enables predictions by default and preserves the saved toggle", () => {
    expect(decodeClientSettings({}).showPredictedMessages).toBe(true);
    expect(
      decodeClientSettings(
        encodeClientSettings(decodeClientSettings({ showPredictedMessages: true })),
      ).showPredictedMessages,
    ).toBe(true);
    expect(decodeClientSettingsPatch({ showPredictedMessages: false })).toEqual({
      showPredictedMessages: false,
    });
  });
});

it("preserves immediate MCM approval for old settings and validates delay seconds", () => {
  expect(decodeServerSettings({}).daxiang.approvalMonitor.mcmApprovalDelaySeconds).toBe(0);
  const patch = { daxiang: { approvalMonitor: { mcmApprovalDelaySeconds: 30 } } };
  expect(decodeClientServerSettingsPatch(patch)).toEqual(patch);
  expect(decodeServerSettings(patch).daxiang.approvalMonitor.mcmApprovalDelaySeconds).toBe(30);
  for (const delay of [-1, 0.5, 86401, Infinity, "30"]) {
    const invalid = { daxiang: { approvalMonitor: { mcmApprovalDelaySeconds: delay } } };
    expect(() => decodeClientServerSettingsPatch(invalid)).toThrow();
    expect(() => decodeServerSettings(invalid)).toThrow();
  }
});

it("loads settings and backups containing retired window capture preferences", () => {
  const current = { uiLanguage: "zh-CN" };
  const legacy = {
    ...current,
    snapShotEnabled: true,
    snapShotShortcut: { kind: "both-shift-keys" },
    snapShotSound: "camera-shutter",
  };

  expect(decodeClientSettings(legacy)).toEqual(decodeClientSettings(current));
  expect(decodeClientSettingsPatch(legacy)).toEqual(current);
});

describe("built-in preferences", () => {
  it("starts with portable preferences and preserves explicit overrides", () => {
    const preferences = {
      uiLanguage: "zh-CN",
      inAppNotificationsEnabled: true,
      showRepositoryTerminalButton: true,
      showTerminalDrawerButton: true,
      capitalizeProjectNames: false,
      effortDisplay: "bars",
      appearanceContrast: 130,
      panelAnimationDurationMs: 25,
      browserLinkTarget: "app",
      browserSearchEngine: "google",
      environmentIdentificationMode: "dev-artwork",
      glassOpacity: 50,
      fontSizeInterface: 15,
      fontFamilyCode: "JetBrains Mono",
      fontFamilyTerminal: "JetBrains Mono",
      persistComposerContextStrip: true,
      contextWindowMeterEnabled: true,
      composerRichTextEnabled: false,
      followUpBehavior: "queue",
      proactivePanelsEnabled: true,
      boringSidebarEnabled: true,
      boringSidebarMultilineRows: true,
      branchIssuesPlacement: "separate",
      timestampFormat: "24-hour",
      wordWrap: true,
      mathRenderingEnabled: true,
    };
    expect(decodeClientSettings({})).toMatchObject(preferences);
    const overrides = {
      uiLanguage: "en",
      showPredictedMessages: false,
      contextWindowMeterEnabled: false,
      appearanceContrast: 100,
      followUpBehavior: "steer",
      showTerminalDrawerButton: false,
      capitalizeProjectNames: true,
      panelAnimationDurationMs: 0,
      environmentIdentificationMode: "none",
      fontFamilyCode: "",
      fontFamilyTerminal: "",
      composerRichTextEnabled: true,
      branchIssuesPlacement: "inline",
      wordWrap: false,
    };
    expect(
      decodeClientSettings(encodeClientSettings(decodeClientSettings(overrides))),
    ).toMatchObject(overrides);
    expect(decodeServerSettings({})).toMatchObject({
      defaultAutoPull: true,
      defaultModelSelection: {
        instanceId: "codex",
        model: "gpt-6.1-sol",
        options: [
          { id: "reasoningEffort", value: "xhigh" },
          { id: "serviceTier", value: "priority" },
        ],
      },
      fallbackModelSelection: { instanceId: "codex", model: "gpt-6.1-sol" },
      textGenerationModelSelection: { instanceId: "codex", model: "gpt-6.1-terra" },
      reviewGuideModelSelection: {
        instanceId: "codex",
        model: "gpt-6.1-sol",
        options: [
          { id: "reasoningEffort", value: "xhigh" },
          { id: "serviceTier", value: "default" },
        ],
      },
      reviewGuidesEnabled: true,
      removeAgentCreditsOnMerge: true,
      sidebarAutoSettleOnMerge: false,
      snoozeLimitedThreads: true,
      defaultThreadEnvMode: "worktree",
      sidebarAutoSettleAfterDays: null,
      fastWorktreeCheckout: true,
      guestSharingEnabled: true,
      linkedEnvironmentsEnabled: true,
      promptSuggestionsEnabled: true,
      offeredSourceControlProviders: { meituan: true },
      enableAgentDeviceAccess: false,
      enableDeviceSupport: false,
      deviceOnboardingCompleted: false,
      deviceHosts: [],
      easDeviceHosts: [],
      simlockDeviceHosts: [],
      simlockDeviceHostsEnabled: false,
      projectSettingsFolded: false,
      providerInstances: {},
      sourceControlHosts: {},
      daxiang: { clientId: "", clientSecret: "" },
      worktreesDirectory: "",
    });
    const serverOverrides = {
      defaultAutoPull: false,
      defaultModelSelection: null,
      fallbackModelSelection: null,
      reviewGuideModelSelection: null,
      reviewGuidesEnabled: false,
      snoozeLimitedThreads: false,
      sidebarAutoSettleAfterDays: 7,
      fastWorktreeCheckout: false,
      guestSharingEnabled: false,
      linkedEnvironmentsEnabled: false,
      promptSuggestionsEnabled: false,
      offeredSourceControlProviders: {},
    };
    expect(
      decodeServerSettings(encodeServerSettings(decodeServerSettings(serverOverrides))),
    ).toMatchObject(serverOverrides);
  });
});

it("drops theme defaults from a client's settings patch", () => {
  expect(
    decodeClientServerSettingsPatch({
      newWorktreesStartFromOrigin: false,
      defaultTheme: "grove",
      defaultThemeSetAt: "2026-11-13T00:00:00.000Z",
      defaultAppearance: "dark",
      defaultAppearanceSetAt: "2026-11-13T00:00:00.000Z",
    }),
  ).toEqual({ newWorktreesStartFromOrigin: false });
});

describe("storage cleanup settings", () => {
  it("uses the configured cleanup defaults and preserves explicit opt-outs", () => {
    expect(decodeServerSettings({}).autoDeleteMergedBranches).toBe(true);
    expect(decodeServerSettings({}).newWorktreesMainBranchOnly).toBe(true);
    expect(decodeServerSettings({}).childWorktreesMainBranchOnly).toBe(false);
    expect(decodeServerSettings({}).worktreeSharedDependencies).toBe(true);
    expect(decodeServerSettings({}).remoteBranchDisplayDays).toBe(14);
    expect(decodeServerSettings({}).hideMergedRemoteBranches).toBe(true);
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: 7,
      worktreeOnMerge: true,
      worktreeOnDelete: true,
      worktreeUnchanged: true,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: 21,
      logsAfterDays: 21,
    });
    const overrides = {
      autoDeleteMergedBranches: false,
      worktreeSharedDependencies: false,
      remoteBranchDisplayDays: 21,
      storageCleanup: {
        worktreeSettledAfterDays: null,
        worktreeOnMerge: false,
        worktreeOnDelete: false,
        worktreeUnchanged: false,
        browserArtifactsAfterDays: null,
        logsAfterDays: null,
      },
    };
    expect(
      decodeServerSettings(encodeServerSettings(decodeServerSettings(overrides))),
    ).toMatchObject(overrides);
  });

  it("accepts partial custom patches but requires complete stored project rules", () => {
    const branchPolicy = {
      autoDeleteMergedBranches: true,
      newWorktreesMainBranchOnly: false,
      worktreeSharedDependencies: false,
      remoteBranchDisplayDays: 0,
      hideMergedRemoteBranches: false,
    };
    expect(decodeServerSettingsPatch(branchPolicy)).toEqual(branchPolicy);
    for (const remoteBranchDisplayDays of [-1, 1.5]) {
      expect(() => decodeServerSettingsPatch({ remoteBranchDisplayDays })).toThrow();
    }
    expect(
      decodeServerSettings({ projectSettingsOverrides: { project: branchPolicy } })
        .projectSettingsOverrides[ProjectId.make("project")],
    ).toEqual(branchPolicy);
    expect(
      decodeServerSettingsPatch({
        worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } },
      }),
    ).toEqual({ worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } });
    expect(() =>
      decodeServerSettings({
        projectSettingsOverrides: {
          project: { worktreeCleanup: { mode: "custom", rules: { worktreeAfterDays: 8 } } },
        },
      }),
    ).toThrow();
    expect(
      decodeServerSettings({
        projectSettingsOverrides: {
          project: {
            worktreeCleanup: {
              mode: "custom",
              rules: {
                worktreeAfterDays: null,
                worktreeOnMerge: false,
                worktreeOnDelete: false,
                worktreeUnchanged: false,
              },
            },
          },
        },
      }).projectSettingsOverrides[ProjectId.make("project")]?.worktreeCleanup,
    ).toMatchObject({
      mode: "custom",
      rules: { worktreeSettledAfterDays: null, worktreeKeepWhen: "uncommitted-changes" },
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

describe("ClientSettings terminal close confirmation", () => {
  it("keeps confirmation enabled for settings without a saved preference", () => {
    expect(decodeClientSettings({}).confirmTerminalClose).toBe(true);
  });
});

describe("ServerSettings usage price overrides", () => {
  const prices = { inputCostPerMillionTokens: 2, outputCostPerMillionTokens: 8 };

  it("rejects empty model IDs and incomplete input/output pricing", () => {
    for (const usagePriceOverrides of [
      { " ": prices },
      { "example-model": { inputCostPerMillionTokens: 2 } },
      { "example-model": { outputCostPerMillionTokens: 8 } },
    ]) {
      expect(() => decodeServerSettingsPatch({ usagePriceOverrides })).toThrow();
    }
  });

  it("ignores an invalid model filter without dropping the other settings", () => {
    const valid = { include: [{ provider: "newer-provider", model: "orbit-1" }] };
    expect(decodeServerSettings({ usageModelFilter: valid }).usageModelFilter).toEqual(valid);
    const settings = decodeServerSettings({
      usageModelFilter: { exclude: [{ model: "" }] },
      usageModelAliases: { "drift-9": "orbit-1" },
    });
    expect(settings.usageModelFilter).toBeUndefined();
    expect(settings.usageModelAliases).toEqual({ "drift-9": "orbit-1" });
  });
});

it("drops a hand-edited non-string hidden tag and keeps the rest of the settings", () => {
  const settings = decodeServerSettings({
    hiddenThreadTags: ["private", 123],
    hideTaggedThreads: true,
  });
  expect(settings.hiddenThreadTags).toEqual(["private"]);
  expect(settings.hideTaggedThreads).toBe(true);
});

describe("ServerSettings secret providers", () => {
  const onePassword = (account: string) => ({
    kind: "one_password",
    label: "Personal",
    config: { account },
  });

  it("keeps an unknown kind or a longer label from invalidating the rest of the settings", () => {
    const openbao = { kind: "openbao", label: "V".repeat(65), config: { address: "https://x" } };
    const decoded = decodeServerSettings({
      worktreesDirectory: "/work",
      secretProviders: { vault: openbao, personal: onePassword("my.1password.com") },
    });
    expect(decoded.worktreesDirectory).toBe("/work");
    expect(encodeServerSettings(decoded).secretProviders).toEqual({
      vault: openbao,
      personal: onePassword("my.1password.com"),
    });
  });

  it("accepts slug ids and null removals but no id that is not a slug", () => {
    expect(
      decodeServerSettingsPatch({
        secretProviders: { "1password": onePassword("my.1password.com"), work: null },
      }).secretProviders,
    ).toEqual({ "1password": onePassword("my.1password.com"), work: null });
    for (const id of ["", "My Vault", "a/b", "-vault"]) {
      expect(() =>
        decodeServerSettingsPatch({ secretProviders: { [id]: onePassword("my.1password.com") } }),
      ).toThrow();
    }
    expect(() =>
      decodeServerSettingsPatch({
        secretProviders: { work: { ...onePassword("my.1password.com"), label: "V".repeat(65) } },
      }),
    ).toThrow();
  });

  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("reads the mode from the legacy switch, in either form servers saved it", () => {
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: true }))).toBe(
      "beforeCacheExpires",
    );
    expect(globalIdleCompaction(decodeServerSettings({ compactIdleThreads: "off" }))).toBe("off");
    expect(globalIdleCompaction(decodeServerSettings({}))).toBe("onReturn");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });

  it("patches the field the server reads", () => {
    expect(
      idleCompactionPatch({ compactIdleThreads: false, idleCompaction: "onReturn" }, "off"),
    ).toEqual({
      idleCompaction: "off",
    });
    expect(idleCompactionPatch({ compactIdleThreads: "onReturn" }, "off")).toEqual({
      compactIdleThreads: "off",
    });
    expect(idleCompactionPatch({ compactIdleThreads: false }, "beforeCacheExpires")).toEqual({
      compactIdleThreads: true,
    });
  });
});

describe("ClientSettings notifications", () => {
  it("enables in-app notifications without enabling system notifications", () => {
    expect(decodeClientSettings({}).notificationMode).toBe("off");
    expect(decodeClientSettings({}).inAppNotificationsEnabled).toBe(true);
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("inAppNotificationsEnabled");
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("notificationMode");
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const cursor = ProviderDriverKind.make("cursor");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: {} })).toBe(
      true,
    );
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: { enabled: true } })).toBe(
      true,
    );
    expect(
      resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });

  it("keeps the retired Grok ACP driver disabled even when explicitly enabled", () => {
    expect(
      resolveProviderInstanceEnabled({
        driver: ProviderDriverKind.make("grok"),
        enabled: true,
        config: { enabled: true },
      }),
    ).toBe(false);
  });
});

describe("ServerSettings worktree defaults", () => {
  it("defaults to worktree and keeps stored values and explicit inheritance", () => {
    expect(decodeServerSettings({}).defaultThreadEnvMode).toBe("worktree");
    expect(decodeServerSettings({ defaultThreadEnvMode: "local" }).defaultThreadEnvMode).toBe(
      "local",
    );
    expect(decodeServerSettings({ defaultThreadEnvMode: null }).defaultThreadEnvMode).toBeNull();
    expect(decodeServerSettings({ defaultThreadEnvMode: "worktree" }).defaultThreadEnvMode).toBe(
      "worktree",
    );
    expect(
      decodeServerSettings({ defaultThreadEnvMode: "remote" }).defaultThreadEnvMode,
    ).toBeNull();
    expect(
      decodeServerSettingsPatch({ defaultThreadEnvMode: null }).defaultThreadEnvMode,
    ).toBeNull();
  });

  it("keeps an inherited thread env mode off the wire for older clients", () => {
    const encode = Schema.encodeSync(ServerSettings);
    expect(
      "defaultThreadEnvMode" in encode(decodeServerSettings({ defaultThreadEnvMode: null })),
    ).toBe(false);
    expect(
      encode(decodeServerSettings({ defaultThreadEnvMode: "worktree" })).defaultThreadEnvMode,
    ).toBe("worktree");
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    { legacy: " \t\n ", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

describe("ServerSettings environment icon", () => {
  it("decodes a kind from a newer server as null instead of failing the snapshot", () => {
    expect(decodeServerSettings({ environmentIcon: "toaster" }).environmentIcon).toBeNull();
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

// `deviceHosts` as it was decoded before Expo hosts existed: an SSH host needs a target.
const decodeOlderDeviceHostSettings = Schema.decodeUnknownSync(
  Schema.Struct({
    deviceHosts: Schema.Array(Schema.Struct({ id: Schema.String, target: Schema.String })),
  }),
);

it("keeps Expo hosts out of the SSH host list servers and clients before Expo hosts decode", () => {
  const settings = decodeDeviceHostSettings({
    deviceHosts: [{ id: "mini", label: "Mac mini", target: "user@mini" }],
    easDeviceHosts: [{ kind: "eas", id: "eas", label: "Expo Simulators" }],
  });
  const wire = encodeServerSettings(settings);
  expect(decodeOlderDeviceHostSettings(wire).deviceHosts).toEqual([
    { id: "mini", target: "user@mini" },
  ]);
  expect(settings.easDeviceHosts.map((host) => host.id)).toEqual(["eas"]);
});

it("validates remote device hosts and rejects ambiguous host ids", () => {
  const host = { id: "mini", label: "Mac mini", target: "user@mini", port: 2222 };
  // Hosts saved before Expo hosts existed have no `kind`; they are SSH hosts.
  expect(decodeDeviceHostSettings({ deviceHosts: [host] }).deviceHosts).toEqual([
    { kind: "ssh", ...host },
  ]);
  expect(() => decodeDeviceHostSettings({ deviceHosts: [host, host] })).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, id: "local" }] })).toThrow();
  expect(() =>
    decodeDeviceHostSettings({ deviceHosts: [{ ...host, target: "-oProxyCommand=bad" }] }),
  ).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, port: 0 }] })).toThrow();
});

describe("ServerSettings project overrides across versions", () => {
  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope for top-level scripts and nested workspace root setup scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    const decodeMutation = Schema.decodeUnknownSync(ProjectMutation);
    const script = {
      id: "setup",
      name: "Setup",
      command: "echo harmless",
      icon: "configure" as const,
      runOnWorktreeCreate: true,
    };
    const rootWithoutScript = {
      id: WorkspaceRootId.make("frontend"),
      alias: "frontend",
      sourcePath: "/work/frontend",
      description: "",
      defaultSelected: true,
      accessIntent: "write" as const,
    };
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation(
        decodeMutation({
          type: "project.create",
          commandId,
          projectId,
          title: "Group",
          workspaceRoot: "/work/frontend",
          workspaceConfig: {
            primaryRootId: "frontend",
            roots: [rootWithoutScript],
          },
        }),
      ),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
    expect(
      requiredScopesForProjectMutation(
        decodeMutation({
          type: "project.create",
          commandId,
          projectId,
          title: "Group",
          workspaceRoot: "/work/frontend",
          workspaceConfig: {
            primaryRootId: "frontend",
            roots: [{ ...rootWithoutScript, setupScript: script }],
          },
        }),
      ),
    ).toEqual(["orchestration:operate", "settings:write"]);
    expect(
      requiredScopesForProjectMutation(
        decodeMutation({
          type: "project.update",
          commandId,
          projectId,
          expectedWorkspaceVersion: 1,
          workspaceConfig: {
            primaryRootId: "frontend",
            roots: [{ ...rootWithoutScript, setupScript: script }],
          },
        }),
      ),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("voice settings", () => {
  it("does not import voice consent from ordinary device preferences", () => {
    const imported = {
      voiceTranscriptionEnvironmentId: "env-1",
      voiceTranscriptionDestination: { kind: "environment", environmentId: "env-1" },
      speechPostProcessingEnabled: true,
    };
    expect(decodeClientSettings({}).speechSilenceFiltering).toBe(true);
    expect(decodeClientSettings({}).speechStreaming).toBe(true);
    expect(decodeClientSettings({ speechStreaming: false }).speechStreaming).toBe(false);
    expect(decodeClientSettingsPatch({ speechStreaming: false })).toEqual({
      speechStreaming: false,
    });
    expect(decodeClientSettingsPatch({ speechSilenceFiltering: false })).toEqual({
      speechSilenceFiltering: false,
    });
    for (const key of Object.keys(imported)) {
      expect(decodeClientSettings(imported)).not.toHaveProperty(key);
      expect(decodeClientSettingsPatch(imported)).not.toHaveProperty(key);
    }
  });

  it("keeps the correction cue personal and project vocabulary on the environment", () => {
    expect(decodeClientSettings({}).speechCorrectionWord).toBe("");
    expect(() => decodeClientSettingsPatch({ speechCorrectionWord: "x".repeat(51) })).toThrow();
    expect(DEFAULT_SERVER_SETTINGS.speechProjectCustomWords).toEqual([]);
    expect(PROJECT_SCOPED_SERVER_SETTING_KEYS).toContain("speechProjectCustomWords");
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

describe("device UI language", () => {
  it("defaults to Chinese and round trips a saved language", () => {
    expect(decodeClientSettings({}).uiLanguage).toBe("zh-CN");
    const stored = encodeClientSettings(decodeClientSettings({ uiLanguage: "zh-CN" }));
    expect(decodeClientSettings(stored).uiLanguage).toBe("zh-CN");
    expect(decodeClientSettingsPatch({ uiLanguage: "en" })).toEqual({ uiLanguage: "en" });
    expect(decodeClientSettingsPatch({})).not.toHaveProperty("uiLanguage");
  });
  it("rejects unsupported locale values", () => {
    expect(() => decodeClientSettingsPatch({ uiLanguage: "invalid" })).toThrow();
  });
});

describe("native subagent defaults and profile routing", () => {
  it("decodes older settings and validates per-instance policy bounds", () => {
    expect(decodeServerSettings({}).nativeSubagentDefaults).toEqual({});
    expect(
      decodeServerSettings({ nativeSubagentDefaults: { codex: {} } }).nativeSubagentDefaults[
        ProviderInstanceId.make("codex")
      ],
    ).toEqual({ mode: "inherit" });
    for (const maxConcurrent of [0, 33, 1.5]) {
      expect(() =>
        decodeServerSettings({ nativeSubagentDefaults: { codex: { maxConcurrent } } }),
      ).toThrow();
    }
    expect(
      decodeServerSettingsPatch({ nativeSubagentDefaults: { codex: null } }).nativeSubagentDefaults,
    ).toEqual({ codex: null });
  });
  it("keeps old profiles valid and rejects duplicate explicit slugs case-insensitively", () => {
    const profile = {
      id: "one",
      name: "Reviewer",
      modelSelection: { instanceId: "codex", model: "example-model" },
    };
    expect(decodeServerSettings({ delegationProfiles: [profile] }).delegationProfiles[0]).toEqual(
      profile,
    );
    expect(() =>
      decodeServerSettings({
        delegationProfiles: [
          { ...profile, slug: "review" },
          { ...profile, id: "two", slug: "REVIEW" },
        ],
      }),
    ).toThrow();
    expect(
      decodeServerSettings({
        delegationProfiles: [
          { ...profile, capabilities: { mcpDelegate: false }, description: "Review code" },
        ],
      }).delegationProfiles[0]?.capabilities?.mcpDelegate,
    ).toBe(false);
  });
  it("defaults subagentDelegationMode to mcp and validates provider-scoped tiers", () => {
    expect(decodeServerSettings({}).subagentDelegationMode).toBe("mcp");
    expect(decodeServerSettings({ subagentDelegationMode: "native" }).subagentDelegationMode).toBe(
      "native",
    );
    expect(
      decodeServerSettingsPatch({ subagentDelegationMode: "mcp" }).subagentDelegationMode,
    ).toBe("mcp");
    const providerProfile = {
      id: "provider:antigravity",
      name: "Antigravity",
      providerInstanceId: "antigravity",
      capabilities: { queuedDelegate: false, mcpDelegate: true },
      tiers: [
        { id: "default", slug: "default", name: "Default" },
        {
          id: "frontend",
          slug: "frontend",
          name: "Frontend",
          description: "UI tasks",
          modelSelection: { instanceId: "antigravity", model: "gemini-flash" },
          prompt: "Focus on web UI.",
        },
      ],
    };
    expect(
      decodeServerSettings({ delegationProfiles: [providerProfile] }).delegationProfiles[0],
    ).toEqual(providerProfile);
    expect(() =>
      decodeServerSettings({
        delegationProfiles: [
          providerProfile,
          { ...providerProfile, id: "provider:antigravity:dup" },
        ],
      }),
    ).toThrow();
    expect(() =>
      decodeServerSettings({
        delegationProfiles: [
          {
            ...providerProfile,
            tiers: [
              { id: "a", slug: "simple", name: "Simple" },
              { id: "b", slug: "SIMPLE", name: "Simple 2" },
            ],
          },
        ],
      }),
    ).toThrow();
  });
});
