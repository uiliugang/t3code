import {
  EnvironmentId,
  IsoDateTime,
  ProjectIconColor,
  ProjectId,
  SourceControlProviderKind,
  TagId,
  TagName,
  WorkspaceRootId,
  type TagEntity,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  derivePickerRepositories,
  isMultiRootProject,
  orderPickerEnvironments,
  resolveInitialPickerEnvironmentScope,
  resolveNewThreadTagIntent,
  type PickerProject,
} from "./repositoryScopePicker.ts";
import { deriveMergedTagRegistry } from "./tags.ts";

const envGM5 = EnvironmentId.make("gm5");
const envGM3 = EnvironmentId.make("gm3");
const envLabels = new Map([
  [envGM5, "GM5pro"],
  [envGM3, "GM3Pro"],
]);

function makeTag(id: string, name: string, sortOrder: number): TagEntity {
  return {
    id: TagId.make(id),
    name: TagName.make(name),
    normalizedName: name.toLowerCase(),
    color: ProjectIconColor.make("blue"),
    sortOrder,
    pinnedAt: null,
    createdAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
    updatedByEnvironmentId: envGM5,
    deletedAt: null,
    mergedIntoTagId: null,
  };
}

function makeProject(input: {
  env: EnvironmentId;
  id: string;
  title: string;
  root: string;
  canonicalKey?: string | null;
  workspaceConfig?: PickerProject["workspaceConfig"];
  isScratch?: true;
}): PickerProject {
  return {
    environmentId: input.env,
    id: ProjectId.make(input.id),
    title: input.title,
    workspaceRoot: input.root,
    repositoryIdentity:
      input.canonicalKey === null
        ? null
        : {
            canonicalKey: input.canonicalKey ?? `github.com/org/${input.title}`,
            displayName: input.title,
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: `https://${input.canonicalKey ?? `github.com/org/${input.title}`}.git`,
            },
            provider: SourceControlProviderKind.make("github"),
          },
    ...(input.workspaceConfig === undefined ? {} : { workspaceConfig: input.workspaceConfig }),
    ...(input.isScratch === undefined ? {} : { isScratch: input.isScratch }),
  };
}

