import {
  type AgentToolsList,
  type AgentToolsMcpServer,
  type AgentToolsSkill,
  mcpServerTransportSummary,
  type ProjectId,
  type ProviderInstanceId,
  type ResolvedMcpServer,
  type ServerProvider,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import {
  applyThreadToolOverrides,
  isSkillDisabled,
  isT3McpServer,
  mcpServerStartsEagerly,
} from "@t3tools/shared/agentTools";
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

/**
 * A thread's tools from secret-materialized settings: project overrides, then
 * the thread's own, disabled servers dropped. The fingerprint covers the full
 * config (a rotated secret counts) and is only compared, never sent.
 */
export function resolveAgentTools(
  settings: ServerSettings,
  projectId: ProjectId | null,
  threadOverrides?: ThreadToolOverrides,
  options?: { readonly selfInvocation?: SelfInvocation | undefined },
): McpProviderSessionTools {
  const withBuiltIn = withBuiltInMeituanServers(settings, options?.selfInvocation);
  const project = resolveProjectSettings(withBuiltIn.settings, projectId).settings;
  const effective = applyThreadToolOverrides(project, threadOverrides);
  const servers: ResolvedMcpServer[] = Object.entries(effective.mcpServers)
    .filter(([, server]) => server.enabled)
    .map(([name, { transport }]) => ({
      name,
      transport,
      ...(transport.type === "stdio" && mcpServerStartsEagerly(settings, projectId, name)
        ? { eager: true }
        : {}),
    }))
    .toSorted((left, right) => left.name.localeCompare(right.name));
  // A server T3 itself gives the agent has its own switch; the list only reaches the agent's own.
  const agentServersOff = settings.disabledAgentMcpServers.filter(
    (name) =>
      !isT3McpServer(settings, name) &&
      !(withBuiltIn.injected && name === MEITUAN_SSO_MCP_SERVER_NAME),
  );
  return agentTools(servers, effective.disabledSkills, agentServersOff);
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
): string | undefined {
  if (plan === undefined) return undefined;
  const enabledManagedSkillIds = new Set(plan.enabledManaged.map((skill) => skill.skillId));
  const claudeExportDedupeNames = [...new Set(plan.claudeExportDedupeNames ?? [])].toSorted();
  const codexDisabledNames = [...new Set(plan.codexDisabledNames ?? [])].toSorted();
  const codexDisabledPaths = [
    ...new Set(
      (plan.codexDisabledPaths ?? [])
        .filter((filePath) => !isEnabledManagedSkillVersionPath(filePath, enabledManagedSkillIds))
        .map((filePath) => filePath.replaceAll("\\", "/")),
    ),
  ].toSorted();
  if (
    plan.setFingerprint.length === 0 &&
    claudeExportDedupeNames.length === 0 &&
    codexDisabledNames.length === 0 &&
    codexDisabledPaths.length === 0
  ) {
    return undefined;
  }
  return JSON.stringify({
    setFingerprint: plan.setFingerprint,
    ...(claudeExportDedupeNames.length === 0 ? {} : { claudeExportDedupeNames }),
    ...(codexDisabledNames.length === 0 ? {} : { codexDisabledNames }),
    ...(codexDisabledPaths.length === 0 ? {} : { codexDisabledPaths }),
  });
}

export function agentTools(
  servers: ReadonlyArray<ResolvedMcpServer>,
  skills: ReadonlyArray<string>,
  agentServersOff: ReadonlyArray<string> = [],
  managedSkills?: McpProviderManagedSkillsPlan,
): McpProviderSessionTools {
  const disabledSkills = [...new Set(skills)].toSorted();
  const disabledAgentMcpServers = [...new Set(agentServersOff)].toSorted();
  const managedSkillsKey = managedSkillsWarmFingerprint(managedSkills);
  const fingerprint =
    servers.length === 0 &&
    disabledSkills.length === 0 &&
    disabledAgentMcpServers.length === 0 &&
    managedSkillsKey === undefined
      ? ""
      : JSON.stringify({
          servers,
          disabledSkills,
          disabledAgentMcpServers,
          ...(managedSkillsKey === undefined ? {} : { managedSkills: managedSkillsKey }),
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
  const mcpServers = Object.entries(project.mcpServers)
    .map(([name, server]): AgentToolsMcpServer => {
      const own = projectEntries !== undefined && Object.hasOwn(projectEntries, name);
      return {
        name,
        summary: mcpServerTransportSummary(server.transport),
        definedBy: own && projectEntries[name]!.transport !== undefined ? "project" : "settings",
        settingsEnabled: server.enabled,
        enabled: effective.mcpServers[name]!.enabled,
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
  return {
    mcpServers,
    skills: [...skills.values()]
      .map((skill): AgentToolsSkill => ({
        ...skill,
        settingsEnabled: !isSkillDisabled(project.disabledSkills, skill.name),
        enabled: !isSkillDisabled(effective.disabledSkills, skill.name),
      }))
      .toSorted(byName),
  };
}
