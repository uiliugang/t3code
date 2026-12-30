import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  WorkspaceRootId,
  type RepositoryIdentity,
  type SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { makeServerConfig } from "../../test/fakeEnvironment";
import type { EnvironmentPresentation } from "../state/environments";
import { selectAddProjectTargets } from "./useAddProjectTargets";
import { selectLogicalProjectEnvironments } from "./useLogicalProjectEnvironments";

const envA = EnvironmentId.make("gm3pro");
const envB = EnvironmentId.make("gm5pro");
const envC = EnvironmentId.make("gm7pro");

function makeEnvironment(
  environmentId: EnvironmentId,
  label: string,
  multiRepositoryWorkspaces = true,
): EnvironmentPresentation {
  const base = makeServerConfig([]);
  return {
    environmentId,
    label,
    displayUrl: null,
    relayManaged: false,
    pinned: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label,
        httpBaseUrl: "http://localhost:3000",
        wsBaseUrl: "ws://localhost:3000",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig: {
      ...base,
      environment: {
        ...base.environment,
        capabilities: {
          ...base.environment.capabilities,
          multiRepositoryWorkspaces,
        },
      },
    },
  };
}

function makeRepo(slug: string, rootPath: string): RepositoryIdentity {
  const [owner = "org", name = slug] = slug.split("/");
  return {
    canonicalKey: `github.com/${owner}/${name}`,
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: `https://github.com/${owner}/${name}.git`,
    },
    displayName: `${owner}/${name}`,
    provider: SourceControlProviderKind.make("github"),
    owner,
    name,
    rootPath,
  };
}

function makeProject(
  id: string,
  environmentId: EnvironmentId,
  workspaceRoot: string,
  repoSlug: string | null,
  workspaceConfig?: EnvironmentProject["workspaceConfig"],
): EnvironmentProject {
  return {
    id: ProjectId.make(id),
    environmentId,
    title: id,
    workspaceRoot,
    repositoryIdentity: repoSlug ? makeRepo(repoSlug, workspaceRoot) : null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...(workspaceConfig ? { workspaceConfig } : {}),
  };
}

function makeRoot(id: string, alias: string, sourcePath: string) {
  return {
    id: WorkspaceRootId.make(id),
    alias,
    sourcePath,
    description: "",
    defaultSelected: true,
    accessIntent: "write" as const,
  };
}

function grouping(sidebarProjectGroupingMode: SidebarProjectGroupingMode) {
  return { sidebarProjectGroupingMode, sidebarProjectGroupingOverrides: {} };
}