describe("derivePickerRepositories", () => {
  const tagA = makeTag("tag-a", "TagA", 0);
  const tagB = makeTag("tag-b", "TagB", 1);

  const registry = deriveMergedTagRegistry([
    {
      tags: [tagA, tagB],
      repositoryTags: [
        {
          repositoryKey: "github.com/org/shared",
          tagId: tagA.id,
          updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
          updatedByEnvironmentId: envGM5,
          deletedAt: null,
        },
        {
          repositoryKey: "github.com/org/only-gm5",
          tagId: tagA.id,
          updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
          updatedByEnvironmentId: envGM5,
          deletedAt: null,
        },
        {
          repositoryKey: "github.com/org/only-gm3",
          tagId: tagB.id,
          updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
          updatedByEnvironmentId: envGM3,
          deletedAt: null,
        },
        {
          repositoryKey: "github.com/org/dup",
          tagId: tagA.id,
          updatedAt: IsoDateTime.make("2026-12-01T00:00:00.000Z"),
          updatedByEnvironmentId: envGM5,
          deletedAt: null,
        },
      ],
    },
  ]);

  it("hides all multi-root projects (including custom-named combos) and scratch projects", () => {
    const comboProject = makeProject({
      env: envGM5,
      id: "combo",
      title: "DCIM前后端",
      root: "/workspaces/combo",
      canonicalKey: null,
      workspaceConfig: {
        version: 1,
        roots: [
          {
            id: WorkspaceRootId.make("fe"),
            alias: "fe",
            sourcePath: "/repos/fe",
            description: "",
            defaultSelected: true,
            accessIntent: "write",
          },
          {
            id: WorkspaceRootId.make("be"),
            alias: "be",
            sourcePath: "/repos/be",
            description: "",
            defaultSelected: true,
            accessIntent: "write",
          },
        ],
      },
    });
    const scratch = makeProject({
      env: envGM5,
      id: "scratch",
      title: "No project",
      root: "/scratch",
      canonicalKey: null,
      isScratch: true,
    });
    const offlineScratch = makeProject({
      env: envGM3,
      id: "offline-scratch",
      title: "No project",
      root: "/Users/me/.t3/scratch",
      canonicalKey: null,
    });
    const single = makeProject({
      env: envGM5,
      id: "single",
      title: "only-gm5",
      root: "/repos/only-gm5",
    });

    expect(isMultiRootProject(comboProject)).toBe(true);
    expect(isMultiRootProject(single)).toBe(false);

    const entries = derivePickerRepositories({
      projects: [comboProject, scratch, offlineScratch, single],
      tagRegistry: registry,
    });
    expect(entries.map((entry) => entry.repositoryKey)).toEqual(["github.com/org/only-gm5"]);
  });

  it("merges cross-environment repos and disables incompatible repos via environment intersection", () => {
    const sharedGM5 = makeProject({
      env: envGM5,
      id: "s-5",
      title: "shared",
      root: "/gm5/shared",
    });
    const sharedGM3 = makeProject({
      env: envGM3,
      id: "s-3",
      title: "shared",
      root: "/gm3/shared",
    });
    const onlyGM5 = makeProject({
      env: envGM5,
      id: "o-5",
      title: "only-gm5",
      root: "/gm5/only-gm5",
    });
    const onlyGM3 = makeProject({
      env: envGM3,
      id: "o-3",
      title: "only-gm3",
      root: "/gm3/only-gm3",
    });

    const entries = derivePickerRepositories({
      projects: [sharedGM5, sharedGM3, onlyGM5, onlyGM3],
      tagRegistry: registry,
      environmentLabelsById: envLabels,
      environmentScope: "all",
      selectedKeys: ["github.com/org/only-gm5"],
      showAllRepositories: true,
    });

    const byKey = new Map(entries.map((entry) => [entry.key, entry]));
    expect(byKey.get("github.com/org/shared")?.availableEnvironmentIds).toEqual([envGM3, envGM5]);
    expect(byKey.get("github.com/org/shared")?.disabledByEnvironmentIntersection).toBe(false);
    expect(byKey.get("github.com/org/only-gm3")?.disabledByEnvironmentIntersection).toBe(true);
    expect(byKey.get("github.com/org/only-gm3")?.disabledReason).toContain("GM3Pro");
  });

  it("disambiguates multiple local clones of the same repositoryKey on the same machine", () => {
    const clone1 = makeProject({
      env: envGM5,
      id: "dup-1",
      title: "dup",
      root: "/work/main/dup",
      canonicalKey: "github.com/org/dup",
    });
    const clone2 = makeProject({
      env: envGM5,
      id: "dup-2",
      title: "dup",
      root: "/work/experiment/dup",
      canonicalKey: "github.com/org/dup",
    });

    const entries = derivePickerRepositories({
      projects: [clone1, clone2],
      tagRegistry: registry,
    });

    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.disambiguator).sort()).toEqual(["experiment/dup", "main/dup"]);
    expect(entries.every((e) => e.repositoryKey === "github.com/org/dup")).toBe(true);
    expect(entries.every((e) => e.tagIds.includes(tagA.id))).toBe(true);

    // Same-parent sibling clones (/work/dup-a vs /work/dup-b) still get distinct disambiguators,
    // and switching environmentScope keeps keys stable.
    const siblingA = makeProject({
      env: envGM5,
      id: "sib-a",
      title: "dup",
      root: "/work/dup-a",
      canonicalKey: "github.com/org/dup",
    });
    const siblingB = makeProject({
      env: envGM5,
      id: "sib-b",
      title: "dup",
      root: "/work/dup-b",
      canonicalKey: "github.com/org/dup",
    });
    const remoteSingle = makeProject({
      env: envGM3,
      id: "sib-remote",
      title: "dup",
      root: "/srv/dup",
      canonicalKey: "github.com/org/dup",
    });

    const allScope = derivePickerRepositories({
      projects: [siblingA, siblingB, remoteSingle],
      tagRegistry: registry,
      environmentScope: "all",
    });
    const gm5Scope = derivePickerRepositories({
      projects: [siblingA, siblingB, remoteSingle],
      tagRegistry: registry,
      environmentScope: envGM5,
    });
    const gm3Scope = derivePickerRepositories({
      projects: [siblingA, siblingB, remoteSingle],
      tagRegistry: registry,
      environmentScope: envGM3,
    });

    expect(
      allScope
        .filter((e) => e.availableEnvironmentIds.includes(envGM5))
        .map((e) => e.disambiguator)
        .sort(),
    ).toEqual(["dup-a", "dup-b"]);
    expect(gm5Scope.map((e) => e.key).sort()).toEqual(
      allScope
        .filter((e) => e.availableEnvironmentIds.includes(envGM5))
        .map((e) => e.key)
        .sort(),
    );
    expect(gm3Scope.map((e) => e.key)).toEqual(["github.com/org/dup"]);
  });

  it("filters by tagFilter unless showAllRepositories is true and preserves selected items", () => {
    const onlyGM5 = makeProject({
      env: envGM5,
      id: "o-5",
      title: "only-gm5",
      root: "/gm5/only-gm5",
    });
    const onlyGM3 = makeProject({
      env: envGM3,
      id: "o-3",
      title: "only-gm3",
      root: "/gm3/only-gm3",
    });

    const filtered = derivePickerRepositories({
      projects: [onlyGM5, onlyGM3],
      tagRegistry: registry,
      tagFilter: tagA.id,
      showAllRepositories: false,
    });
    expect(filtered.map((e) => e.repositoryKey)).toEqual(["github.com/org/only-gm5"]);

    const withSelectedCrossTag = derivePickerRepositories({
      projects: [onlyGM5, onlyGM3],
      tagRegistry: registry,
      tagFilter: tagA.id,
      showAllRepositories: false,
      selectedKeys: ["github.com/org/only-gm3"],
    });
    expect(withSelectedCrossTag.map((e) => e.repositoryKey).sort()).toEqual([
      "github.com/org/only-gm3",
      "github.com/org/only-gm5",
    ]);
  });

  it("prioritizes the preferred environment in entry ordering, environment badge order, and initial scope", () => {
    const remoteAlpha = makeProject({
      env: envGM3,
      id: "remote-a",
      title: "aaa-remote",
      root: "/gm3/aaa-remote",
    });
    const sharedZeta = makeProject({
      env: envGM3,
      id: "shared-3",
      title: "shared",
      root: "/gm3/shared",
    });
    const sharedLocal = makeProject({
      env: envGM5,
      id: "shared-5",
      title: "shared",
      root: "/gm5/shared",
    });
    const localZeta = makeProject({
      env: envGM5,
      id: "local-z",
      title: "zzz-local",
      root: "/gm5/zzz-local",
    });

    const entries = derivePickerRepositories({
      projects: [remoteAlpha, sharedZeta, sharedLocal, localZeta],
      tagRegistry: registry,
      environmentLabelsById: envLabels,
      environmentScope: "all",
      preferredEnvironmentId: envGM5,
      showAllRepositories: true,
    });

    expect(entries.map((entry) => entry.displayName)).toEqual([
      "shared",
      "zzz-local",
      "aaa-remote",
    ]);
    expect(entries[0]?.availableEnvironmentIds).toEqual([envGM5, envGM3]);

    const envThird = EnvironmentId.make("gm4");
    expect(
      orderPickerEnvironments(
        [{ environmentId: envGM3 }, { environmentId: envThird }, { environmentId: envGM5 }],
        envGM5,
      ).map((env) => env.environmentId),
    ).toEqual([envGM5, envGM3, envThird]);

    expect(
      resolveInitialPickerEnvironmentScope({
        explicitScope: undefined,
        preferredEnvironmentId: envGM5,
        availableEnvironmentIds: [envGM3, envGM5],
      }),
    ).toBe(envGM5);
    expect(
      resolveInitialPickerEnvironmentScope({
        explicitScope: envGM3,
        preferredEnvironmentId: envGM5,
        availableEnvironmentIds: [envGM3, envGM5],
      }),
    ).toBe(envGM3);
    expect(
      resolveInitialPickerEnvironmentScope({
        explicitScope: undefined,
        preferredEnvironmentId: null,
        availableEnvironmentIds: [envGM3, envGM5],
      }),
    ).toBe("all");
  });
});

describe("resolveNewThreadTagIntent", () => {
  const tagA = TagId.make("tag-a");

  it("never locks initialTagFilter when one or more repositories are selected", () => {
    expect(resolveNewThreadTagIntent({ initialTagFilter: tagA, selectedRepoCount: 1 })).toEqual({
      initialScratchTagIds: null,
    });
    expect(resolveNewThreadTagIntent({ initialTagFilter: tagA, selectedRepoCount: 2 })).toEqual({
      initialScratchTagIds: null,
    });
  });

  it("pre-fills scratch tag only when launching a 0-repo thread from a tag entry", () => {
    expect(resolveNewThreadTagIntent({ initialTagFilter: tagA, selectedRepoCount: 0 })).toEqual({
      initialScratchTagIds: [tagA],
    });
    expect(resolveNewThreadTagIntent({ initialTagFilter: null, selectedRepoCount: 0 })).toEqual({
      initialScratchTagIds: null,
    });
  });
});
