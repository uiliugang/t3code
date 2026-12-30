import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  WorkspaceRootId,
  type RepositoryIdentity,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "./models.ts";
import {
  isMultiRepoSession,
  resolveRequiredSessionRepositories,
  resolveTargetEnvironmentSessionMatch,
} from "./sessionMachineTargets.ts";

const envA = EnvironmentId.make("gm3pro");
const envB = EnvironmentId.make("gm5pro");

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
  options?: {
    readonly title?: string;
    readonly repoSlug?: string | null;
    readonly repoRootPath?: string;
    readonly workspaceConfig?: EnvironmentProject["workspaceConfig"];
    readonly archivedAt?: string | null;
    readonly isScratch?: true;
  },
): EnvironmentProject {
  const repoSlug = options?.repoSlug;
  return {
    id: ProjectId.make(id),
    environmentId,
    title: options?.title ?? id,
    workspaceRoot,
    repositoryIdentity:
      repoSlug === null || repoSlug === undefined
        ? null
        : makeRepo(repoSlug, options?.repoRootPath ?? workspaceRoot),
    scripts: [],
    defaultModelSelection: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...(options?.workspaceConfig ? { workspaceConfig: options.workspaceConfig } : {}),
    ...(options?.archivedAt !== undefined ? { archivedAt: options.archivedAt } : {}),
    ...(options?.isScratch !== undefined ? { isScratch: options.isScratch } : {}),
  };
}

function makeRoot(
  id: string,
  alias: string,
  sourcePath: string,
  options?: {
    readonly defaultSelected?: boolean;
    readonly accessIntent?: "write" | "read_only";
    readonly defaultBaseRef?: string;
  },
) {
  return {
    id: WorkspaceRootId.make(id),
    alias,
    sourcePath,
    description: "",
    defaultSelected: options?.defaultSelected ?? true,
    accessIntent: options?.accessIntent ?? ("write" as const),
    ...(options?.defaultBaseRef ? { defaultBaseRef: options.defaultBaseRef } : {}),
  };
}

