import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, IsoDateTime } from "./baseSchemas.ts";
import {
  advanceSkillClock,
  compareSkillClocks,
  EffectiveSkill,
  isEnvironmentAllowedByPropagation,
  maxSkillDefinitionClock,
  mergeSkillDefinitions,
  observeRemoteSkillClock,
  SKILL_BLOB_CHUNK_BASE64_MAX_LENGTH,
  SKILL_BLOB_CHUNK_BYTES,
  SKILL_BLOB_MAX_BYTES,
  SKILL_BLOB_MAX_CHUNKS,
  SKILL_BLOB_MAX_FILES,
  SKILL_CLOCK_MAX_SKEW_MS,
  SkillBlobChunk,
  SkillBlobManifest,
  type SkillClock,
  type SkillDefinition,
  SkillDefinition as SkillDefinitionSchema,
  SkillDigest,
  SkillId,
  SkillInstallation,
  SkillRelease,
  SkillSyncPayload,
  SkillSyncSummaryItem,
} from "./skillsSync.ts";
import { TagId } from "./tags.ts";

const envA = EnvironmentId.make("env-a");
const envB = EnvironmentId.make("env-b");
const envC = EnvironmentId.make("env-c");
const skill1 = SkillId.make("550e8400-e29b-41d4-a716-446655440001");
const skill2 = SkillId.make("550e8400-e29b-41d4-a716-446655440002");
const tagDcim = TagId.make("tag-dcim");
const tagWeb = TagId.make("tag-web");

const decodeDef = Schema.decodeSync(SkillDefinitionSchema);
const encodeDef = Schema.encodeSync(SkillDefinitionSchema);
const decodeRelease = Schema.decodeSync(SkillRelease);
const decodeInstallation = Schema.decodeSync(SkillInstallation);
const decodeEffective = Schema.decodeSync(EffectiveSkill);
const decodeSummary = Schema.decodeSync(SkillSyncSummaryItem);
const decodePayload = Schema.decodeSync(SkillSyncPayload);
const decodeSkillId = Schema.decodeUnknownSync(SkillId);
const decodeManifest = Schema.decodeUnknownSync(SkillBlobManifest);
const decodeChunk = Schema.decodeUnknownSync(SkillBlobChunk);

const clock = (physicalMs: number, logical: number, environmentId: EnvironmentId): SkillClock => ({
  physicalMs,
  logical,
  environmentId,
});

const makeDefinition = (overrides?: {
  readonly id?: SkillId;
  readonly createdAt?: IsoDateTime;
  readonly createdByEnvironmentId?: EnvironmentId;
  readonly meta?: SkillDefinition["meta"];
  readonly desiredRelease?: SkillDefinition["desiredRelease"];
  readonly propagation?: SkillDefinition["propagation"];
  readonly scope?: SkillDefinition["scope"];
  readonly deleted?: SkillDefinition["deleted"];
}): SkillDefinition => ({
  id: overrides?.id ?? skill1,
  createdAt: overrides?.createdAt ?? IsoDateTime.make("2026-12-25T00:00:00.000Z"),
  createdByEnvironmentId: overrides?.createdByEnvironmentId ?? envA,
  meta: overrides?.meta ?? {
    value: {
      name: "code-review",
      description: "Review pull requests",
      source: {
        kind: "skills",
        sourceId: "community",
        locator: "github.com/org/skills",
        requestedSkill: "code-review",
      },
      policy: "automatic",
    },
    clock: clock(1_000, 0, envA),
  },
  desiredRelease: overrides?.desiredRelease ?? {
    value: {
      digest: "digest-v1",
      versionLabel: "1.0.0",
      changeKind: "upstream-auto",
      updatedByEnvironmentId: envA,
    },
    clock: clock(1_000, 0, envA),
  },
  propagation: overrides?.propagation ?? {
    value: { mode: "trusted-all" },
    clock: clock(1_000, 0, envA),
  },
  scope: overrides?.scope ?? {
    value: {
      environments: { mode: "all" },
      tags: { mode: "all" },
    },
    clock: clock(1_000, 0, envA),
  },
  deleted: overrides?.deleted ?? {
    value: null,
    clock: clock(1_000, 0, envA),
  },
});

