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
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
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
      definitions: [sharedNewer, localOnB, spoofedLocal],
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
        ) =>
          Effect.gen(function* () {
            const session = yield* SubscriptionRef.make(
              Option.some({
                transport: "noise",
                authSessionState: {
                  authenticated: true,
                  permissions,
                },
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
            ),
          ],
          [envReadOnly, yield* makeSupervisor(envReadOnly, [AuthSettingsWriteScope], null)],
          [envLegacy, yield* makeSupervisor(envLegacy, [AuthProvidersManageScope], null)],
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
});
