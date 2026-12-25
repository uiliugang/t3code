import { assert, describe, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  EnvironmentId,
  IsoDateTime,
  maxSkillDefinitionClock,
  mergeSkillDefinitions,
  mergeTagRegistries,
  ProjectIconColor,
  resolveActiveRepositoryBindings,
  SKILL_BLOB_CHUNK_BYTES,
  SKILL_BLOB_MAX_BYTES,
  SkillDigest,
  SkillId,
  SkillManagerError,
  TagId,
  TagName,
  WS_METHODS,
  type SkillBlobChunk,
  type SkillClock,
  type SkillDefinition,
  type SkillInstallation,
  type SkillPropagationPolicy,
  type SkillRelease,
  type SkillScope,
  type SkillSyncedState,
  type SkillSyncRevocation,
  type TagEntity,
  type TagRegistrySnapshot,
} from "@t3tools/contracts";
import { resolveEffectiveSkills, type LocalSkillPackage } from "@t3tools/shared/effectiveSkills";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  type PreparedConnection,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import { runAtomCommand } from "./runtime.ts";
import {
  createSkillAtoms,
  deriveMergedSkillsRegistry,
  localOnlySkillKey,
  skillReleaseKey,
  type SkillSyncBridgeStatus,
} from "./skills.ts";
import {
  createSkillSyncBridgeCoordinator,
  generateSkillTransferId,
  runSkillSyncBridgeReconciliation,
  type SkillSyncBridgeTransport,
} from "./skillsSync.ts";

const envCoreA = EnvironmentId.make("env-core-a");
const envEdgeB = EnvironmentId.make("env-edge-b");
const envEdgeC = EnvironmentId.make("env-edge-c");
const envLegacy = EnvironmentId.make("env-legacy");
const envReadOnly = EnvironmentId.make("env-readonly");

const FIXED_TIME = IsoDateTime.make("2026-12-25T10:00:00.000Z");

function makeClock(
  physicalMs: number,
  environmentId: EnvironmentId = envCoreA,
  logical = 0,
): SkillClock {
  return { physicalMs, logical, environmentId };
}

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
    createdAt: overrides.createdAt ?? IsoDateTime.make("2026-12-20T00:00:00.000Z"),
    updatedAt: overrides.updatedAt ?? IsoDateTime.make("2026-12-20T00:00:00.000Z"),
    updatedByEnvironmentId: overrides.updatedByEnvironmentId ?? envCoreA,
    deletedAt: overrides.deletedAt ?? null,
    mergedIntoTagId: overrides.mergedIntoTagId ?? null,
  };
}

function makeDefinition(input: {
  readonly id: string;
  readonly name?: string;
  readonly description?: string;
  readonly digest: string;
  readonly baseDigest?: string;
  readonly changeKind?: "manual" | "upstream-auto";
  readonly propagation: SkillPropagationPolicy;
  readonly scope?: SkillScope;
  readonly clockMs?: number;
  readonly updatedBy?: EnvironmentId;
  readonly deletedAt?: IsoDateTime | null;
  readonly metaClock?: SkillClock;
  readonly desiredClock?: SkillClock;
  readonly propagationClock?: SkillClock;
  readonly scopeClock?: SkillClock;
  readonly deletedClock?: SkillClock;
}): SkillDefinition {
  const by = input.updatedBy ?? envCoreA;
  const clock = makeClock(input.clockMs ?? 1_766_600_000_000, by);
  return {
    id: SkillId.make(input.id),
    createdAt: FIXED_TIME,
    createdByEnvironmentId: by,
    meta: {
      value: {
        name: input.name ?? input.id,
        description: input.description ?? `Description for ${input.id}`,
        source: {
          kind: "skills",
          sourceId: "community",
          locator: "org/skills",
          requestedSkill: input.name ?? input.id,
        },
        policy: "notify",
      },
      clock: input.metaClock ?? clock,
    },
    desiredRelease: {
      value: {
        digest: SkillDigest.make(input.digest),
        ...(input.baseDigest !== undefined
          ? { baseDigest: SkillDigest.make(input.baseDigest) }
          : {}),
        changeKind: input.changeKind ?? "manual",
        updatedByEnvironmentId: by,
      },
      clock: input.desiredClock ?? clock,
    },
    propagation: {
      value: input.propagation,
      clock: input.propagationClock ?? clock,
    },
    scope: {
      value: input.scope ?? {
        environments: { mode: "all" },
        tags: { mode: "all" },
      },
      clock: input.scopeClock ?? clock,
    },
    deleted: {
      value: input.deletedAt ?? null,
      clock: input.deletedClock ?? clock,
    },
  };
}

function makeRelease(input: {
  readonly skillId: string;
  readonly digest: string;
  readonly name?: string;
  readonly createdAt?: IsoDateTime;
}): SkillRelease {
  return {
    skillId: SkillId.make(input.skillId),
    digest: SkillDigest.make(input.digest),
    createdAt: input.createdAt ?? FIXED_TIME,
    declaredName: input.name ?? input.skillId,
    description: `Release for ${input.skillId}`,
    capabilities: {
      hasScripts: false,
      hasReferences: false,
      hasHooks: false,
      disableModelInvocation: false,
      userInvocable: true,
      nativeFeaturesRequired: [],
    },
    fileCount: 1,
    totalBytes: 128,
  };
}

function makeInstallation(input: {
  readonly skillId: string;
  readonly environmentId: EnvironmentId;
  readonly status: SkillInstallation["status"];
  readonly installedDigest?: string | null;
  readonly localVersions?: ReadonlyArray<string>;
}): SkillInstallation {
  const installed =
    input.installedDigest === undefined
      ? null
      : input.installedDigest === null
        ? null
        : SkillDigest.make(input.installedDigest);
  return {
    skillId: SkillId.make(input.skillId),
    environmentId: input.environmentId,
    installedDigest: installed,
    actualDigest: installed,
    availableUpstreamDigest: null,
    status: input.status,
    failureReason: null,
    failureDetail: null,
    localVersions: (input.localVersions ?? (installed !== null ? [installed] : [])).map((digest) =>
      SkillDigest.make(digest),
    ),
    cliExports: [],
    lastSyncedAt: FIXED_TIME,
  };
}