describe("skillsSync schemas", () => {
  it("round-trips SkillDefinition, SkillRelease, SkillInstallation, EffectiveSkill, and sync wire payloads", () => {
    const def = makeDefinition();
    expect(decodeDef(encodeDef(def))).toEqual(def);

    const release = decodeRelease({
      skillId: skill1,
      digest: "digest-v1",
      createdAt: "2026-12-25T00:00:00.000Z",
      label: "1.0.0",
      declaredName: "code-review",
      description: "Review pull requests",
      capabilities: {
        hasScripts: true,
        hasReferences: false,
        hasHooks: true,
        allowedTools: ["Read", "Grep"],
        contextMode: "fork",
        disableModelInvocation: false,
        userInvocable: true,
        nativeFeaturesRequired: ["hooks", "allowed-tools", "context-fork"],
      },
      fileCount: 3,
      totalBytes: 4096,
    });
    expect(release.capabilities.nativeFeaturesRequired).toEqual([
      "hooks",
      "allowed-tools",
      "context-fork",
    ]);

    const installation = decodeInstallation({
      skillId: skill1,
      environmentId: envA,
      installedDigest: "digest-v1",
      actualDigest: "digest-v1",
      availableUpstreamDigest: null,
      status: "installed",
      failureReason: null,
      failureDetail: null,
      localVersions: ["digest-v1"],
      cliExports: [
        {
          targetId: "claude-user",
          directory: "/Users/dev/.claude/skills",
          entryName: "code-review",
          exportedDigest: "digest-v1",
          status: "exported",
        },
      ],
      lastSyncedAt: "2026-12-25T00:01:00.000Z",
    });
    expect(installation.status).toBe("installed");

    for (const disabledReason of [
      "propagation-denied",
      "environment-out-of-scope",
      "tag-out-of-scope",
      "pending-tags",
      "package-not-ready",
      "provider-incompatible",
      "disabled-by-environment",
      "disabled-by-project",
      "disabled-by-thread",
      "name-collision",
      "shadowed-by-project-skill",
    ] as const) {
      const effective = decodeEffective({
        skillId: skill1,
        origin: "managed",
        declaredName: "code-review",
        invocationName: "t3:code-review",
        aliases: ["code-review"],
        description: "Review pull requests",
        digest: "digest-v1",
        packageDir: "/tmp/versions/skill1/digest-v1",
        deliveryMode: "native-projection",
        eligible: false,
        enabled: false,
        disabledReason,
        disableModelInvocation: false,
        userInvocable: true,
      });
      expect(effective.disabledReason).toBe(disabledReason);
    }

    const summary = decodeSummary({
      skillId: skill1,
      maxClock: maxSkillDefinitionClock(def),
      desiredDigest: "digest-v1",
      deletedAt: null,
    });
    expect(summary.maxClock).toEqual(clock(1_000, 0, envA));

    const payload = decodePayload({
      definitions: [def],
      revocations: [
        {
          skillId: skill2,
          clock: clock(2_000, 1, envA),
          revokedAt: "2026-12-25T00:02:00.000Z",
        },
      ],
    });
    expect(payload.definitions).toHaveLength(1);
    expect(payload.revocations).toHaveLength(1);
  });

  it("enforces SkillBlobManifest, SkillBlobChunk, and SkillId validation limits", () => {
    expect(() => decodeSkillId("   ")).toThrow();

    expect(
      decodeManifest({
        skillId: skill1,
        digest: "digest-v1",
        totalBytes: SKILL_BLOB_MAX_BYTES,
        fileCount: SKILL_BLOB_MAX_FILES,
        chunkCount: 50,
        chunkSize: SKILL_BLOB_CHUNK_BYTES,
      }).totalBytes,
    ).toBe(SKILL_BLOB_MAX_BYTES);
    expect(() =>
      decodeManifest({
        skillId: skill1,
        digest: "digest-v1",
        totalBytes: SKILL_BLOB_MAX_BYTES + 1,
        fileCount: 1,
        chunkCount: 1,
        chunkSize: SKILL_BLOB_CHUNK_BYTES,
      }),
    ).toThrow();
    expect(() =>
      decodeManifest({
        skillId: skill1,
        digest: "digest-v1",
        totalBytes: 1024,
        fileCount: SKILL_BLOB_MAX_FILES + 1,
        chunkCount: 1,
        chunkSize: SKILL_BLOB_CHUNK_BYTES,
      }),
    ).toThrow();

    expect(
      decodeChunk({
        skillId: skill1,
        digest: "digest-v1",
        chunkIndex: 0,
        totalChunks: 2,
        totalBytes: 1024,
        dataBase64: "SGVsbG8=",
      }).chunkIndex,
    ).toBe(0);
    expect(() =>
      decodeChunk({
        skillId: skill1,
        digest: "digest-v1",
        chunkIndex: 2,
        totalChunks: 2,
        totalBytes: 1024,
        dataBase64: "SGVsbG8=",
      }),
    ).toThrow();
  });
});

