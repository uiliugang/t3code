import {
  buildProjectRepositoryLookup,
  resolveProjectRepositoryKeys,
} from "@t3tools/client-runtime/state/repository-scope-picker";
import {
  deriveMergedTagRegistry,
  getTagsForRepositoryKeys,
} from "@t3tools/client-runtime/state/tags";
import {
  EnvironmentId,
  IsoDateTime,
  ProjectId,
  ProviderInstanceId,
  TagId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  buildSidebarProjectPickerEntries,
  buildSidebarProjectSnapshots,
  filterSidebarProjectScopeKeysByEnvironment,
  resolveDraftPickerCheckout,
  resolveSidebarProjectScope,
  selectCombinableGroupMember,
} from "./sidebarProjectGrouping";
import type { Project } from "./types";
import { pickableProjectGroups } from "@t3tools/client-runtime/state/project-grouping";

const primaryEnvironmentId = EnvironmentId.make("env-primary");
const remoteEnvironmentId = EnvironmentId.make("env-remote");
const repositoryIdentity = {
  canonicalKey: "github.com/example/shared-repo",
  locator: {
    source: "git-remote" as const,
    remoteName: "origin",
    remoteUrl: "https://github.com/example/shared-repo.git",
  },
};
const defaultGroupingSettings = {
  sidebarProjectGroupingMode: "repository" as const,
  sidebarProjectGroupingOverrides: {},
};

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: ProjectId.make("project-1"),
    environmentId: primaryEnvironmentId,
    title: "shared-repo",
    workspaceRoot: "/tmp/shared-repo",
    repositoryIdentity: null,
    defaultModelSelection: {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5-codex",
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    scripts: [],
    ...overrides,
  };
}