describe("sessionMachineTargets", () => {
  it("matches single-root workspaceConfig projects with the same repo on another machine", () => {
    const aT3 = makeProject("a-t3", envA, "/Users/a/repos/t3code", {
      repoSlug: "uiliugang/t3code",
      workspaceConfig: {
        version: 3,
        primaryRootId: WorkspaceRootId.make("r1"),
        roots: [makeRoot("r1", "t3code", "/Users/a/repos/t3code")],
      },
    });
    const bT3 = makeProject("b-t3", envB, "/Users/b/Codebase/t3code", {
      repoSlug: "uiliugang/t3code",
      workspaceConfig: {
        version: 1,
        primaryRootId: WorkspaceRootId.make("r2"),
        roots: [makeRoot("r2", "t3code", "/Users/b/Codebase/t3code")],
      },
    });

    expect(isMultiRepoSession(aT3)).toBe(false);
    const required = resolveRequiredSessionRepositories({
      activeProject: aT3,
      allProjects: [aT3, bT3],
    });
    expect(required).toMatchObject({
      kind: "portable",
      repositories: [{ repositoryKey: "github.com/uiliugang/t3code" }],
    });

    const match =
      required?.kind === "portable"
        ? resolveTargetEnvironmentSessionMatch({
            required: required.repositories,
            targetEnvironmentId: envB,
            allProjects: [aT3, bT3],
          })
        : null;
    expect(match).toMatchObject({ kind: "single", project: bT3 });
  });

  it("reuses an existing multi-root group on the target machine when all repos match", () => {
    const aApi = makeProject("a-api", envA, "/a/api", { repoSlug: "org/api" });
    const aWeb = makeProject("a-web", envA, "/a/web", { repoSlug: "org/web" });
    const aGroup = makeProject("a-group", envA, "/a/.t3/workspaces/g1", {
      repoSlug: null,
      workspaceConfig: {
        version: 1,
        roots: [makeRoot("r1", "api", "/a/api"), makeRoot("r2", "web", "/a/web")],
      },
    });

    const bApi = makeProject("b-api", envB, "/b/api", { repoSlug: "org/api" });
    const bWeb = makeProject("b-web", envB, "/b/web", { repoSlug: "org/web" });
    const bGroup = makeProject("b-group", envB, "/b/.t3/workspaces/g2", {
      repoSlug: null,
      workspaceConfig: {
        version: 1,
        roots: [makeRoot("r3", "web", "/b/web"), makeRoot("r4", "api", "/b/api")],
      },
    });
    const allProjects = [aApi, aWeb, aGroup, bApi, bWeb, bGroup];

    expect(isMultiRepoSession(aGroup)).toBe(true);
    const required = resolveRequiredSessionRepositories({
      activeProject: aGroup,
      allProjects,
    });
    expect(required?.kind).toBe("portable");
    if (required?.kind !== "portable") return;
    expect(required.repositories.map((repo) => repo.repositoryKey)).toEqual([
      "github.com/org/api",
      "github.com/org/web",
    ]);

    const match = resolveTargetEnvironmentSessionMatch({
      required: required.repositories,
      targetEnvironmentId: envB,
      allProjects,
    });
    expect(match).toMatchObject({ kind: "existing-group", project: bGroup });
  });

  it("composes an ad-hoc tagrepo group when target machine has every repo but no saved group yet", () => {
    const aApi = makeProject("a-api", envA, "/a/api", { repoSlug: "org/api" });
    const aWeb = makeProject("a-web", envA, "/a/web", { repoSlug: "org/web" });
    const bApi = makeProject("b-api", envB, "/b/api", { repoSlug: "org/api" });
    const bWeb = makeProject("b-web", envB, "/b/web", { repoSlug: "org/web" });
    const allProjects = [aApi, aWeb, bApi, bWeb];

    expect(isMultiRepoSession(aApi, [aApi.id, aWeb.id])).toBe(true);
    const required = resolveRequiredSessionRepositories({
      activeProject: aApi,
      allProjects,
      selectedProjectIds: [aApi.id, aWeb.id],
    });
    expect(required?.kind).toBe("portable");
    if (required?.kind !== "portable") return;

    const match = resolveTargetEnvironmentSessionMatch({
      required: required.repositories,
      targetEnvironmentId: envB,
      allProjects,
    });
    expect(match).toMatchObject({
      kind: "adhoc-group",
      primaryProject: bApi,
      selectedProjectIds: [bApi.id, bWeb.id],
    });

    // Respects capability and write-permission gates for composing a new workspace.
    expect(
      resolveTargetEnvironmentSessionMatch({
        required: required.repositories,
        targetEnvironmentId: envB,
        allProjects,
        supportsMultiRepositoryWorkspaces: false,
      }),
    ).toBeNull();
    expect(
      resolveTargetEnvironmentSessionMatch({
        required: required.repositories,
        targetEnvironmentId: envB,
        allProjects,
        canCreateWorkspace: false,
      }),
    ).toBeNull();
  });

  it("returns null when the target machine is missing any required repository or it is archived", () => {
    const aApi = makeProject("a-api", envA, "/a/api", { repoSlug: "org/api" });
    const aWeb = makeProject("a-web", envA, "/a/web", { repoSlug: "org/web" });
    const bApi = makeProject("b-api", envB, "/b/api", { repoSlug: "org/api" });
    const bWebArchived = makeProject("b-web", envB, "/b/web", {
      repoSlug: "org/web",
      archivedAt: "2026-05-01T00:00:00.000Z",
    });
    const allProjects = [aApi, aWeb, bApi, bWebArchived];

    const required = resolveRequiredSessionRepositories({
      activeProject: aApi,
      allProjects,
      selectedProjectIds: [aApi.id, aWeb.id],
    });
    expect(required?.kind).toBe("portable");
    if (required?.kind !== "portable") return;

    expect(
      resolveTargetEnvironmentSessionMatch({
        required: required.repositories,
        targetEnvironmentId: envB,
        allProjects,
      }),
    ).toBeNull();
  });

  it("marks sessions with a non-git local folder as non-portable", () => {
    const aApi = makeProject("a-api", envA, "/a/api", { repoSlug: "org/api" });
    const aLocal = makeProject("a-local", envA, "/a/notes", { repoSlug: null });

    expect(
      resolveRequiredSessionRepositories({
        activeProject: aApi,
        allProjects: [aApi, aLocal],
        selectedProjectIds: [aApi.id, aLocal.id],
      }),
    ).toEqual({ kind: "non-portable" });
  });

  it("marks ad-hoc multi-repo drafts non-portable when any selected project is archived or missing", () => {
    const aApi = makeProject("a-api", envA, "/a/api", { repoSlug: "org/api" });
    const aWebArchived = makeProject("a-web", envA, "/a/web", {
      repoSlug: "org/web",
      archivedAt: "2026-05-01T00:00:00.000Z",
    });

    expect(
      resolveRequiredSessionRepositories({
        activeProject: aApi,
        allProjects: [aApi, aWebArchived],
        selectedProjectIds: [aApi.id, aWebArchived.id],
      }),
    ).toEqual({ kind: "non-portable" });
  });

  it("prefers the same subfolder checkout when sameFolder is enabled", () => {
    const aWeb = makeProject("a-web", envA, "/a/mono/apps/web", {
      repoSlug: "org/mono",
      repoRootPath: "/a/mono",
    });
    const bRoot = makeProject("b-root", envB, "/b/mono", {
      repoSlug: "org/mono",
      repoRootPath: "/b/mono",
    });
    const bWeb = makeProject("b-web", envB, "/b/mono/apps/web", {
      repoSlug: "org/mono",
      repoRootPath: "/b/mono",
    });
    const allProjects = [aWeb, bRoot, bWeb];

    const required = resolveRequiredSessionRepositories({
      activeProject: aWeb,
      allProjects,
    });
    expect(required?.kind).toBe("portable");
    if (required?.kind !== "portable") return;

    expect(
      resolveTargetEnvironmentSessionMatch({
        required: required.repositories,
        targetEnvironmentId: envB,
        allProjects,
        sameFolder: true,
      }),
    ).toMatchObject({ kind: "single", project: bWeb });

    expect(
      resolveTargetEnvironmentSessionMatch({
        required: required.repositories,
        targetEnvironmentId: envB,
        allProjects,
        sameFolder: false,
      }),
    ).toMatchObject({ kind: "single", project: bRoot });
  });

  it("preserves read_only and defaultBaseRef when matching existing groups and gates ad-hoc composition", () => {
    const aApi = makeProject("a-api", envA, "/a/api", { repoSlug: "org/api" });
    const aDocs = makeProject("a-docs", envA, "/a/docs", { repoSlug: "org/docs" });
    const aGroup = makeProject("a-group", envA, "/a/.t3/workspaces/g1", {
      repoSlug: null,
      workspaceConfig: {
        version: 1,
        roots: [
          makeRoot("r1", "api", "/a/api", { defaultBaseRef: "release" }),
          makeRoot("r2", "docs", "/a/docs", { accessIntent: "read_only" }),
        ],
      },
    });
    const bApi = makeProject("b-api", envB, "/b/api", { repoSlug: "org/api" });
    const bDocs = makeProject("b-docs", envB, "/b/docs", { repoSlug: "org/docs" });
    const bGroupMatching = makeProject("b-group-ro", envB, "/b/.t3/workspaces/g2", {
      repoSlug: null,
      workspaceConfig: {
        version: 1,
        roots: [
          makeRoot("r3", "api", "/b/api", { defaultBaseRef: "release" }),
          makeRoot("r4", "docs", "/b/docs", { accessIntent: "read_only" }),
        ],
      },
    });
    const bGroupWritable = makeProject("b-group-rw", envB, "/b/.t3/workspaces/g3", {
      repoSlug: null,
      workspaceConfig: {
        version: 1,
        roots: [makeRoot("r5", "api", "/b/api"), makeRoot("r6", "docs", "/b/docs")],
      },
    });

    const required = resolveRequiredSessionRepositories({
      activeProject: aGroup,
      allProjects: [aApi, aDocs, aGroup],
    });
    expect(required?.kind).toBe("portable");
    if (required?.kind !== "portable") return;

    // Reuses the matching read_only + release group instead of the writable one.
    expect(
      resolveTargetEnvironmentSessionMatch({
        required: required.repositories,
        targetEnvironmentId: envB,
        allProjects: [aApi, aDocs, aGroup, bApi, bDocs, bGroupWritable, bGroupMatching],
      }),
    ).toMatchObject({ kind: "existing-group", project: bGroupMatching });

    // Without an exact existing group, default composition refuses to silently drop read_only.
    expect(
      resolveTargetEnvironmentSessionMatch({
        required: required.repositories,
        targetEnvironmentId: envB,
        allProjects: [aApi, aDocs, aGroup, bApi, bDocs, bGroupWritable],
      }),
    ).toBeNull();

    // Callers that materialize flattened roots directly can opt in and keep custom root settings.
    const composed = resolveTargetEnvironmentSessionMatch({
      required: required.repositories,
      targetEnvironmentId: envB,
      allProjects: [aApi, aDocs, aGroup, bApi, bDocs, bGroupWritable],
      allowCustomRootCompose: true,
    });
    expect(composed?.kind).toBe("adhoc-group");
    if (composed?.kind !== "adhoc-group") return;
    expect(
      composed.flattened.roots.map((root) => [
        root.sourcePath,
        root.accessIntent,
        root.defaultBaseRef,
      ]),
    ).toEqual([
      ["/b/api", "write", "release"],
      ["/b/docs", "read_only", undefined],
    ]);
  });
});
