import {
  AgentId,
  type AgentSnapshot,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  SkillId,
} from "@t3tools/contracts";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { describe, expect, it } from "vite-plus/test";

import {
  agentTools,
  evaluateAgentToolScope,
  listAgentTools,
  managedSkillsWarmFingerprint,
  resolveAgentTools,
} from "./resolveAgentTools.ts";
import {
  MEITUAN_SSO_MCP_SERVER_NAME,
  resolveBuiltInMeituanMcpServers,
} from "../meituan/meituanSsoMcpRegistration.ts";

const projectId = ProjectId.make("project-a");
const claude = ProviderInstanceId.make("claudeAgent");
const codex = ProviderInstanceId.make("codex");

const skill = (name: string, enabled = true) => ({ name, path: `/skills/${name}`, enabled });
const provider = (
  instanceId: ProviderInstanceId,
  skills: ReturnType<typeof skill>[],
): ServerProvider => ({ instanceId, skills }) as unknown as ServerProvider;

const settings = {
  ...DEFAULT_SERVER_SETTINGS,
  mcpServers: {
    github: {
      enabled: false,
      transport: { type: "http", url: "https://api.example.com/mcp", headers: [] },
    },
    docs: {
      enabled: true,
      transport: { type: "stdio", command: "node", args: ["docs.mjs"], env: [] },
    },
  },
  disabledSkills: ["grill-me"],
  projectSettingsOverrides: {
    [projectId]: {
      mcpServers: {
        tracker: {
          enabled: true,
          transport: { type: "stdio", command: "tracker-mcp", args: [], env: [] },
        },
      },
    },
  },
} satisfies ServerSettings;

describe("listAgentTools", () => {
  it("shows the thread's switches next to what settings give", () => {
    const overrides = { mcpServers: { github: true, docs: false }, skills: { "grill-me": true } };
    const listed = listAgentTools({
      settings,
      projectId,
      overrides,
      providers: [
        provider(claude, [skill("grill-me"), skill("Review"), skill("off-in-provider", false)]),
        provider(codex, [skill("review")]),
      ],
    });

    expect(listed.mcpServers).toEqual([
      {
        name: "docs",
        summary: "node docs.mjs",
        definedBy: "settings",
        settingsEnabled: true,
        enabled: false,
      },
      {
        name: "github",
        summary: "https://api.example.com/mcp",
        definedBy: "settings",
        settingsEnabled: false,
        enabled: true,
      },
      {
        name: "tracker",
        summary: "tracker-mcp",
        definedBy: "project",
        settingsEnabled: true,
        enabled: true,
      },
    ]);
    // Skills are one row per name across providers; one a provider turned off is not offered.
    expect(listed.skills).toEqual([
      { name: "grill-me", providers: [claude], settingsEnabled: false, enabled: true },
      { name: "Review", providers: [claude, codex], settingsEnabled: true, enabled: true },
    ]);
    // Sessions get the same answer the list shows.
    expect(
      resolveAgentTools(settings, projectId, overrides).servers.map((server) => server.name),
    ).toEqual(["github", "tracker"]);
  });
});

describe("resolveAgentTools", () => {
  it("turns off only the agents' own servers, never one T3 gives them", () => {
    const off = { ...settings, disabledAgentMcpServers: ["figma", "docs", "tracker", "figma"] };
    const tools = resolveAgentTools(off, projectId);
    expect(tools.disabledAgentMcpServers).toEqual(["figma"]);
    expect(tools.servers.map((server) => server.name)).toEqual(["docs", "tracker"]);
    // The notice and every project agree: a name T3 defines in a project is never "turned off".
    expect(resolveAgentTools(off, null).disabledAgentMcpServers).toEqual(["figma"]);
    expect(["figma", "docs", "tracker"].filter((name) => isAgentMcpServerOff(off, name))).toEqual([
      "figma",
    ]);
  });
});

