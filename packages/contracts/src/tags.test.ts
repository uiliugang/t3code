import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, TrimmedNonEmptyString } from "./baseSchemas.ts";
import {
  mergeTagRegistries,
  normalizeTagDraftScopeDefault,
  normalizeTagName,
  resolveActiveRepositoryBindings,
  resolveCanonicalTagIds,
  resolveRepositoryKey,
  resolveTagDraftScopeDefault,
  resolveTagPreferredEnvironmentId,
  resolveTagPreferredRepositoryKeys,
  ScratchThreadTagAssignment,
  tagDraftScopeDefaultsEqual,
  TagEntity,
  TagIconName,
  TagId,
  TagName,
  type TagSyncPayload,
} from "./tags.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");

const makeTag = (
  overrides: Partial<Omit<TagEntity, "id">> & { id: string; name: string },
): TagEntity => ({
  id: TagId.make(overrides.id),
  name: TagName.make(overrides.name),
  normalizedName: overrides.normalizedName ?? normalizeTagName(overrides.name),
  color: overrides.color ?? "blue",
  ...(overrides.icon !== undefined ? { icon: overrides.icon } : {}),
  sortOrder: overrides.sortOrder ?? 0,
  pinnedAt: overrides.pinnedAt ?? null,
  ...(overrides.draftScopeDefault !== undefined
    ? { draftScopeDefault: overrides.draftScopeDefault }
    : {}),
  createdAt: overrides.createdAt ?? IsoDateTime.make("2026-12-24T00:00:00.000Z"),
  updatedAt: overrides.updatedAt ?? IsoDateTime.make("2026-12-24T00:00:00.000Z"),
  updatedByEnvironmentId: overrides.updatedByEnvironmentId ?? envA,
  deletedAt: overrides.deletedAt ?? null,
  mergedIntoTagId: overrides.mergedIntoTagId ?? null,
});

const emptyRegistry = (): TagSyncPayload => ({
  tags: [],
  repositoryTags: [],
});

