import {
  EnvironmentId,
  ExecutionResourceId,
  IsoDateTime,
  ProjectIconColor,
  ProjectId,
  RepositoryStoreId,
  SourceControlProviderKind,
  TagId,
  TagName,
  ThreadId,
  WorkspaceRevisionId,
  WorkspaceRootId,
  type TagEntity,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSidebarGroupedSections,
  computeScratchTagDropUpdate,
  SCRATCH_GROUP_KEY,
  TAG_GROUP_PREVIEW_COUNT,
  type ProjectionProject,
  type ProjectionThread,
} from "./sidebarTagProjection.ts";
import { deriveMergedTagRegistry } from "./tags.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");

function makeTag(
  overrides: Omit<Partial<TagEntity>, "id" | "name"> & { id: string; name: string },
): TagEntity {
  return {
    id: TagId.make(overrides.id),
    name: TagName.make(overrides.name),
    normalizedName: overrides.normalizedName ?? overrides.name.trim().toLowerCase(),
    color: overrides.color ?? ProjectIconColor.make("blue"),
    sortOrder: overrides.sortOrder ?? 0,
    pinnedAt: overrides.pinnedAt ?? null,
    createdAt: overrides.createdAt ?? IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    updatedAt: overrides.updatedAt ?? IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    updatedByEnvironmentId: overrides.updatedByEnvironmentId ?? envA,
    deletedAt: overrides.deletedAt ?? null,
    mergedIntoTagId: overrides.mergedIntoTagId ?? null,
  };
}

function makeRepoProject(input: {
  env?: EnvironmentId;
  id: string;
  title: string;
  root: string;
  canonicalKey: string;
  displayName?: string;
  hasCustomTitle?: boolean;
}): ProjectionProject {
  return {
    environmentId: input.env ?? envA,
    id: ProjectId.make(input.id),
    title: input.title,
    ...(input.hasCustomTitle === undefined ? {} : { hasCustomTitle: input.hasCustomTitle }),
    workspaceRoot: input.root,
    repositoryIdentity: {
      canonicalKey: input.canonicalKey,
      displayName: input.displayName ?? input.title,
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: `https://${input.canonicalKey}.git`,
      },
      provider: SourceControlProviderKind.make("github"),
    },
  };
}

function makeScratchProject(env: EnvironmentId, id: string): ProjectionProject {
  return {
    environmentId: env,
    id: ProjectId.make(id),
    title: "No project",
    workspaceRoot: `/scratch/${id}`,
    repositoryIdentity: null,
    isScratch: true,
  };
}

function makeThread(
  overrides: Omit<Partial<ProjectionThread>, "id" | "projectId"> & {
    id: string;
    projectId: string;
    env?: EnvironmentId;
  },
): ProjectionThread {
  return {
    environmentId: overrides.env ?? envA,
    id: ThreadId.make(overrides.id),
    projectId: ProjectId.make(overrides.projectId),
    updatedAt: overrides.updatedAt ?? "2026-12-24T01:00:00.000Z",
    latestUserMessageAt: overrides.latestUserMessageAt ?? null,
    latestRun: overrides.latestRun ?? null,
    runtime: overrides.runtime ?? null,
    hasPendingApprovals: overrides.hasPendingApprovals ?? false,
    hasPendingUserInput: overrides.hasPendingUserInput ?? false,
    pendingSubagentRequest: overrides.pendingSubagentRequest ?? null,
    pendingGuestMessageCount: overrides.pendingGuestMessageCount ?? 0,
    blockedOnThreadWait: overrides.blockedOnThreadWait ?? false,
    ...(overrides.connectionPhase === undefined
      ? {}
      : { connectionPhase: overrides.connectionPhase }),
    ...(overrides.remoteWorking === undefined ? {} : { remoteWorking: overrides.remoteWorking }),
    pendingBackgroundTasks: overrides.pendingBackgroundTasks ?? [],
    ...(overrides.lastVisitedAt === undefined ? {} : { lastVisitedAt: overrides.lastVisitedAt }),
    ...(overrides.workspace === undefined ? {} : { workspace: overrides.workspace }),
    ...(overrides.workspaceConfiguration === undefined
      ? {}
      : { workspaceConfiguration: overrides.workspaceConfiguration }),
    ...(overrides.scratchTags === undefined ? {} : { scratchTags: overrides.scratchTags }),
    ...(overrides.source === undefined ? {} : { source: overrides.source }),
  };
}