describe("HLC skill clocks", () => {
  it("compares clocks strictly by physicalMs, logical, then environmentId", () => {
    expect(compareSkillClocks(clock(1_000, 0, envA), clock(1_000, 0, envA))).toBe(0);
    expect(compareSkillClocks(clock(1_000, 9, envC), clock(1_001, 0, envA))).toBe(-1);
    expect(compareSkillClocks(clock(1_001, 0, envA), clock(1_000, 9, envC))).toBe(1);
    expect(compareSkillClocks(clock(1_000, 1, envC), clock(1_000, 2, envA))).toBe(-1);
    expect(compareSkillClocks(clock(1_000, 2, envA), clock(1_000, 1, envC))).toBe(1);
    expect(compareSkillClocks(clock(1_000, 2, envA), clock(1_000, 2, envB))).toBe(-1);
    expect(compareSkillClocks(clock(1_000, 2, envB), clock(1_000, 2, envA))).toBe(1);
  });

  it("advances logical within the same millisecond and resets logical on newer physical time", () => {
    const first = advanceSkillClock(null, 5_000, envA);
    expect(first).toEqual(clock(5_000, 0, envA));

    const sameMs = advanceSkillClock(first, 5_000, envA);
    expect(sameMs).toEqual(clock(5_000, 1, envA));

    const backwardsWallClock = advanceSkillClock(sameMs, 4_500, envA);
    expect(backwardsWallClock).toEqual(clock(5_000, 2, envA));

    const newerMs = advanceSkillClock(backwardsWallClock, 5_001, envA);
    expect(newerMs).toEqual(clock(5_001, 0, envA));
  });

  it("rejects remote clocks skewed more than 24h ahead without advancing local physical high-water mark", () => {
    const nowMs = 1_700_000_000_000;
    const last = clock(nowMs - 1_000, 2, envA);
    const skewed48h = clock(nowMs + 48 * 3_600_000, 7, envB);

    const observed = observeRemoteSkillClock(last, skewed48h, nowMs, envA);
    expect(observed.clockSkewWarning).toBe(true);
    expect(observed.next).toEqual(last);

    const nextLocalWrite = advanceSkillClock(observed.next, nowMs, envA);
    expect(nextLocalWrite).toEqual(clock(nowMs, 0, envA));

    const coldObserved = observeRemoteSkillClock(null, skewed48h, nowMs, envA);
    expect(coldObserved.clockSkewWarning).toBe(true);
    expect(coldObserved.next).toEqual(clock(nowMs, 0, envA));

    const exactBoundary = observeRemoteSkillClock(
      last,
      clock(nowMs + SKILL_CLOCK_MAX_SKEW_MS, 3, envB),
      nowMs,
      envA,
    );
    expect(exactBoundary.clockSkewWarning).toBe(false);
    expect(exactBoundary.next).toEqual(clock(nowMs + SKILL_CLOCK_MAX_SKEW_MS, 3, envA));

    const justOverBoundary = observeRemoteSkillClock(
      last,
      clock(nowMs + SKILL_CLOCK_MAX_SKEW_MS + 1, 0, envB),
      nowMs,
      envA,
    );
    expect(justOverBoundary.clockSkewWarning).toBe(true);
    expect(justOverBoundary.next).toEqual(last);
  });

  it("advances local high-water mark for normal 5s remote offset idempotently and commutatively", () => {
    const nowMs = 1_700_000_000_000;
    const last = clock(nowMs, 1, envA);
    const remote5sAhead = clock(nowMs + 5_000, 4, envB);

    const first = observeRemoteSkillClock(last, remote5sAhead, nowMs, envA);
    expect(first.clockSkewWarning).toBe(false);
    expect(first.next).toEqual(clock(nowMs + 5_000, 4, envA));

    const localAfterObserve = advanceSkillClock(first.next, nowMs, envA);
    expect(compareSkillClocks(localAfterObserve, remote5sAhead)).toBe(1);

    const repeat = observeRemoteSkillClock(first.next, remote5sAhead, nowMs, envA);
    expect(repeat).toEqual(first);

    const remoteSamePhysicalHigherLogical = clock(nowMs + 5_000, 9, envC);
    const ab = observeRemoteSkillClock(
      observeRemoteSkillClock(last, remote5sAhead, nowMs, envA).next,
      remoteSamePhysicalHigherLogical,
      nowMs,
      envA,
    );
    const ba = observeRemoteSkillClock(
      observeRemoteSkillClock(last, remoteSamePhysicalHigherLogical, nowMs, envA).next,
      remote5sAhead,
      nowMs,
      envA,
    );
    expect(ab).toEqual(ba);
    expect(ab.next).toEqual(clock(nowMs + 5_000, 9, envA));
  });
});