describe("runSkillSyncBridgeReconciliation", () => {
  it.effect(
    "Review Focus #3: cold-connect edge host backfills tags before skill metadata and serial 512 KiB chunks, unblocking pending-tags",
    () =>
      Effect.gen(function* () {
        const dcimTag = makeTag({ id: "tag-dcim", name: "dcim", updatedByEnvironmentId: envCoreA });
        const repoKey = "github.com/org/beidou-dcim";
        const dcimBinding = {
          repositoryKey: repoKey,
          tagId: dcimTag.id,
          updatedAt: FIXED_TIME,
          updatedByEnvironmentId: envCoreA,
          deletedAt: null,
        };

        const dcimDigest = SkillDigest.make("sha256-dcim-v1");
        const dcimDef = makeDefinition({
          id: "dcim-deploy",
          name: "dcim-deploy",
          digest: dcimDigest,
          propagation: { mode: "trusted-all" },
          scope: {
            environments: { mode: "all" },
            tags: { mode: "selected", ids: [dcimTag.id] },
          },
          updatedBy: envCoreA,
        });
        const dcimRelease = makeRelease({
          skillId: dcimDef.id,
          digest: dcimDigest,
          name: "dcim-deploy",
        });

        // Before Tag Bridge runs: even if B had the skill package, empty tags keep it pending-tags.
        const beforeTagBridge = resolveEffectiveSkills({
          currentEnvironmentId: envEdgeB,
          peerTrusted: false,
          bridgeOptedIn: true,
          provider: "codex",
          definitions: [dcimDef],
          installationsBySkillId: new Map([
            [
              dcimDef.id,
              makeInstallation({
                skillId: dcimDef.id,
                environmentId: envEdgeB,
                status: "installed",
                installedDigest: dcimDigest,
              }),
            ],
          ]),
          localPackages: [{ release: dcimRelease, packageDir: "/edge-b/skills/dcim-deploy" }],
          tagsById: new Map(),
          repositoryTagIds: [],
        });
        assert.equal(beforeTagBridge.skills[0]?.eligible, false);
        assert.equal(beforeTagBridge.skills[0]?.enabled, false);
        assert.equal(beforeTagBridge.skills[0]?.disabledReason, "pending-tags");

        // Live in-memory state for Core A (seeded) and Edge B (cold connect: zero tags, zero skills, opted-in).
        const tagStores = new Map<EnvironmentId, TagRegistrySnapshot>([
          [envCoreA, { tags: [dcimTag], repositoryTags: [dcimBinding] }],
          [envEdgeB, { tags: [], repositoryTags: [] }],
        ]);
        const skillStores = new Map<EnvironmentId, SkillSyncedState>([
          [
            envCoreA,
            {
              environmentId: envCoreA,
              definitions: [dcimDef],
              installations: [
                makeInstallation({
                  skillId: dcimDef.id,
                  environmentId: envCoreA,
                  status: "installed",
                  installedDigest: dcimDigest,
                }),
              ],
              releases: [dcimRelease],
            },
          ],
          [
            envEdgeB,
            {
              environmentId: envEdgeB,
              definitions: [],
              installations: [],
              releases: [],
            },
          ],
        ]);
        const bridgeOptInByEnv = new Map<EnvironmentId, boolean>([
          [envCoreA, true],
          [envEdgeB, true],
        ]);
        const localPackagesOnB: Array<LocalSkillPackage> = [];

        const chunkPayloads = [
          "CHUNK0_BASE64_PAYLOAD_SENTINEL_AAA",
          "CHUNK1_BASE64_PAYLOAD_SENTINEL_BBB",
          "CHUNK2_BASE64_PAYLOAD_SENTINEL_CCC",
        ] as const;
        const totalBytes = SKILL_BLOB_CHUNK_BYTES * 2 + 1024;
        const stagedChunksByTransfer = new Map<string, Array<SkillBlobChunk>>();

        const timeline: Array<string> = [];
        const emittedStatuses: Array<SkillSyncBridgeStatus> = [];
        let activeChunkOps = 0;
        let maxConcurrentChunkOps = 0;

        const transport: SkillSyncBridgeTransport<SkillManagerError> = {
          tagSyncApply: (environmentId, applyInput) =>
            Effect.sync(() => {
              timeline.push(`tags.syncApply:${environmentId}`);
              const current = tagStores.get(environmentId) ?? { tags: [], repositoryTags: [] };
              const merged = mergeTagRegistries(current, applyInput.payload);
              tagStores.set(environmentId, merged.merged);
              return { changed: merged.changed, snapshot: merged.merged };
            }),
          syncSummary: (environmentId) =>
            Effect.sync(() => {
              timeline.push(`skills.syncSummary:${environmentId}`);
              const state = skillStores.get(environmentId)!;
              return {
                environmentId,
                items: state.definitions
                  .filter((def) => def.propagation.value.mode !== "local-only")
                  .map((def) => ({
                    skillId: def.id,
                    maxClock: maxSkillDefinitionClock(def),
                    desiredDigest: def.desiredRelease.value.digest,
                    deletedAt: def.deleted.value,
                  })),
                skillSyncBridgeOptIn: bridgeOptInByEnv.get(environmentId) ?? false,
              };
            }),
          syncApply: (environmentId, applyInput) =>
            Effect.sync(() => {
              timeline.push(`skills.syncApply:${environmentId}`);
              const state = skillStores.get(environmentId)!;
              const merged = mergeSkillDefinitions(state.definitions, applyInput.definitions);
              const nextInsts = [...state.installations];
              for (const def of merged.changed) {
                if (!nextInsts.some((inst) => inst.skillId === def.id)) {
                  nextInsts.push(
                    makeInstallation({
                      skillId: def.id,
                      environmentId,
                      status: "waiting-transfer",
                      installedDigest: null,
                      localVersions: [],
                    }),
                  );
                }
              }
              skillStores.set(environmentId, {
                ...state,
                definitions: merged.merged,
                installations: nextInsts,
              });
              return {
                changed: { definitions: merged.changed },
                snapshot: { definitions: merged.merged },
                conflicts: merged.conflicts,
                revokedSkillIds: [],
                clockSkewWarnings: 0,
              };
            }),
          blobReadChunk: (environmentId, chunkInput) =>
            Effect.suspend(() => {
              activeChunkOps += 1;
              maxConcurrentChunkOps = Math.max(maxConcurrentChunkOps, activeChunkOps);
              timeline.push(`blobRead:${environmentId}:${chunkInput.chunkIndex}`);
              const chunk: SkillBlobChunk = {
                skillId: chunkInput.skillId,
                digest: chunkInput.digest,
                chunkIndex: chunkInput.chunkIndex,
                totalChunks: chunkPayloads.length,
                totalBytes,
                dataBase64: chunkPayloads[chunkInput.chunkIndex]!,
              };
              return Effect.yieldNow.pipe(
                Effect.map(() => {
                  activeChunkOps -= 1;
                  return chunk;
                }),
              );
            }),
          blobWriteChunk: (environmentId, writeInput) =>
            Effect.suspend(() => {
              activeChunkOps += 1;
              maxConcurrentChunkOps = Math.max(maxConcurrentChunkOps, activeChunkOps);
              timeline.push(`blobWrite:${environmentId}:${writeInput.chunk.chunkIndex}`);
              const received = stagedChunksByTransfer.get(writeInput.transferId) ?? [];
              received.push(writeInput.chunk);
              stagedChunksByTransfer.set(writeInput.transferId, received);
              const completed = received.length === writeInput.chunk.totalChunks;
              if (completed) {
                stagedChunksByTransfer.delete(writeInput.transferId);
                const state = skillStores.get(environmentId)!;
                skillStores.set(environmentId, {
                  ...state,
                  installations: state.installations.map((inst) =>
                    inst.skillId === writeInput.chunk.skillId
                      ? {
                          ...inst,
                          status: "installed",
                          installedDigest: writeInput.chunk.digest,
                          actualDigest: writeInput.chunk.digest,
                          localVersions: [writeInput.chunk.digest],
                        }
                      : inst,
                  ),
                  releases: [dcimRelease],
                });
                localPackagesOnB.push({
                  release: dcimRelease,
                  packageDir: "/edge-b/skills/versions/dcim-deploy/sha256-dcim-v1",
                });
              }
              return Effect.yieldNow.pipe(
                Effect.map(() => {
                  activeChunkOps -= 1;
                  return {
                    completed,
                    receivedChunks: received.length,
                    totalChunks: writeInput.chunk.totalChunks,
                    ...(completed ? { installedDigest: writeInput.chunk.digest } : {}),
                  };
                }),
              );
            }),
          blobAbortTransfer: () => Effect.void,
        };

        const result = yield* runSkillSyncBridgeReconciliation({
          environments: [
            {
              environmentId: envCoreA,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: tagStores.get(envCoreA),
              skillState: skillStores.get(envCoreA),
            },
            {
              environmentId: envEdgeB,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: tagStores.get(envEdgeB),
              skillState: skillStores.get(envEdgeB),
            },
          ],
          transport,
          getSkillState: (envId) => Effect.sync(() => skillStores.get(envId)),
          onStatusChange: (status) => {
            emittedStatuses.push(status);
          },
          generateUuid: () => "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
          now: () => FIXED_TIME,
        });

        // 1. Tag Bridge ran strictly before Skill Summary, Skill Apply, and Chunk Relay.
        assert.equal(timeline[0], `tags.syncApply:${envEdgeB}`);
        const firstSkillRpcIndex = timeline.findIndex((entry) => entry.startsWith("skills."));
        const firstBlobRpcIndex = timeline.findIndex((entry) => entry.startsWith("blob"));
        assert.isTrue(firstSkillRpcIndex > 0);
        assert.isTrue(firstBlobRpcIndex > firstSkillRpcIndex);

        // 2. Strict serial chunk transfer (concurrency === 1) and exact chunk ordering.
        assert.equal(maxConcurrentChunkOps, 1);
        assert.deepEqual(timeline.slice(firstBlobRpcIndex), [
          `blobRead:${envCoreA}:0`,
          `blobWrite:${envEdgeB}:0`,
          `blobRead:${envCoreA}:1`,
          `blobWrite:${envEdgeB}:1`,
          `blobRead:${envCoreA}:2`,
          `blobWrite:${envEdgeB}:2`,
        ]);
        assert.equal(result.completedTransfers.length, 1);
        assert.match(
          result.completedTransfers[0]!.transferId,
          /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/,
        );

        // 3. No chunk base64 bytes ever leak into emitted bridge status objects.
        const serializedStatuses = JSON.stringify(emittedStatuses);
        assert.isFalse(serializedStatuses.includes("dataBase64"));
        for (const payload of chunkPayloads) {
          assert.isFalse(serializedStatuses.includes(payload));
        }
        assert.equal(result.status.running, false);
        assert.equal(result.status.activeTransfer, null);
        assert.deepEqual(result.pendingEnvironmentIds, []);

        // 4. Resolve effective skills on Edge B using B's newly reconciled tags + skill package.
        const bTags = tagStores.get(envEdgeB)!;
        const bTagsById = new Map(bTags.tags.map((tag) => [tag.id, tag] as const));
        const bActiveBindings = resolveActiveRepositoryBindings(bTags);
        const bRepoTagIds = bActiveBindings
          .filter((binding) => binding.repositoryKey === repoKey)
          .map((binding) => binding.tagId);
        const bState = skillStores.get(envEdgeB)!;
        const bEffective = resolveEffectiveSkills({
          currentEnvironmentId: envEdgeB,
          peerTrusted: false,
          bridgeOptedIn: true,
          provider: "codex",
          definitions: bState.definitions,
          installationsBySkillId: new Map(
            bState.installations.map((inst) => [inst.skillId, inst] as const),
          ),
          localPackages: localPackagesOnB,
          tagsById: bTagsById,
          repositoryTagIds: bRepoTagIds,
        });

        assert.equal(bEffective.skills.length, 1);
        assert.equal(bEffective.skills[0]?.skillId, dcimDef.id);
        assert.equal(bEffective.skills[0]?.eligible, true);
        assert.equal(bEffective.skills[0]?.enabled, true);
        assert.equal(bEffective.skills[0]?.disabledReason, undefined);

        // 5. Re-running reconciliation after convergence strictly short-circuits with zero apply/blob RPCs.
        timeline.length = 0;
        const secondPass = yield* runSkillSyncBridgeReconciliation({
          environments: [
            {
              environmentId: envCoreA,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: tagStores.get(envCoreA),
              skillState: skillStores.get(envCoreA),
            },
            {
              environmentId: envEdgeB,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: tagStores.get(envEdgeB),
              skillState: skillStores.get(envEdgeB),
            },
          ],
          transport,
          now: () => FIXED_TIME,
        });
        assert.equal(secondPass.shortCircuited, true);
        assert.deepEqual(timeline, [
          `skills.syncSummary:${envCoreA}`,
          `skills.syncSummary:${envEdgeB}`,
        ]);
      }),
  );

  it.effect(
    "enforces trust opt-in gate, local-only isolation, read-only exclusion, and honest pending state without online source",
    () =>
      Effect.gen(function* () {
        const localOnlyDef = makeDefinition({
          id: "mt-internal-only",
          digest: "d-local",
          propagation: { mode: "local-only", originEnvironmentId: envCoreA },
        });
        const trustedAllDef = makeDefinition({
          id: "community-trusted",
          digest: "d-trusted",
          propagation: { mode: "trusted-all" },
        });
        const selectedForBDef = makeDefinition({
          id: "explicit-edge-b",
          digest: "d-selected-b",
          propagation: { mode: "selected-environments", environmentIds: [envCoreA, envEdgeB] },
        });
        const selectedForCOnlyDef = makeDefinition({
          id: "explicit-edge-c",
          digest: "d-selected-c",
          propagation: { mode: "selected-environments", environmentIds: [envCoreA, envEdgeC] },
        });
        const offlineSourceDef = makeDefinition({
          id: "missing-blob-source",
          digest: "d-offline-only",
          propagation: { mode: "selected-environments", environmentIds: [envCoreA, envEdgeB] },
        });
        const readOnlySkillDef = makeDefinition({
          id: "guest-skill",
          digest: "d-guest",
          propagation: { mode: "trusted-all" },
          updatedBy: envReadOnly,
        });

        const calledRpcByEnv = new Map<EnvironmentId, Array<string>>();
        const recordCall = (envId: EnvironmentId, op: string) => {
          const list = calledRpcByEnv.get(envId) ?? [];
          list.push(op);
          calledRpcByEnv.set(envId, list);
        };
        const pushedDefsToB: Array<SkillId> = [];
        const transferredSkillIds: Array<SkillId> = [];

        const transport: SkillSyncBridgeTransport<SkillManagerError> = {
          tagSyncApply: (envId, input) =>
            Effect.sync(() => {
              recordCall(envId, "tags.syncApply");
              return { changed: input.payload, snapshot: input.payload };
            }),
          syncSummary: (envId) =>
            Effect.sync(() => {
              recordCall(envId, "skills.syncSummary");
              if (envId === envCoreA) {
                return {
                  environmentId: envCoreA,
                  items: [
                    trustedAllDef,
                    selectedForBDef,
                    selectedForCOnlyDef,
                    offlineSourceDef,
                  ].map((def) => ({
                    skillId: def.id,
                    maxClock: maxSkillDefinitionClock(def),
                    desiredDigest: def.desiredRelease.value.digest,
                    deletedAt: def.deleted.value,
                  })),
                  skillSyncBridgeOptIn: true,
                };
              }
              return {
                environmentId: envId,
                items: [],
                // Edge B has NOT opted into trusted-all client bridge and is NOT peer-linked.
                skillSyncBridgeOptIn: false,
              };
            }),
          syncApply: (envId, input) =>
            Effect.sync(() => {
              recordCall(envId, "skills.syncApply");
              if (envId === envEdgeB) {
                pushedDefsToB.push(...input.definitions.map((def) => def.id));
              }
              return {
                changed: { definitions: input.definitions },
                snapshot: { definitions: input.definitions },
                conflicts: [],
                revokedSkillIds: [],
                clockSkewWarnings: 0,
              };
            }),
          blobReadChunk: (envId, input) =>
            Effect.sync(() => {
              recordCall(envId, `blobRead:${input.skillId}`);
              return {
                skillId: input.skillId,
                digest: input.digest,
                chunkIndex: 0,
                totalChunks: 1,
                totalBytes: 16,
                dataBase64: "QQ==",
              };
            }),
          blobWriteChunk: (envId, input) =>
            Effect.sync(() => {
              recordCall(envId, `blobWrite:${input.chunk.skillId}`);
              transferredSkillIds.push(input.chunk.skillId);
              return {
                completed: true,
                receivedChunks: 1,
                totalChunks: 1,
                installedDigest: input.chunk.digest,
              };
            }),
          blobAbortTransfer: () => Effect.void,
        };

        const result = yield* runSkillSyncBridgeReconciliation({
          environments: [
            {
              environmentId: envCoreA,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: {
                environmentId: envCoreA,
                definitions: [
                  localOnlyDef,
                  trustedAllDef,
                  selectedForBDef,
                  selectedForCOnlyDef,
                  offlineSourceDef,
                ],
                installations: [
                  makeInstallation({
                    skillId: localOnlyDef.id,
                    environmentId: envCoreA,
                    status: "installed",
                    installedDigest: "d-local",
                  }),
                  makeInstallation({
                    skillId: trustedAllDef.id,
                    environmentId: envCoreA,
                    status: "installed",
                    installedDigest: "d-trusted",
                  }),
                  makeInstallation({
                    skillId: selectedForBDef.id,
                    environmentId: envCoreA,
                    status: "installed",
                    installedDigest: "d-selected-b",
                  }),
                  makeInstallation({
                    skillId: selectedForCOnlyDef.id,
                    environmentId: envCoreA,
                    status: "installed",
                    installedDigest: "d-selected-c",
                  }),
                  // Core A has metadata for offlineSourceDef, but does NOT hold its package digest locally.
                  makeInstallation({
                    skillId: offlineSourceDef.id,
                    environmentId: envCoreA,
                    status: "metadata-only",
                    installedDigest: null,
                    localVersions: [],
                  }),
                ],
                releases: [],
              },
            },
            {
              environmentId: envEdgeB,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              peerTrusted: false,
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: {
                environmentId: envEdgeB,
                definitions: [],
                installations: [],
                releases: [],
              },
            },
            {
              // Read-only guest: lacks both AuthOrchestrationOperateScope and AuthProvidersManageScope.
              environmentId: envReadOnly,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: false,
              hasSkillManagePermission: false,
              tagSnapshot: {
                tags: [makeTag({ id: "t-guest", name: "Guest" })],
                repositoryTags: [],
              },
              skillState: {
                environmentId: envReadOnly,
                definitions: [readOnlySkillDef],
                installations: [
                  makeInstallation({
                    skillId: readOnlySkillDef.id,
                    environmentId: envReadOnly,
                    status: "installed",
                    installedDigest: "d-guest",
                  }),
                ],
                releases: [],
              },
            },
          ],
          transport,
          now: () => FIXED_TIME,
        });

        // Un-opted-in non-peer Edge B receives ONLY selected-environments naming B (never trusted-all, local-only, or C-only).
        assert.deepEqual(pushedDefsToB, [selectedForBDef.id, offlineSourceDef.id]);
        assert.deepEqual(transferredSkillIds, [selectedForBDef.id]);

        // Read-only environment is NEVER touched as Tag or Skill Bridge source or target.
        assert.equal(calledRpcByEnv.get(envReadOnly), undefined);
        assert.equal(result.environmentReports.get(envReadOnly)?.eligibleForSkillSync, false);
        assert.equal(result.environmentReports.get(envReadOnly)?.eligibleForTagSync, false);

        // Skill with no online package holder remains honestly pending instead of pretending installed.
        assert.deepEqual(result.pendingTransfers, [
          {
            skillId: offlineSourceDef.id,
            digest: SkillDigest.make("d-offline-only"),
            targetEnvironmentId: envEdgeB,
          },
        ]);
        assert.deepEqual(result.pendingEnvironmentIds, [envEdgeB]);
      }),
  );

  it.effect(
    "skips legacy servers without capabilities.skillSync with zero skill sync RPCs and reports legacyServer: true",
    () =>
      Effect.gen(function* () {
        const legacyCalls: Array<string> = [];
        const transport: SkillSyncBridgeTransport<SkillManagerError> = {
          tagSyncApply: (envId, input) =>
            Effect.sync(() => {
              if (envId === envLegacy) legacyCalls.push("tags.syncApply");
              return { changed: input.payload, snapshot: input.payload };
            }),
          syncSummary: (envId) =>
            Effect.sync(() => {
              if (envId === envLegacy) legacyCalls.push("skills.syncSummary");
              return { environmentId: envId, items: [], skillSyncBridgeOptIn: true };
            }),
          syncApply: (envId) =>
            Effect.sync(() => {
              if (envId === envLegacy) legacyCalls.push("skills.syncApply");
              return {
                changed: { definitions: [] },
                snapshot: { definitions: [] },
                conflicts: [],
                revokedSkillIds: [],
                clockSkewWarnings: 0,
              };
            }),
          blobReadChunk: (envId) =>
            Effect.sync(() => {
              if (envId === envLegacy) legacyCalls.push("skills.blobReadChunk");
              return {
                skillId: SkillId.make("unused"),
                digest: SkillDigest.make("d1"),
                chunkIndex: 0,
                totalChunks: 1,
                totalBytes: 1,
                dataBase64: "AA==",
              };
            }),
          blobWriteChunk: (envId) =>
            Effect.sync(() => {
              if (envId === envLegacy) legacyCalls.push("skills.blobWriteChunk");
              return { completed: true, receivedChunks: 1, totalChunks: 1 };
            }),
          blobAbortTransfer: (envId) =>
            Effect.sync(() => {
              if (envId === envLegacy) legacyCalls.push("skills.blobAbortTransfer");
            }),
        };

        const result = yield* runSkillSyncBridgeReconciliation({
          environments: [
            {
              environmentId: envCoreA,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: { tags: [], repositoryTags: [] },
            },
            {
              environmentId: envLegacy,
              capabilities: { repositoryTags: true, skillSync: false },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: { tags: [], repositoryTags: [] },
            },
          ],
          transport,
          now: () => FIXED_TIME,
        });

        assert.deepEqual(legacyCalls, []);
        assert.deepEqual(result.legacyEnvironmentIds, [envLegacy]);
        assert.deepEqual(result.status.legacyEnvironmentIds, [envLegacy]);
        assert.equal(result.environmentReports.get(envLegacy)?.legacyServer, true);
        assert.equal(result.environmentReports.get(envCoreA)?.legacyServer, false);
      }),
  );

  it.effect(
    "replays snapshot.revocations back to source environment and aborts target chunk transfer on chunk failure",
    () =>
      Effect.gen(function* () {
        // 1. Offline revocation symmetric replay:
        //    Edge B still holds `sk-revoked` (selected [A, B], clock=10); Core A tightened it to
        //    local-only(A) (clock=20). When B pushes stale def to A, A returns snapshot.revocations,
        //    and the bridge immediately replays those revocations back to B.
        const revokedSkillId = SkillId.make("sk-revoked");
        const staleOnB = makeDefinition({
          id: revokedSkillId,
          digest: "d-rev-1",
          propagation: { mode: "selected-environments", environmentIds: [envCoreA, envEdgeB] },
          clockMs: 1_766_600_010_000,
          updatedBy: envCoreA,
        });
        const tightenedOnA = makeDefinition({
          id: revokedSkillId,
          digest: "d-rev-1",
          propagation: { mode: "local-only", originEnvironmentId: envCoreA },
          clockMs: 1_766_600_020_000,
          updatedBy: envCoreA,
        });
        const revocation: SkillSyncRevocation = {
          skillId: revokedSkillId,
          clock: tightenedOnA.propagation.clock,
          revokedAt: FIXED_TIME,
        };

        // 2. Failing multi-chunk skill `sk-chunk-fail` where chunk 1 fails on write -> must call blobAbortTransfer.
        const failingSkillId = SkillId.make("sk-chunk-fail");
        const failingDigest = SkillDigest.make("d-chunk-fail");
        const failingDef = makeDefinition({
          id: failingSkillId,
          digest: failingDigest,
          propagation: { mode: "trusted-all" },
          clockMs: 1_766_600_030_000,
          updatedBy: envCoreA,
        });

        const replayedToB: Array<ReadonlyArray<SkillSyncRevocation>> = [];
        const abortedTransfers: Array<{
          readonly envId: EnvironmentId;
          readonly transferId: string;
        }> = [];
        let observedTransferId: string | null = null;

        const transport: SkillSyncBridgeTransport<SkillManagerError> = {
          tagSyncApply: (_envId, input) =>
            Effect.succeed({ changed: input.payload, snapshot: input.payload }),
          syncSummary: (envId) =>
            Effect.succeed({
              environmentId: envId,
              items:
                envId === envCoreA
                  ? [
                      {
                        skillId: failingSkillId,
                        maxClock: maxSkillDefinitionClock(failingDef),
                        desiredDigest: failingDigest,
                        deletedAt: null,
                      },
                    ]
                  : [
                      {
                        skillId: revokedSkillId,
                        maxClock: maxSkillDefinitionClock(staleOnB),
                        desiredDigest: SkillDigest.make("d-rev-1"),
                        deletedAt: null,
                      },
                      {
                        skillId: failingSkillId,
                        maxClock: maxSkillDefinitionClock(failingDef),
                        desiredDigest: failingDigest,
                        deletedAt: null,
                      },
                    ],
              skillSyncBridgeOptIn: true,
            }),
          syncApply: (envId, input) =>
            Effect.sync(() => {
              if (
                envId === envCoreA &&
                input.definitions.some((def) => def.id === revokedSkillId)
              ) {
                return {
                  changed: { definitions: [] },
                  snapshot: { definitions: [], revocations: [revocation] },
                  conflicts: [],
                  revokedSkillIds: [],
                  clockSkewWarnings: 0,
                };
              }
              if (envId === envEdgeB && input.revocations !== undefined) {
                replayedToB.push(input.revocations);
                return {
                  changed: { definitions: [] },
                  snapshot: { definitions: [] },
                  conflicts: [],
                  revokedSkillIds: input.revocations.map((rev) => rev.skillId),
                  clockSkewWarnings: 0,
                };
              }
              return {
                changed: { definitions: input.definitions },
                snapshot: { definitions: input.definitions },
                conflicts: [],
                revokedSkillIds: [],
                clockSkewWarnings: 0,
              };
            }),
          blobReadChunk: (_envId, input) =>
            Effect.succeed({
              skillId: input.skillId,
              digest: input.digest,
              chunkIndex: input.chunkIndex,
              totalChunks: 3,
              totalBytes: SKILL_BLOB_CHUNK_BYTES * 2 + 64,
              dataBase64: "QUFB",
            }),
          blobWriteChunk: (_envId, input) => {
            observedTransferId = input.transferId;
            if (input.chunk.chunkIndex === 1) {
              return Effect.fail(
                new SkillManagerError({
                  operation: "writeBlobChunk",
                  reason: "io",
                  diagnostics: "simulated write error on chunk 2",
                }),
              );
            }
            return Effect.succeed({
              completed: false,
              receivedChunks: input.chunk.chunkIndex + 1,
              totalChunks: input.chunk.totalChunks,
            });
          },
          blobAbortTransfer: (envId, input) =>
            Effect.sync(() => {
              abortedTransfers.push({ envId, transferId: input.transferId });
            }),
        };

        const result = yield* runSkillSyncBridgeReconciliation({
          environments: [
            {
              environmentId: envCoreA,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: {
                environmentId: envCoreA,
                definitions: [tightenedOnA, failingDef],
                installations: [
                  makeInstallation({
                    skillId: failingSkillId,
                    environmentId: envCoreA,
                    status: "installed",
                    installedDigest: failingDigest,
                  }),
                ],
                releases: [],
              },
            },
            {
              environmentId: envEdgeB,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: {
                environmentId: envEdgeB,
                definitions: [staleOnB, failingDef],
                installations: [
                  makeInstallation({
                    skillId: revokedSkillId,
                    environmentId: envEdgeB,
                    status: "installed",
                    installedDigest: "d-rev-1",
                  }),
                  makeInstallation({
                    skillId: failingSkillId,
                    environmentId: envEdgeB,
                    status: "waiting-transfer",
                    installedDigest: null,
                    localVersions: [],
                  }),
                ],
                releases: [],
              },
            },
          ],
          transport,
          onError: () => Effect.void,
          generateUuid: () => "12345678-1234-4123-8123-1234567890ab",
          now: () => FIXED_TIME,
        });

        assert.deepEqual(replayedToB, [[revocation]]);
        assert.equal(result.replayedRevocations.length, 1);
        assert.equal(result.replayedRevocations[0]?.sourceEnvironmentId, envEdgeB);
        assert.equal(result.replayedRevocations[0]?.targetEnvironmentId, envCoreA);

        // Chunk 2 failure triggered blobAbortTransfer with the exact transferId and cleaned activeTransfer.
        assert.equal(abortedTransfers.length, 1);
        assert.equal(abortedTransfers[0]?.envId, envEdgeB);
        assert.equal(abortedTransfers[0]?.transferId, observedTransferId);
        assert.equal(result.status.activeTransfer, null);
        assert.equal(result.status.running, false);
        assert.deepEqual(result.pendingEnvironmentIds, [envEdgeB]);
        assert.isTrue(result.failures.some((failure) => failure.stage === "blob-transfer"));
      }),
  );

  it("generates path-safe transfer IDs matching SKILL_SAFE_SEGMENT_PATTERN", () => {
    const id = generateSkillTransferId(() => "../bad/seg:ment?123");
    expect(id).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/);
  });

  it.effect(
    "B1: 3-node offline revocation converges in one pass without resurrection or blob transfer for local-only and selected-environments",
    () =>
      Effect.gen(function* () {
        const localOnlyTightenedId = SkillId.make("sk-tightened-local");
        const selectedTightenedId = SkillId.make("sk-tightened-selected");

        const staleLocalA = makeDefinition({
          id: localOnlyTightenedId,
          digest: "d-t1",
          propagation: { mode: "trusted-all" },
          clockMs: 1_766_600_010_000,
          updatedBy: envCoreA,
        });
        const staleSelectedA = makeDefinition({
          id: selectedTightenedId,
          digest: "d-t2",
          propagation: { mode: "trusted-all" },
          clockMs: 1_766_600_010_000,
          updatedBy: envCoreA,
        });
        const tightenedLocalC = makeDefinition({
          id: localOnlyTightenedId,
          digest: "d-t1",
          propagation: { mode: "local-only", originEnvironmentId: envEdgeC },
          clockMs: 1_766_600_020_000,
          updatedBy: envEdgeC,
        });
        const tightenedSelectedC = makeDefinition({
          id: selectedTightenedId,
          digest: "d-t2",
          propagation: { mode: "selected-environments", environmentIds: [envEdgeC] },
          clockMs: 1_766_600_020_000,
          updatedBy: envEdgeC,
        });

        const stores = new Map<EnvironmentId, SkillSyncedState>([
          [
            envCoreA,
            {
              environmentId: envCoreA,
              definitions: [staleLocalA, staleSelectedA],
              installations: [
                makeInstallation({
                  skillId: localOnlyTightenedId,
                  environmentId: envCoreA,
                  status: "installed",
                  installedDigest: "d-t1",
                }),
                makeInstallation({
                  skillId: selectedTightenedId,
                  environmentId: envCoreA,
                  status: "installed",
                  installedDigest: "d-t2",
                }),
              ],
              releases: [],
            },
          ],
          [
            envEdgeB,
            {
              environmentId: envEdgeB,
              definitions: [staleLocalA, staleSelectedA],
              installations: [
                makeInstallation({
                  skillId: localOnlyTightenedId,
                  environmentId: envEdgeB,
                  status: "installed",
                  installedDigest: "d-t1",
                }),
                makeInstallation({
                  skillId: selectedTightenedId,
                  environmentId: envEdgeB,
                  status: "installed",
                  installedDigest: "d-t2",
                }),
              ],
              releases: [],
            },
          ],
          [
            envEdgeC,
            {
              environmentId: envEdgeC,
              definitions: [tightenedLocalC, tightenedSelectedC],
              installations: [
                makeInstallation({
                  skillId: localOnlyTightenedId,
                  environmentId: envEdgeC,
                  status: "installed",
                  installedDigest: "d-t1",
                }),
                makeInstallation({
                  skillId: selectedTightenedId,
                  environmentId: envEdgeC,
                  status: "installed",
                  installedDigest: "d-t2",
                }),
              ],
              releases: [],
            },
          ],
        ]);

        const applyCalls: Array<{
          readonly envId: EnvironmentId;
          readonly defIds: ReadonlyArray<SkillId>;
          readonly revokedIds: ReadonlyArray<SkillId>;
          readonly hasLocalOnlyOutbound: boolean;
        }> = [];
        let blobRpcCount = 0;

        const transport: SkillSyncBridgeTransport<SkillManagerError> = {
          tagSyncApply: (_envId, input) =>
            Effect.succeed({ changed: input.payload, snapshot: input.payload }),
          syncSummary: (envId) =>
            Effect.sync(() => {
              const state = stores.get(envId)!;
              return {
                environmentId: envId,
                items: state.definitions
                  .filter((def) => def.propagation.value.mode !== "local-only")
                  .map((def) => ({
                    skillId: def.id,
                    maxClock: maxSkillDefinitionClock(def),
                    desiredDigest: def.desiredRelease.value.digest,
                    deletedAt: def.deleted.value,
                  })),
                skillSyncBridgeOptIn: true,
              };
            }),
          syncApply: (envId, input) =>
            Effect.sync(() => {
              applyCalls.push({
                envId,
                defIds: input.definitions.map((d) => d.id),
                revokedIds: (input.revocations ?? []).map((r) => r.skillId),
                hasLocalOnlyOutbound: input.definitions.some(
                  (d) => d.propagation.value.mode === "local-only",
                ),
              });
              const current = stores.get(envId)!;
              const revokedSet = new Set((input.revocations ?? []).map((r) => r.skillId));
              const remainingDefs = current.definitions.filter((d) => !revokedSet.has(d.id));
              const merged = mergeSkillDefinitions(remainingDefs, input.definitions);
              const remainingIds = new Set(merged.merged.map((d) => d.id));
              stores.set(envId, {
                ...current,
                definitions: merged.merged,
                installations: current.installations.filter((i) => remainingIds.has(i.skillId)),
              });
              return {
                changed: { definitions: merged.changed },
                snapshot: { definitions: merged.merged },
                conflicts: merged.conflicts,
                revokedSkillIds: Array.from(revokedSet),
                clockSkewWarnings: 0,
              };
            }),
          blobReadChunk: () => {
            blobRpcCount += 1;
            return Effect.die(new Error("blobReadChunk must not run"));
          },
          blobWriteChunk: () => {
            blobRpcCount += 1;
            return Effect.die(new Error("blobWriteChunk must not run"));
          },
          blobAbortTransfer: () => Effect.void,
        };

        const makeEnvInputs = () =>
          [envCoreA, envEdgeB, envEdgeC].map((envId) => ({
            environmentId: envId,
            capabilities: { repositoryTags: true, skillSync: true },
            hasTagWritePermission: true,
            hasSkillManagePermission: true,
            tagSnapshot: { tags: [], repositoryTags: [] },
            skillState: stores.get(envId),
          }));

        const pass1 = yield* runSkillSyncBridgeReconciliation({
          environments: makeEnvInputs(),
          transport,
          now: () => FIXED_TIME,
        });

        assert.equal(pass1.shortCircuited, false);
        assert.equal(blobRpcCount, 0);
        assert.deepEqual(stores.get(envCoreA)?.definitions, []);
        assert.deepEqual(stores.get(envEdgeB)?.definitions, []);
        assert.deepEqual(
          stores.get(envEdgeC)?.definitions.map((d) => d.id),
          [localOnlyTightenedId, selectedTightenedId],
        );
        // Zero forward definition pushes and zero local-only leakage.
        assert.isTrue(applyCalls.every((call) => call.defIds.length === 0));
        assert.isTrue(applyCalls.every((call) => !call.hasLocalOnlyOutbound));
        assert.deepEqual(
          applyCalls.map((call) => ({ envId: call.envId, revokedIds: call.revokedIds })),
          [
            { envId: envCoreA, revokedIds: [localOnlyTightenedId, selectedTightenedId] },
            { envId: envEdgeB, revokedIds: [localOnlyTightenedId, selectedTightenedId] },
          ],
        );

        // Second pass converges with zero apply/blob RPCs.
        applyCalls.length = 0;
        const pass2 = yield* runSkillSyncBridgeReconciliation({
          environments: makeEnvInputs(),
          transport,
          now: () => FIXED_TIME,
        });
        assert.equal(pass2.shortCircuited, true);
        assert.equal(applyCalls.length, 0);
        assert.equal(blobRpcCount, 0);
      }),
  );

  it.effect(
    "B1: replays server-returned snapshot.revocations to all stale environments in 3-node topology without resurrection",
    () =>
      Effect.gen(function* () {
        const revokedId = SkillId.make("sk-server-revoked");
        const staleDef = makeDefinition({
          id: revokedId,
          digest: "d-srv-rev",
          propagation: { mode: "trusted-all" },
          clockMs: 1_766_600_010_000,
          updatedBy: envCoreA,
        });
        const serverRevocation: SkillSyncRevocation = {
          skillId: revokedId,
          clock: makeClock(1_766_600_020_000, envEdgeC),
          revokedAt: FIXED_TIME,
        };

        const stores = new Map<EnvironmentId, SkillSyncedState>([
          [
            envCoreA,
            {
              environmentId: envCoreA,
              definitions: [staleDef],
              installations: [
                makeInstallation({
                  skillId: revokedId,
                  environmentId: envCoreA,
                  status: "installed",
                  installedDigest: "d-srv-rev",
                }),
              ],
              releases: [],
            },
          ],
          [
            envEdgeB,
            {
              environmentId: envEdgeB,
              definitions: [staleDef],
              installations: [
                makeInstallation({
                  skillId: revokedId,
                  environmentId: envEdgeB,
                  status: "installed",
                  installedDigest: "d-srv-rev",
                }),
              ],
              releases: [],
            },
          ],
          [
            envEdgeC,
            {
              // Client memory for C does not expose the tightened local-only def; C's server returns snapshot.revocations on syncApply.
              environmentId: envEdgeC,
              definitions: [],
              installations: [],
              releases: [],
            },
          ],
        ]);

        const forwardPushTargets: Array<EnvironmentId> = [];
        const revokedTargets: Array<EnvironmentId> = [];
        const transport: SkillSyncBridgeTransport<SkillManagerError> = {
          tagSyncApply: (_envId, input) =>
            Effect.succeed({ changed: input.payload, snapshot: input.payload }),
          syncSummary: (envId) =>
            Effect.sync(() => ({
              environmentId: envId,
              items: stores.get(envId)!.definitions.map((d) => ({
                skillId: d.id,
                maxClock: maxSkillDefinitionClock(d),
                desiredDigest: d.desiredRelease.value.digest,
                deletedAt: d.deleted.value,
              })),
              skillSyncBridgeOptIn: true,
            })),
          syncApply: (envId, input) =>
            Effect.sync(() => {
              if (envId === envEdgeC && input.definitions.some((d) => d.id === revokedId)) {
                forwardPushTargets.push(envId);
                return {
                  changed: { definitions: [] },
                  snapshot: { definitions: [], revocations: [serverRevocation] },
                  conflicts: [],
                  revokedSkillIds: [],
                  clockSkewWarnings: 0,
                };
              }
              if ((input.revocations?.length ?? 0) > 0) {
                revokedTargets.push(envId);
                const current = stores.get(envId)!;
                const revokedSet = new Set(input.revocations!.map((r) => r.skillId));
                stores.set(envId, {
                  ...current,
                  definitions: current.definitions.filter((d) => !revokedSet.has(d.id)),
                  installations: current.installations.filter((i) => !revokedSet.has(i.skillId)),
                });
                return {
                  changed: { definitions: [] },
                  snapshot: { definitions: [] },
                  conflicts: [],
                  revokedSkillIds: Array.from(revokedSet),
                  clockSkewWarnings: 0,
                };
              }
              forwardPushTargets.push(envId);
              return {
                changed: { definitions: input.definitions },
                snapshot: { definitions: input.definitions },
                conflicts: [],
                revokedSkillIds: [],
                clockSkewWarnings: 0,
              };
            }),
          blobReadChunk: () => Effect.die(new Error("no blob read expected")),
          blobWriteChunk: () => Effect.die(new Error("no blob write expected")),
          blobAbortTransfer: () => Effect.void,
        };

        const result = yield* runSkillSyncBridgeReconciliation({
          environments: [envCoreA, envEdgeB, envEdgeC].map((envId) => ({
            environmentId: envId,
            capabilities: { repositoryTags: true, skillSync: true },
            hasTagWritePermission: true,
            hasSkillManagePermission: true,
            tagSnapshot: { tags: [], repositoryTags: [] },
            skillState: stores.get(envId),
          })),
          transport,
          now: () => FIXED_TIME,
        });

        // A pushed to C -> C revoked A; B did NOT resurrect A (blocked by revokedClockByEnvAndSkill),
        // then B pushed to C -> C authoritatively revoked B in the same round.
        assert.deepEqual(forwardPushTargets, [envEdgeC, envEdgeC]);
        assert.deepEqual(revokedTargets, [envCoreA, envEdgeB]);
        assert.deepEqual(stores.get(envCoreA)?.definitions, []);
        assert.deepEqual(stores.get(envEdgeB)?.definitions, []);
        assert.equal(result.replayedRevocations.length, 2);
      }),
  );

  it.effect(
    "B1/M2: never broadcasts a caller-specific revocation to an authorized selected-environment peer, and never overwrites server-rejected trusted-all upgrades",
    () =>
      Effect.gen(function* () {
        const selectedSkillId = SkillId.make("sk-selected-keep-b");
        const oldSelected = makeDefinition({
          id: selectedSkillId,
          digest: "d-sel-1",
          propagation: {
            mode: "selected-environments",
            environmentIds: [envCoreA, envEdgeB, envEdgeC],
          },
          clockMs: 1_766_600_010_000,
          updatedBy: envEdgeC,
        });
        const tightenedKeepB = makeDefinition({
          id: selectedSkillId,
          digest: "d-sel-1",
          propagation: {
            mode: "selected-environments",
            environmentIds: [envEdgeB, envEdgeC],
          },
          clockMs: 1_766_600_020_000,
          updatedBy: envEdgeC,
        });
        const revokeAOnly: SkillSyncRevocation = {
          skillId: selectedSkillId,
          clock: tightenedKeepB.propagation.clock,
          revokedAt: IsoDateTime.make("2026-12-25T16:10:00.000Z"),
        };

        // Also test Major #1: B holds existing trusted-all v1; A pushes v2, B's server rejects v2
        // (returning snapshot:[v1] for sk-reject-snap and snapshot:[] for sk-reject-empty).
        const rejectSnapId = SkillId.make("sk-reject-snap");
        const rejectEmptyId = SkillId.make("sk-reject-empty");
        const rejectSnapV1 = makeDefinition({
          id: rejectSnapId,
          digest: "d-rs-1",
          propagation: { mode: "trusted-all" },
          clockMs: 1_766_600_010_000,
          updatedBy: envCoreA,
        });
        const rejectSnapV2 = makeDefinition({
          id: rejectSnapId,
          digest: "d-rs-2",
          propagation: { mode: "trusted-all" },
          clockMs: 1_766_600_020_000,
          updatedBy: envCoreA,
        });
        const rejectEmptyV1 = makeDefinition({
          id: rejectEmptyId,
          digest: "d-re-1",
          propagation: { mode: "trusted-all" },
          clockMs: 1_766_600_010_000,
          updatedBy: envCoreA,
        });
        const rejectEmptyV2 = makeDefinition({
          id: rejectEmptyId,
          digest: "d-re-2",
          propagation: { mode: "trusted-all" },
          clockMs: 1_766_600_020_000,
          updatedBy: envCoreA,
        });

        const stores = new Map<EnvironmentId, SkillSyncedState>([
          [
            envCoreA,
            {
              environmentId: envCoreA,
              definitions: [oldSelected, rejectSnapV2, rejectEmptyV2],
              installations: [
                makeInstallation({
                  skillId: selectedSkillId,
                  environmentId: envCoreA,
                  status: "installed",
                  installedDigest: "d-sel-1",
                }),
                makeInstallation({
                  skillId: rejectSnapId,
                  environmentId: envCoreA,
                  status: "installed",
                  installedDigest: "d-rs-2",
                }),
                makeInstallation({
                  skillId: rejectEmptyId,
                  environmentId: envCoreA,
                  status: "installed",
                  installedDigest: "d-re-2",
                }),
              ],
              releases: [],
            },
          ],
          [
            envEdgeB,
            {
              environmentId: envEdgeB,
              definitions: [oldSelected, rejectSnapV1, rejectEmptyV1],
              installations: [
                makeInstallation({
                  skillId: selectedSkillId,
                  environmentId: envEdgeB,
                  status: "installed",
                  installedDigest: "d-sel-1",
                }),
                makeInstallation({
                  skillId: rejectSnapId,
                  environmentId: envEdgeB,
                  status: "installed",
                  installedDigest: "d-rs-1",
                }),
                makeInstallation({
                  skillId: rejectEmptyId,
                  environmentId: envEdgeB,
                  status: "installed",
                  installedDigest: "d-re-1",
                }),
              ],
              releases: [],
            },
          ],
          [
            envEdgeC,
            {
              // Client memory for C does not yet have tightenedKeepB (e.g. lagging subscription),
              // while C already holds the installed package locally.
              environmentId: envEdgeC,
              definitions: [],
              installations: [
                makeInstallation({
                  skillId: selectedSkillId,
                  environmentId: envEdgeC,
                  status: "installed",
                  installedDigest: "d-sel-1",
                }),
              ],
              releases: [],
            },
          ],
        ]);

        const blobReads: Array<string> = [];
        const transport: SkillSyncBridgeTransport<SkillManagerError> = {
          tagSyncApply: (_envId, input) =>
            Effect.succeed({ changed: input.payload, snapshot: input.payload }),
          syncSummary: (envId) =>
            Effect.sync(() => ({
              environmentId: envId,
              items: stores.get(envId)!.definitions.map((d) => ({
                skillId: d.id,
                maxClock: maxSkillDefinitionClock(d),
                desiredDigest: d.desiredRelease.value.digest,
                deletedAt: d.deleted.value,
              })),
              // Pretend B's summary initially says opted-in, while B's server rejects trusted-all updates.
              skillSyncBridgeOptIn: true,
            })),
          syncApply: (envId, input) =>
            Effect.sync(() => {
              const current = stores.get(envId)!;
              if ((input.revocations?.length ?? 0) > 0) {
                const revokedSet = new Set(input.revocations!.map((r) => r.skillId));
                stores.set(envId, {
                  ...current,
                  definitions: current.definitions.filter((d) => !revokedSet.has(d.id)),
                  installations: current.installations.filter((i) => !revokedSet.has(i.skillId)),
                });
                return {
                  changed: { definitions: [] },
                  snapshot: { definitions: [] },
                  conflicts: [],
                  revokedSkillIds: Array.from(revokedSet),
                  clockSkewWarnings: 0,
                };
              }
              if (envId === envEdgeC && input.definitions.some((d) => d.id === selectedSkillId)) {
                if (input.sourceEnvironmentId === envCoreA) {
                  // C revokes A only; snapshot omits selectedSkillId for A.
                  return {
                    changed: { definitions: [] },
                    snapshot: { definitions: [], revocations: [revokeAOnly] },
                    conflicts: [],
                    revokedSkillIds: [],
                    clockSkewWarnings: 0,
                  };
                }
                if (input.sourceEnvironmentId === envEdgeB) {
                  // C keeps B and returns the tightened definition authorizing [B, C].
                  return {
                    changed: { definitions: [] },
                    snapshot: { definitions: [tightenedKeepB] },
                    conflicts: [],
                    revokedSkillIds: [],
                    clockSkewWarnings: 0,
                  };
                }
              }
              if (envId === envEdgeB) {
                // Simulate B's server rejecting trusted-all upgrades (one returns old v1 snapshot, one returns empty).
                const acceptedNonTrusted = input.definitions.filter(
                  (d) => d.id !== rejectSnapId && d.id !== rejectEmptyId,
                );
                const merged = mergeSkillDefinitions(current.definitions, acceptedNonTrusted);
                stores.set(envId, { ...current, definitions: merged.merged });
                return {
                  changed: { definitions: merged.changed },
                  snapshot: {
                    definitions: merged.merged.filter((d) => d.id !== rejectEmptyId),
                  },
                  conflicts: [],
                  revokedSkillIds: [],
                  clockSkewWarnings: 0,
                };
              }
              const merged = mergeSkillDefinitions(current.definitions, input.definitions);
              stores.set(envId, { ...current, definitions: merged.merged });
              return {
                changed: { definitions: merged.changed },
                snapshot: { definitions: merged.merged },
                conflicts: [],
                revokedSkillIds: [],
                clockSkewWarnings: 0,
              };
            }),
          blobReadChunk: (_envId, input) => {
            blobReads.push(`${input.skillId}@${input.digest}`);
            return Effect.die(new Error(`unexpected blob read: ${input.skillId}@${input.digest}`));
          },
          blobWriteChunk: () => Effect.die(new Error("no blob write expected")),
          blobAbortTransfer: () => Effect.void,
        };

        const result = yield* runSkillSyncBridgeReconciliation({
          environments: [envCoreA, envEdgeB, envEdgeC].map((envId) => ({
            environmentId: envId,
            capabilities: { repositoryTags: true, skillSync: true },
            hasTagWritePermission: true,
            hasSkillManagePermission: true,
            tagSnapshot: { tags: [], repositoryTags: [] },
            skillState: stores.get(envId),
          })),
          transport,
          now: () => FIXED_TIME,
        });

        // A was revoked, while authorized peer B preserved selectedSkillId.
        assert.equal(
          stores.get(envCoreA)?.definitions.find((d) => d.id === selectedSkillId),
          undefined,
        );
        assert.notEqual(
          stores.get(envEdgeB)?.definitions.find((d) => d.id === selectedSkillId),
          undefined,
        );
        assert.equal(result.replayedRevocations.length, 1);
        assert.equal(result.replayedRevocations[0]?.sourceEnvironmentId, envCoreA);
        assert.equal(result.replayedRevocations[0]?.targetEnvironmentId, envEdgeC);
        // Neither rejected trusted-all upgrade triggered a Stage 4 blob transfer to B.
        assert.deepEqual(blobReads, []);
      }),
  );

  it.effect(
    "B2: retains Stage 3 definitions when async getSkillState lags behind, relaying new blobs without resurrecting revoked skills",
    () =>
      Effect.gen(function* () {
        const newSkillId = SkillId.make("sk-new-async");
        const revokedSkillId = SkillId.make("sk-revoked-async");
        const newDef = makeDefinition({
          id: newSkillId,
          digest: "d-new-async",
          propagation: { mode: "trusted-all" },
          clockMs: 1_766_600_020_000,
          updatedBy: envCoreA,
        });
        const tightenedOnA = makeDefinition({
          id: revokedSkillId,
          digest: "d-rev-async",
          propagation: { mode: "local-only", originEnvironmentId: envCoreA },
          clockMs: 1_766_600_020_000,
          updatedBy: envCoreA,
        });
        const staleOnB = makeDefinition({
          id: revokedSkillId,
          digest: "d-rev-async",
          propagation: { mode: "trusted-all" },
          clockMs: 1_766_600_010_000,
          updatedBy: envCoreA,
        });

        const stateA: SkillSyncedState = {
          environmentId: envCoreA,
          definitions: [newDef, tightenedOnA],
          installations: [
            makeInstallation({
              skillId: newSkillId,
              environmentId: envCoreA,
              status: "installed",
              installedDigest: "d-new-async",
            }),
            makeInstallation({
              skillId: revokedSkillId,
              environmentId: envCoreA,
              status: "installed",
              installedDigest: "d-rev-async",
            }),
          ],
          releases: [],
        };
        // Stale snapshot on B that intentionally never updates during this reconciliation pass.
        const staleStateB: SkillSyncedState = {
          environmentId: envEdgeB,
          definitions: [staleOnB],
          installations: [
            makeInstallation({
              skillId: revokedSkillId,
              environmentId: envEdgeB,
              status: "installed",
              installedDigest: "d-rev-async",
            }),
          ],
          releases: [],
        };

        const transferred: Array<SkillId> = [];
        const transport: SkillSyncBridgeTransport<SkillManagerError> = {
          tagSyncApply: (_envId, input) =>
            Effect.succeed({ changed: input.payload, snapshot: input.payload }),
          syncSummary: (envId) =>
            Effect.succeed({
              environmentId: envId,
              items:
                envId === envCoreA
                  ? [
                      {
                        skillId: newSkillId,
                        maxClock: maxSkillDefinitionClock(newDef),
                        desiredDigest: SkillDigest.make("d-new-async"),
                        deletedAt: null,
                      },
                    ]
                  : [
                      {
                        skillId: revokedSkillId,
                        maxClock: maxSkillDefinitionClock(staleOnB),
                        desiredDigest: SkillDigest.make("d-rev-async"),
                        deletedAt: null,
                      },
                    ],
              skillSyncBridgeOptIn: true,
            }),
          syncApply: (_envId, input) =>
            Effect.succeed({
              changed: { definitions: input.definitions },
              snapshot: { definitions: input.definitions },
              conflicts: [],
              revokedSkillIds: (input.revocations ?? []).map((r) => r.skillId),
              clockSkewWarnings: 0,
            }),
          blobReadChunk: (_envId, input) =>
            Effect.succeed({
              skillId: input.skillId,
              digest: input.digest,
              chunkIndex: 0,
              totalChunks: 1,
              totalBytes: 32,
              dataBase64: "QUFB",
            }),
          blobWriteChunk: (_envId, input) =>
            Effect.sync(() => {
              transferred.push(input.chunk.skillId);
              return {
                completed: true,
                receivedChunks: 1,
                totalChunks: 1,
                installedDigest: input.chunk.digest,
              };
            }),
          blobAbortTransfer: () => Effect.void,
        };

        const result = yield* runSkillSyncBridgeReconciliation({
          environments: [
            {
              environmentId: envCoreA,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: stateA,
            },
            {
              environmentId: envEdgeB,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: staleStateB,
            },
          ],
          transport,
          // Simulate subscription lag: getSkillState keeps returning the stale pre-sync snapshot for B.
          getSkillState: (envId) => Effect.succeed(envId === envCoreA ? stateA : staleStateB),
          now: () => FIXED_TIME,
        });

        assert.deepEqual(transferred, [newSkillId]);
        assert.equal(result.completedTransfers.length, 1);
        assert.equal(result.completedTransfers[0]?.skillId, newSkillId);
        assert.equal(result.replayedRevocations.length, 1);
        assert.deepEqual(
          result.replayedRevocations[0]?.revocations.map((r) => r.skillId),
          [revokedSkillId],
        );
      }),
  );

  it.effect(
    "M1: syncs scope changes even when maxClock/desiredDigest match, and revokes stale shared skill when non-peer source opted out and tightened to local-only",
    () =>
      Effect.gen(function* () {
        const tagId = TagId.make("tag-prod");
        // (a) Same maxClock (100 via desiredRelease) and same desiredDigest, but A updated scope at clock 90 vs B at clock 50.
        const scopeDefA = makeDefinition({
          id: "sk-scope-diff",
          digest: "d-same",
          propagation: { mode: "trusted-all" },
          scope: { environments: { mode: "all" }, tags: { mode: "selected", ids: [tagId] } },
          desiredClock: makeClock(1_766_600_100_000, envCoreA),
          metaClock: makeClock(1_766_600_050_000, envCoreA),
          propagationClock: makeClock(1_766_600_050_000, envCoreA),
          scopeClock: makeClock(1_766_600_090_000, envCoreA),
          deletedClock: makeClock(1_766_600_050_000, envCoreA),
        });
        const scopeDefB = makeDefinition({
          id: "sk-scope-diff",
          digest: "d-same",
          propagation: { mode: "trusted-all" },
          scope: { environments: { mode: "all" }, tags: { mode: "all" } },
          desiredClock: makeClock(1_766_600_100_000, envCoreA),
          metaClock: makeClock(1_766_600_050_000, envCoreA),
          propagationClock: makeClock(1_766_600_050_000, envCoreA),
          scopeClock: makeClock(1_766_600_050_000, envCoreA),
          deletedClock: makeClock(1_766_600_050_000, envCoreA),
        });

        // (b) Non-peer A has skillSyncBridgeOptIn: false and tightened `sk-optout-revoked` to local-only(A)@20; B holds trusted-all@10.
        const localOnlyOnOptOutA = makeDefinition({
          id: "sk-optout-revoked",
          digest: "d-optout",
          propagation: { mode: "local-only", originEnvironmentId: envCoreA },
          clockMs: 1_766_600_020_000,
          updatedBy: envCoreA,
        });
        const staleOnB = makeDefinition({
          id: "sk-optout-revoked",
          digest: "d-optout",
          propagation: { mode: "trusted-all" },
          clockMs: 1_766_600_010_000,
          updatedBy: envCoreA,
        });

        const stores = new Map<EnvironmentId, SkillSyncedState>([
          [
            envCoreA,
            {
              environmentId: envCoreA,
              definitions: [scopeDefA, localOnlyOnOptOutA],
              installations: [
                makeInstallation({
                  skillId: scopeDefA.id,
                  environmentId: envCoreA,
                  status: "installed",
                  installedDigest: "d-same",
                }),
                makeInstallation({
                  skillId: localOnlyOnOptOutA.id,
                  environmentId: envCoreA,
                  status: "installed",
                  installedDigest: "d-optout",
                }),
              ],
              releases: [],
            },
          ],
          [
            envEdgeB,
            {
              environmentId: envEdgeB,
              definitions: [scopeDefB, staleOnB],
              installations: [
                makeInstallation({
                  skillId: scopeDefB.id,
                  environmentId: envEdgeB,
                  status: "installed",
                  installedDigest: "d-same",
                }),
                makeInstallation({
                  skillId: staleOnB.id,
                  environmentId: envEdgeB,
                  status: "installed",
                  installedDigest: "d-optout",
                }),
              ],
              releases: [],
            },
          ],
        ]);

        const transport: SkillSyncBridgeTransport<SkillManagerError> = {
          tagSyncApply: (_envId, input) =>
            Effect.succeed({ changed: input.payload, snapshot: input.payload }),
          syncSummary: (envId) =>
            Effect.sync(() => ({
              environmentId: envId,
              items: stores
                .get(envId)!
                .definitions.filter((d) => d.propagation.value.mode !== "local-only")
                .map((d) => ({
                  skillId: d.id,
                  maxClock: maxSkillDefinitionClock(d),
                  desiredDigest: d.desiredRelease.value.digest,
                  deletedAt: d.deleted.value,
                })),
              // A explicitly disabled bridge opt-in; B opted in.
              skillSyncBridgeOptIn: envId === envEdgeB,
            })),
          syncApply: (envId, input) =>
            Effect.sync(() => {
              const current = stores.get(envId)!;
              const revokedSet = new Set((input.revocations ?? []).map((r) => r.skillId));
              const remaining = current.definitions.filter((d) => !revokedSet.has(d.id));
              const merged = mergeSkillDefinitions(remaining, input.definitions);
              const remainingIds = new Set(merged.merged.map((d) => d.id));
              stores.set(envId, {
                ...current,
                definitions: merged.merged,
                installations: current.installations.filter((i) => remainingIds.has(i.skillId)),
              });
              return {
                changed: { definitions: merged.changed },
                snapshot: { definitions: merged.merged },
                conflicts: merged.conflicts,
                revokedSkillIds: Array.from(revokedSet),
                clockSkewWarnings: 0,
              };
            }),
          blobReadChunk: () => Effect.die(new Error("no blob read expected")),
          blobWriteChunk: () => Effect.die(new Error("no blob write expected")),
          blobAbortTransfer: () => Effect.void,
        };

        const pass1 = yield* runSkillSyncBridgeReconciliation({
          environments: [
            {
              environmentId: envCoreA,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              peerTrusted: false,
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: stores.get(envCoreA),
            },
            {
              environmentId: envEdgeB,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              peerTrusted: false,
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: stores.get(envEdgeB),
            },
          ],
          transport,
          now: () => FIXED_TIME,
        });

        assert.equal(pass1.shortCircuited, false);
        // (a) Scope change landed on B despite identical maxClock/desiredDigest.
        const bScopeDef = stores.get(envEdgeB)?.definitions.find((d) => d.id === scopeDefA.id);
        assert.deepEqual(bScopeDef?.scope.value.tags, { mode: "selected", ids: [tagId] });
        // (b) Stale shared skill on B was revoked even though A had skillSyncBridgeOptIn: false.
        assert.equal(
          stores.get(envEdgeB)?.definitions.some((d) => d.id === staleOnB.id),
          false,
        );

        // Next pass short-circuits cleanly.
        const pass2 = yield* runSkillSyncBridgeReconciliation({
          environments: [
            {
              environmentId: envCoreA,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              peerTrusted: false,
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: stores.get(envCoreA),
            },
            {
              environmentId: envEdgeB,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              peerTrusted: false,
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: stores.get(envEdgeB),
            },
          ],
          transport,
          now: () => FIXED_TIME,
        });
        assert.equal(pass2.shortCircuited, true);
      }),
  );

  it.effect(
    "M2: ignores one-way source peer links and avoids Stage 4 blob relay when target declines a trusted-all definition",
    () =>
      Effect.gen(function* () {
        const trustedDef = makeDefinition({
          id: "sk-oneway-peer",
          digest: "d-oneway",
          propagation: { mode: "trusted-all" },
          updatedBy: envCoreA,
        });
        const appliedToB: Array<SkillId> = [];
        let blobOps = 0;

        const transport: SkillSyncBridgeTransport<SkillManagerError> = {
          tagSyncApply: (_envId, input) =>
            Effect.succeed({ changed: input.payload, snapshot: input.payload }),
          syncSummary: (envId) =>
            Effect.succeed({
              environmentId: envId,
              items:
                envId === envCoreA
                  ? [
                      {
                        skillId: trustedDef.id,
                        maxClock: maxSkillDefinitionClock(trustedDef),
                        desiredDigest: SkillDigest.make("d-oneway"),
                        deletedAt: null,
                      },
                    ]
                  : [],
              // B has NOT opted into client bridge.
              skillSyncBridgeOptIn: false,
            }),
          syncApply: (envId, input) =>
            Effect.sync(() => {
              if (envId === envEdgeB) {
                appliedToB.push(...input.definitions.map((d) => d.id));
              }
              return {
                changed: { definitions: [] },
                snapshot: { definitions: [] },
                conflicts: [],
                revokedSkillIds: [],
                clockSkewWarnings: 0,
              };
            }),
          blobReadChunk: () => {
            blobOps += 1;
            return Effect.die(new Error("blobReadChunk should not run"));
          },
          blobWriteChunk: () => {
            blobOps += 1;
            return Effect.die(new Error("blobWriteChunk should not run"));
          },
          blobAbortTransfer: () => Effect.void,
        };

        // 1. Source A has one-way peer link to B, but target B does NOT list A in trustedPeerEnvironmentIds.
        const oneWayResult = yield* runSkillSyncBridgeReconciliation({
          environments: [
            {
              environmentId: envCoreA,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              trustedPeerEnvironmentIds: [envEdgeB],
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: {
                environmentId: envCoreA,
                definitions: [trustedDef],
                installations: [
                  makeInstallation({
                    skillId: trustedDef.id,
                    environmentId: envCoreA,
                    status: "installed",
                    installedDigest: "d-oneway",
                  }),
                ],
                releases: [],
              },
            },
            {
              environmentId: envEdgeB,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              trustedPeerEnvironmentIds: [],
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: {
                environmentId: envEdgeB,
                definitions: [],
                installations: [],
                releases: [],
              },
            },
          ],
          transport,
          now: () => FIXED_TIME,
        });

        assert.equal(oneWayResult.shortCircuited, true);
        assert.deepEqual(appliedToB, []);
        assert.equal(blobOps, 0);

        // 2. Even when B lists A as trusted peer, if B's syncApply rejects trusted-all (returns empty changed & snapshot), Stage 4 does NOT transfer chunks.
        const rejectedResult = yield* runSkillSyncBridgeReconciliation({
          environments: [
            {
              environmentId: envCoreA,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              trustedPeerEnvironmentIds: [envEdgeB],
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: {
                environmentId: envCoreA,
                definitions: [trustedDef],
                installations: [
                  makeInstallation({
                    skillId: trustedDef.id,
                    environmentId: envCoreA,
                    status: "installed",
                    installedDigest: "d-oneway",
                  }),
                ],
                releases: [],
              },
            },
            {
              environmentId: envEdgeB,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              trustedPeerEnvironmentIds: [envCoreA],
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: {
                environmentId: envEdgeB,
                definitions: [],
                installations: [],
                releases: [],
              },
            },
          ],
          transport,
          now: () => FIXED_TIME,
        });

        assert.deepEqual(appliedToB, [trustedDef.id]);
        assert.equal(blobOps, 0);
        assert.deepEqual(rejectedResult.completedTransfers, []);
      }),
  );

  it.effect("M4: aborts staged transfer and resets status on chunk defect", () =>
    Effect.gen(function* () {
      const def = makeDefinition({
        id: "sk-defect",
        digest: "d-defect",
        propagation: { mode: "trusted-all" },
        updatedBy: envCoreA,
      });
      const aborted: Array<{ readonly envId: EnvironmentId; readonly transferId: string }> = [];
      const statuses: Array<SkillSyncBridgeStatus> = [];
      let seenTransferId: string | null = null;

      const transport: SkillSyncBridgeTransport<SkillManagerError> = {
        tagSyncApply: (_envId, input) =>
          Effect.succeed({ changed: input.payload, snapshot: input.payload }),
        syncSummary: (envId) =>
          Effect.succeed({
            environmentId: envId,
            items: [
              {
                skillId: def.id,
                maxClock: maxSkillDefinitionClock(def),
                desiredDigest: SkillDigest.make("d-defect"),
                deletedAt: null,
              },
            ],
            skillSyncBridgeOptIn: true,
          }),
        syncApply: (_envId, input) =>
          Effect.succeed({
            changed: { definitions: input.definitions },
            snapshot: { definitions: input.definitions },
            conflicts: [],
            revokedSkillIds: [],
            clockSkewWarnings: 0,
          }),
        blobReadChunk: (_envId, input) =>
          Effect.succeed({
            skillId: input.skillId,
            digest: input.digest,
            chunkIndex: input.chunkIndex,
            totalChunks: 3,
            totalBytes: SKILL_BLOB_CHUNK_BYTES * 2 + 16,
            dataBase64: "QUFB",
          }),
        blobWriteChunk: (_envId, input) => {
          seenTransferId = input.transferId;
          if (input.chunk.chunkIndex === 1) {
            return Effect.die(new Error("unexpected chunk write defect"));
          }
          return Effect.succeed({
            completed: false,
            receivedChunks: 1,
            totalChunks: 3,
          });
        },
        blobAbortTransfer: (envId, input) =>
          Effect.sync(() => {
            aborted.push({ envId, transferId: input.transferId });
          }),
      };

      const exit = yield* Effect.exit(
        runSkillSyncBridgeReconciliation({
          environments: [
            {
              environmentId: envCoreA,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: {
                environmentId: envCoreA,
                definitions: [def],
                installations: [
                  makeInstallation({
                    skillId: def.id,
                    environmentId: envCoreA,
                    status: "installed",
                    installedDigest: "d-defect",
                  }),
                ],
                releases: [],
              },
            },
            {
              environmentId: envEdgeB,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: {
                environmentId: envEdgeB,
                definitions: [def],
                installations: [
                  makeInstallation({
                    skillId: def.id,
                    environmentId: envEdgeB,
                    status: "waiting-transfer",
                    installedDigest: null,
                    localVersions: [],
                  }),
                ],
                releases: [],
              },
            },
          ],
          transport,
          onStatusChange: (status) => {
            statuses.push(status);
          },
          now: () => FIXED_TIME,
        }),
      );

      assert.isTrue(Exit.isFailure(exit));
      if (Exit.isFailure(exit)) {
        assert.isTrue(Cause.hasDies(exit.cause));
      }
      assert.equal(aborted.length, 1);
      assert.equal(aborted[0]?.envId, envEdgeB);
      assert.equal(aborted[0]?.transferId, seenTransferId);
      const lastStatus = statuses[statuses.length - 1];
      assert.equal(lastStatus?.running, false);
      assert.equal(lastStatus?.activeTransfer, null);
    }),
  );

  it.effect(
    "m1: validates chunk0 totalBytes, aborts premature completion, filters candidate propagation, and relays missing-row and pending-tags blobs",
    () =>
      Effect.gen(function* () {
        const missingRowDef = makeDefinition({
          id: "sk-missing-row",
          digest: "d-miss",
          propagation: { mode: "trusted-all" },
          updatedBy: envCoreA,
        });
        const pendingTagsDef = makeDefinition({
          id: "sk-pending-tags",
          digest: "d-ptags",
          propagation: { mode: "trusted-all" },
          updatedBy: envCoreA,
        });
        const badBytesDef = makeDefinition({
          id: "sk-bad-bytes",
          digest: "d-bad-bytes",
          propagation: { mode: "trusted-all" },
          updatedBy: envCoreA,
        });
        const earlyCompleteDef = makeDefinition({
          id: "sk-early-done",
          digest: "d-early",
          propagation: { mode: "trusted-all" },
          updatedBy: envCoreA,
        });
        const candidateRestrictedOnA = makeDefinition({
          id: "sk-candidate-restricted",
          digest: "d-cand-rest",
          propagation: { mode: "selected-environments", environmentIds: [envCoreA] },
          clockMs: 1_766_600_010_000,
          updatedBy: envCoreA,
        });
        const candidateAllowedOnB = makeDefinition({
          id: "sk-candidate-restricted",
          digest: "d-cand-rest",
          propagation: { mode: "selected-environments", environmentIds: [envEdgeB] },
          clockMs: 1_766_600_010_000,
          updatedBy: envEdgeB,
        });

        const readChunks: Array<string> = [];
        const aborted: Array<string> = [];
        const completedSkillIds: Array<SkillId> = [];

        const transport: SkillSyncBridgeTransport<SkillManagerError> = {
          tagSyncApply: (_envId, input) =>
            Effect.succeed({ changed: input.payload, snapshot: input.payload }),
          syncSummary: (envId) =>
            Effect.succeed({
              environmentId: envId,
              items: [
                missingRowDef,
                pendingTagsDef,
                badBytesDef,
                earlyCompleteDef,
                envId === envCoreA ? candidateRestrictedOnA : candidateAllowedOnB,
              ].map((d) => ({
                skillId: d.id,
                maxClock: maxSkillDefinitionClock(d),
                desiredDigest: d.desiredRelease.value.digest,
                deletedAt: null,
              })),
              skillSyncBridgeOptIn: true,
            }),
          syncApply: (envId, input) => {
            // Keep candidateRestrictedOnA intact on A through Stage 3.1 so Stage 4 genuinely exercises
            // pickBlobSourceEnvironment's candidate propagation gate.
            if (
              envId === envCoreA &&
              (input.revocations ?? []).some((r) => r.skillId === candidateRestrictedOnA.id)
            ) {
              return Effect.fail(new SkillManagerError({ operation: "syncApply", reason: "io" }));
            }
            return Effect.succeed({
              changed: { definitions: input.definitions },
              snapshot: { definitions: input.definitions },
              conflicts: [],
              revokedSkillIds: [],
              clockSkewWarnings: 0,
            });
          },
          blobReadChunk: (_envId, input) =>
            Effect.sync(() => {
              readChunks.push(`${input.skillId}:${input.chunkIndex}`);
              if (input.skillId === badBytesDef.id) {
                return {
                  skillId: input.skillId,
                  digest: input.digest,
                  chunkIndex: 0,
                  totalChunks: 1,
                  totalBytes: SKILL_BLOB_MAX_BYTES + 1,
                  dataBase64: "QQ==",
                };
              }
              if (input.skillId === earlyCompleteDef.id) {
                return {
                  skillId: input.skillId,
                  digest: input.digest,
                  chunkIndex: input.chunkIndex,
                  totalChunks: 3,
                  totalBytes: SKILL_BLOB_CHUNK_BYTES * 2 + 8,
                  dataBase64: "QQ==",
                };
              }
              return {
                skillId: input.skillId,
                digest: input.digest,
                chunkIndex: 0,
                totalChunks: 1,
                totalBytes: 16,
                dataBase64: "QQ==",
              };
            }),
          blobWriteChunk: (_envId, input) =>
            Effect.sync(() => {
              if (input.chunk.skillId === earlyCompleteDef.id) {
                // Premature completion on chunk 0 of 3.
                return { completed: true, receivedChunks: 1, totalChunks: 3 };
              }
              completedSkillIds.push(input.chunk.skillId);
              return {
                completed: true,
                receivedChunks: 1,
                totalChunks: 1,
                installedDigest: input.chunk.digest,
              };
            }),
          blobAbortTransfer: (_envId, input) =>
            Effect.sync(() => {
              aborted.push(input.transferId);
            }),
        };

        const result = yield* runSkillSyncBridgeReconciliation({
          environments: [
            {
              environmentId: envCoreA,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: {
                environmentId: envCoreA,
                definitions: [
                  missingRowDef,
                  pendingTagsDef,
                  badBytesDef,
                  earlyCompleteDef,
                  candidateRestrictedOnA,
                ],
                installations: [
                  missingRowDef,
                  pendingTagsDef,
                  badBytesDef,
                  earlyCompleteDef,
                  candidateRestrictedOnA,
                ].map((d) =>
                  makeInstallation({
                    skillId: d.id,
                    environmentId: envCoreA,
                    status: "installed",
                    installedDigest: d.desiredRelease.value.digest,
                  }),
                ),
                releases: [],
              },
            },
            {
              environmentId: envEdgeB,
              capabilities: { repositoryTags: true, skillSync: true },
              hasTagWritePermission: true,
              hasSkillManagePermission: true,
              tagSnapshot: { tags: [], repositoryTags: [] },
              skillState: {
                environmentId: envEdgeB,
                // Identical definitions on B: Stage 2 must NOT short-circuit because missingRowDef has no installation row and pendingTagsDef is missing its digest!
                definitions: [
                  missingRowDef,
                  pendingTagsDef,
                  badBytesDef,
                  earlyCompleteDef,
                  candidateAllowedOnB,
                ],
                installations: [
                  makeInstallation({
                    skillId: pendingTagsDef.id,
                    environmentId: envEdgeB,
                    status: "pending-tags",
                    installedDigest: null,
                    localVersions: [],
                  }),
                  makeInstallation({
                    skillId: badBytesDef.id,
                    environmentId: envEdgeB,
                    status: "waiting-transfer",
                    installedDigest: null,
                    localVersions: [],
                  }),
                  makeInstallation({
                    skillId: earlyCompleteDef.id,
                    environmentId: envEdgeB,
                    status: "waiting-transfer",
                    installedDigest: null,
                    localVersions: [],
                  }),
                  makeInstallation({
                    skillId: candidateAllowedOnB.id,
                    environmentId: envEdgeB,
                    status: "waiting-transfer",
                    installedDigest: null,
                    localVersions: [],
                  }),
                ],
                releases: [],
              },
            },
          ],
          transport,
          onError: () => Effect.void,
          now: () => FIXED_TIME,
        });

        assert.equal(result.shortCircuited, false);
        assert.deepEqual(completedSkillIds.sort(), [missingRowDef.id, pendingTagsDef.id].sort());
        // Candidate A's own propagation excludes B -> A must not serve chunks for candidateAllowedOnB.
        assert.isFalse(readChunks.some((entry) => entry.startsWith(`${candidateAllowedOnB.id}:`)));
        // Premature completion stopped immediately after chunk 0 (never read chunk 1 or 2) and aborted transfer.
        assert.deepEqual(
          readChunks.filter((entry) => entry.startsWith(`${earlyCompleteDef.id}:`)),
          [`${earlyCompleteDef.id}:0`],
        );
        assert.equal(aborted.length, 1);
        assert.isTrue(
          result.failures.some((f) => f.stage === "blob-transfer" && f.skillId === badBytesDef.id),
        );
        assert.isTrue(
          result.failures.some(
            (f) => f.stage === "blob-transfer" && f.skillId === earlyCompleteDef.id,
          ),
        );
      }),
  );
});