describe("built-in mt-sso-mcp gate", () => {
  const selfInvocation = { command: "/usr/bin/t3", entrypoint: "/app/bin.mjs" } as const;
  const meituanOn = { ...settings, meituanIntegrationEnabled: true };

  it("exposes nothing when the Meituan integration switch is off", () => {
    expect(resolveBuiltInMeituanMcpServers(settings, selfInvocation)).toEqual([]);
    const residualOverride = { mcpServers: { "mt-sso-mcp": true } };
    const tools = resolveAgentTools(settings, projectId, residualOverride, { selfInvocation });
    expect(tools.servers.some((server) => server.name === "mt-sso-mcp")).toBe(false);
    expect(tools.servers.map((server) => server.name)).toEqual(["docs", "tracker"]);
    const listed = listAgentTools({
      settings,
      projectId,
      overrides: residualOverride,
      providers: [],
      selfInvocation,
    });
    expect(listed.mcpServers.some((server) => server.name === "mt-sso-mcp")).toBe(false);
  });

  it("injects mt-sso-mcp only when enabled and self invocation is known", () => {
    expect(resolveBuiltInMeituanMcpServers(meituanOn, undefined)).toEqual([]);
    expect(resolveBuiltInMeituanMcpServers(meituanOn, selfInvocation)).toEqual([
      {
        name: MEITUAN_SSO_MCP_SERVER_NAME,
        transport: {
          type: "stdio",
          command: "/usr/bin/t3",
          args: ["/app/bin.mjs", "mt-sso-mcp"],
          env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1", sensitive: false }],
        },
      },
    ]);
    const before = JSON.stringify(meituanOn.mcpServers);
    const tools = resolveAgentTools(
      { ...meituanOn, disabledAgentMcpServers: ["mt-sso-mcp", "figma"] },
      null,
      undefined,
      { selfInvocation },
    );
    expect(tools.servers.map((server) => server.name)).toEqual(["docs", "mt-sso-mcp"]);
    expect(tools.servers.find((server) => server.name === "mt-sso-mcp")?.transport).toEqual({
      type: "stdio",
      command: "/usr/bin/t3",
      args: ["/app/bin.mjs", "mt-sso-mcp"],
      env: [{ name: "ELECTRON_RUN_AS_NODE", value: "1", sensitive: false }],
    });
    expect(tools.disabledAgentMcpServers).toEqual(["figma"]);
    expect(JSON.stringify(meituanOn.mcpServers)).toBe(before);
  });

  it("lists the built-in server and honors thread switches and user overrides", () => {
    const listed = listAgentTools({
      settings: meituanOn,
      projectId,
      overrides: { mcpServers: { "mt-sso-mcp": false } },
      providers: [],
      selfInvocation,
    });
    expect(listed.mcpServers.find((server) => server.name === "mt-sso-mcp")).toEqual({
      name: "mt-sso-mcp",
      summary: "/usr/bin/t3 /app/bin.mjs mt-sso-mcp",
      definedBy: "settings",
      settingsEnabled: true,
      enabled: false,
    });
    const disabled = resolveAgentTools(
      meituanOn,
      projectId,
      { mcpServers: { "mt-sso-mcp": false } },
      {
        selfInvocation,
      },
    );
    expect(disabled.servers.some((server) => server.name === "mt-sso-mcp")).toBe(false);
    const turnedOff = resolveAgentTools(
      { ...meituanOn, meituanIntegrationEnabled: false },
      null,
      undefined,
      {
        selfInvocation,
      },
    );
    expect(turnedOff.servers.some((server) => server.name === "mt-sso-mcp")).toBe(false);

    const userDefined = {
      ...meituanOn,
      mcpServers: {
        ...meituanOn.mcpServers,
        "mt-sso-mcp": {
          enabled: true,
          transport: { type: "stdio" as const, command: "custom-mcp", args: [], env: [] },
        },
      },
    };
    const custom = resolveAgentTools(userDefined, null, undefined, { selfInvocation });
    expect(custom.servers.find((server) => server.name === "mt-sso-mcp")?.transport).toEqual({
      type: "stdio",
      command: "custom-mcp",
      args: [],
      env: [],
    });
  });

  it("lets a project-level switch disable the built-in mt-sso-mcp", () => {
    const projectOff = {
      ...meituanOn,
      projectSettingsOverrides: {
        ...meituanOn.projectSettingsOverrides,
        [projectId]: {
          ...meituanOn.projectSettingsOverrides[projectId],
          mcpServers: {
            ...meituanOn.projectSettingsOverrides[projectId]?.mcpServers,
            "mt-sso-mcp": { enabled: false },
          },
        },
      },
    };
    const tools = resolveAgentTools(projectOff, projectId, undefined, { selfInvocation });
    expect(tools.servers.some((server) => server.name === "mt-sso-mcp")).toBe(false);
    const listed = listAgentTools({
      settings: projectOff,
      projectId,
      overrides: undefined,
      providers: [],
      selfInvocation,
    });
    expect(listed.mcpServers.find((server) => server.name === "mt-sso-mcp")).toMatchObject({
      name: "mt-sso-mcp",
      definedBy: "settings",
      settingsEnabled: false,
      enabled: false,
    });
    // Another project still sees the built-in server.
    const otherProject = resolveAgentTools(projectOff, null, undefined, { selfInvocation });
    expect(otherProject.servers.some((server) => server.name === "mt-sso-mcp")).toBe(true);
  });
});

