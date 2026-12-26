import * as Schema from "effect/Schema";
import {
  SkillId,
  type DisabledManagedSkillIds,
  type ProjectId,
  type ServerSettings,
  type ThreadToolOverrides,
} from "@t3tools/contracts";

import {
  mergeProjectDisabledManagedSkillIds,
  mergeProjectDisabledSkills,
} from "./projectSettings.ts";

const isSkillId = Schema.is(SkillId);

type EffectiveTools = Pick<ServerSettings, "disabledSkills" | "mcpServers"> & {
  readonly disabledManagedSkillIds?: DisabledManagedSkillIds;
};

export function isSkillDisabled(disabledSkills: ReadonlyArray<string>, name: string): boolean {
  const lowered = name.toLowerCase();
  return disabledSkills.some((entry) => entry.toLowerCase() === lowered);
}

/** Whether T3 itself gives agents a server named `name`, on the environment or in any project. */
export function isT3McpServer(
  settings: Pick<ServerSettings, "mcpServers" | "projectSettingsOverrides">,
  name: string,
): boolean {
  return (
    Object.hasOwn(settings.mcpServers, name) ||
    Object.values(settings.projectSettingsOverrides).some(
      (project) => project?.mcpServers?.[name]?.transport !== undefined,
    )
  );
}

/**
 * Whether T3's agent sessions skip the agent's own server `name`. A server T3 gives agents has its
 * own switch in `mcpServers`, so the list never reaches it.
 */
export function isAgentMcpServerOff(
  settings: Pick<
    ServerSettings,
    "disabledAgentMcpServers" | "mcpServers" | "projectSettingsOverrides"
  >,
  name: string,
): boolean {
  return settings.disabledAgentMcpServers.includes(name) && !isT3McpServer(settings, name);
}

/** Whether a command server starts with every session. A project's own server has its own choice. */
export function mcpServerStartsEagerly(
  settings: Pick<ServerSettings, "eagerMcpServers" | "projectSettingsOverrides">,
  projectId: ProjectId | null | undefined,
  name: string,
): boolean {
  const own =
    projectId == null
      ? undefined
      : settings.projectSettingsOverrides[projectId]?.mcpServers?.[name];
  return (own?.transport && own.eager) ?? settings.eagerMcpServers.includes(name);
}
function switchesEqual(
  left: Readonly<Record<string, boolean>> | undefined,
  right: Readonly<Record<string, boolean>> | undefined,
): boolean {
  const entries = Object.entries(left ?? {});
  const other = right ?? {};
  return (
    entries.length === Object.keys(other).length &&
    entries.every(([name, on]) => Object.hasOwn(other, name) && other[name] === on)
  );
}

/** Equal overrides whatever their key order; absent and empty read alike. */
export function threadToolOverridesEqual(
  left: ThreadToolOverrides | undefined,
  right: ThreadToolOverrides | undefined,
): boolean {
  return (
    switchesEqual(left?.mcpServers, right?.mcpServers) &&
    switchesEqual(left?.skills, right?.skills) &&
    switchesEqual(left?.managedSkillIds, right?.managedSkillIds)
  );
}

/**
 * Settings' tools with a thread's overrides applied: the thread wins. A server
 * the settings don't define is skipped; skill names match ignoring case.
 */
export function applyThreadToolOverrides<Tools extends EffectiveTools>(
  effective: Tools,
  overrides: ThreadToolOverrides | undefined,
): Tools {
  const servers = overrides?.mcpServers ?? {};
  const skills = overrides?.skills ?? {};
  const managedSkillIds = overrides?.managedSkillIds ?? {};
  const hasServerOverrides = Object.keys(servers).length > 0;
  const hasSkillOverrides = Object.keys(skills).length > 0;
  const hasManagedSkillOverrides =
    effective.disabledManagedSkillIds !== undefined && Object.keys(managedSkillIds).length > 0;
  if (!hasServerOverrides && !hasSkillOverrides && !hasManagedSkillOverrides) return effective;
  const mcpServers = hasServerOverrides
    ? (Object.fromEntries(
        Object.entries(effective.mcpServers).map(([name, server]) => [
          name,
          Object.hasOwn(servers, name) ? { ...server, enabled: servers[name]! } : server,
        ]),
      ) as Tools["mcpServers"])
    : effective.mcpServers;
  const disabledSkills = hasSkillOverrides
    ? mergeProjectDisabledSkills(
        effective.disabledSkills,
        Object.fromEntries(Object.entries(skills).map(([name, on]) => [name, !on])),
      )
    : effective.disabledSkills;
  if (!hasManagedSkillOverrides || effective.disabledManagedSkillIds === undefined) {
    return { ...effective, mcpServers, disabledSkills };
  }
  const managedOverrides: Record<SkillId, boolean> = {};
  for (const [id, on] of Object.entries(managedSkillIds)) {
    if (typeof on === "boolean" && isSkillId(id)) {
      managedOverrides[id] = !on;
    }
  }
  const disabledManagedSkillIds = mergeProjectDisabledManagedSkillIds(
    effective.disabledManagedSkillIds,
    managedOverrides,
  );
  return { ...effective, mcpServers, disabledSkills, disabledManagedSkillIds };
}