describe("tag contracts", () => {
  it("normalizes tag names by trimming, collapsing spaces, and lowercasing", () => {
    expect(normalizeTagName("  北斗  DCIM  ")).toBe("北斗 dcim");
    expect(normalizeTagName("T3Code")).toBe("t3code");
    expect(normalizeTagName("  bank\tline \n v2 ")).toBe("bank line v2");
  });

  it("validates TagName against blank, overlong, and control characters", () => {
    const decode = Schema.decodeUnknownSync(TagName);
    expect(decode("  北斗  ")).toBe("北斗");
    expect(() => decode("   ")).toThrow();
    expect(() => decode("a".repeat(41))).toThrow();
    expect(() => decode("foo\nbar")).toThrow();
    expect(() => decode("foo\u0000bar")).toThrow();
  });

  it("validates ScratchThreadTagAssignment schema", () => {
    const decode = Schema.decodeUnknownSync(ScratchThreadTagAssignment);
    const decoded = decode({
      tagIds: ["tag-1", "tag-2"],
      source: "manual",
      updatedAt: "2026-12-24T01:00:00.000Z",
    });
    expect(decoded.source).toBe("manual");
    expect(decoded.tagIds).toEqual(["tag-1", "tag-2"]);
  });

  it("resolves multi-hop mergedIntoTagId chains, deduplicates, guards cycles, and drops active deletes", () => {
    const winner = makeTag({ id: "tag-winner", name: "北斗" });
    const hop1 = makeTag({
      id: "tag-hop-1",
      name: "北斗",
      deletedAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
      mergedIntoTagId: TagId.make("tag-winner"),
    });
    const hop2 = makeTag({
      id: "tag-hop-2",
      name: "北斗",
      deletedAt: IsoDateTime.make("2026-12-24T02:00:00.000Z"),
      mergedIntoTagId: TagId.make("tag-hop-1"),
    });
    const deleted = makeTag({
      id: "tag-deleted",
      name: "旧标签",
      deletedAt: IsoDateTime.make("2026-12-24T02:00:00.000Z"),
      mergedIntoTagId: null,
    });
    const deletedViaMerge = makeTag({
      id: "tag-merged-to-deleted",
      name: "已删除合并链",
      deletedAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
      mergedIntoTagId: TagId.make("tag-deleted"),
    });
    const cycleA = makeTag({
      id: "tag-cycle-a",
      name: "环A",
      deletedAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
      mergedIntoTagId: TagId.make("tag-cycle-b"),
    });
    const cycleB = makeTag({
      id: "tag-cycle-b",
      name: "环B",
      deletedAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
      mergedIntoTagId: TagId.make("tag-cycle-a"),
    });

    const tagsById = new Map(
      [winner, hop1, hop2, deleted, deletedViaMerge, cycleA, cycleB].map((t) => [t.id, t]),
    );

    const resolved = resolveCanonicalTagIds(
      [
        TagId.make("tag-hop-2"),
        TagId.make("tag-hop-1"),
        TagId.make("tag-winner"),
        TagId.make("tag-deleted"),
        TagId.make("tag-merged-to-deleted"),
        TagId.make("tag-cycle-a"),
        TagId.make("tag-unknown"),
      ],
      tagsById,
    );

    expect(resolved).toEqual([TagId.make("tag-winner"), TagId.make("tag-unknown")]);
  });

  it("converges deterministically on same-id LWW ties using updatedByEnvironmentId", () => {
    const t = IsoDateTime.make("2026-12-24T01:00:00.000Z");
    const localTag = makeTag({
      id: "tag-1",
      name: "T3code",
      color: "blue",
      updatedAt: t,
      updatedByEnvironmentId: envA,
    });
    const remoteTag = makeTag({
      id: "tag-1",
      name: "T3code",
      color: "rose",
      updatedAt: t,
      updatedByEnvironmentId: envB,
    });

    const mergedAB = mergeTagRegistries(
      { tags: [localTag], repositoryTags: [] },
      { tags: [remoteTag], repositoryTags: [] },
    );
    const mergedBA = mergeTagRegistries(
      { tags: [remoteTag], repositoryTags: [] },
      { tags: [localTag], repositoryTags: [] },
    );

    expect(mergedAB.merged.tags[0]?.color).toBe("rose");
    expect(mergedAB.changed.tags).toHaveLength(1);
    expect(mergedBA.merged.tags[0]?.color).toBe("rose");
    expect(mergedBA.changed.tags).toHaveLength(0);
  });

  it("merges offline duplicate active tag names across three nodes without losing scratch tag resolution", () => {
    const repoKey = TrimmedNonEmptyString.make("github.com/uiliugang/beidou");
    const tagA = makeTag({
      id: "tag-a",
      name: "北斗",
      createdAt: IsoDateTime.make("2026-12-24T00:01:00.000Z"),
      updatedAt: IsoDateTime.make("2026-12-24T00:01:00.000Z"),
      updatedByEnvironmentId: envA,
    });
    const tagB = makeTag({
      id: "tag-b",
      name: "  北斗 ",
      createdAt: IsoDateTime.make("2026-12-24T00:02:00.000Z"),
      updatedAt: IsoDateTime.make("2026-12-24T00:02:00.000Z"),
      updatedByEnvironmentId: envB,
    });
    const bindingB = {
      repositoryKey: repoKey,
      tagId: tagB.id,
      updatedAt: IsoDateTime.make("2026-12-24T00:02:30.000Z"),
      updatedByEnvironmentId: envB,
      deletedAt: null,
    };

    // Node C originally received only node B's tag before A and B merged.
    let nodeC: TagSyncPayload = mergeTagRegistries(emptyRegistry(), {
      tags: [tagB],
      repositoryTags: [bindingB],
    }).merged;
    const nodeCScratchTagIds = [tagB.id];

    // Node A and Node B reconnect and merge: tag-a wins (earlier createdAt).
    const nodeAMerged = mergeTagRegistries(
      { tags: [tagA], repositoryTags: [] },
      { tags: [tagB], repositoryTags: [bindingB] },
    );
    expect(nodeAMerged.changed.tags.length).toBeGreaterThan(0);

    const loserOnA = nodeAMerged.merged.tags.find((t) => t.id === tagB.id);
    expect(loserOnA?.deletedAt).not.toBeNull();
    expect(loserOnA?.mergedIntoTagId).toBe(tagA.id);
    expect(
      resolveActiveRepositoryBindings(nodeAMerged.merged).find(
        (b) => b.repositoryKey === repoKey && b.tagId === tagA.id && b.deletedAt === null,
      ),
    ).toBeDefined();

    // Node B receives merged state; second hop produces no changes (gossip loop guard).
    const nodeBMerged = mergeTagRegistries(
      { tags: [tagB], repositoryTags: [bindingB] },
      nodeAMerged.merged,
    );
    expect(nodeBMerged.merged.tags.find((t) => t.id === tagB.id)?.mergedIntoTagId).toBe(tagA.id);
    const secondHop = mergeTagRegistries(nodeAMerged.merged, nodeBMerged.merged);
    expect(secondHop.changed.tags).toHaveLength(0);
    expect(secondHop.changed.repositoryTags).toHaveLength(0);

    // Node C comes back online later and syncs with A.
    const nodeCSynced = mergeTagRegistries(nodeC, nodeAMerged.merged);
    nodeC = nodeCSynced.merged;
    const nodeCTagsById = new Map(nodeC.tags.map((t) => [t.id, t]));
    expect(resolveCanonicalTagIds(nodeCScratchTagIds, nodeCTagsById)).toEqual([tagA.id]);

    // Tie-break when createdAt is equal: lexicographically smaller tagId wins.
    const tieWinner = makeTag({
      id: "tag-01",
      name: "银行专线",
      createdAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
      updatedAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
      updatedByEnvironmentId: envC,
    });
    const tieLoser = makeTag({
      id: "tag-02",
      name: "银行专线",
      createdAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
      updatedAt: IsoDateTime.make("2026-12-24T01:00:00.000Z"),
      updatedByEnvironmentId: envA,
    });
    const tieMerged = mergeTagRegistries(
      { tags: [tieLoser], repositoryTags: [] },
      { tags: [tieWinner], repositoryTags: [] },
    );
    expect(tieMerged.merged.tags.find((t) => t.id === tieWinner.id)?.deletedAt).toBeNull();
    expect(tieMerged.merged.tags.find((t) => t.id === tieLoser.id)?.mergedIntoTagId).toBe(
      tieWinner.id,
    );
  });

  it("keeps mergeTagRegistries associative across 3 nodes and tombstones loser bindings when winner is deleted", () => {
    const repoKey = TrimmedNonEmptyString.make("github.com/uiliugang/beidou");
    const winner = makeTag({
      id: "tag-win",
      name: "北斗",
      createdAt: IsoDateTime.make("2026-12-24T00:01:00.000Z"),
      updatedAt: IsoDateTime.make("2026-12-24T00:01:00.000Z"),
      updatedByEnvironmentId: envA,
    });
    const loser = makeTag({
      id: "tag-lose",
      name: "北斗",
      createdAt: IsoDateTime.make("2026-12-24T00:02:00.000Z"),
      updatedAt: IsoDateTime.make("2026-12-24T00:02:00.000Z"),
      updatedByEnvironmentId: envB,
    });
    // Node A actively unbound winner later than Node B bound loser.
    const unboundWinner = {
      repositoryKey: repoKey,
      tagId: winner.id,
      updatedAt: IsoDateTime.make("2026-12-24T00:05:00.000Z"),
      updatedByEnvironmentId: envA,
      deletedAt: IsoDateTime.make("2026-12-24T00:05:00.000Z"),
    };
    const boundLoser = {
      repositoryKey: repoKey,
      tagId: loser.id,
      updatedAt: IsoDateTime.make("2026-12-24T00:03:00.000Z"),
      updatedByEnvironmentId: envB,
      deletedAt: null,
    };

    const stateA: TagSyncPayload = { tags: [winner], repositoryTags: [unboundWinner] };
    const stateB: TagSyncPayload = { tags: [loser], repositoryTags: [boundLoser] };
    const stateC: TagSyncPayload = { tags: [], repositoryTags: [] };

    const ab_c = mergeTagRegistries(mergeTagRegistries(stateA, stateB).merged, stateC).merged;
    const bc_a = mergeTagRegistries(stateA, mergeTagRegistries(stateB, stateC).merged).merged;
    const ba_c = mergeTagRegistries(mergeTagRegistries(stateB, stateA).merged, stateC).merged;

    // Newer unbind on winner must NOT be resurrected by older loser binding regardless of merge order.
    for (const merged of [ab_c, bc_a, ba_c]) {
      expect(resolveActiveRepositoryBindings(merged)).toEqual([]);
    }

    // When winner is actively deleted, merging loser's active binding must not stay active after delete.
    const deletedWinner = makeTag({
      id: "tag-win",
      name: "北斗",
      createdAt: IsoDateTime.make("2026-12-24T00:01:00.000Z"),
      updatedAt: IsoDateTime.make("2026-12-24T00:06:00.000Z"),
      updatedByEnvironmentId: envA,
      deletedAt: IsoDateTime.make("2026-12-24T00:06:00.000Z"),
      mergedIntoTagId: null,
    });
    const deletedLoser = makeTag({
      id: "tag-lose",
      name: "北斗",
      createdAt: IsoDateTime.make("2026-12-24T00:02:00.000Z"),
      updatedAt: IsoDateTime.make("2026-12-24T00:06:00.000Z"),
      updatedByEnvironmentId: envA,
      deletedAt: IsoDateTime.make("2026-12-24T00:06:00.000Z"),
      mergedIntoTagId: null,
    });
    const afterDelete = mergeTagRegistries(
      { tags: [deletedWinner, deletedLoser], repositoryTags: [] },
      { tags: [loser], repositoryTags: [boundLoser] },
    ).merged;
    expect(resolveActiveRepositoryBindings(afterDelete)).toEqual([]);
  });

  it("is strictly associative across all 6 permutations of 3 non-empty snapshots with offline rename, delete, and bindings", () => {
    const repoKey = TrimmedNonEmptyString.make("github.com/uiliugang/beidou");
    const snapA: TagSyncPayload = {
      tags: [
        makeTag({
          id: "tag-a",
          name: "X",
          createdAt: IsoDateTime.make("2026-12-24T00:01:00.000Z"),
          updatedAt: IsoDateTime.make("2026-12-24T00:01:00.000Z"),
          updatedByEnvironmentId: envA,
        }),
      ],
      repositoryTags: [],
    };
    const snapB: TagSyncPayload = {
      tags: [
        makeTag({
          id: "tag-b",
          name: "X",
          createdAt: IsoDateTime.make("2026-12-24T00:02:00.000Z"),
          updatedAt: IsoDateTime.make("2026-12-24T00:02:00.000Z"),
          updatedByEnvironmentId: envB,
        }),
      ],
      repositoryTags: [
        {
          repositoryKey: repoKey,
          tagId: TagId.make("tag-b"),
          updatedAt: IsoDateTime.make("2026-12-24T00:02:30.000Z"),
          updatedByEnvironmentId: envB,
          deletedAt: null,
        },
      ],
    };
    const snapC: TagSyncPayload = {
      tags: [
        makeTag({
          id: "tag-a",
          name: "Y",
          createdAt: IsoDateTime.make("2026-12-24T00:01:00.000Z"),
          updatedAt: IsoDateTime.make("2026-12-24T00:03:00.000Z"),
          updatedByEnvironmentId: envC,
        }),
      ],
      repositoryTags: [],
    };

    const perms: Array<[TagSyncPayload, TagSyncPayload, TagSyncPayload]> = [
      [snapA, snapB, snapC],
      [snapA, snapC, snapB],
      [snapB, snapA, snapC],
      [snapB, snapC, snapA],
      [snapC, snapA, snapB],
      [snapC, snapB, snapA],
    ];
    const results = perms.map(
      ([first, second, third]) =>
        mergeTagRegistries(mergeTagRegistries(first, second).merged, third).merged,
    );
    const baseline = results[0]!;
    for (const current of results.slice(1)) {
      expect(current).toEqual(baseline);
      expect(resolveActiveRepositoryBindings(current)).toEqual(
        resolveActiveRepositoryBindings(baseline),
      );
      expect(
        resolveCanonicalTagIds(
          [TagId.make("tag-a"), TagId.make("tag-b")],
          new Map(current.tags.map((t) => [t.id, t])),
        ),
      ).toEqual([TagId.make("tag-a"), TagId.make("tag-b")]);
    }
    // Both Y (tag-a) and X (tag-b) remain active and repoKey remains bound to tag-b (X).
    expect(
      baseline.tags.filter((t) => t.deletedAt === null).map((t) => `${t.id}:${t.name}`),
    ).toEqual(["tag-a:Y", "tag-b:X"]);
    expect(resolveActiveRepositoryBindings(baseline).map((b) => b.tagId)).toEqual([
      TagId.make("tag-b"),
    ]);
  });

  it("derives consistent repository keys via resolveRepositoryKey across git identity and folder fallback", () => {
    expect(
      resolveRepositoryKey({
        environmentId: envA,
        workspaceRoot: "/Users/dev/repo/",
        repositoryIdentity: { canonicalKey: "github.com/org/repo" },
      }),
    ).toBe("github.com/org/repo");
    expect(
      resolveRepositoryKey({
        environmentId: envA,
        workspaceRoot: "/Users/dev/repo/",
        repositoryIdentity: {
          canonicalKey: "github.com/fork/repo",
          origin: {
            canonicalKey: "github.com/org/repo",
            remoteUrl: "https://github.com/org/repo.git",
          },
        },
      }),
    ).toBe("github.com/org/repo");
    expect(
      resolveRepositoryKey({
        environmentId: envA,
        workspaceRoot: "/Users/dev/repo///",
        repositoryIdentity: null,
      }),
    ).toBe("folder:env-a:/Users/dev/repo");
  });

  it("compares saved selections independently of fixed defaults and repository ordering", () => {
    const a = TrimmedNonEmptyString.make("repo:a");
    const b = TrimmedNonEmptyString.make("repo:b");
    const fixed = {
      mode: "repositories",
      preferredEnvironmentId: envA,
      repositoryKeys: [a],
    } as const;
    const saved = {
      ...fixed,
      rememberLastSelection: true,
      lastSelection: { environmentId: envB, repositoryKeys: [b, a, b] },
    };
    const tag = { draftScopeDefault: saved };
    expect(resolveTagPreferredEnvironmentId(tag)).toBe(envA);
    expect(resolveTagPreferredRepositoryKeys(tag)).toEqual([a]);
    const normalized = resolveTagDraftScopeDefault(tag);
    expect(normalized.lastSelection).toEqual({ environmentId: envB, repositoryKeys: [a, b] });
    expect(tagDraftScopeDefaultsEqual(saved, normalized)).toBe(true);
    expect(tagDraftScopeDefaultsEqual(saved, { ...saved, rememberLastSelection: false })).toBe(
      false,
    );
    expect(tagDraftScopeDefaultsEqual(saved, { ...fixed, rememberLastSelection: true })).toBe(
      false,
    );
    expect(
      tagDraftScopeDefaultsEqual(saved, {
        ...saved,
        lastSelection: { environmentId: envA, repositoryKeys: [a, b] },
      }),
    ).toBe(false);
    expect(
      tagDraftScopeDefaultsEqual(saved, {
        ...saved,
        lastSelection: { environmentId: envB, repositoryKeys: [a] },
      }),
    ).toBe(false);
  });

  it("normalizes and sync-merges TagDraftScopeDefault across peers via LWW", () => {
    expect(normalizeTagDraftScopeDefault(undefined)).toBeNull();
    expect(normalizeTagDraftScopeDefault({ mode: "auto" })).toBeNull();
    expect(normalizeTagDraftScopeDefault({ mode: "repositories", repositoryKeys: [] })).toBeNull();
    expect(
      normalizeTagDraftScopeDefault({
        mode: "repositories",
        repositoryKeys: [
          TrimmedNonEmptyString.make("repo:b"),
          TrimmedNonEmptyString.make("repo:a"),
          TrimmedNonEmptyString.make("repo:b"),
        ],
      }),
    ).toEqual({
      mode: "repositories",
      repositoryKeys: [TrimmedNonEmptyString.make("repo:a"), TrimmedNonEmptyString.make("repo:b")],
    });
    expect(resolveTagDraftScopeDefault({ draftScopeDefault: null })).toEqual({ mode: "auto" });

    const localTag = makeTag({
      id: "tag-sync-default",
      name: "Beidou",
      updatedAt: IsoDateTime.make("2026-12-25T00:00:00.000Z"),
      updatedByEnvironmentId: envA,
      draftScopeDefault: null,
    });
    const remoteTag = makeTag({
      id: "tag-sync-default",
      name: "Beidou",
      updatedAt: IsoDateTime.make("2026-12-25T01:00:00.000Z"),
      updatedByEnvironmentId: envB,
      draftScopeDefault: {
        mode: "repositories",
        repositoryKeys: [TrimmedNonEmptyString.make("repo:a")],
      },
    });
    const { merged, changed } = mergeTagRegistries(
      { tags: [localTag], repositoryTags: [] },
      { tags: [remoteTag], repositoryTags: [] },
    );
    expect(changed.tags).toHaveLength(1);
    expect(merged.tags[0]?.draftScopeDefault).toEqual({
      mode: "repositories",
      repositoryKeys: [TrimmedNonEmptyString.make("repo:a")],
    });

    const remoteWithIcon = makeTag({
      id: "tag-sync-default",
      name: "Beidou",
      updatedAt: IsoDateTime.make("2026-12-25T02:00:00.000Z"),
      updatedByEnvironmentId: envB,
      icon: TagIconName.make("compass"),
      draftScopeDefault: {
        mode: "repositories",
        repositoryKeys: [TrimmedNonEmptyString.make("repo:a")],
      },
    });
    const iconSync = mergeTagRegistries(merged, { tags: [remoteWithIcon], repositoryTags: [] });
    expect(iconSync.changed.tags).toHaveLength(1);
    expect(iconSync.merged.tags[0]?.icon).toBe("compass");

    // Preferred server and preferred sub-repositories normalize and diff cleanly across auto/ask/repositories.
    expect(
      normalizeTagDraftScopeDefault({
        mode: "auto",
        preferredEnvironmentId: envB,
        repositoryKeys: [
          TrimmedNonEmptyString.make("repo:b"),
          TrimmedNonEmptyString.make("repo:a"),
          TrimmedNonEmptyString.make("repo:b"),
        ],
      }),
    ).toEqual({
      mode: "auto",
      preferredEnvironmentId: envB,
      repositoryKeys: [TrimmedNonEmptyString.make("repo:a"), TrimmedNonEmptyString.make("repo:b")],
    });
    expect(
      normalizeTagDraftScopeDefault({
        mode: "repositories",
        preferredEnvironmentId: envB,
        repositoryKeys: [],
      }),
    ).toEqual({
      mode: "auto",
      preferredEnvironmentId: envB,
    });
    expect(
      resolveTagPreferredEnvironmentId({
        draftScopeDefault: { mode: "ask", preferredEnvironmentId: envB },
      }),
    ).toBe(envB);
    expect(
      resolveTagPreferredRepositoryKeys({
        draftScopeDefault: {
          mode: "auto",
          repositoryKeys: [TrimmedNonEmptyString.make("repo:b")],
        },
      }),
    ).toEqual([TrimmedNonEmptyString.make("repo:b")]);
    expect(
      resolveTagPreferredRepositoryKeys({
        draftScopeDefault: { mode: "scratch", preferredEnvironmentId: envB },
      }),
    ).toEqual([]);

    const remoteWithPrefEnv = makeTag({
      id: "tag-sync-default",
      name: "Beidou",
      updatedAt: IsoDateTime.make("2026-12-25T03:00:00.000Z"),
      updatedByEnvironmentId: envB,
      icon: TagIconName.make("compass"),
      draftScopeDefault: {
        mode: "repositories",
        preferredEnvironmentId: envB,
        repositoryKeys: [TrimmedNonEmptyString.make("repo:a")],
      },
    });
    const prefSync = mergeTagRegistries(iconSync.merged, {
      tags: [remoteWithPrefEnv],
      repositoryTags: [],
    });
    expect(prefSync.changed.tags).toHaveLength(1);
    expect(prefSync.merged.tags[0]?.draftScopeDefault).toEqual({
      mode: "repositories",
      preferredEnvironmentId: envB,
      repositoryKeys: [TrimmedNonEmptyString.make("repo:a")],
    });
  });

  it("preserves rememberLastSelection and icon on equal-LWW merges against older stripped copies in either order", () => {
    const repoKey = TrimmedNonEmptyString.make("github.com/uiliugang/t3code");
    const fullTag = makeTag({
      id: "tag-remember",
      name: "T3code",
      icon: TagIconName.make("code-2"),
      updatedAt: IsoDateTime.make("2027-01-02T14:12:23.257Z"),
      updatedByEnvironmentId: envA,
      draftScopeDefault: {
        mode: "auto",
        preferredEnvironmentId: envA,
        repositoryKeys: [repoKey],
        rememberLastSelection: true,
        lastSelection: {
          environmentId: envA,
          repositoryKeys: [repoKey],
        },
      },
    });
    const strippedOlderCopy = makeTag({
      id: "tag-remember",
      name: "T3code",
      icon: null,
      updatedAt: IsoDateTime.make("2027-01-02T14:12:23.257Z"),
      updatedByEnvironmentId: envA,
      draftScopeDefault: {
        mode: "auto",
        preferredEnvironmentId: envA,
        repositoryKeys: [repoKey],
      },
    });

    const fullThenStripped = mergeTagRegistries(
      { tags: [fullTag], repositoryTags: [] },
      { tags: [strippedOlderCopy], repositoryTags: [] },
    );
    const strippedThenFull = mergeTagRegistries(
      { tags: [strippedOlderCopy], repositoryTags: [] },
      { tags: [fullTag], repositoryTags: [] },
    );

    expect(fullThenStripped.changed.tags).toEqual([]);
    expect(fullThenStripped.merged.tags[0]?.icon).toBe("code-2");
    expect(fullThenStripped.merged.tags[0]?.draftScopeDefault).toEqual(fullTag.draftScopeDefault);
    expect(strippedThenFull.merged.tags[0]?.icon).toBe("code-2");
    expect(strippedThenFull.merged.tags[0]?.draftScopeDefault).toEqual(fullTag.draftScopeDefault);

    // A strictly newer write still clears rememberLastSelection and icon normally.
    const newerCleared = makeTag({
      id: "tag-remember",
      name: "T3code",
      icon: null,
      updatedAt: IsoDateTime.make("2027-01-02T14:12:24.000Z"),
      updatedByEnvironmentId: envA,
      draftScopeDefault: {
        mode: "auto",
        preferredEnvironmentId: envA,
        repositoryKeys: [repoKey],
      },
    });
    const afterClear = mergeTagRegistries(fullThenStripped.merged, {
      tags: [newerCleared],
      repositoryTags: [],
    });
    expect(afterClear.merged.tags[0]?.icon).toBeNull();
    expect(afterClear.merged.tags[0]?.draftScopeDefault).toEqual({
      mode: "auto",
      preferredEnvironmentId: envA,
      repositoryKeys: [repoKey],
    });

    // Equal-LWW mode join is associative (including `scratch`) and bounds repositoryKeys to MAX_TAG_DRAFT_SCOPE_REPOSITORIES.
    const sameStamp = {
      id: "tag-assoc",
      name: "Assoc",
      updatedAt: IsoDateTime.make("2027-01-02T14:15:00.000Z"),
      updatedByEnvironmentId: envA,
    };
    const x = makeTag({
      ...sameStamp,
      draftScopeDefault: { mode: "auto", repositoryKeys: [repoKey] },
    });
    const y = makeTag({ ...sameStamp, draftScopeDefault: { mode: "scratch" } });
    const z = makeTag({ ...sameStamp, draftScopeDefault: { mode: "ask" } });
    const xyThenZ = mergeTagRegistries(
      mergeTagRegistries({ tags: [x], repositoryTags: [] }, { tags: [y], repositoryTags: [] })
        .merged,
      { tags: [z], repositoryTags: [] },
    ).merged.tags[0]?.draftScopeDefault;
    const xThenYz = mergeTagRegistries(
      { tags: [x], repositoryTags: [] },
      mergeTagRegistries({ tags: [y], repositoryTags: [] }, { tags: [z], repositoryTags: [] })
        .merged,
    ).merged.tags[0]?.draftScopeDefault;
    expect(xyThenZ).toEqual({ mode: "scratch" });
    expect(xThenYz).toEqual(xyThenZ);
  });
});