describe("managedSkills warm-session fingerprint", () => {
  const enabledCommon = {
    skillId: SkillId.make("common-tool"),
    origin: "managed",
    declaredName: "common-tool",
    invocationName: "common-tool",
    aliases: [],
    description: "Common helper",
    digest: "digest-v1",
    packageDir: "/state/skills/versions/common-tool/digest-v1",
    deliveryMode: "native-projection",
    eligible: true,
    enabled: true,
    disableModelInvocation: false,
    userInvocable: true,
  } as const;

  const basePlan = {
    setFingerprint: "set-fp-1",
    contentFingerprint: "content-fp-v1",
    activeTagIds: [],
    skills: [enabledCommon],
    enabledManaged: [enabledCommon],
    mcpFallbackSkills: [],
    claudePluginDir: "/state/skills/projections/claude-v1",
    claudeExportDedupeNames: ["common-tool"],
    codexExtraRoots: ["/state/skills/versions/common-tool/digest-v1"],
    codexDisabledNames: ["dcim-ops"],
    codexDisabledPaths: [
      "/Users/dev/.agents/skills/common-tool/SKILL.md",
      "/state/skills/versions/shadowed-skill/digest-v1/SKILL.md",
    ],
  } as const;

  it("keeps warm fingerprint stable for enabled-skill digest upgrades while invalidating on conflict version paths, disabled names, or exports", () => {
    const v1 = agentTools([], [], [], basePlan);
    // Pure digest upgrade on an already-enabled skill (`common-tool` v1 -> v2) puts the old v1 path
    // in `codexDisabledPaths`, which must be ignored in warmKey so warm sessions stay alive.
    const v2EnabledDigestOnly = agentTools([], [], [], {
      ...basePlan,
      contentFingerprint: "content-fp-v2",
      enabledManaged: [
        {
          ...enabledCommon,
          digest: "digest-v2",
          packageDir: "/state/skills/versions/common-tool/digest-v2",
        },
      ],
      claudePluginDir: "/state/skills/projections/claude-v2",
      codexExtraRoots: ["/state/skills/versions/common-tool/digest-v2"],
      codexDisabledPaths: [
        "/state/skills/versions/common-tool/digest-v1/SKILL.md",
        "/Users/dev/.agents/skills/common-tool/SKILL.md",
        "/state/skills/versions/shadowed-skill/digest-v1/SKILL.md",
      ],
    });
    expect(v2EnabledDigestOnly.fingerprint).toBe(v1.fingerprint);
    expect(managedSkillsWarmFingerprint(v2EnabledDigestOnly.managedSkills)).toBe(
      managedSkillsWarmFingerprint(v1.managedSkills),
    );

    // An unenabled conflict skill isolated by exact path MUST NOT fold its digest: a new mounted
    // version path invalidates warmKey so the thread refreshes skills.config instead of leaking it.
    const conflictDigestChanged = agentTools([], [], [], {
      ...basePlan,
      codexDisabledPaths: [
        "/Users/dev/.agents/skills/common-tool/SKILL.md",
        "/state/skills/versions/shadowed-skill/digest-v2/SKILL.md",
      ],
    });
    expect(conflictDigestChanged.fingerprint).not.toBe(v1.fingerprint);

    const disabledNamesChanged = agentTools([], [], [], {
      ...basePlan,
      codexDisabledNames: ["dcim-ops", "extra-blocked"],
    });
    expect(disabledNamesChanged.fingerprint).not.toBe(v1.fingerprint);

    const setChanged = agentTools([], [], [], { ...basePlan, setFingerprint: "set-fp-2" });
    expect(setChanged.fingerprint).not.toBe(v1.fingerprint);

    const dedupeChanged = agentTools([], [], [], {
      ...basePlan,
      claudeExportDedupeNames: ["common-tool", "extra-export"],
    });
    expect(dedupeChanged.fingerprint).not.toBe(v1.fingerprint);

    const externalPathChanged = agentTools([], [], [], {
      ...basePlan,
      codexDisabledPaths: [
        "/Users/dev/.codex/skills/common-tool/SKILL.md",
        "/state/skills/versions/shadowed-skill/digest-v1/SKILL.md",
      ],
    });
    expect(externalPathChanged.fingerprint).not.toBe(v1.fingerprint);

    const empty = agentTools([], [], [], {
      setFingerprint: "",
      contentFingerprint: "",
      activeTagIds: [],
      skills: [],
      enabledManaged: [],
      mcpFallbackSkills: [],
    });
    expect(empty.fingerprint).toBe("");
  });
});