describe("isEnvironmentAllowedByPropagation", () => {
  it("enforces local-only, selected-environments, and trusted-all rules", () => {
    const localOnly = { mode: "local-only", originEnvironmentId: envA } as const;
    expect(
      isEnvironmentAllowedByPropagation(localOnly, envA, {
        peerTrusted: false,
        bridgeOptedIn: false,
      }),
    ).toBe(true);
    expect(
      isEnvironmentAllowedByPropagation(localOnly, envB, {
        peerTrusted: true,
        bridgeOptedIn: true,
      }),
    ).toBe(false);

    const selected = { mode: "selected-environments", environmentIds: [envA, envC] } as const;
    expect(
      isEnvironmentAllowedByPropagation(selected, envA, {
        peerTrusted: false,
        bridgeOptedIn: false,
      }),
    ).toBe(true);
    expect(
      isEnvironmentAllowedByPropagation(selected, envC, {
        peerTrusted: false,
        bridgeOptedIn: false,
      }),
    ).toBe(true);
    expect(
      isEnvironmentAllowedByPropagation(selected, envB, {
        peerTrusted: true,
        bridgeOptedIn: true,
      }),
    ).toBe(false);
    expect(
      isEnvironmentAllowedByPropagation(
        { mode: "selected-environments", environmentIds: [] },
        envA,
        { peerTrusted: true, bridgeOptedIn: true },
      ),
    ).toBe(false);

    const trustedAll = { mode: "trusted-all" } as const;
    expect(
      isEnvironmentAllowedByPropagation(trustedAll, envB, {
        peerTrusted: false,
        bridgeOptedIn: false,
      }),
    ).toBe(false);
    expect(
      isEnvironmentAllowedByPropagation(trustedAll, envB, {
        peerTrusted: true,
        bridgeOptedIn: false,
      }),
    ).toBe(true);
    expect(
      isEnvironmentAllowedByPropagation(trustedAll, envB, {
        peerTrusted: false,
        bridgeOptedIn: true,
      }),
    ).toBe(true);
    expect(
      isEnvironmentAllowedByPropagation(trustedAll, envB, {
        peerTrusted: true,
        bridgeOptedIn: true,
      }),
    ).toBe(true);
  });
});

