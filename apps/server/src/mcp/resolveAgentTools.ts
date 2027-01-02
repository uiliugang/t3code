import {
  type AgentSnapshot,
  type AgentToolsList,
  type AgentToolsMcpServer,
  type AgentToolsSkill,
  canonicalJsonDigest,
  mcpServerTransportSummary,
  type ProjectId,
  type ProviderInstanceId,
  type ResolvedMcpServer,
  type ServerProvider,
  type ServerSettings,
  type ThreadToolOverrides,
  type ToolScope,
} from "@t3tools/contracts";
import {
  applyThreadToolOverrides,
  isSkillDisabled,
  isT3McpServer,
  mcpServerStartsEagerly,
} from "@t3tools/shared/agentTools";
import { compileToolScope } from "@t3tools/shared/agentToolsScope";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import type { SelfInvocation } from "@t3tools/shared/nodeRuntime";

import type {
  McpProviderManagedSkillsPlan,
  McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";
import {
  MEITUAN_SSO_MCP_SERVER_NAME,
  resolveBuiltInMeituanMcpServers,
} from "../meituan/meituanSsoMcpRegistration.ts";

function withBuiltInMeituanServers(
  settings: ServerSettings,
  selfInvocation: SelfInvocation | undefined,
): { readonly settings: ServerSettings; readonly injected: boolean } {
  const builtIn = resolveBuiltInMeituanMcpServers(settings, selfInvocation);
  if (builtIn.length === 0 || Object.hasOwn(settings.mcpServers, MEITUAN_SSO_MCP_SERVER_NAME)) {
    return { settings, injected: false };
  }
  const transport = builtIn[0]!.transport;
  return {
    injected: true,
    settings: {
      ...settings,
      mcpServers: {
        ...settings.mcpServers,
        [MEITUAN_SSO_MCP_SERVER_NAME]: { enabled: true, transport },
      },
    },
  };
}

export interface AgentToolsAgentContext {
  readonly revision: string;
  readonly instructionsDigest?: string | undefined;
  readonly skills?: ToolScope | undefined;
  readonly mcp?: ToolScope | undefined;
}

export interface AgentToolScopeEvaluation {
  readonly tools: McpProviderSessionTools;
  readonly missingRequired: {
    readonly mcp: ReadonlyArray<string>;
    readonly skills: ReadonlyArray<string>;
  };
  readonly missingOptional: {
    readonly mcp: ReadonlyArray<string>;
    readonly skills: ReadonlyArray<string>;
  };
}

export interface ResolveAgentToolsOptions {
  readonly selfInvocation?: SelfInvocation | undefined;
  readonly agentSnapshot?: AgentSnapshot | undefined;
  readonly availableSkillNames?: ReadonlyArray<string> | undefined;
}

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export function normalizeToolScopeForKey(
  scope: ToolScope | undefined,
): Record<string, unknown> | undefined {
  if (scope === undefined) return undefined;
  const sortList = (items: ReadonlyArray<string> | undefined) =>
    items === undefined
      ? undefined
      : [...new Set(items.map((item) => item.trim()))].sort(compareStrings);
  if (scope.mode === "inherit") {
    const exclude = sortList(scope.exclude);
    const required = sortList(scope.required);
    return {
      mode: "inherit",
      ...(exclude === undefined ? {} : { exclude }),
      ...(required === undefined ? {} : { required }),
    };
  }
  const include = sortList(scope.include) ?? [];
  const required = sortList(scope.required);
  return {
    mode: "allowlist",
    include,
    ...(required === undefined ? {} : { required }),
  };
}

export function agentToolsContextFromSnapshot(
  snapshot: AgentSnapshot | undefined,
): AgentToolsAgentContext | undefined {
  if (snapshot === undefined) return undefined;
  const trimmedInstructions = snapshot.instructions?.trim();
  const normalizedSkills = normalizeToolScopeForKey(snapshot.skills);
  const normalizedMcp = normalizeToolScopeForKey(snapshot.mcp);
  return {
    revision: snapshot.revision,
    ...(trimmedInstructions
      ? { instructionsDigest: canonicalJsonDigest(trimmedInstructions) }
      : {}),
    ...(normalizedSkills === undefined ? {} : { skills: snapshot.skills }),
    ...(normalizedMcp === undefined ? {} : { mcp: snapshot.mcp }),
  };
}

function normalizeAgentContextForKey(
  agent: AgentToolsAgentContext | undefined,
): Record<string, unknown> | undefined {
  if (agent === undefined) return undefined;
  const skills = normalizeToolScopeForKey(agent.skills);
  const mcp = normalizeToolScopeForKey(agent.mcp);
  return {
    revision: agent.revision,
    ...(agent.instructionsDigest === undefined
      ? {}
      : { instructionsDigest: agent.instructionsDigest }),
    ...(skills === undefined ? {} : { skills }),
    ...(mcp === undefined ? {} : { mcp }),
  };
}

export function collectAvailableSkillNames(
  providers: ReadonlyArray<ServerProvider>,
  cwd?: string | undefined,
  extraSkillNames?: ReadonlyArray<string> | undefined,
): ReadonlyArray<string> {
  const seen = new Set<string>();
  const names: Array<string> = [];
  const add = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    names.push(trimmed);
  };
  for (const provider of providers) {
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === cwd);
    for (const skill of workspace?.skills ?? provider.skills) {
      if (!skill.enabled) continue;
      add(skill.name);
    }
  }
  for (const extra of extraSkillNames ?? []) {
    add(extra);
  }
  return names.sort(compareStrings);
}