describe("agent tool scopes", () => {
  const makeSnapshot = (overrides: Partial<AgentSnapshot> = {}): AgentSnapshot => ({
    ref: {
      ownerEnvironmentId: EnvironmentId.make("env-local"),
      agentId: AgentId.make("agent-1"),
    },
    revision: "rev-1",
    name: "Reviewer",
    ...overrides,
  });

  const baseSettings = {
    ...settings,
    mcpServers: {
      ...settings.mcpServers,
      slack: {
        enabled: true,
        transport: { type: "http", url: "https://slack.example.com/mcp", headers: [] },
      },
    },
  } satisfies ServerSettings;

  it("distinguishes undefined, inherit(exclude), allowlist([]), and allowlist(include, required)", () => {
    const availableSkills = ["alpha", "beta", "grill-me"];

    // undefined leaves resolved behavior intact
    const undef = evaluateAgentToolScope(baseSettings, projectId, undefined, {
      agentSnapshot: makeSnapshot(),
      availableSkillNames: availableSkills,
    });
    expect(undef.tools.servers.map((server) => server.name)).toEqual(["docs", "slack", "tracker"]);
    expect(undef.tools.disabledSkills).toEqual(["grill-me"]);
    expect(undef.missingRequired).toEqual({ mcp: [], skills: [] });

    // inherit(exclude) removes excluded items only
    const inherited = evaluateAgentToolScope(baseSettings, projectId, undefined, {
      agentSnapshot: makeSnapshot({
        mcp: { mode: "inherit", exclude: ["slack"] },
        skills: { mode: "inherit", exclude: ["beta"] },
      }),
      availableSkillNames: availableSkills,
    });
    expect(inherited.tools.servers.map((server) => server.name)).toEqual(["docs", "tracker"]);
    expect(inherited.tools.disabledSkills).toEqual(["beta", "grill-me"]);

    // allowlist([]) disables all manageable MCP servers and known skills
    const emptyAllowlist = evaluateAgentToolScope(baseSettings, projectId, undefined, {
      agentSnapshot: makeSnapshot({
        mcp: { mode: "allowlist", include: [] },
        skills: { mode: "allowlist", include: [] },
      }),
      availableSkillNames: availableSkills,
    });
    expect(emptyAllowlist.tools.servers).toEqual([]);
    expect(emptyAllowlist.tools.disabledSkills).toEqual(["alpha", "beta", "grill-me"]);

    // allowlist(include, required): project-disabled cannot be force-enabled; thread override cannot break out
    const restricted = evaluateAgentToolScope(
      baseSettings,
      projectId,
      { mcpServers: { slack: true }, skills: { beta: true } },
      {
        agentSnapshot: makeSnapshot({
          mcp: { mode: "allowlist", include: ["docs", "github"], required: ["docs", "github"] },
          skills: {
            mode: "allowlist",
            include: ["alpha", "missing-skill"],
            required: ["alpha", "missing-skill"],
          },
        }),
        availableSkillNames: availableSkills,
      },
    );
    expect(restricted.tools.servers.map((server) => server.name)).toEqual(["docs"]);
    expect(restricted.missingRequired).toEqual({
      mcp: ["github"],
      skills: ["missing-skill"],
    });
    expect(restricted.tools.disabledSkills).toContain("beta");
  });

  it("includes inherit.exclude skills in disabledSkills even when absent from scanned skills", () => {
    const evaluated = evaluateAgentToolScope(baseSettings, projectId, undefined, {
      agentSnapshot: makeSnapshot({
        skills: { mode: "inherit", exclude: ["unscanned-secret-skill", "Other-Skill"] },
      }),
      availableSkillNames: [],
    });
    expect(evaluated.tools.disabledSkills).toContain("unscanned-secret-skill");
    expect(evaluated.tools.disabledSkills).toContain("Other-Skill");
    expect(evaluated.tools.disabledSkills).toContain("grill-me");
  });

  it("changes warm fingerprint when switching between agents with different instructions or scopes", () => {
    const first = resolveAgentTools(baseSettings, projectId, undefined, {
      agentSnapshot: makeSnapshot({
        revision: "rev-a",
        instructions: "Be concise.",
        mcp: { mode: "allowlist", include: [] },
      }),
    });
    const second = resolveAgentTools(baseSettings, projectId, undefined, {
      agentSnapshot: makeSnapshot({
        revision: "rev-b",
        instructions: "Be thorough.",
        mcp: { mode: "allowlist", include: [] },
      }),
    });
    expect(first.fingerprint).not.toBe("");
    expect(second.fingerprint).not.toBe(first.fingerprint);
    expect(
      managedSkillsWarmFingerprint(undefined, {
        revision: "rev-a",
        instructionsDigest: "aaa",
      }),
    ).not.toBe(
      managedSkillsWarmFingerprint(undefined, {
        revision: "rev-b",
        instructionsDigest: "bbb",
      }),
    );
  });
});