describe("mergeSkillDefinitions", () => {
  it("merges independent LWW field groups without clobbering concurrent edits", () => {
    const local = makeDefinition({
      scope: {
        value: {
          environments: { mode: "selected", ids: [envA, envB] },
          tags: { mode: "selected", ids: [tagDcim] },
        },
        clock: clock(2_000, 0, envA),
      },
    });
    const remote = makeDefinition({
      desiredRelease: {
        value: {
          digest: "digest-v2",
          versionLabel: "1.1.0",
          changeKind: "upstream-auto",
          updatedByEnvironmentId: envB,
        },
        clock: clock(2_500, 0, envB),
      },
    });

    const result = mergeSkillDefinitions([local], [remote]);
    expect(result.conflicts).toEqual([]);
    expect(result.changed).toHaveLength(1);
    expect(result.merged).toHaveLength(1);
    expect(result.merged[0]?.scope).toEqual(local.scope);
    expect(result.merged[0]?.desiredRelease).toEqual(remote.desiredRelease);
  });

  it("converges upstream-auto digest updates silently without recording a conflict", () => {
    const local = makeDefinition({
      desiredRelease: {
        value: {
          digest: "digest-v1.5",
          changeKind: "upstream-auto",
          updatedByEnvironmentId: envA,
        },
        clock: clock(2_000, 0, envA),
      },
    });
    const remote = makeDefinition({
      desiredRelease: {
        value: {
          digest: "digest-v1.6",
          changeKind: "upstream-auto",
          updatedByEnvironmentId: envB,
        },
        clock: clock(2_100, 0, envB),
      },
    });

    const result = mergeSkillDefinitions([local], [remote]);
    expect(result.merged[0]?.desiredRelease.value.digest).toBe("digest-v1.6");
    expect(result.conflicts).toEqual([]);
  });

  it("records a conflict when digests differ and at least one release change is manual", () => {
    const localManual = makeDefinition({
      desiredRelease: {
        value: {
          digest: "digest-local-edit",
          changeKind: "manual",
          updatedByEnvironmentId: envA,
        },
        clock: clock(2_000, 0, envA),
      },
    });
    const remoteManual = makeDefinition({
      desiredRelease: {
        value: {
          digest: "digest-remote-edit",
          changeKind: "manual",
          updatedByEnvironmentId: envB,
        },
        clock: clock(2_500, 0, envB),
      },
    });

    const manualVsManual = mergeSkillDefinitions([localManual], [remoteManual]);
    expect(manualVsManual.merged[0]?.desiredRelease.value.digest).toBe("digest-remote-edit");
    expect(manualVsManual.conflicts).toEqual([
      {
        skillId: skill1,
        winnerDigest: "digest-remote-edit",
        loserDigest: "digest-local-edit",
      },
    ]);

    const remoteAuto = makeDefinition({
      desiredRelease: {
        value: {
          digest: "digest-auto-v2",
          changeKind: "upstream-auto",
          updatedByEnvironmentId: envB,
        },
        clock: clock(2_500, 0, envB),
      },
    });
    const manualVsAuto = mergeSkillDefinitions([localManual], [remoteAuto]);
    expect(manualVsAuto.merged[0]?.desiredRelease.value.digest).toBe("digest-auto-v2");
    expect(manualVsAuto.conflicts).toEqual([
      {
        skillId: skill1,
        winnerDigest: "digest-auto-v2",
        loserDigest: "digest-local-edit",
      },
    ]);

    const sameDigest = makeDefinition({
      desiredRelease: {
        value: {
          digest: "digest-local-edit",
          versionLabel: "pinned",
          changeKind: "manual",
          updatedByEnvironmentId: envB,
        },
        clock: clock(2_500, 0, envB),
      },
    });
    expect(mergeSkillDefinitions([localManual], [sameDigest]).conflicts).toEqual([]);
  });

  it("prevents deleted tombstone resurrection from stale offline records", () => {
    const deletedAt = IsoDateTime.make("2026-12-25T01:00:00.000Z");
    const deletedLocal = makeDefinition({
      deleted: {
        value: deletedAt,
        clock: clock(3_000, 0, envA),
      },
    });
    const staleRemoteWithNewerScope = makeDefinition({
      scope: {
        value: {
          environments: { mode: "all" },
          tags: { mode: "selected", ids: [tagWeb] },
        },
        clock: clock(4_000, 0, envB),
      },
      deleted: {
        value: null,
        clock: clock(1_000, 0, envA),
      },
    });

    const merged = mergeSkillDefinitions([deletedLocal], [staleRemoteWithNewerScope]);
    expect(merged.merged[0]?.deleted).toEqual(deletedLocal.deleted);
    expect(merged.merged[0]?.deleted.value).toBe(deletedAt);

    const reversed = mergeSkillDefinitions([staleRemoteWithNewerScope], [deletedLocal]);
    expect(reversed.merged[0]?.deleted).toEqual(deletedLocal.deleted);

    const secondHop = mergeSkillDefinitions(merged.merged, reversed.merged);
    expect(secondHop.changed).toEqual([]);
    expect(secondHop.conflicts).toEqual([]);
  });

  it("is strictly associative and idempotent across all 6 merge orders of 3 nodes", () => {
    const snapA: ReadonlyArray<SkillDefinition> = [
      makeDefinition({
        id: skill1,
        meta: {
          value: {
            name: "review-a",
            description: "Edited on A",
            source: {
              kind: "skills",
              sourceId: "community",
              locator: "github.com/org/skills",
              requestedSkill: "code-review",
            },
            policy: "pinned",
          },
          clock: clock(2_000, 1, envA),
        },
      }),
      makeDefinition({
        id: skill2,
        deleted: {
          value: IsoDateTime.make("2026-12-25T02:00:00.000Z"),
          clock: clock(5_000, 0, envA),
        },
      }),
    ];

    const snapB: ReadonlyArray<SkillDefinition> = [
      makeDefinition({
        id: skill1,
        desiredRelease: {
          value: {
            digest: "digest-b",
            changeKind: "manual",
            updatedByEnvironmentId: envB,
          },
          clock: clock(3_000, 0, envB),
        },
        scope: {
          value: {
            environments: { mode: "selected", ids: [envA, envB] },
            tags: { mode: "selected", ids: [tagDcim] },
          },
          clock: clock(2_500, 0, envB),
        },
      }),
      makeDefinition({
        id: skill2,
        propagation: {
          value: { mode: "local-only", originEnvironmentId: envB },
          clock: clock(2_000, 0, envB),
        },
      }),
    ];

    const snapC: ReadonlyArray<SkillDefinition> = [
      makeDefinition({
        id: skill1,
        desiredRelease: {
          value: {
            digest: "digest-c",
            changeKind: "manual",
            updatedByEnvironmentId: envC,
          },
          clock: clock(3_000, 0, envC),
        },
        propagation: {
          value: { mode: "selected-environments", environmentIds: [envA, envC] },
          clock: clock(4_000, 0, envC),
        },
      }),
    ];

    const permutations: ReadonlyArray<
      readonly [
        ReadonlyArray<SkillDefinition>,
        ReadonlyArray<SkillDefinition>,
        ReadonlyArray<SkillDefinition>,
      ]
    > = [
      [snapA, snapB, snapC],
      [snapA, snapC, snapB],
      [snapB, snapA, snapC],
      [snapB, snapC, snapA],
      [snapC, snapA, snapB],
      [snapC, snapB, snapA],
    ];

    const results = permutations.map(
      ([first, second, third]) =>
        mergeSkillDefinitions(mergeSkillDefinitions(first, second).merged, third).merged,
    );
    const baseline = results[0]!;
    for (const current of results.slice(1)) {
      expect(current).toEqual(baseline);
    }

    const s1 = baseline.find((entry) => entry.id === skill1);
    const s2 = baseline.find((entry) => entry.id === skill2);
    expect(s1?.meta.value.name).toBe("review-a");
    expect(s1?.scope.value.tags).toEqual({ mode: "selected", ids: [tagDcim] });
    expect(s1?.propagation.value).toEqual({
      mode: "selected-environments",
      environmentIds: [envA, envC],
    });
    expect(s1?.desiredRelease.value.digest).toBe("digest-c");
    expect(s2?.deleted.value).toBe("2026-12-25T02:00:00.000Z");

    const idempotent = mergeSkillDefinitions(baseline, baseline);
    expect(idempotent.merged).toEqual(baseline);
    expect(idempotent.changed).toEqual([]);
    expect(idempotent.conflicts).toEqual([]);
  });

  it("fast-forwards serial manual edits when baseDigest matches loser digest", () => {
    const localV1 = makeDefinition({
      desiredRelease: {
        value: {
          digest: "digest-v1",
          changeKind: "manual",
          updatedByEnvironmentId: envA,
        },
        clock: clock(1_000, 0, envA),
      },
    });
    const serialV2 = makeDefinition({
      desiredRelease: {
        value: {
          digest: "digest-v2",
          baseDigest: "digest-v1",
          changeKind: "manual",
          updatedByEnvironmentId: envB,
        },
        clock: clock(2_000, 0, envB),
      },
    });

    const serialResult = mergeSkillDefinitions([localV1], [serialV2]);
    expect(serialResult.merged[0]?.desiredRelease.value.digest).toBe("digest-v2");
    expect(serialResult.conflicts).toEqual([]);

    const concurrentV2a = makeDefinition({
      desiredRelease: {
        value: {
          digest: "digest-v2a",
          baseDigest: "digest-v1",
          changeKind: "manual",
          updatedByEnvironmentId: envA,
        },
        clock: clock(2_000, 0, envA),
      },
    });
    const concurrentV2b = makeDefinition({
      desiredRelease: {
        value: {
          digest: "digest-v2b",
          baseDigest: "digest-v1",
          changeKind: "manual",
          updatedByEnvironmentId: envB,
        },
        clock: clock(2_500, 0, envB),
      },
    });
    const divergent = mergeSkillDefinitions([concurrentV2a], [concurrentV2b]);
    expect(divergent.conflicts).toEqual([
      {
        skillId: skill1,
        winnerDigest: "digest-v2b",
        loserDigest: "digest-v2a",
      },
    ]);
  });

  it("suppresses release conflicts on deleted tombstones and stale duplicate remote entries", () => {
    const deletedAt = IsoDateTime.make("2026-12-25T03:00:00.000Z");
    const localEdited = makeDefinition({
      desiredRelease: {
        value: {
          digest: "digest-local-v2",
          changeKind: "manual",
          updatedByEnvironmentId: envA,
        },
        clock: clock(2_000, 0, envA),
      },
    });
    const remoteDeletedDifferentDigest = makeDefinition({
      desiredRelease: {
        value: {
          digest: "digest-remote-v1",
          changeKind: "manual",
          updatedByEnvironmentId: envB,
        },
        clock: clock(1_500, 0, envB),
      },
      deleted: {
        value: deletedAt,
        clock: clock(3_000, 0, envB),
      },
    });

    expect(mergeSkillDefinitions([localEdited], [remoteDeletedDifferentDigest]).conflicts).toEqual(
      [],
    );

    const intermediateManual = makeDefinition({
      desiredRelease: {
        value: {
          digest: "digest-intermediate",
          changeKind: "manual",
          updatedByEnvironmentId: envB,
        },
        clock: clock(2_500, 0, envB),
      },
    });
    const batchEndingDeleted = mergeSkillDefinitions(
      [localEdited],
      [intermediateManual, remoteDeletedDifferentDigest],
    );
    expect(batchEndingDeleted.merged[0]?.deleted.value).toBe(deletedAt);
    expect(batchEndingDeleted.conflicts).toEqual([]);
  });

  it("enforces safe path segments, HLC edge branches, same-clock tie-break and chunk bounds", () => {
    const decodeDigest = Schema.decodeUnknownSync(SkillDigest);
    expect(() => decodeSkillId("../escape")).toThrow();
    expect(() => decodeSkillId("a/b")).toThrow();
    expect(() => decodeSkillId("a\\b")).toThrow();
    expect(() => decodeDigest("../bad")).toThrow();
    expect(() => decodeDigest("dir/digest")).toThrow();

    const keepLargerLogical = observeRemoteSkillClock(
      clock(5_000, 7, envA),
      clock(5_000, 2, envB),
      4_000,
      envA,
    );
    expect(keepLargerLogical).toEqual({
      next: clock(5_000, 7, envA),
      clockSkewWarning: false,
    });

    const advanceToNow = observeRemoteSkillClock(
      clock(2_000, 9, envA),
      clock(3_000, 4, envB),
      6_000,
      envA,
    );
    expect(advanceToNow).toEqual({
      next: clock(6_000, 0, envA),
      clockSkewWarning: false,
    });

    const tieLeft = makeDefinition({
      scope: {
        value: { environments: { mode: "all" }, tags: { mode: "selected", ids: [tagDcim] } },
        clock: clock(3_000, 0, envA),
      },
    });
    const tieRight = makeDefinition({
      scope: {
        value: { environments: { mode: "all" }, tags: { mode: "selected", ids: [tagWeb] } },
        clock: clock(3_000, 0, envA),
      },
    });
    expect(mergeSkillDefinitions([tieLeft], [tieRight]).merged).toEqual(
      mergeSkillDefinitions([tieRight], [tieLeft]).merged,
    );

    expect(SKILL_BLOB_MAX_CHUNKS).toBe(50);
    expect(() =>
      decodeChunk({
        skillId: skill1,
        digest: "sha256-ok",
        chunkIndex: 0,
        totalChunks: SKILL_BLOB_MAX_CHUNKS + 1,
        totalBytes: 1024,
        dataBase64: "AAAA",
      }),
    ).toThrow();
    expect(() =>
      decodeChunk({
        skillId: skill1,
        digest: "sha256-ok",
        chunkIndex: 0,
        totalChunks: 1,
        totalBytes: 0,
        dataBase64: "AAAA",
      }),
    ).toThrow();
    expect(() =>
      decodeChunk({
        skillId: skill1,
        digest: "sha256-ok",
        chunkIndex: 0,
        totalChunks: 1,
        totalBytes: SKILL_BLOB_MAX_BYTES + 1,
        dataBase64: "AAAA",
      }),
    ).toThrow();
    expect(() =>
      decodeChunk({
        skillId: skill1,
        digest: "sha256-ok",
        chunkIndex: 0,
        totalChunks: 1,
        totalBytes: 4,
        dataBase64: "A".repeat(SKILL_BLOB_CHUNK_BASE64_MAX_LENGTH + 1),
      }),
    ).toThrow();
  });
});