/**
 * Evaluates a thread's effective tools under settings, project, thread overrides, and optional
 * agent scope (`effective = threadResolved ∩ projectPermitted ∩ agentPermitted`).
 * Returns both session tools and any missing required/optional entries declared by the agent.
 */
export function evaluateAgentToolScope(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
  options?: ResolveAgentToolsOptions,
): AgentToolScopeEvaluation {
  const withBuiltIn = withBuiltInMeituanServers(settings, options?.selfInvocation);
  const project = resolveProjectSettings(withBuiltIn.settings, projectId).settings;
  const effective = applyThreadToolOverrides(project, threadOverrides);

  const definedMcpNames = Object.keys(project.mcpServers);
  const projectPermittedMcpNames = Object.entries(project.mcpServers)
    .filter(([, server]) => server.enabled)
    .map(([name]) => name);
  const threadResolvedMcpNames = Object.entries(effective.mcpServers)
    .filter(([, server]) => server.enabled)
    .map(([name]) => name);

  const hasAgentMcpScope = options?.agentSnapshot?.mcp !== undefined;
  const compiledMcp = hasAgentMcpScope
    ? compileToolScope({
        scope: options.agentSnapshot!.mcp,
        kind: "mcpServers",
        availableNames: definedMcpNames,
        projectPermittedNames: projectPermittedMcpNames,
        threadResolvedNames: threadResolvedMcpNames,
      })
    : undefined;
  const allowedMcpSet = compiledMcp === undefined ? null : new Set(compiledMcp.allowedNames);

  const servers: ResolvedMcpServer[] = Object.entries(effective.mcpServers)
    .filter(
      ([name, server]) => server.enabled && (allowedMcpSet === null || allowedMcpSet.has(name)),
    )
    .map(([name, { transport }]) => ({
      name,
      transport,
      ...(transport.type === "stdio" && mcpServerStartsEagerly(settings, projectId, name)
        ? { eager: true }
        : {}),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name));

  const skillUniverse = Array.from(
    new Set([
      ...(options?.availableSkillNames ?? []),
      ...project.disabledSkills,
      ...effective.disabledSkills,
      ...Object.keys(threadOverrides?.skills ?? {}),
      ...(options?.agentSnapshot?.skills?.mode === "inherit"
        ? (options.agentSnapshot.skills.exclude ?? [])
        : []),
    ]),
  );
  const projectPermittedSkills = skillUniverse.filter(
    (name) => !isSkillDisabled(project.disabledSkills, name),
  );
  const threadResolvedSkills = skillUniverse.filter(
    (name) => !isSkillDisabled(effective.disabledSkills, name),
  );
  const hasAgentSkillsScope = options?.agentSnapshot?.skills !== undefined;
  const compiledSkills = hasAgentSkillsScope
    ? compileToolScope({
        scope: options.agentSnapshot!.skills,
        kind: "skills",
        availableNames: skillUniverse,
        projectPermittedNames: projectPermittedSkills,
        threadResolvedNames: threadResolvedSkills,
      })
    : undefined;
  const finalDisabledSkills = [
    ...effective.disabledSkills,
    ...(compiledSkills === undefined ? [] : compiledSkills.disabledNames),
  ];

  // A server T3 itself gives the agent has its own switch; the list only reaches the agent's own.
  const agentServersOff = settings.disabledAgentMcpServers.filter(
    (name) =>
      !isT3McpServer(settings, name) &&
      !(withBuiltIn.injected && name === MEITUAN_SSO_MCP_SERVER_NAME),
  );
  const agentContext = agentToolsContextFromSnapshot(options?.agentSnapshot);
  return {
    tools: agentTools(servers, finalDisabledSkills, agentServersOff, undefined, agentContext),
    missingRequired: {
      mcp: compiledMcp?.missingRequired ?? [],
      skills: compiledSkills?.missingRequired ?? [],
    },
    missingOptional: {
      mcp: compiledMcp?.missingOptional ?? [],
      skills: compiledSkills?.missingOptional ?? [],
    },
  };
}

/**
 * A thread's tools from secret-materialized settings: project overrides, then
 * the thread's own, then optional agent scope, disabled servers dropped. The fingerprint
 * covers the full config (a rotated secret counts) and is only compared, never sent.
 */
export function resolveAgentTools(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
  options?: ResolveAgentToolsOptions,
): McpProviderSessionTools {
  return evaluateAgentToolScope(settings, projectId, threadOverrides, options).tools;
}

const MANAGED_VERSION_SKILL_MD_PATTERN = /\/skills\/versions\/([^/]+)\/[^/]+\/SKILL\.md$/i;

function isEnabledManagedSkillVersionPath(
  filePath: string,
  enabledManagedSkillIds: ReadonlySet<string>,
): boolean {
  if (enabledManagedSkillIds.size === 0) return false;
  const normalized = filePath.replaceAll("\\", "/");
  const match = MANAGED_VERSION_SKILL_MD_PATTERN.exec(normalized);
  return match !== null && enabledManagedSkillIds.has(match[1]!);
}

/**
 * Warm-session fingerprint: excludes version paths of already-enabled managed skills so digest
 * upgrades keep warm sessions alive, while retaining conflict exact paths with real digests.
 */
export function managedSkillsWarmFingerprint(
  plan: McpProviderManagedSkillsPlan | undefined,
  agent?: AgentToolsAgentContext | undefined,
): string | undefined {
  const normalizedAgent = normalizeAgentContextForKey(agent);
  if (plan === undefined && normalizedAgent === undefined) return undefined;
  const enabledManagedSkillIds = new Set(
    (plan?.enabledManaged ?? []).map((skill) => skill.skillId),
  );
  const claudeExportDedupeNames = [...new Set(plan?.claudeExportDedupeNames ?? [])].toSorted();
  const codexDisabledNames = [...new Set(plan?.codexDisabledNames ?? [])].toSorted();
  const codexDisabledPaths = [
    ...new Set(
      (plan?.codexDisabledPaths ?? [])
        .filter((filePath) => !isEnabledManagedSkillVersionPath(filePath, enabledManagedSkillIds))
        .map((filePath) => filePath.replaceAll("\\", "/")),
    ),
  ].toSorted();
  if (
    (plan?.setFingerprint ?? "").length === 0 &&
    claudeExportDedupeNames.length === 0 &&
    codexDisabledNames.length === 0 &&
    codexDisabledPaths.length === 0 &&
    normalizedAgent === undefined
  ) {
    return undefined;
  }
  return JSON.stringify({
    setFingerprint: plan?.setFingerprint ?? "",
    ...(claudeExportDedupeNames.length === 0 ? {} : { claudeExportDedupeNames }),
    ...(codexDisabledNames.length === 0 ? {} : { codexDisabledNames }),
    ...(codexDisabledPaths.length === 0 ? {} : { codexDisabledPaths }),
    ...(normalizedAgent === undefined ? {} : { agent: normalizedAgent }),
  });
}

export function agentTools(
  servers: ReadonlyArray<ResolvedMcpServer>,
  skills: ReadonlyArray<string>,
  agentServersOff: ReadonlyArray<string> = [],
  managedSkills?: McpProviderManagedSkillsPlan,
  agent?: AgentToolsAgentContext,
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
  const disabledAgentMcpServers = [...new Set(agentServersOff)].toSorted();
  const normalizedAgent = normalizeAgentContextForKey(agent);
  const managedSkillsKey = managedSkillsWarmFingerprint(managedSkills);
  const fingerprint =
    servers.length === 0 &&
    disabledSkills.length === 0 &&
    disabledAgentMcpServers.length === 0 &&
    managedSkillsKey === undefined &&
    normalizedAgent === undefined
      ? ""
      : JSON.stringify({
          servers,
          disabledSkills,
          disabledAgentMcpServers,
          ...(managedSkillsKey === undefined ? {} : { managedSkills: managedSkillsKey }),
          ...(normalizedAgent === undefined ? {} : { agent: normalizedAgent }),
        });
  return {
    servers,
    disabledSkills,
    ...(disabledAgentMcpServers.length === 0 ? {} : { disabledAgentMcpServers }),
    ...(managedSkills === undefined ? {} : { managedSkills }),
    fingerprint,
  };
}

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name.localeCompare(right.name);

/**
 * What a thread's sessions get, for a client to show. Skills come from the
 * providers' own scans; one a provider's config already turns off is left out,
 * since T3 can only add "off" rules.
 */
export function listAgentTools(input: {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly overrides: ThreadToolOverrides | undefined;
  readonly agentSnapshot?: AgentSnapshot | undefined;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** The folder the thread's agents work in; its scanned skills replace the machine's, as in the composer. */
  readonly cwd?: string | undefined;
  readonly selfInvocation?: SelfInvocation | undefined;
}): AgentToolsList {
  const project = resolveProjectSettings(
    withBuiltInMeituanServers(input.settings, input.selfInvocation).settings,
    input.projectId,
  ).settings;
  const effective = applyThreadToolOverrides(project, input.overrides);
  const projectEntries =
    input.projectId === null
      ? undefined
      : input.settings.projectSettingsOverrides[input.projectId]?.mcpServers;
  const hasAgentMcpScope = input.agentSnapshot?.mcp !== undefined;
  const compiledMcp = hasAgentMcpScope
    ? compileToolScope({
        scope: input.agentSnapshot!.mcp,
        kind: "mcpServers",
        availableNames: Object.keys(project.mcpServers),
        projectPermittedNames: Object.entries(project.mcpServers)
          .filter(([, server]) => server.enabled)
          .map(([name]) => name),
        threadResolvedNames: Object.entries(effective.mcpServers)
          .filter(([, server]) => server.enabled)
          .map(([name]) => name),
      })
    : undefined;
  const allowedMcpSet = compiledMcp === undefined ? null : new Set(compiledMcp.allowedNames);
  const mcpServers = Object.entries(project.mcpServers)
    .map(([name, server]): AgentToolsMcpServer => {
      const own = projectEntries !== undefined && Object.hasOwn(projectEntries, name);
      return {
        name,
        summary: mcpServerTransportSummary(server.transport),
        definedBy: own && projectEntries[name]!.transport !== undefined ? "project" : "settings",
        settingsEnabled: server.enabled,
        enabled:
          effective.mcpServers[name]!.enabled &&
          (allowedMcpSet === null || allowedMcpSet.has(name)),
      };
    })
    .toSorted(byName);
  const skills = new Map<
    string,
    { name: string; description?: string; providers: ProviderInstanceId[] }
  >();
  for (const provider of input.providers) {
    const workspace = provider.workspaceSnapshots?.find((snapshot) => snapshot.cwd === input.cwd);
    for (const skill of workspace?.skills ?? provider.skills) {
      if (!skill.enabled) continue;
      const key = skill.name.toLowerCase();
      const entry = skills.get(key) ?? {
        name: skill.name,
        ...(skill.description === undefined ? {} : { description: skill.description }),
        providers: [],
      };
      if (!entry.providers.includes(provider.instanceId)) entry.providers.push(provider.instanceId);
      skills.set(key, entry);
    }
  }
  const skillNames = [...skills.values()].map((skill) => skill.name);
  const hasAgentSkillsScope = input.agentSnapshot?.skills !== undefined;
  const compiledSkills = hasAgentSkillsScope
    ? compileToolScope({
        scope: input.agentSnapshot!.skills,
        kind: "skills",
        availableNames: skillNames,
        projectPermittedNames: skillNames.filter(
          (name) => !isSkillDisabled(project.disabledSkills, name),
        ),
        threadResolvedNames: skillNames.filter(
          (name) => !isSkillDisabled(effective.disabledSkills, name),
        ),
      })
    : undefined;
  const allowedSkillKeys =
    compiledSkills === undefined
      ? null
      : new Set(compiledSkills.allowedNames.map((name) => name.toLowerCase()));
  return {
    mcpServers,
    skills: [...skills.values()]
      .map((skill): AgentToolsSkill => ({
        ...skill,
        settingsEnabled: !isSkillDisabled(project.disabledSkills, skill.name),
        enabled:
          !isSkillDisabled(effective.disabledSkills, skill.name) &&
          (allowedSkillKeys === null || allowedSkillKeys.has(skill.name.toLowerCase())),
      }))
      .toSorted(byName),
  };
}
