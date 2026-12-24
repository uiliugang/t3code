import { EnvironmentId, ProjectId, WorkspaceRootId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type {
  SidebarProjectGroupMember,
  SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import { resolveSettingsScope } from "./settingsScope";
import { projectScopeMenuGroups } from "./settingsScopeAxis";

const laptopId = EnvironmentId.make("laptop");
const serverId = EnvironmentId.make("server");
const environments = [
  { environmentId: laptopId, label: "Laptop" },
  { environmentId: serverId, label: "Server" },
];

function member(id: string, environmentId: EnvironmentId): SidebarProjectGroupMember {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: "T3 Code",
    workspaceRoot: `/repos/${id}`,
    physicalProjectKey: `${environmentId}:/repos/${id}`,
    environmentLabel:
      environments.find((environment) => environment.environmentId === environmentId)?.label ??
      null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-09-07T00:00:00.000Z",
    updatedAt: "2026-09-07T00:00:00.000Z",
  };
}

const first = member("first", laptopId);
const second = member("second", laptopId);
const third = member("third", serverId);
const other = member("other", serverId);

function group(
  projectKey: string,
  members: readonly SidebarProjectGroupMember[],
): SidebarProjectSnapshot {
  return {
    ...members[0]!,
    projectKey,
    displayName: projectKey,
    memberProjects: members,
    memberProjectRefs: members.map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
    groupedProjectCount: members.length,
    environmentPresence: "mixed",
    allRemoteMembersAreDesktopLocal: false,
    remoteEnvironmentLabels: [],
    pinned: false,
    archived: false,
  };
}

const groups = [group("t3code", [first, second, third]), group("other", [other])];

describe("settings scope resolution", () => {
  it("combines project type and environment filters without treating repository checkouts as groups", () => {
    const firstRootId = WorkspaceRootId.make("first-root");
    const secondRootId = WorkspaceRootId.make("second-root");
    const singleRootGroup: SidebarProjectSnapshot = {
      ...groups[0]!,
      workspaceConfig: {
        version: 1,
        roots: [
          {
            id: firstRootId,
            alias: "first",
            sourcePath: first.workspaceRoot,
            description: "",
            accessIntent: "write",
            defaultSelected: true,
          },
        ],
      },
    };
    const configuredGroups: readonly SidebarProjectSnapshot[] = [
      singleRootGroup,
      {
        ...groups[1]!,
        workspaceConfig: {
          version: 1,
          roots: [
            {
              id: firstRootId,
              alias: "other",
              sourcePath: other.workspaceRoot,
              description: "",
              accessIntent: "write",
              defaultSelected: true,
            },
            {
              id: secondRootId,
              alias: "other-api",
              sourcePath: "/repos/other-api",
              description: "",
              accessIntent: "write",
              defaultSelected: true,
            },
          ],
        },
      },
    ];
    expect(projectScopeMenuGroups(configuredGroups, {}, "all")).toEqual(configuredGroups);
    expect(projectScopeMenuGroups(configuredGroups, {}, "repo")).toEqual([configuredGroups[0]]);
    expect(projectScopeMenuGroups(configuredGroups, {}, "group")).toEqual([configuredGroups[1]]);
    expect(projectScopeMenuGroups(configuredGroups, { machine: laptopId }, "group")).toEqual([]);
    expect(projectScopeMenuGroups(configuredGroups, { machine: serverId }, "repo")).toEqual([
      configuredGroups[0],
    ]);
    expect(
      resolveSettingsScope({ project: "t3code" }, configuredGroups, environments),
    ).toMatchObject({
      kind: "project",
      members: [first, second, third],
    });
  });

  it("keeps all physical members in a project aggregate, including several on one environment", () => {
    expect(resolveSettingsScope({ project: "t3code" }, groups, environments)).toMatchObject({
      kind: "project",
      environmentId: null,
      members: [first, second, third],
      environmentIds: [laptopId, serverId],
    });
  });

  it("narrows a checkout target to exactly one member, deriving its environment when omitted", () => {
    expect(
      resolveSettingsScope(
        { project: "t3code", checkout: second.physicalProjectKey },
        groups,
        environments,
      ),
    ).toMatchObject({
      kind: "checkout",
      checkout: second,
      environmentId: laptopId,
      label: "t3code / Laptop · /repos/second",
      members: [second],
      environmentIds: [laptopId],
    });
  });

  it.each([
    { project: "missing" },
    { machine: "removed" },
    { project: "t3code", checkout: "deleted" },
    { project: "other", machine: laptopId },
  ])("never widens an invalid or stale target: %j", (search) => {
    expect(resolveSettingsScope(search, groups, environments)).toMatchObject({
      kind: "unavailable",
      members: [],
      environmentIds: [],
    });
  });
});