function makeBinding(rootId: string, alias: string, sourcePath: string) {
  const resourceId = ExecutionResourceId.make(`res-${rootId}`);
  return {
    resource: {
      id: resourceId,
      storeId: RepositoryStoreId.make(`store-${rootId}`),
      name: alias,
      checkoutRoot: sourcePath,
      identity: {
        checkoutRoot: sourcePath,
        gitDir: `${sourcePath}/.git`,
        commonDir: `${sourcePath}/.git`,
        gitDirIdentity: `git-${rootId}`,
        commonDirIdentity: `common-${rootId}`,
      },
      ownership: "borrowed" as const,
      generation: 1,
    },
    binding: {
      rootId: WorkspaceRootId.make(rootId),
      alias,
      description: "",
      accessIntent: "write" as const,
      resourceId,
      relativeSubpath: ".",
      sourcePathAtBind: sourcePath,
      executionPath: sourcePath,
      launchBaseRef: null,
      launchBaseCommit: null,
      launchBranch: null,
    },
  };
}

describe("buildSidebarGroupedSections", () => {
  const tagA = makeTag({ id: "tag-a", name: "Alpha", sortOrder: 1 });
  const tagB = makeTag({ id: "tag-b", name: "Beta", sortOrder: 2 });
  const tagPinnedEmpty = makeTag({
    id: "tag-pinned",
    name: "PinnedEmpty",
    sortOrder: 99,
    pinnedAt: IsoDateTime.make("2026-12-20T00:00:00.000Z"),
  });
  const tagHiddenEmpty = makeTag({ id: "tag-empty", name: "HiddenEmpty", sortOrder: 0 });

  const projRepo1 = makeRepoProject({
    id: "p1",
    title: "repo-1",
    root: "/repos/repo-1",
    canonicalKey: "github.com/org/repo-1",
  });
  const projRepo2 = makeRepoProject({
    id: "p2",
    title: "repo-2",
    root: "/repos/repo-2",
    canonicalKey: "github.com/org/repo-2",
  });
  const projRepo3 = makeRepoProject({
    id: "p3",
    title: "repo-3",
    root: "/repos/repo-3",
    canonicalKey: "github.com/org/repo-3",
  });
  const projUntagged = makeRepoProject({
    id: "p-untagged",
    title: "untagged-repo",
    root: "/repos/untagged",
    canonicalKey: "github.com/org/untagged",
  });
  const projScratch = makeScratchProject(envA, "p-scratch");

  const tagRegistry = deriveMergedTagRegistry([
    {
      tags: [tagA, tagB, tagPinnedEmpty, tagHiddenEmpty],
      repositoryTags: [
        {
          repositoryKey: "github.com/org/repo-1",
          tagId: tagA.id,
          updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
          updatedByEnvironmentId: envA,
          deletedAt: null,
        },
        {
          repositoryKey: "github.com/org/repo-1",
          tagId: tagB.id,
          updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
          updatedByEnvironmentId: envA,
          deletedAt: null,
        },
        {
          repositoryKey: "github.com/org/repo-2",
          tagId: tagB.id,
          updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
          updatedByEnvironmentId: envA,
          deletedAt: null,
        },
        {
          repositoryKey: "github.com/org/repo-3",
          tagId: tagB.id,
          updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
          updatedByEnvironmentId: envA,
          deletedAt: null,
        },
      ],
    },
  ]);

  it("deduplicates unread and attention counts in multi-home mode and keeps occurrence keys distinct", () => {
    const dualTagAttentionUnread = makeThread({
      id: "t-dual",
      projectId: "p1",
      hasPendingUserInput: true,
      lastVisitedAt: "2026-12-24T00:00:00.000Z",
      latestRun: {
        runId: "r1" as never,
        status: "completed",
        requestedAt: "2026-12-24T01:00:00.000Z",
        startedAt: "2026-12-24T01:00:00.000Z",
        completedAt: "2026-12-24T02:00:00.000Z",
        assistantMessageId: null,
      },
      // Repository-bound threads MUST ignore scratchTags.
      scratchTags: {
        tagIds: [tagHiddenEmpty.id],
        source: "manual",
        updatedAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
      },
    });
    const scratchThread = makeThread({
      id: "t-scratch",
      projectId: "p-scratch",
      scratchTags: {
        tagIds: [],
        source: "manual",
        updatedAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
      },
    });
    const untaggedThread = makeThread({
      id: "t-untagged",
      projectId: "p-untagged",
    });

    const projection = buildSidebarGroupedSections({
      threads: [dualTagAttentionUnread, scratchThread, untaggedThread],
      projects: [projRepo1, projUntagged, projScratch],
      tagRegistry,
      groupBy: "tag",
      membershipMode: "multi",
    });

    // Ordering: pinned empty tag -> active tags (sortOrder) -> untagged repo -> scratch.
    expect(projection.sections.map((s) => s.key)).toEqual([
      `tag:${tagPinnedEmpty.id}`,
      `tag:${tagA.id}`,
      `tag:${tagB.id}`,
      "untagged:github.com/org/untagged",
      SCRATCH_GROUP_KEY,
    ]);
    // Hidden empty non-pinned tag is omitted even though repo-bound thread had it in scratchTags.
    expect(projection.sections.some((s) => s.tagId === tagHiddenEmpty.id)).toBe(false);
    // Pinned empty tag stays visible with 0 entries.
    expect(projection.sections[0]?.totalCount).toBe(0);
    expect(projection.sections[0]?.pinned).toBe(true);

    // Distinct occurrence keys both mapping back to the exact same threadKey.
    const occA = `tag:${tagA.id}:${envA}:t-dual`;
    const occB = `tag:${tagB.id}:${envA}:t-dual`;
    expect(projection.occurrenceToThreadKey.get(occA)).toBe(`${envA}:t-dual`);
    expect(projection.occurrenceToThreadKey.get(occB)).toBe(`${envA}:t-dual`);
    expect(projection.sections[1]?.entries[0]?.occurrenceKey).toBe(occA);
    expect(projection.sections[2]?.entries[0]?.occurrenceKey).toBe(occB);

    // Global counts strictly deduped across multi-home rows.
    expect(projection.dedupedUnreadCount).toBe(1);
    expect(projection.dedupedAttentionCount).toBe(1);
  });

  it("votes single-home multi-repo threads by hitting sub-repo count then sortOrder without primaryRootId", () => {
    const r1 = makeBinding("r1", "repo-1", "/repos/repo-1"); // tags: A, B
    const r2 = makeBinding("r2", "repo-2", "/repos/repo-2"); // tags: B
    const multiProj: ProjectionProject = {
      environmentId: envA,
      id: ProjectId.make("p-multi"),
      title: "Combo",
      workspaceRoot: "/neutral/p-multi",
      repositoryIdentity: null,
      workspaceConfig: {
        version: 1,
        roots: [
          {
            id: WorkspaceRootId.make("r1"),
            alias: "repo-1",
            sourcePath: "/repos/repo-1",
            description: "",
            defaultSelected: true,
            accessIntent: "write",
          },
          {
            id: WorkspaceRootId.make("r2"),
            alias: "repo-2",
            sourcePath: "/repos/repo-2",
            description: "",
            defaultSelected: true,
            accessIntent: "write",
          },
        ],
      },
    };
    const multiThread = makeThread({
      id: "t-multi",
      projectId: "p-multi",
      workspace: {
        id: WorkspaceRevisionId.make("rev-1"),
        projectId: ProjectId.make("p-multi"),
        sourceProjectVersion: 1,
        previousRevisionId: null,
        mode: "existing",
        resources: [r1.resource, r2.resource],
        bindings: [r1.binding, r2.binding],
        createdAt: IsoDateTime.make("2026-12-24T00:00:00.000Z"),
      },
    });

    const projection = buildSidebarGroupedSections({
      threads: [multiThread],
      projects: [projRepo1, projRepo2, multiProj],
      tagRegistry,
      groupBy: "tag",
      membershipMode: "single",
    });

    // tagB has 2 sub-repo votes (repo-1, repo-2) vs tagA's 1 vote (repo-1), even though tagA has smaller sortOrder.
    const activeTagSections = projection.sections.filter((s) => s.kind === "tag" && !s.pinned);
    expect(activeTagSections.map((s) => s.tagId)).toEqual([tagB.id]);
    expect(activeTagSections[0]?.entries[0]?.primaryTagId).toBe(tagB.id);
    expect(activeTagSections[0]?.entries[0]?.secondaryTagIds).toEqual([tagA.id]);
  });

  it("breaks single-home ties by Tag.sortOrder -> normalizedName -> id", () => {
    const tieThread = makeThread({ id: "t-tie", projectId: "p1" }); // repo-1 hits A (sortOrder 1) and B (sortOrder 2) once each
    const projection = buildSidebarGroupedSections({
      threads: [tieThread],
      projects: [projRepo1],
      tagRegistry,
      groupBy: "tag",
      membershipMode: "single",
    });
    const activeTagSections = projection.sections.filter((s) => s.kind === "tag" && !s.pinned);
    expect(activeTagSections.map((s) => s.tagId)).toEqual([tagA.id]);
    expect(activeTagSections[0]?.entries[0]?.secondaryTagIds).toEqual([tagB.id]);
  });

  it("merges cross-environment repos in groupBy repository mode and supports single-home badges", () => {
    const repo1Remote = makeRepoProject({
      env: envB,
      id: "p1-remote",
      title: "repo-1",
      root: "/home/dev/repo-1",
      canonicalKey: "github.com/org/repo-1",
    });
    const threadLocal = makeThread({ id: "t-l", projectId: "p1", env: envA });
    const threadRemote = makeThread({ id: "t-r", projectId: "p1-remote", env: envB });

    const projection = buildSidebarGroupedSections({
      threads: [threadLocal, threadRemote],
      projects: [projRepo1, repo1Remote],
      tagRegistry,
      groupBy: "repository",
      membershipMode: "multi",
    });

    expect(projection.sections).toHaveLength(1);
    expect(projection.sections[0]?.key).toBe("repo:github.com/org/repo-1");
    expect(projection.sections[0]?.totalCount).toBe(2);
    expect(projection.sections[0]?.entries.map((e) => e.occurrenceKey).sort()).toEqual([
      `repo:github.com/org/repo-1:${envA}:t-l`,
      `repo:github.com/org/repo-1:${envB}:t-r`,
    ]);
  });

  it("computes aggregate dot priority as attention > failed > working > unread", () => {
    const unread = makeThread({
      id: "t-unread",
      projectId: "p3",
      lastVisitedAt: "2026-12-24T00:00:00.000Z",
      latestRun: {
        runId: "r-u" as never,
        status: "completed",
        requestedAt: "2026-12-24T01:00:00.000Z",
        startedAt: "2026-12-24T01:00:00.000Z",
        completedAt: "2026-12-24T02:00:00.000Z",
        assistantMessageId: null,
      },
    });
    const working = makeThread({
      id: "t-working",
      projectId: "p3",
      runtime: {
        status: "running",
        activeRunId: null,
        providerInstanceId: "codex" as never,
        providerName: null,
        lastError: null,
        updatedAt: "2026-12-24T02:00:00.000Z",
      },
    });
    const failed = makeThread({
      id: "t-failed",
      projectId: "p3",
      runtime: {
        status: "failed",
        activeRunId: null,
        providerInstanceId: "codex" as never,
        providerName: null,
        lastError: "boom",
        updatedAt: "2026-12-24T02:00:00.000Z",
      },
    });
    const attention = makeThread({
      id: "t-attention",
      projectId: "p3",
      hasPendingApprovals: true,
    });

    const dotOf = (threads: ProjectionThread[]) =>
      buildSidebarGroupedSections({
        threads,
        projects: [projRepo3],
        tagRegistry,
        groupBy: "tag",
        membershipMode: "multi",
      }).sections.find((s) => s.tagId === tagB.id)?.dot;

    expect(dotOf([unread])).toBe("unread");
    expect(dotOf([unread, working])).toBe("working");
    expect(dotOf([unread, working, failed])).toBe("failed");
    expect(dotOf([unread, working, failed, attention])).toBe("attention");
  });

  it("caps preview rows at TAG_GROUP_PREVIEW_COUNT (20) while keeping selected thread visible", () => {
    const threads = Array.from({ length: 25 }, (_, i) =>
      makeThread({
        id: `t-${String(i).padStart(2, "0")}`,
        projectId: "p2",
        updatedAt: `2026-12-24T00:${String(25 - i).padStart(2, "0")}:00.000Z`,
      }),
    );

    const projection = buildSidebarGroupedSections({
      threads,
      projects: [projRepo2],
      tagRegistry,
      groupBy: "tag",
      membershipMode: "multi",
      selectedThreadKey: `${envA}:t-24`,
    });

    const section = projection.sections.find((s) => s.tagId === tagB.id)!;
    expect(TAG_GROUP_PREVIEW_COUNT).toBe(20);
    expect(section.totalCount).toBe(25);
    expect(section.visibleEntries).toHaveLength(21);
    expect(section.hiddenCount).toBe(4);
    expect(section.visibleEntries.some((entry) => entry.threadKey === `${envA}:t-24`)).toBe(true);
  });

  it("resolves mergedIntoTagId tombstones on scratch threads and respects drop replace-source semantics", () => {
    const loser = makeTag({
      id: "tag-loser",
      name: "Alpha",
      createdAt: "2026-12-05T00:00:00.000Z",
      updatedAt: "2026-12-05T00:00:00.000Z",
      updatedByEnvironmentId: envB,
    });
    const registryWithMerge = deriveMergedTagRegistry([
      { tags: [tagA, tagB], repositoryTags: [] },
      { tags: [loser], repositoryTags: [] },
    ]);
    const scratchThread = makeThread({
      id: "t-s",
      projectId: "p-scratch",
      scratchTags: {
        tagIds: [loser.id],
        source: "auto",
        updatedAt: IsoDateTime.make("2026-12-05T00:00:00.000Z"),
      },
    });

    const projection = buildSidebarGroupedSections({
      threads: [scratchThread],
      projects: [projScratch],
      tagRegistry: registryWithMerge,
      groupBy: "tag",
      membershipMode: "multi",
    });

    expect(projection.sections.map((s) => s.key)).toEqual([`tag:${tagA.id}`]);
  });

  it("supports flat groupBy none mode with deduped counts", () => {
    const t1 = makeThread({
      id: "t-1",
      projectId: "p1",
      hasPendingApprovals: true,
    });
    const projection = buildSidebarGroupedSections({
      threads: [t1],
      projects: [projRepo1],
      tagRegistry,
      groupBy: "none",
      membershipMode: "multi",
    });
    expect(projection.sections).toHaveLength(1);
    expect(projection.sections[0]?.kind).toBe("flat");
    expect(projection.dedupedAttentionCount).toBe(1);
    expect(projection.visibleOccurrences[0]?.occurrenceKey).toBe(`scratch:${envA}:t-1`);
  });

  it("replaces only the source tag in computeScratchTagDropUpdate", () => {
    const a = TagId.make("a");
    const b = TagId.make("b");
    const c = TagId.make("c");

    expect(computeScratchTagDropUpdate([a, b], a, c)).toEqual([c, b]);
    expect(computeScratchTagDropUpdate([a, b], a, null)).toEqual([b]);
    expect(computeScratchTagDropUpdate([], null, c)).toEqual([c]);
    expect(computeScratchTagDropUpdate([a, b], b, a)).toEqual([a]);
    expect(computeScratchTagDropUpdate([a], a, a)).toEqual([a]);
  });

  it("does not let a legacy multi-root project sharing a single-repo workspaceRoot clobber its repositoryIdentity", () => {
    const legacyMultiProj: ProjectionProject = {
      environmentId: envA,
      id: ProjectId.make("p-legacy-multi"),
      title: "Legacy Combo",
      workspaceRoot: "/repos/repo-1",
      repositoryIdentity: null,
      workspaceConfig: {
        version: 1,
        roots: [
          {
            id: WorkspaceRootId.make("r1"),
            alias: "repo-1",
            sourcePath: "/repos/repo-1",
            description: "",
            defaultSelected: true,
            accessIntent: "write",
          },
          {
            id: WorkspaceRootId.make("r2"),
            alias: "repo-2",
            sourcePath: "/repos/repo-2",
            description: "",
            defaultSelected: true,
            accessIntent: "write",
          },
        ],
      },
    };
    const multiThread = makeThread({ id: "t-legacy", projectId: "p-legacy-multi" });

    const projection = buildSidebarGroupedSections({
      threads: [multiThread],
      // Put legacyMultiProj AFTER projRepo1 to ensure insertion order cannot overwrite projRepo1.
      projects: [projRepo1, projRepo2, legacyMultiProj],
      tagRegistry,
      groupBy: "tag",
      membershipMode: "multi",
    });

    const sectionTagIds = projection.sections
      .filter((s) => s.kind === "tag" && !s.pinned)
      .map((s) => s.tagId);
    expect(sectionTagIds).toEqual([tagA.id, tagB.id]);
  });

  it("uses configured project names over repositoryIdentity.displayName in untagged and repository headers", () => {
    const single = makeRepoProject({
      id: "p-apksim",
      title: "apksim",
      root: "/repos/apksim",
      canonicalKey: "github.com/uiliugang/apksim",
      displayName: "uiliugang/apksim",
    });
    const singleThread = makeThread({ id: "t-apksim", projectId: "p-apksim" });

    const untaggedProjection = buildSidebarGroupedSections({
      threads: [singleThread],
      projects: [single],
      tagRegistry,
      groupBy: "tag",
      membershipMode: "multi",
    });
    expect(untaggedProjection.sections.find((s) => s.kind === "untagged_repository")?.label).toBe(
      "apksim",
    );

    const renamedLocal = makeRepoProject({
      env: envA,
      id: "p-apksim-a",
      title: "APK Sim",
      hasCustomTitle: true,
      root: "/local/apksim",
      canonicalKey: "github.com/uiliugang/apksim",
      displayName: "uiliugang/apksim",
    });
    const remoteDefault = makeRepoProject({
      env: envB,
      id: "p-apksim-b",
      title: "apksim",
      hasCustomTitle: false,
      root: "/remote/apksim",
      canonicalKey: "github.com/uiliugang/apksim",
      displayName: "uiliugang/apksim",
    });
    const remoteThreadFirst = makeThread({ id: "t-remote", projectId: "p-apksim-b", env: envB });
    const localThread = makeThread({ id: "t-local", projectId: "p-apksim-a", env: envA });

    const repoProjection = buildSidebarGroupedSections({
      threads: [remoteThreadFirst, localThread],
      projects: [remoteDefault, renamedLocal],
      tagRegistry,
      groupBy: "repository",
      membershipMode: "multi",
    });
    expect(repoProjection.sections[0]?.label).toBe("APK Sim");
  });

  it("hides empty pinned tags when hideEmptyPinnedTags is enabled", () => {
    const projection = buildSidebarGroupedSections({
      threads: [],
      projects: [projRepo1],
      tagRegistry,
      groupBy: "tag",
      membershipMode: "multi",
      hideEmptyPinnedTags: true,
    });

    expect(projection.sections).toEqual([]);
  });

  it("preserves incoming thread order inside sections without shifting group recency when preserveThreadOrder is enabled", () => {
    const olderManualFirst = makeThread({
      id: "t-old",
      projectId: projRepo1.id,
      updatedAt: "2026-04-01T00:00:00.000Z",
    });
    const newerSecond = makeThread({
      id: "t-new",
      projectId: projRepo1.id,
      updatedAt: "2026-04-03T00:00:00.000Z",
    });
    const otherRepoMid = makeThread({
      id: "t-other",
      projectId: projRepo2.id,
      updatedAt: "2026-04-02T00:00:00.000Z",
    });

    const projection = buildSidebarGroupedSections({
      threads: [olderManualFirst, otherRepoMid, newerSecond],
      projects: [projRepo1, projRepo2],
      tagRegistry,
      groupBy: "repository",
      membershipMode: "multi",
      preserveThreadOrder: true,
    });

    // Repo 1 still leads Repo 2 because its latest thread (Apr 3) is newer than Repo 2 (Apr 2),
    // even though the user manually placed the Apr 1 thread first inside Repo 1.
    expect(projection.sections.map((section) => section.label)).toEqual(["repo-1", "repo-2"]);
    expect(projection.sections[0]?.entries.map((entry) => entry.thread.id)).toEqual([
      "t-old",
      "t-new",
    ]);
  });
});