describe("selectLogicalProjectEnvironments and selectAddProjectTargets", () => {
  it("groups single-root workspaceConfig projects across machines and suppresses clone even in separate mode", () => {
    const aT3 = makeProject("a-t3", envA, "/a/t3code", "uiliugang/t3code", {
      version: 3,
      primaryRootId: WorkspaceRootId.make("r1"),
      roots: [makeRoot("r1", "t3code", "/a/t3code")],
    });
    const bT3 = makeProject("b-t3", envB, "/b/t3code", "uiliugang/t3code", {
      version: 1,
      primaryRootId: WorkspaceRootId.make("r2"),
      roots: [makeRoot("r2", "t3code", "/b/t3code")],
    });
    const environments = [
      makeEnvironment(envA, "GM3Pro"),
      makeEnvironment(envB, "GM5pro"),
      makeEnvironment(envC, "GM7pro"),
    ];
    const allProjects = [aT3, bT3];
    const allEnvs = new Set([envA, envB, envC]);

    const groupedEnvs = selectLogicalProjectEnvironments({
      activeProject: aT3,
      scratchDraft: false,
      unsentChat: true,
      environments,
      allProjects,
      primaryEnvironmentId: envA,
      projectGroupingSettings: grouping("repository"),
      canCreateWorkspace: allEnvs,
    });
    expect(groupedEnvs.map((env) => [env.environmentId, env.projectId])).toEqual([
      [envA, aT3.id],
      [envB, bT3.id],
    ]);
    expect(
      selectAddProjectTargets({
        project: aT3,
        projectEnvironments: groupedEnvs,
        environments,
        allProjects,
        canClone: allEnvs,
      }).map((target) => target.environmentId),
    ).toEqual([envC]);

    const separateEnvs = selectLogicalProjectEnvironments({
      activeProject: aT3,
      scratchDraft: false,
      unsentChat: true,
      environments,
      allProjects,
      primaryEnvironmentId: envA,
      projectGroupingSettings: grouping("separate"),
      canCreateWorkspace: allEnvs,
    });
    expect(separateEnvs.map((env) => env.environmentId)).toEqual([envA]);
    expect(
      selectAddProjectTargets({
        project: aT3,
        projectEnvironments: separateEnvs,
        environments,
        allProjects,
        canClone: allEnvs,
      }).map((target) => target.environmentId),
    ).toEqual([envC]);
  });

  it("matches multi-repo sessions across machines, gates ad-hoc compose on permission, and never offers clone", () => {
    const aApi = makeProject("a-api", envA, "/a/api", "org/api");
    const aWeb = makeProject("a-web", envA, "/a/web", "org/web");
    const bApi = makeProject("b-api", envB, "/b/api", "org/api");
    const bWeb = makeProject("b-web", envB, "/b/web", "org/web");
    const cApi = makeProject("c-api", envC, "/c/api", "org/api");
    const cWeb = makeProject("c-web", envC, "/c/web", "org/web");
    const cGroup = makeProject("c-group", envC, "/c/.t3/workspaces/g1", null, {
      version: 1,
      roots: [makeRoot("r1", "api", "/c/api"), makeRoot("r2", "web", "/c/web")],
    });
    const environments = [
      makeEnvironment(envA, "GM3Pro"),
      makeEnvironment(envB, "GM5pro"),
      makeEnvironment(envC, "GM7pro"),
    ];
    const allProjects = [aApi, aWeb, bApi, bWeb, cApi, cWeb, cGroup];
    const selectedIds = [aApi.id, aWeb.id];
    const allEnvs = new Set([envA, envB, envC]);

    const withoutOperate = selectLogicalProjectEnvironments({
      activeProject: aApi,
      scratchDraft: false,
      unsentChat: true,
      selectedProjectIds: selectedIds,
      environments,
      allProjects,
      primaryEnvironmentId: envA,
      projectGroupingSettings: grouping("repository"),
      canCreateWorkspace: new Set([envA]),
    });
    expect(withoutOperate.map((env) => [env.environmentId, env.projectId])).toEqual([
      [envA, aApi.id],
      [envC, cGroup.id],
    ]);
    expect(
      selectAddProjectTargets({
        project: aApi,
        projectEnvironments: withoutOperate,
        selectedProjectIds: selectedIds,
        environments,
        allProjects,
        canClone: allEnvs,
      }),
    ).toEqual([]);

    const withOperate = selectLogicalProjectEnvironments({
      activeProject: aApi,
      scratchDraft: false,
      unsentChat: true,
      selectedProjectIds: selectedIds,
      environments,
      allProjects,
      primaryEnvironmentId: envA,
      projectGroupingSettings: grouping("repository"),
      canCreateWorkspace: allEnvs,
    });
    expect(
      withOperate.map((env) => [env.environmentId, env.projectId, env.selectedProjectIds]),
    ).toEqual([
      [envA, aApi.id, selectedIds],
      [envB, bApi.id, [bApi.id, bWeb.id]],
      [envC, cGroup.id, undefined],
    ]);
    expect(
      selectAddProjectTargets({
        project: aApi,
        projectEnvironments: withOperate,
        selectedProjectIds: selectedIds,
        environments,
        allProjects,
        canClone: allEnvs,
      }),
    ).toEqual([]);
  });
});