describe("environment grouping", () => {
  it("keeps the project when switching hosts through an empty selection", () => {
    const input = {
      projects: [
        makeProject({ repositoryIdentity }),
        makeProject({ environmentId: remoteEnvironmentId, repositoryIdentity }),
      ],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    };
    const environmentIds = [primaryEnvironmentId, remoteEnvironmentId];
    const groups = buildSidebarProjectSnapshots({
      ...input,
      excludedEnvironmentIds: new Set([remoteEnvironmentId]),
    });
    const keys = [groups[0]!.projectKey];
    const change = { groups, keys, environmentIds, settings: defaultGroupingSettings };
    expect(
      filterSidebarProjectScopeKeysByEnvironment({
        ...change,
        excludedEnvironmentIds: new Set([primaryEnvironmentId]),
      }),
    ).toEqual([]);
    const empty = new Set(environmentIds);
    const saved = filterSidebarProjectScopeKeysByEnvironment({
      ...change,
      excludedEnvironmentIds: empty,
    });
    expect(saved).toEqual(keys);
    const hidden = buildSidebarProjectSnapshots({ ...input, excludedEnvironmentIds: empty });
    const remoteOnly = new Set([primaryEnvironmentId]);
    const restored = filterSidebarProjectScopeKeysByEnvironment({
      ...change,
      groups: hidden,
      keys: saved,
      excludedEnvironmentIds: remoteOnly,
    });
    const scope = resolveSidebarProjectScope({
      groups: buildSidebarProjectSnapshots({ ...input, excludedEnvironmentIds: remoteOnly }),
      allProjects: input.projects,
      keys: restored,
    });
    expect(scope.projectScopeKeys).toEqual(keys);
    expect(scope.scopedProjectKeys).toEqual(new Set(["env-remote:project-1"]));
  });

  it("keeps saved scope order while showing pinned projects first and resolving scratch aliases", () => {
    const projects = [
      makeProject(),
      makeProject({ id: ProjectId.make("scratch"), workspaceRoot: "/scratch", isScratch: true }),
      makeProject({
        id: ProjectId.make("pin"),
        workspaceRoot: "/pin",
        pinnedAt: "2026-01-01T00:00:00Z",
      }),
      makeProject({
        id: ProjectId.make("old"),
        workspaceRoot: "/old",
        archivedAt: "2026-01-01T00:00:00Z",
      }),
    ];
    const groups = buildSidebarProjectSnapshots({
      projects,
      groupScratchProjects: true,
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });
    const scratch = groups.find((group) => group.isScratch)!;
    const keys = [
      "missing",
      "env-primary:/scratch",
      "env-primary:/old",
      "env-primary:/pin",
      scratch.projectKey,
    ];
    const scope = resolveSidebarProjectScope({ groups, allProjects: projects, keys });
    expect(scope.projectScopeKeys).toEqual(["missing", scratch.projectKey, "env-primary:/pin"]);
    expect(scope.projectGroups.map((group) => group.id)).toEqual(["pin", "scratch"]);
    expect(
      resolveSidebarProjectScope({
        groups,
        allProjects: projects,
        keys,
        canClearMissingScope: true,
      }).projectScopeKeys,
    ).toEqual([scratch.projectKey, "env-primary:/pin"]);
  });

  it("dedupes stale project rows before logical grouping", () => {
    const staleWithoutRepositoryIdentity = makeProject({
      id: ProjectId.make("project-stale"),
      repositoryIdentity: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const canonical = makeProject({
      id: ProjectId.make("project-canonical"),
      repositoryIdentity,
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    const remote = makeProject({
      id: ProjectId.make("project-remote"),
      environmentId: remoteEnvironmentId,
      repositoryIdentity,
    });

    const snapshots = buildSidebarProjectSnapshots({
      projects: [staleWithoutRepositoryIdentity, canonical, remote],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: (environmentId) =>
        environmentId === remoteEnvironmentId ? "remote" : "primary",
    });

    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.projectKey).toBe(repositoryIdentity.canonicalKey);
    expect(snapshots[0]?.memberProjects.map((project) => project.id)).toEqual([
      canonical.id,
      remote.id,
    ]);
    expect(snapshots[0]?.memberProjectRefs).toEqual([
      {
        environmentId: primaryEnvironmentId,
        projectId: staleWithoutRepositoryIdentity.id,
      },
      { environmentId: primaryEnvironmentId, projectId: canonical.id },
      { environmentId: remoteEnvironmentId, projectId: remote.id },
    ]);

    const [pickerEntry] = buildSidebarProjectPickerEntries({
      groups: snapshots,
      preferredProjectRef: {
        environmentId: primaryEnvironmentId,
        projectId: staleWithoutRepositoryIdentity.id,
      },
    });
    expect(pickerEntry?.isPreferred).toBe(true);
    expect(pickerEntry?.targetProject.id).toBe(canonical.id);
  });

  it("keeps the current environment when available and falls back otherwise", () => {
    const currentPrimary = makeProject({ repositoryIdentity });
    const currentRemote = makeProject({
      id: ProjectId.make("current-remote"),
      environmentId: remoteEnvironmentId,
      repositoryIdentity,
    });
    const destinationRepositoryIdentity = {
      canonicalKey: "github.com/example/destination",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/example/destination.git",
      },
    };
    const destinationPrimary = makeProject({
      id: ProjectId.make("destination-primary"),
      title: "destination",
      workspaceRoot: "/tmp/destination",
      repositoryIdentity: destinationRepositoryIdentity,
    });
    const destinationRemoteIdentity = {
      ...destinationRepositoryIdentity,
      rootPath: "/remote/destination",
    };
    const destinationRemoteSubfolder = makeProject({
      id: ProjectId.make("destination-remote-subfolder"),
      environmentId: remoteEnvironmentId,
      title: "destination-app",
      workspaceRoot: "/remote/destination/app",
      repositoryIdentity: destinationRemoteIdentity,
    });
    const destinationRemote = makeProject({
      id: ProjectId.make("destination-remote"),
      environmentId: remoteEnvironmentId,
      title: "destination",
      workspaceRoot: "/remote/destination",
      repositoryIdentity: destinationRemoteIdentity,
    });
    const fallbackPrimary = makeProject({
      id: ProjectId.make("fallback-primary"),
      title: "fallback",
      workspaceRoot: "/tmp/fallback",
    });
    const groups = buildSidebarProjectSnapshots({
      projects: [
        currentPrimary,
        currentRemote,
        destinationPrimary,
        destinationRemoteSubfolder,
        destinationRemote,
        fallbackPrimary,
      ],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });

    const entries = buildSidebarProjectPickerEntries({
      groups,
      preferredProjectRef: {
        environmentId: remoteEnvironmentId,
        projectId: currentRemote.id,
      },
    });
    const destination = entries.find(
      (entry) => entry.group.projectKey === destinationRepositoryIdentity.canonicalKey,
    );
    const fallback = entries.find((entry) => entry.group.displayName === "fallback");

    expect(destination?.targetProject).toMatchObject({
      environmentId: remoteEnvironmentId,
      id: destinationRemote.id,
    });
    expect(fallback?.targetProject).toMatchObject({
      environmentId: primaryEnvironmentId,
      id: fallbackPrimary.id,
    });
    const locked = buildSidebarProjectPickerEntries({
      groups,
      preferredProjectRef: { environmentId: remoteEnvironmentId, projectId: currentRemote.id },
      selectionEnvironmentId: primaryEnvironmentId,
    });
    expect(
      locked.find((entry) => entry.group.projectKey === destinationRepositoryIdentity.canonicalKey)
        ?.targetProject.id,
    ).toBe(destinationPrimary.id);
  });

  it("targets an open copy even when the selected environment's copy is archived", () => {
    const archived = makeProject({
      repositoryIdentity,
      archivedAt: "2026-01-02T00:00:00.000Z",
    });
    const open = makeProject({
      id: ProjectId.make("open-copy"),
      environmentId: remoteEnvironmentId,
      repositoryIdentity,
    });
    const groups = buildSidebarProjectSnapshots({
      projects: [archived, open],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });
    const [entry] = buildSidebarProjectPickerEntries({
      groups: pickableProjectGroups(groups),
      preferredProjectRef: { environmentId: archived.environmentId, projectId: archived.id },
      selectionEnvironmentId: archived.environmentId,
    });

    expect(entry?.targetProject).toMatchObject({ environmentId: open.environmentId, id: open.id });
    expect(entry?.group.memberProjectRefs).toContainEqual({
      environmentId: archived.environmentId,
      projectId: archived.id,
    });
  });

  it("puts the preferred project before pinned projects", () => {
    const project = (title: string, pinnedAt: string | null = null) =>
      makeProject({
        id: ProjectId.make(title),
        title,
        workspaceRoot: `/tmp/${title}`,
        repositoryIdentity: null,
        pinnedAt,
      });
    const current = project("current");
    const groups = buildSidebarProjectSnapshots({
      projects: [project("other"), project("pinned", "2026-01-01T00:00:00.000Z"), current],
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });
    const entries = buildSidebarProjectPickerEntries({
      groups: pickableProjectGroups(groups),
      preferredProjectRef: { environmentId: current.environmentId, projectId: current.id },
    });
    expect(entries.map((entry) => entry.group.displayName)).toEqual(["current", "pinned", "other"]);
  });

  it("resolves draft picker checkouts honoring active rows, sidebar exclusions, provider fallback, and root selection for combining", () => {
    const localRepoIdentity = { ...repositoryIdentity, rootPath: "/work/repo" };
    const remoteRepoIdentity = { ...repositoryIdentity, rootPath: "/remote/repo" };
    const localNested = makeProject({
      id: ProjectId.make("local-nested"),
      environmentId: primaryEnvironmentId,
      workspaceRoot: "/work/repo/frontend",
      repositoryIdentity: localRepoIdentity,
      trackedFolders: [{ name: "local-docs", path: "/local/docs" }],
    });
    const localRoot = makeProject({
      id: ProjectId.make("local-root"),
      environmentId: primaryEnvironmentId,
      workspaceRoot: "/work/repo",
      repositoryIdentity: localRepoIdentity,
      trackedFolders: [{ name: "local-docs", path: "/local/docs" }],
    });
    const remoteRoot = makeProject({
      id: ProjectId.make("remote-root"),
      environmentId: remoteEnvironmentId,
      workspaceRoot: "/remote/repo",
      repositoryIdentity: remoteRepoIdentity,
      trackedFolders: [{ name: "remote-docs", path: "/remote/docs" }],
    });
    const allProjects = [localNested, localRoot, remoteRoot];
    const groups = buildSidebarProjectSnapshots({
      projects: allProjects,
      settings: defaultGroupingSettings,
      primaryEnvironmentId,
      resolveEnvironmentLabel: () => null,
    });
    const [entry] = buildSidebarProjectPickerEntries({
      groups: pickableProjectGroups(groups),
      preferredProjectRef: { environmentId: primaryEnvironmentId, projectId: localRoot.id },
    });
    expect(entry).toBeDefined();

    const now = IsoDateTime.make("2026-12-25T00:00:00.000Z");
    const tagLocalDocs = TagId.make("tag-local-docs");
    const tagRemoteDocs = TagId.make("tag-remote-docs");
    const tagRegistry = deriveMergedTagRegistry([
      {
        tags: [
          {
            id: tagLocalDocs,
            name: "LocalDocs",
            normalizedName: "localdocs",
            color: "blue",
            sortOrder: 0,
            pinnedAt: null,
            createdAt: now,
            updatedAt: now,
            updatedByEnvironmentId: primaryEnvironmentId,
            deletedAt: null,
            mergedIntoTagId: null,
          },
          {
            id: tagRemoteDocs,
            name: "RemoteDocs",
            normalizedName: "remotedocs",
            color: "amber",
            sortOrder: 1,
            pinnedAt: null,
            createdAt: now,
            updatedAt: now,
            updatedByEnvironmentId: remoteEnvironmentId,
            deletedAt: null,
            mergedIntoTagId: null,
          },
        ],
        repositoryTags: [
          {
            repositoryKey: `folder:${primaryEnvironmentId}:/local/docs`,
            tagId: tagLocalDocs,
            updatedAt: now,
            updatedByEnvironmentId: primaryEnvironmentId,
            deletedAt: null,
          },
          {
            repositoryKey: `folder:${remoteEnvironmentId}:/remote/docs`,
            tagId: tagRemoteDocs,
            updatedAt: now,
            updatedByEnvironmentId: remoteEnvironmentId,
            deletedAt: null,
          },
        ],
      },
    ]);
    const lookup = buildProjectRepositoryLookup(allProjects);
    const hasReadyProvider = (project: { readonly environmentId: EnvironmentId }) =>
      project.environmentId === remoteEnvironmentId;

    // 1. Inactive row falls back to the provider-ready remote copy when not excluded.
    const fallbackCheckout = resolveDraftPickerCheckout({
      entry: entry!,
      lockToTarget: false,
      activeSidebarEnvironmentId: null,
      excludedSidebarEnvironmentIds: new Set(),
      hasReadyProvider,
    });
    expect(fallbackCheckout.id).toBe(remoteRoot.id);
    expect(
      getTagsForRepositoryKeys(
        tagRegistry,
        resolveProjectRepositoryKeys(fallbackCheckout, lookup),
      ).map((tag) => tag.name),
    ).toEqual(["RemoteDocs"]);

    // 2. Excluding the remote machine prevents fallback and keeps the local checkout + tags.
    const excludedCheckout = resolveDraftPickerCheckout({
      entry: entry!,
      lockToTarget: false,
      activeSidebarEnvironmentId: null,
      excludedSidebarEnvironmentIds: new Set([remoteEnvironmentId]),
      hasReadyProvider,
    });
    expect(excludedCheckout.id).toBe(localRoot.id);
    expect(
      getTagsForRepositoryKeys(
        tagRegistry,
        resolveProjectRepositoryKeys(excludedCheckout, lookup),
      ).map((tag) => tag.name),
    ).toEqual(["LocalDocs"]);

    // 3. Active non-ad-hoc row (lockToTarget: true) keeps the active local checkout even when
    // the remote machine has a ready provider.
    const activeRowCheckout = resolveDraftPickerCheckout({
      entry: entry!,
      lockToTarget: true,
      activeSidebarEnvironmentId: null,
      excludedSidebarEnvironmentIds: new Set(),
      hasReadyProvider,
    });
    expect(activeRowCheckout.id).toBe(localRoot.id);

    // 4. Rebuilding picker entries with selectionEnvironmentId prefers the repository root
    // (/work/repo) over the preceding nested folder (/work/repo/frontend) for unselected groups.
    const [remotePreferredEntry] = buildSidebarProjectPickerEntries({
      groups: pickableProjectGroups(groups),
      preferredProjectRef: { environmentId: remoteEnvironmentId, projectId: remoteRoot.id },
      selectionEnvironmentId: primaryEnvironmentId,
    });
    expect(remotePreferredEntry?.targetProject.id).toBe(localRoot.id);
    const rebuiltUnselectedCheckout = resolveDraftPickerCheckout({
      entry: remotePreferredEntry!,
      lockToTarget: true,
      activeSidebarEnvironmentId: null,
      excludedSidebarEnvironmentIds: new Set(),
      hasReadyProvider,
    });
    expect(rebuiltUnselectedCheckout.id).toBe(localRoot.id);
    const combinedMember = selectCombinableGroupMember({
      resolvedCheckout: rebuiltUnselectedCheckout,
      selectedEnvironmentId: primaryEnvironmentId,
      multiRepoEnvironmentIds: new Set([primaryEnvironmentId]),
    });
    expect(combinedMember?.id).toBe(localRoot.id);

    // 5. Existing local draft disables combination when another row's displayed checkout fell
    // back to a different (remote) machine so checking it cannot silently pick the local copy.
    expect(
      selectCombinableGroupMember({
        resolvedCheckout: fallbackCheckout,
        selectedEnvironmentId: primaryEnvironmentId,
        multiRepoEnvironmentIds: new Set([primaryEnvironmentId, remoteEnvironmentId]),
      }),
    ).toBeUndefined();

    // 6. Before the first selection (selectedEnvironmentId === null), selecting a nested checkout
    // whose machine has a ready provider preserves that exact checked member after rebuild, while
    // keeping root preference for unselected groups.
    const [remoteOnlyPreferred] = buildSidebarProjectPickerEntries({
      groups: pickableProjectGroups(groups),
      preferredProjectRef: { environmentId: remoteEnvironmentId, projectId: remoteRoot.id },
    });
    const nestedOnlyReadyCheckout = resolveDraftPickerCheckout({
      entry: remoteOnlyPreferred!,
      lockToTarget: false,
      activeSidebarEnvironmentId: null,
      excludedSidebarEnvironmentIds: new Set(),
      hasReadyProvider: (project) => project.id === localNested.id,
    });
    expect(nestedOnlyReadyCheckout.id).toBe(localNested.id);
    const firstCheckboxMember = selectCombinableGroupMember({
      resolvedCheckout: nestedOnlyReadyCheckout,
      selectedEnvironmentId: null,
      multiRepoEnvironmentIds: new Set([primaryEnvironmentId]),
    });
    expect(firstCheckboxMember?.id).toBe(localNested.id);
    const rebuiltCheckedCheckout = resolveDraftPickerCheckout({
      entry: remotePreferredEntry!,
      selectedMember: firstCheckboxMember,
      lockToTarget: true,
      activeSidebarEnvironmentId: null,
      excludedSidebarEnvironmentIds: new Set(),
      hasReadyProvider: (project) => project.id === localNested.id,
    });
    expect(rebuiltCheckedCheckout.id).toBe(localNested.id);
  });
});