describe("deriveMergedSkillsRegistry", () => {
  it("merges shared definitions, strictly isolates local-only skills by (originEnvironmentId, skillId), and aggregates status counts", () => {
    const sharedOlder = makeDefinition({
      id: "shared-skill",
      name: "Shared Older",
      digest: "d-1",
      propagation: { mode: "trusted-all" },
      clockMs: 1_766_600_010_000,
      updatedBy: envCoreA,
    });
    const sharedNewer = makeDefinition({
      id: "shared-skill",
      name: "Shared Newer",
      digest: "d-2",
      propagation: { mode: "trusted-all" },
      clockMs: 1_766_600_020_000,
      updatedBy: envEdgeB,
    });
    const deletedShared = makeDefinition({
      id: "deleted-skill",
      digest: "d-del",
      propagation: { mode: "trusted-all" },
      deletedAt: FIXED_TIME,
      clockMs: 1_766_600_030_000,
      updatedBy: envCoreA,
    });
    const localOnA = makeDefinition({
      id: "same-local-id",
      name: "Local on A",
      digest: "d-local-a",
      propagation: { mode: "local-only", originEnvironmentId: envCoreA },
      clockMs: 1_766_600_010_000,
      updatedBy: envCoreA,
    });
    const localOnB = makeDefinition({
      id: "same-local-id",
      name: "Local on B",
      digest: "d-local-b",
      propagation: { mode: "local-only", originEnvironmentId: envEdgeB },
      clockMs: 1_766_600_050_000,
      updatedBy: envEdgeB,
    });
    // Spoofed foreign local-only inside B claiming origin Core A must be ignored.
    const spoofedLocal = makeDefinition({
      id: "spoofed-local",
      name: "Spoofed",
      digest: "d-spoof",
      propagation: { mode: "local-only", originEnvironmentId: envCoreA },
      clockMs: 1_766_600_090_000,
      updatedBy: envEdgeB,
    });
    const pendingTagsSkill = makeDefinition({
      id: "tag-gated-skill",
      digest: "d-tag",
      propagation: { mode: "trusted-all" },
    });
    const waitingSkill = makeDefinition({
      id: "waiting-skill",
      digest: "d-wait",
      propagation: { mode: "trusted-all" },
    });
    const failedSkill = makeDefinition({
      id: "failed-skill",
      digest: "d-fail",
      propagation: { mode: "trusted-all" },
    });

    const releaseSharedV2 = makeRelease({
      skillId: "shared-skill",
      digest: "d-2",
      name: "Shared Newer",
    });
    const releaseLocalA = makeRelease({
      skillId: "same-local-id",
      digest: "d-local-a",
      name: "Local on A",
    });
    const releaseLocalB = makeRelease({
      skillId: "same-local-id",
      digest: "d-local-b",
      name: "Local on B",
    });

    const stateA: SkillSyncedState = {
      environmentId: envCoreA,
      definitions: [
        sharedOlder,
        deletedShared,
        localOnA,
        pendingTagsSkill,
        waitingSkill,
        failedSkill,
      ],
      installations: [
        makeInstallation({
          skillId: "shared-skill",
          environmentId: envCoreA,
          status: "version-conflict",
          installedDigest: "d-1",
        }),
        makeInstallation({
          skillId: "same-local-id",
          environmentId: envCoreA,
          status: "local-modified",
          installedDigest: "d-local-a",
        }),
        makeInstallation({
          skillId: "tag-gated-skill",
          environmentId: envCoreA,
          status: "pending-tags",
          installedDigest: "d-tag",
        }),
        // Deleted skill installation must NOT inflate active anomaly counts.
        makeInstallation({
          skillId: "deleted-skill",
          environmentId: envCoreA,
          status: "failed",
        }),
      ],
      releases: [releaseLocalA],
    };

    const stateB: SkillSyncedState = {
      environmentId: envEdgeB,
      definitions: [sharedNewer, localOnB, spoofedLocal, waitingSkill, failedSkill],
      installations: [
        makeInstallation({
          skillId: "shared-skill",
          environmentId: envEdgeB,
          status: "installed",
          installedDigest: "d-2",
        }),
        makeInstallation({
          skillId: "same-local-id",
          environmentId: envEdgeB,
          status: "installed",
          installedDigest: "d-local-b",
        }),
        makeInstallation({
          skillId: "waiting-skill",
          environmentId: envEdgeB,
          status: "waiting-transfer",
        }),
        makeInstallation({
          skillId: "failed-skill",
          environmentId: envEdgeB,
          status: "failed",
        }),
      ],
      releases: [releaseSharedV2, releaseLocalB],
    };

    const merged = deriveMergedSkillsRegistry(
      new Map([
        [envCoreA, stateA],
        [envEdgeB, stateB],
      ]),
      { legacyEnvironmentIds: [envLegacy] },
    );

    // Shared definitions merged via LWW; deleted excluded from active list.
    expect(merged.activeDefinitionsById.get(SkillId.make("shared-skill"))?.meta.value.name).toBe(
      "Shared Newer",
    );
    expect(merged.activeDefinitionsById.has(SkillId.make("deleted-skill"))).toBe(false);
    expect(merged.definitionsById.has(SkillId.make("deleted-skill"))).toBe(true);
    expect(merged.conflicts).toEqual([
      {
        skillId: SkillId.make("shared-skill"),
        winnerDigest: SkillDigest.make("d-2"),
        loserDigest: SkillDigest.make("d-1"),
      },
    ]);

    // local-only skills with the exact same skillId remain strictly isolated per originEnvironmentId.
    expect(merged.localOnlySkills).toHaveLength(2);
    expect(
      merged.localOnlyByKey.get(localOnlySkillKey(envCoreA, SkillId.make("same-local-id")))
        ?.definition.meta.value.name,
    ).toBe("Local on A");
    expect(
      merged.localOnlyByKey.get(localOnlySkillKey(envEdgeB, SkillId.make("same-local-id")))
        ?.definition.meta.value.name,
    ).toBe("Local on B");
    expect(
      merged.localOnlyByKey.has(localOnlySkillKey(envCoreA, SkillId.make("spoofed-local"))),
    ).toBe(false);

    // Installation matrix, releases, counts, and legacy set.
    expect(merged.installationsBySkillId.get(SkillId.make("shared-skill"))?.size).toBe(2);
    expect(
      merged.releasesByKey.get(
        skillReleaseKey(SkillId.make("shared-skill"), SkillDigest.make("d-2")),
      )?.declaredName,
    ).toBe("Shared Newer");
    expect(merged.latestReleaseBySkillId.get(SkillId.make("shared-skill"))?.digest).toBe("d-2");
    expect(merged.legacyEnvironmentIds.has(envLegacy)).toBe(true);
    expect(merged.conflictCount).toBe(1);
    expect(merged.localModifiedCount).toBe(1);
    expect(merged.pendingTagsCount).toBe(1);
    expect(merged.waitingTransferCount).toBe(1);
    expect(merged.failedCount).toBe(1);
  });

  it("M3: strictly isolates local-only installations and releases from shared tables during tightening transitions and rejects spoofed foreign local-only", () => {
    const transitionLocalOnA = makeDefinition({
      id: "transition-skill",
      name: "Transition Local A",
      digest: "d-trans-local",
      propagation: { mode: "local-only", originEnvironmentId: envCoreA },
      clockMs: 1_766_600_020_000,
      updatedBy: envCoreA,
    });
    const transitionSharedOnB = makeDefinition({
      id: "transition-skill",
      name: "Transition Shared B",
      digest: "d-trans-shared",
      propagation: { mode: "trusted-all" },
      clockMs: 1_766_600_010_000,
      updatedBy: envCoreA,
    });
    const legitSharedOnA = makeDefinition({
      id: "shared-victim",
      name: "Legit Shared",
      digest: "d-legit",
      propagation: { mode: "trusted-all" },
      clockMs: 1_766_600_010_000,
      updatedBy: envCoreA,
    });
    const spoofedForeignOnB = makeDefinition({
      id: "shared-victim",
      name: "Spoofed Foreign",
      digest: "d-spoof-victim",
      propagation: { mode: "local-only", originEnvironmentId: envCoreA },
      clockMs: 1_766_600_090_000,
      updatedBy: envEdgeB,
    });
    const spoofedOnlyOnB = makeDefinition({
      id: "spoofed-only",
      name: "Spoofed Only",
      digest: "d-spoof-only",
      propagation: { mode: "local-only", originEnvironmentId: envCoreA },
      clockMs: 1_766_600_090_000,
      updatedBy: envEdgeB,
    });

    const merged = deriveMergedSkillsRegistry([
      {
        environmentId: envCoreA,
        definitions: [transitionLocalOnA, legitSharedOnA],
        installations: [
          makeInstallation({
            skillId: "transition-skill",
            environmentId: envCoreA,
            status: "local-modified",
            installedDigest: "d-trans-local",
          }),
          makeInstallation({
            skillId: "shared-victim",
            environmentId: envCoreA,
            status: "installed",
            installedDigest: "d-legit",
          }),
        ],
        releases: [
          makeRelease({
            skillId: "transition-skill",
            digest: "d-trans-local",
            name: "Transition Local A",
          }),
          makeRelease({
            skillId: "shared-victim",
            digest: "d-legit",
            name: "Legit Shared",
          }),
        ],
      },
      {
        environmentId: envEdgeB,
        definitions: [transitionSharedOnB, spoofedForeignOnB, spoofedOnlyOnB],
        installations: [
          makeInstallation({
            skillId: "transition-skill",
            environmentId: envEdgeB,
            status: "installed",
            installedDigest: "d-trans-shared",
          }),
          makeInstallation({
            skillId: "shared-victim",
            environmentId: envEdgeB,
            status: "failed",
            installedDigest: "d-spoof-victim",
          }),
          makeInstallation({
            skillId: "spoofed-only",
            environmentId: envEdgeB,
            status: "failed",
            installedDigest: "d-spoof-only",
          }),
        ],
        releases: [
          makeRelease({
            skillId: "transition-skill",
            digest: "d-trans-shared",
            name: "Transition Shared B",
          }),
          makeRelease({
            skillId: "shared-victim",
            digest: "d-spoof-victim",
            name: "Spoofed Foreign",
          }),
          makeRelease({
            skillId: "spoofed-only",
            digest: "d-spoof-only",
            name: "Spoofed Only",
          }),
        ],
      },
    ]);

    // Shared installation matrix for `transition-skill` has ONLY envEdgeB (never envCoreA's local-only installation).
    expect(
      Array.from(merged.installationsBySkillId.get(SkillId.make("transition-skill"))?.keys() ?? []),
    ).toEqual([envEdgeB]);
    expect(
      merged.releasesByKey.has(
        skillReleaseKey(SkillId.make("transition-skill"), SkillDigest.make("d-trans-local")),
      ),
    ).toBe(false);
    expect(merged.latestReleaseBySkillId.get(SkillId.make("transition-skill"))?.digest).toBe(
      "d-trans-shared",
    );

    // Local-only entry on envCoreA strictly reads its private installation & release.
    const localEntry = merged.localOnlyByKey.get(
      localOnlySkillKey(envCoreA, SkillId.make("transition-skill")),
    );
    expect(localEntry?.installation?.status).toBe("local-modified");
    expect(localEntry?.latestRelease?.digest).toBe("d-trans-local");

    // Spoofed foreign local-only definitions, installations, and releases never pollute shared maps or anomaly counts.
    expect(
      Array.from(merged.installationsBySkillId.get(SkillId.make("shared-victim"))?.keys() ?? []),
    ).toEqual([envCoreA]);
    expect(merged.installationsBySkillId.has(SkillId.make("spoofed-only"))).toBe(false);
    expect(
      merged.releasesByKey.has(
        skillReleaseKey(SkillId.make("shared-victim"), SkillDigest.make("d-spoof-victim")),
      ),
    ).toBe(false);
    expect(
      merged.releasesByKey.has(
        skillReleaseKey(SkillId.make("spoofed-only"), SkillDigest.make("d-spoof-only")),
      ),
    ).toBe(false);
    expect(merged.localModifiedCount).toBe(1);
    expect(merged.failedCount).toBe(0);
  });
});

describe("createSkillSyncBridgeCoordinator & createSkillAtoms", () => {
  it.effect(
    "coalesces concurrent triggers into one sequential dirty rerun without overlapping executions",
    () =>
      Effect.gen(function* () {
        const run1Started = yield* Deferred.make<void>();
        const releaseRun1 = yield* Deferred.make<void>();
        const run2Started = yield* Deferred.make<void>();
        const releaseRun2 = yield* Deferred.make<void>();

        let activeRuns = 0;
        let maxConcurrentRuns = 0;
        let runCount = 0;

        const coordinator = createSkillSyncBridgeCoordinator(() =>
          Effect.gen(function* () {
            runCount += 1;
            const currentRun = runCount;
            activeRuns += 1;
            maxConcurrentRuns = Math.max(maxConcurrentRuns, activeRuns);
            if (currentRun === 1) {
              yield* Deferred.succeed(run1Started, undefined);
              yield* Deferred.await(releaseRun1);
            } else if (currentRun === 2) {
              yield* Deferred.succeed(run2Started, undefined);
              yield* Deferred.await(releaseRun2);
            }
            activeRuns -= 1;
            return currentRun;
          }),
        );

        const fiber1 = yield* Effect.forkChild(coordinator.trigger());
        yield* Deferred.await(run1Started);
        assert.equal(coordinator.isRunning(), true);

        // Three overlapping triggers while run 1 is in-flight must coalesce into a single run 2.
        const fiber2 = yield* Effect.forkChild(coordinator.trigger(), { startImmediately: true });
        const fiber3 = yield* Effect.forkChild(coordinator.trigger(), { startImmediately: true });
        yield* coordinator.schedule();

        yield* Deferred.succeed(releaseRun1, undefined);
        const result1 = yield* Fiber.join(fiber1);
        assert.equal(result1, 1);

        yield* Deferred.await(run2Started);
        yield* Deferred.succeed(releaseRun2, undefined);

        const [result2, result3] = yield* Effect.all([Fiber.join(fiber2), Fiber.join(fiber3)]);
        yield* coordinator.drain;

        assert.equal(result2, 2);
        assert.equal(result3, 2);
        assert.equal(runCount, 2);
        assert.equal(maxConcurrentRuns, 1);
        assert.equal(coordinator.isRunning(), false);
      }),
  );

  it.effect(
    "createSkillAtoms enforces AuthProvidersManageScope on setBridgeOptIn and updates skillSyncBridgeStatusAtom via reconcileNow",
    () =>
      Effect.gen(function* () {
        const settingsPatches: Array<{ readonly env: EnvironmentId; readonly patch: unknown }> = [];
        const dcimDef = makeDefinition({
          id: "atom-skill",
          digest: "d-atom-1",
          propagation: { mode: "trusted-all" },
        });
        const stateA: SkillSyncedState = {
          environmentId: envCoreA,
          definitions: [dcimDef],
          installations: [
            makeInstallation({
              skillId: dcimDef.id,
              environmentId: envCoreA,
              status: "installed",
              installedDigest: "d-atom-1",
            }),
          ],
          releases: [makeRelease({ skillId: dcimDef.id, digest: "d-atom-1" })],
        };

        const makeSupervisor = (
          environmentId: EnvironmentId,
          permissions: ReadonlyArray<string>,
          syncedState: SkillSyncedState | null,
          capabilities: { readonly skillSync?: boolean; readonly repositoryTags?: boolean } = {},
        ) =>
          Effect.gen(function* () {
            const session = yield* SubscriptionRef.make(
              Option.some({
                transport: "noise",
                authSessionState: {
                  authenticated: true,
                  permissions,
                },
                initialConfig: Effect.succeed({
                  environment: {
                    environmentId,
                    capabilities,
                  },
                }),
                client: {
                  [WS_METHODS.skillsSyncSubscribe]: () =>
                    syncedState === null ? Stream.empty : Stream.succeed(syncedState),
                  [WS_METHODS.skillsSyncSummary]: () =>
                    Effect.succeed({
                      environmentId,
                      items: [],
                      skillSyncBridgeOptIn: true,
                    }),
                  [WS_METHODS.serverUpdateSettings]: (input: { readonly patch: unknown }) =>
                    Effect.sync(() => {
                      settingsPatches.push({ env: environmentId, patch: input.patch });
                      return { settings: { skillSyncBridgeOptIn: true } };
                    }),
                },
              } as unknown as RpcSession.RpcSession),
            );
            return EnvironmentSupervisor.EnvironmentSupervisor.of({
              target: new PrimaryConnectionTarget({
                environmentId,
                label: environmentId,
                httpBaseUrl: "https://skills.example.test",
                wsBaseUrl: "wss://skills.example.test",
              }),
              state: yield* SubscriptionRef.make<SupervisorConnectionState>({
                ...AVAILABLE_CONNECTION_STATE,
                desired: true,
                network: "online",
                phase: "connected",
                attempt: 1,
                generation: 1,
              }),
              session,
              prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
                Option.some({ transport: "noise" } as unknown as PreparedConnection),
              ),
              connect: Effect.void,
              disconnect: Effect.void,
              retryNow: Effect.void,
            } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
          });

        const supervisors = new Map([
          [
            envCoreA,
            yield* makeSupervisor(
              envCoreA,
              [AuthProvidersManageScope, AuthOrchestrationOperateScope],
              stateA,
              { skillSync: true, repositoryTags: true },
            ),
          ],
          [
            envReadOnly,
            yield* makeSupervisor(envReadOnly, [AuthSettingsWriteScope], null, {
              skillSync: true,
              repositoryTags: true,
            }),
          ],
          [
            envLegacy,
            yield* makeSupervisor(envLegacy, [AuthProvidersManageScope], null, {
              skillSync: false,
              repositoryTags: false,
            }),
          ],
        ]);
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          environmentId,
          effect,
        ) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(environmentId)!,
          );
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          environmentId,
          stream,
        ) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(environmentId)!,
          );
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const atomRegistry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => atomRegistry.dispose()));

        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        );
        const skillAtoms = createSkillAtoms(runtime, {
          skillSyncEnvironmentIdsAtom: Atom.make<ReadonlyArray<EnvironmentId>>([envCoreA]),
          legacyEnvironmentIdsAtom: Atom.make<ReadonlyArray<EnvironmentId>>([envLegacy]),
          connectedEnvironmentIdsAtom: Atom.make<ReadonlyArray<EnvironmentId>>([
            envCoreA,
            envLegacy,
          ]),
        });

        // Scope check: setBridgeOptIn requires AuthProvidersManageScope (settings:write alone is rejected).
        assert.deepEqual(skillAtoms.setBridgeOptIn.requiredScopes(), [AuthProvidersManageScope]);
        const denied = yield* Effect.promise(() =>
          runAtomCommand(
            atomRegistry,
            skillAtoms.setBridgeOptIn,
            { environmentId: envReadOnly, input: { skillSyncBridgeOptIn: true } },
            { reportFailure: false },
          ),
        );
        assert.equal(denied._tag, "Failure");
        assert.equal(settingsPatches.length, 0);

        const allowed = yield* Effect.promise(() =>
          runAtomCommand(
            atomRegistry,
            skillAtoms.setBridgeOptIn,
            { environmentId: envCoreA, input: { skillSyncBridgeOptIn: true } },
            { reportFailure: false },
          ),
        );
        assert.equal(allowed._tag, "Success");
        assert.deepEqual(settingsPatches, [
          { env: envCoreA, patch: { skillSyncBridgeOptIn: true } },
        ]);

        // Reconcile reports legacy server and updates skillSyncBridgeStatusAtom without holding bytes.
        const reconciled = yield* Effect.promise(() =>
          runAtomCommand(atomRegistry, skillAtoms.reconcileNow, undefined, {
            reportFailure: false,
          }),
        );
        assert.equal(reconciled._tag, "Success");
        const status = atomRegistry.get(skillAtoms.skillSyncBridgeStatusAtom);
        assert.equal(status.running, false);
        assert.deepEqual(status.legacyEnvironmentIds, [envLegacy]);
        assert.equal(status.activeTransfer, null);
        assert.isFalse(JSON.stringify(status).includes("dataBase64"));

        // Reactive mergedSkillsRegistryAtom merges subscribed env states and tracks legacyEnvironmentIds.
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* AtomRegistry.mount(atomRegistry, skillAtoms.mergedSkillsRegistryAtom);
            yield* Effect.yieldNow;
            const registry = atomRegistry.get(skillAtoms.mergedSkillsRegistryAtom);
            assert.isTrue(registry.legacyEnvironmentIds.has(envLegacy));
            assert.isTrue(registry.activeDefinitionsById.has(dcimDef.id));
          }),
        );
      }),
  );

  it.effect(
    "B2 & M2: createSkillAtoms awaits unmounted subscriptions, marks timed-out streams pending, intersects permissions on explicit input, and fails closed on missing capabilities",
    () =>
      Effect.gen(function* () {
        const sharedDef = makeDefinition({
          id: "sk-unmounted-sync",
          digest: "d-unmounted",
          propagation: { mode: "trusted-all" },
          updatedBy: envCoreA,
        });
        const guestDef = makeDefinition({
          id: "sk-guest-blocked",
          digest: "d-guest-blocked",
          propagation: { mode: "trusted-all" },
          updatedBy: envReadOnly,
        });

        const stateA: SkillSyncedState = {
          environmentId: envCoreA,
          definitions: [sharedDef],
          installations: [
            makeInstallation({
              skillId: sharedDef.id,
              environmentId: envCoreA,
              status: "installed",
              installedDigest: "d-unmounted",
            }),
          ],
          releases: [],
        };
        const stateB: SkillSyncedState = {
          environmentId: envEdgeB,
          definitions: [],
          installations: [],
          releases: [],
        };

        const appliedByEnv = new Map<EnvironmentId, Array<SkillId>>();
        const tagAppliedByEnv: Array<EnvironmentId> = [];
        const makeSupervisor = (
          environmentId: EnvironmentId,
          permissions: ReadonlyArray<string>,
          subscribeStream: () => Stream.Stream<SkillSyncedState>,
          options?: {
            readonly summaryItems?: ReadonlyArray<{
              readonly skillId: SkillId;
              readonly maxClock: SkillClock;
              readonly desiredDigest: SkillDigest;
              readonly deletedAt: IsoDateTime | null;
            }>;
            readonly initialConfigCapabilities?: {
              readonly skillSync?: boolean;
              readonly repositoryTags?: boolean;
            };
          },
        ) =>
          Effect.gen(function* () {
            const session = yield* SubscriptionRef.make(
              Option.some({
                transport: "noise",
                authSessionState: {
                  authenticated: true,
                  permissions,
                },
                initialConfig:
                  options?.initialConfigCapabilities !== undefined
                    ? Effect.succeed({
                        environment: {
                          environmentId,
                          capabilities: options.initialConfigCapabilities,
                        },
                      })
                    : Effect.fail(
                        new SkillManagerError({
                          operation: "initialConfig",
                          reason: "io",
                          diagnostics: "no initial config",
                        }),
                      ),
                client: {
                  [WS_METHODS.tagsSyncApply]: (input: { readonly payload: TagRegistrySnapshot }) =>
                    Effect.sync(() => {
                      tagAppliedByEnv.push(environmentId);
                      return { changed: input.payload, snapshot: input.payload };
                    }),
                  [WS_METHODS.skillsSyncSubscribe]: () => subscribeStream(),
                  [WS_METHODS.skillsSyncSummary]: () =>
                    Effect.succeed({
                      environmentId,
                      items: options?.summaryItems ?? [],
                      skillSyncBridgeOptIn: true,
                    }),
                  [WS_METHODS.skillsSyncApply]: (input: {
                    readonly definitions: ReadonlyArray<SkillDefinition>;
                  }) =>
                    Effect.sync(() => {
                      const list = appliedByEnv.get(environmentId) ?? [];
                      list.push(...input.definitions.map((d) => d.id));
                      appliedByEnv.set(environmentId, list);
                      return {
                        changed: { definitions: input.definitions },
                        snapshot: { definitions: input.definitions },
                        conflicts: [],
                        revokedSkillIds: [],
                        clockSkewWarnings: 0,
                      };
                    }),
                  [WS_METHODS.skillsBlobReadChunk]: (input: {
                    readonly skillId: SkillId;
                    readonly digest: SkillDigest;
                  }) =>
                    Effect.succeed({
                      skillId: input.skillId,
                      digest: input.digest,
                      chunkIndex: 0,
                      totalChunks: 1,
                      totalBytes: 8,
                      dataBase64: "QQ==",
                    }),
                  [WS_METHODS.skillsBlobWriteChunk]: (input: { readonly chunk: SkillBlobChunk }) =>
                    Effect.succeed({
                      completed: true,
                      receivedChunks: 1,
                      totalChunks: 1,
                      installedDigest: input.chunk.digest,
                    }),
                  [WS_METHODS.skillsBlobAbortTransfer]: () => Effect.void,
                },
              } as unknown as RpcSession.RpcSession),
            );
            return EnvironmentSupervisor.EnvironmentSupervisor.of({
              target: new PrimaryConnectionTarget({
                environmentId,
                label: environmentId,
                httpBaseUrl: "https://skills.example.test",
                wsBaseUrl: "wss://skills.example.test",
              }),
              state: yield* SubscriptionRef.make<SupervisorConnectionState>({
                ...AVAILABLE_CONNECTION_STATE,
                desired: true,
                network: "online",
                phase: "connected",
                attempt: 1,
                generation: 1,
              }),
              session,
              prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
                Option.some({ transport: "noise" } as unknown as PreparedConnection),
              ),
              connect: Effect.void,
              disconnect: Effect.void,
              retryNow: Effect.void,
            } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
          });

        const subscribedA = yield* Deferred.make<void>();
        const releaseA = yield* Deferred.make<SkillSyncedState>();
        const subscribedB = yield* Deferred.make<void>();
        const releaseB = yield* Deferred.make<SkillSyncedState>();
        const subscribedC = yield* Deferred.make<void>();

        const supervisors = new Map([
          [
            envCoreA,
            yield* makeSupervisor(
              envCoreA,
              [AuthProvidersManageScope, AuthOrchestrationOperateScope],
              () =>
                Stream.fromEffect(
                  Deferred.succeed(subscribedA, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseA)),
                  ),
                ),
              {
                summaryItems: [
                  {
                    skillId: sharedDef.id,
                    maxClock: maxSkillDefinitionClock(sharedDef),
                    desiredDigest: SkillDigest.make("d-unmounted"),
                    deletedAt: null,
                  },
                ],
                // Deliberately omit initialConfigCapabilities on A to verify fail-closed repositoryTags: false.
              },
            ),
          ],
          [
            envEdgeB,
            yield* makeSupervisor(
              envEdgeB,
              [AuthProvidersManageScope, AuthOrchestrationOperateScope],
              () =>
                Stream.fromEffect(
                  Deferred.succeed(subscribedB, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseB)),
                  ),
                ),
              {
                initialConfigCapabilities: { skillSync: true, repositoryTags: false },
              },
            ),
          ],
          [
            envEdgeC,
            yield* makeSupervisor(
              envEdgeC,
              [AuthProvidersManageScope, AuthOrchestrationOperateScope],
              // Never emits a frame -> must time out and enter pendingEnvironmentIds.
              () =>
                Stream.fromEffect(
                  Deferred.succeed(subscribedC, undefined).pipe(Effect.andThen(Effect.never)),
                ),
              {
                summaryItems: [
                  {
                    skillId: SkillId.make("sk-stalled-on-c"),
                    maxClock: makeClock(1_766_600_050_000, envEdgeC),
                    desiredDigest: SkillDigest.make("d-stalled"),
                    deletedAt: null,
                  },
                ],
                initialConfigCapabilities: { skillSync: true, repositoryTags: false },
              },
            ),
          ],
          [
            envReadOnly,
            yield* makeSupervisor(
              envReadOnly,
              // No manage or operate scopes at all.
              [],
              () => Stream.empty,
              { initialConfigCapabilities: { skillSync: true, repositoryTags: true } },
            ),
          ],
        ]);
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          environmentId,
          effect,
        ) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(environmentId)!,
          );
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          environmentId,
          stream,
        ) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(environmentId)!,
          );
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const atomRegistry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => atomRegistry.dispose()));

        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        );
        const sampleTag = makeTag({ id: "tag-cap-check", name: "CapCheck" });
        const skillAtoms = createSkillAtoms(runtime, {
          skillSyncEnvironmentIdsAtom: Atom.make<ReadonlyArray<EnvironmentId>>([
            envCoreA,
            envEdgeB,
            envEdgeC,
          ]),
          connectedEnvironmentIdsAtom: Atom.make<ReadonlyArray<EnvironmentId>>([
            envCoreA,
            envEdgeB,
            envEdgeC,
          ]),
          getTagSnapshot: (_reg, envId) =>
            envId === envCoreA
              ? { tags: [sampleTag], repositoryTags: [] }
              : { tags: [], repositoryTags: [] },
          subscriptionFirstFrameTimeoutMs: 40,
        });

        // 1. Without mounting mergedSkillsRegistryAtom, reconcileNow awaits first frames for A & B,
        //    reconciles sharedDef to B, marks stalled C pending, and fails closed on repositoryTags!
        const reconcileFiber = yield* Effect.forkChild(
          skillAtoms.reconcileNow.run(atomRegistry, undefined),
        );
        yield* Deferred.await(subscribedA);
        yield* Deferred.await(subscribedB);
        yield* Deferred.await(subscribedC);
        yield* Deferred.succeed(releaseA, stateA);
        yield* Deferred.succeed(releaseB, stateB);
        yield* TestClock.adjust(Duration.millis(50));
        const defaultPass = yield* Fiber.join(reconcileFiber);
        assert.deepEqual(appliedByEnv.get(envEdgeB), [sharedDef.id]);
        assert.deepEqual(defaultPass.pendingEnvironmentIds, [envEdgeC]);
        // Neither A (missing initialConfig) nor B (repositoryTags: false) ran tags.syncApply.
        assert.deepEqual(tagAppliedByEnv, []);
        assert.equal(defaultPass.environmentReports.get(envCoreA)?.eligibleForTagSync, false);
        assert.equal(defaultPass.environmentReports.get(envEdgeB)?.eligibleForTagSync, false);

        // 2. Explicit input.environments claiming permissions for read-only env MUST still be intersected with authorize().
        appliedByEnv.clear();
        const explicitPass = yield* Effect.promise(() =>
          runAtomCommand(
            atomRegistry,
            skillAtoms.reconcileNow,
            {
              environments: [
                {
                  environmentId: envCoreA,
                  capabilities: { repositoryTags: true, skillSync: true },
                  hasTagWritePermission: true,
                  hasSkillManagePermission: true,
                  tagSnapshot: { tags: [], repositoryTags: [] },
                  skillState: stateA,
                },
                {
                  environmentId: envEdgeB,
                  capabilities: { repositoryTags: true, skillSync: true },
                  hasTagWritePermission: true,
                  hasSkillManagePermission: true,
                  tagSnapshot: { tags: [], repositoryTags: [] },
                  skillState: stateB,
                },
                {
                  environmentId: envReadOnly,
                  capabilities: { repositoryTags: true, skillSync: true },
                  // Caller falsely claims permissions for a read-only session.
                  hasTagWritePermission: true,
                  hasSkillManagePermission: true,
                  tagSnapshot: {
                    tags: [makeTag({ id: "t-guest-leak", name: "Guest" })],
                    repositoryTags: [],
                  },
                  skillState: {
                    environmentId: envReadOnly,
                    definitions: [guestDef],
                    installations: [
                      makeInstallation({
                        skillId: guestDef.id,
                        environmentId: envReadOnly,
                        status: "installed",
                        installedDigest: "d-guest-blocked",
                      }),
                    ],
                    releases: [],
                  },
                },
              ],
            },
            { reportFailure: false },
          ),
        );
        assert.equal(explicitPass._tag, "Success");
        if (explicitPass._tag === "Success") {
          assert.equal(
            explicitPass.value.environmentReports.get(envReadOnly)?.eligibleForSkillSync,
            false,
          );
          assert.equal(
            explicitPass.value.environmentReports.get(envReadOnly)?.eligibleForTagSync,
            false,
          );
          assert.deepEqual(appliedByEnv.get(envReadOnly), undefined);
          // Guest skill never leaked into B.
          assert.deepEqual(appliedByEnv.get(envEdgeB), [sharedDef.id]);
        }

        // 3. m1: A subsequent no-arg reconcileNow(undefined) while a run is in-flight does not clobber a queued explicit environments input.
        const gateStart = yield* Deferred.make<void>();
        const gateRelease = yield* Deferred.make<void>();
        const queuedDef = makeDefinition({
          id: "sk-queued-explicit",
          digest: "d-queued",
          propagation: { mode: "trusted-all" },
          updatedBy: envCoreA,
        });
        const gatedSupervisors = new Map([
          [
            envCoreA,
            yield* makeSupervisor(
              envCoreA,
              [AuthProvidersManageScope, AuthOrchestrationOperateScope],
              () =>
                Stream.fromEffect(
                  Deferred.succeed(gateStart, undefined).pipe(
                    Effect.andThen(Deferred.await(gateRelease)),
                    Effect.as(stateA),
                  ),
                ),
              {
                summaryItems: [
                  {
                    skillId: queuedDef.id,
                    maxClock: maxSkillDefinitionClock(queuedDef),
                    desiredDigest: SkillDigest.make("d-queued"),
                    deletedAt: null,
                  },
                ],
                initialConfigCapabilities: { skillSync: true, repositoryTags: true },
              },
            ),
          ],
          [
            envEdgeB,
            yield* makeSupervisor(
              envEdgeB,
              [AuthProvidersManageScope, AuthOrchestrationOperateScope],
              () => Stream.succeed(stateB),
              {
                initialConfigCapabilities: { skillSync: true, repositoryTags: true },
              },
            ),
          ],
        ]);
        const gatedRun: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          environmentId,
          effect,
        ) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            gatedSupervisors.get(environmentId)!,
          );
        const gatedFollowStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] =
          (environmentId, stream) =>
            Stream.provideService(
              stream,
              EnvironmentSupervisor.EnvironmentSupervisor,
              gatedSupervisors.get(environmentId)!,
            );
        const gatedRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run: gatedRun,
          followStream: gatedFollowStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
        const gatedRuntime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, gatedRegistry),
        );
        const gatedAtomRegistry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => gatedAtomRegistry.dispose()));
        const gatedSkillAtoms = createSkillAtoms(gatedRuntime, {
          skillSyncEnvironmentIdsAtom: Atom.make<ReadonlyArray<EnvironmentId>>([
            envCoreA,
            envEdgeB,
          ]),
          connectedEnvironmentIdsAtom: Atom.make<ReadonlyArray<EnvironmentId>>([
            envCoreA,
            envEdgeB,
          ]),
          getTagSnapshot: (_reg, envId) =>
            envId === envCoreA
              ? { tags: [sampleTag], repositoryTags: [] }
              : { tags: [], repositoryTags: [] },
        });

        appliedByEnv.clear();
        tagAppliedByEnv.length = 0;
        const firstRunFiber = yield* Effect.forkChild(
          gatedSkillAtoms.reconcileNow.run(gatedAtomRegistry, undefined),
        );
        yield* Deferred.await(gateStart);

        // Queue an explicit environments input while run 1 is in-flight, then fire a no-arg trigger behind it.
        const secondRunFiber = yield* Effect.forkChild(
          gatedSkillAtoms.reconcileNow.run(gatedAtomRegistry, {
            environments: [
              {
                environmentId: envCoreA,
                capabilities: { repositoryTags: true, skillSync: true },
                hasTagWritePermission: true,
                hasSkillManagePermission: true,
                tagSnapshot: { tags: [], repositoryTags: [] },
                skillState: {
                  environmentId: envCoreA,
                  definitions: [queuedDef],
                  installations: [
                    makeInstallation({
                      skillId: queuedDef.id,
                      environmentId: envCoreA,
                      status: "installed",
                      installedDigest: "d-queued",
                    }),
                  ],
                  releases: [],
                },
              },
              {
                environmentId: envEdgeB,
                capabilities: { repositoryTags: true, skillSync: true },
                hasTagWritePermission: true,
                hasSkillManagePermission: true,
                tagSnapshot: { tags: [], repositoryTags: [] },
                skillState: stateB,
              },
            ],
          }),
          { startImmediately: true },
        );
        const thirdRunFiber = yield* Effect.forkChild(
          gatedSkillAtoms.reconcileNow.run(gatedAtomRegistry, undefined),
          { startImmediately: true },
        );

        yield* Deferred.succeed(gateRelease, undefined);
        const [firstOut, secondOut, thirdOut] = yield* Effect.all([
          Fiber.join(firstRunFiber),
          Fiber.join(secondRunFiber),
          Fiber.join(thirdRunFiber),
        ]);
        // M2: initialConfigValueAtom advertised repositoryTags: true on both A & B so run 1 reconciled tags to B.
        assert.deepEqual(firstOut.tagResult.appliedEnvironmentIds, [envEdgeB]);
        assert.deepEqual(tagAppliedByEnv, [envEdgeB]);
        // m1: Run 2 preserved the explicit queuedDef input instead of being clobbered by run 3's undefined input.
        assert.equal(secondOut, thirdOut);
        assert.isTrue((appliedByEnv.get(envEdgeB) ?? []).includes(queuedDef.id));
      }),
  );

  it.effect(
    "M4: coordinator detached worker remains interruptible and completes pending callers cleanly when interrupted",
    () =>
      Effect.gen(function* () {
        const workerStarted = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
        const coordinator = createSkillSyncBridgeCoordinator(() =>
          Effect.gen(function* () {
            const currentFiber = Fiber.getCurrent()!;
            yield* Deferred.succeed(workerStarted, currentFiber);
            return yield* Effect.never;
          }),
        );

        const triggerFiber = yield* Effect.forkChild(coordinator.trigger());
        const workerFiber = yield* Deferred.await(workerStarted);
        assert.equal(coordinator.isRunning(), true);

        // Interrupting the detached worker must succeed promptly (would deadlock if worker inherited uninterruptible).
        yield* Fiber.interrupt(workerFiber);
        const triggerExit = yield* Fiber.await(triggerFiber);
        assert.isTrue(Exit.isFailure(triggerExit));
        assert.equal(coordinator.isRunning(), false);
      }),
  );

  it.effect(
    "M1: createSkillAtoms awaits Effect-returning getTagSnapshot and getTrustedPeerEnvironmentIds for cold-connect environments",
    () =>
      Effect.gen(function* () {
        const dcimTag = makeTag({
          id: "tag-async-dcim",
          name: "dcim",
          updatedByEnvironmentId: envCoreA,
        });
        const trustedDef = makeDefinition({
          id: "sk-async-peer-trusted",
          digest: "d-async-peer",
          propagation: { mode: "trusted-all" },
          updatedBy: envCoreA,
        });

        const stateA: SkillSyncedState = {
          environmentId: envCoreA,
          definitions: [trustedDef],
          installations: [
            makeInstallation({
              skillId: trustedDef.id,
              environmentId: envCoreA,
              status: "installed",
              installedDigest: "d-async-peer",
            }),
          ],
          releases: [],
        };
        const stateB: SkillSyncedState = {
          environmentId: envEdgeB,
          definitions: [],
          installations: [],
          releases: [],
        };

        const tagAppliedTo: Array<EnvironmentId> = [];
        const skillAppliedToB: Array<SkillId> = [];

        const makeAsyncSupervisor = (
          environmentId: EnvironmentId,
          state: SkillSyncedState,
          summaryItems: ReadonlyArray<{
            readonly skillId: SkillId;
            readonly maxClock: SkillClock;
            readonly desiredDigest: SkillDigest;
            readonly deletedAt: IsoDateTime | null;
          }>,
        ) =>
          Effect.gen(function* () {
            const session = yield* SubscriptionRef.make(
              Option.some({
                transport: "noise",
                authSessionState: {
                  authenticated: true,
                  permissions: [AuthProvidersManageScope, AuthOrchestrationOperateScope],
                },
                initialConfig: Effect.succeed({
                  environment: {
                    environmentId,
                    capabilities: { skillSync: true, repositoryTags: true },
                  },
                }),
                client: {
                  [WS_METHODS.tagsSyncApply]: (input: { readonly payload: TagRegistrySnapshot }) =>
                    Effect.sync(() => {
                      tagAppliedTo.push(environmentId);
                      return { changed: input.payload, snapshot: input.payload };
                    }),
                  [WS_METHODS.skillsSyncSubscribe]: () => Stream.succeed(state),
                  [WS_METHODS.skillsSyncSummary]: () =>
                    Effect.succeed({
                      environmentId,
                      items: summaryItems,
                      // Both hosts have bridgeOptIn=false; trusted-all must rely on async peer trust!
                      skillSyncBridgeOptIn: false,
                    }),
                  [WS_METHODS.skillsSyncApply]: (input: {
                    readonly definitions: ReadonlyArray<SkillDefinition>;
                  }) =>
                    Effect.sync(() => {
                      if (environmentId === envEdgeB) {
                        skillAppliedToB.push(...input.definitions.map((d) => d.id));
                      }
                      return {
                        changed: { definitions: input.definitions },
                        snapshot: { definitions: input.definitions },
                        conflicts: [],
                        revokedSkillIds: [],
                        clockSkewWarnings: 0,
                      };
                    }),
                  [WS_METHODS.skillsBlobReadChunk]: (input: {
                    readonly skillId: SkillId;
                    readonly digest: SkillDigest;
                  }) =>
                    Effect.succeed({
                      skillId: input.skillId,
                      digest: input.digest,
                      chunkIndex: 0,
                      totalChunks: 1,
                      totalBytes: 8,
                      dataBase64: "QQ==",
                    }),
                  [WS_METHODS.skillsBlobWriteChunk]: (input: { readonly chunk: SkillBlobChunk }) =>
                    Effect.succeed({
                      completed: true,
                      receivedChunks: 1,
                      totalChunks: 1,
                      installedDigest: input.chunk.digest,
                    }),
                  [WS_METHODS.skillsBlobAbortTransfer]: () => Effect.void,
                },
              } as unknown as RpcSession.RpcSession),
            );
            return EnvironmentSupervisor.EnvironmentSupervisor.of({
              target: new PrimaryConnectionTarget({
                environmentId,
                label: environmentId,
                httpBaseUrl: "https://skills.example.test",
                wsBaseUrl: "wss://skills.example.test",
              }),
              state: yield* SubscriptionRef.make<SupervisorConnectionState>({
                ...AVAILABLE_CONNECTION_STATE,
                desired: true,
                network: "online",
                phase: "connected",
                attempt: 1,
                generation: 1,
              }),
              session,
              prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
                Option.some({ transport: "noise" } as unknown as PreparedConnection),
              ),
              connect: Effect.void,
              disconnect: Effect.void,
              retryNow: Effect.void,
            } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
          });

        const supervisors = new Map([
          [
            envCoreA,
            yield* makeAsyncSupervisor(envCoreA, stateA, [
              {
                skillId: trustedDef.id,
                maxClock: maxSkillDefinitionClock(trustedDef),
                desiredDigest: SkillDigest.make("d-async-peer"),
                deletedAt: null,
              },
            ]),
          ],
          [envEdgeB, yield* makeAsyncSupervisor(envEdgeB, stateB, [])],
        ]);
        const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
          environmentId,
          effect,
        ) =>
          Effect.provideService(
            effect,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(environmentId)!,
          );
        const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
          environmentId,
          stream,
        ) =>
          Stream.provideService(
            stream,
            EnvironmentSupervisor.EnvironmentSupervisor,
            supervisors.get(environmentId)!,
          );
        const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
          run,
          followStream,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const atomRegistry = AtomRegistry.make();
        yield* Effect.addFinalizer(() => Effect.sync(() => atomRegistry.dispose()));
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        );

        const tagFrameBStarted = yield* Deferred.make<void>();
        const tagFrameBRelease = yield* Deferred.make<TagRegistrySnapshot>();
        const peersStarted = yield* Deferred.make<void>();
        const peersRelease = yield* Deferred.make<ReadonlySet<EnvironmentId>>();

        const asyncSkillAtoms = createSkillAtoms(runtime, {
          skillSyncEnvironmentIdsAtom: Atom.make<ReadonlyArray<EnvironmentId>>([
            envCoreA,
            envEdgeB,
          ]),
          connectedEnvironmentIdsAtom: Atom.make<ReadonlyArray<EnvironmentId>>([
            envCoreA,
            envEdgeB,
          ]),
          getTagSnapshot: (_reg, envId) =>
            envId === envCoreA
              ? Effect.succeed({ tags: [dcimTag], repositoryTags: [] })
              : Deferred.succeed(tagFrameBStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(tagFrameBRelease)),
                ),
          getTrustedPeerEnvironmentIds: (_reg, envId) =>
            envId === envCoreA
              ? Deferred.succeed(peersStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(peersRelease)),
                )
              : Effect.succeed(new Set([envCoreA])),
        });

        const reconcileFiber = yield* Effect.forkChild(
          asyncSkillAtoms.reconcileNow.run(atomRegistry, undefined),
        );
        yield* Deferred.await(tagFrameBStarted);
        yield* Deferred.await(peersStarted);

        // Release async first frames for env B tags and full-access peer links.
        yield* Deferred.succeed(tagFrameBRelease, { tags: [], repositoryTags: [] });
        yield* Deferred.succeed(peersRelease, new Set([envEdgeB]));

        const result = yield* Fiber.join(reconcileFiber);
        assert.deepEqual(tagAppliedTo, [envEdgeB]);
        assert.deepEqual(result.tagResult.appliedEnvironmentIds, [envEdgeB]);
        assert.deepEqual(skillAppliedToB, [trustedDef.id]);
      }),
  );
});
