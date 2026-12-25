import {
  compareSkillClocks,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  isEnvironmentAllowedByPropagation,
  IsoDateTime,
  maxSkillDefinitionClock,
  mergeSkillDefinitions,
  SKILL_BLOB_MAX_CHUNKS,
  type SkillBlobAbortTransferInput,
  type SkillBlobChunk,
  type SkillBlobReadChunkInput,
  type SkillBlobWriteChunkInput,
  type SkillBlobWriteChunkResult,
  type SkillClientSyncApplyInput,
  type SkillClientSyncApplyResult,
  type SkillDefinition,
  type SkillDigest,
  type SkillId,
  type SkillInstallation,
  SkillManagerError,
  type SkillSyncedState,
  type SkillSyncRevocation,
  type SkillSyncSummaryItem,
  type SkillSyncSummaryResult,
  SkillTransferId,
  type TagClientSyncApplyInput,
  type TagRegistrySnapshot,
  type TagSyncResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  generateTagUuidV4,
  reconcileConnectedTags,
  type ReconcileConnectedTagsResult,
} from "./tags.ts";

export interface SkillSyncBridgeActiveTransfer {
  readonly skillId: SkillId;
  readonly digest: SkillDigest;
  readonly sourceEnvironmentId: EnvironmentId;
  readonly targetEnvironmentId: EnvironmentId;
  readonly completedChunks: number;
  readonly totalChunks: number;
}

export interface SkillSyncBridgeStatus {
  readonly running: boolean;
  readonly lastReconciledAt: IsoDateTime | null;
  readonly activeTransfer: SkillSyncBridgeActiveTransfer | null;
  readonly pendingEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly legacyEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly lastError: string | null;
}

export const INITIAL_SKILL_SYNC_BRIDGE_STATUS: SkillSyncBridgeStatus = Object.freeze({
  running: false,
  lastReconciledAt: null,
  activeTransfer: null,
  pendingEnvironmentIds: [],
  legacyEnvironmentIds: [],
  lastError: null,
});

export interface SkillSyncBridgeEnvironmentInput {
  readonly environmentId: EnvironmentId;
  readonly capabilities?:
    | Pick<ExecutionEnvironmentCapabilities, "repositoryTags" | "skillSync">
    | undefined;
  readonly hasTagWritePermission: boolean;
  readonly hasSkillManagePermission: boolean;
  readonly trustedPeerEnvironmentIds?:
    | ReadonlySet<EnvironmentId>
    | ReadonlyArray<EnvironmentId>
    | undefined;
  readonly peerTrusted?: boolean | undefined;
  readonly tagSnapshot?: TagRegistrySnapshot | undefined;
  readonly skillState?: SkillSyncedState | undefined;
}

export interface SkillSyncBridgeTransport<ETag = unknown, ESkill = ETag> {
  readonly tagSyncApply: (
    environmentId: EnvironmentId,
    input: TagClientSyncApplyInput,
  ) => Effect.Effect<TagSyncResult, ETag>;
  readonly syncSummary: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<SkillSyncSummaryResult, ESkill>;
  readonly syncApply: (
    environmentId: EnvironmentId,
    input: SkillClientSyncApplyInput,
  ) => Effect.Effect<SkillClientSyncApplyResult, ESkill>;
  readonly blobReadChunk: (
    environmentId: EnvironmentId,
    input: SkillBlobReadChunkInput,
  ) => Effect.Effect<SkillBlobChunk, ESkill>;
  readonly blobWriteChunk: (
    environmentId: EnvironmentId,
    input: SkillBlobWriteChunkInput,
  ) => Effect.Effect<SkillBlobWriteChunkResult, ESkill>;
  readonly blobAbortTransfer: (
    environmentId: EnvironmentId,
    input: SkillBlobAbortTransferInput,
  ) => Effect.Effect<void, ESkill>;
}

export interface SkillSyncBridgeEnvironmentReport {
  readonly environmentId: EnvironmentId;
  readonly legacyServer: boolean;
  readonly eligibleForTagSync: boolean;
  readonly eligibleForSkillSync: boolean;
  readonly bridgeOptedIn: boolean | null;
  readonly pendingTransferCount: number;
  readonly error: string | null;
}

export interface SkillSyncBridgeTransferRecord {
  readonly transferId: SkillTransferId;
  readonly skillId: SkillId;
  readonly digest: SkillDigest;
  readonly sourceEnvironmentId: EnvironmentId;
  readonly targetEnvironmentId: EnvironmentId;
  readonly totalChunks: number;
}

export interface SkillSyncBridgePendingTransfer {
  readonly skillId: SkillId;
  readonly digest: SkillDigest;
  readonly targetEnvironmentId: EnvironmentId;
}

export interface SkillSyncBridgeReplayedRevocation {
  readonly sourceEnvironmentId: EnvironmentId;
  readonly targetEnvironmentId: EnvironmentId;
  readonly revocations: ReadonlyArray<SkillSyncRevocation>;
}

export interface SkillSyncBridgeFailure<E = unknown> {
  readonly stage: "tags" | "summary" | "apply" | "revocation-replay" | "blob-transfer";
  readonly environmentId: EnvironmentId;
  readonly error: E;
  readonly skillId?: SkillId | undefined;
  readonly digest?: SkillDigest | undefined;
}

export interface SkillSyncBridgeReconciliationInput<ETag = unknown, ESkill = ETag> {
  readonly environments: ReadonlyArray<SkillSyncBridgeEnvironmentInput>;
  readonly transport: SkillSyncBridgeTransport<ETag, ESkill>;
  readonly getSkillState?: (
    environmentId: EnvironmentId,
  ) => Effect.Effect<SkillSyncedState | undefined>;
  readonly onStatusChange?: (status: SkillSyncBridgeStatus) => void;
  readonly onError?: (failure: SkillSyncBridgeFailure<ETag | ESkill>) => Effect.Effect<void>;
  readonly generateUuid?: () => string;
  readonly now?: () => IsoDateTime;
  readonly previousLastReconciledAt?: IsoDateTime | null;
}

export interface SkillSyncBridgeReconciliationResult<ETag = unknown, ESkill = ETag> {
  readonly tagResult: ReconcileConnectedTagsResult<ETag>;
  readonly shortCircuited: boolean;
  readonly legacyEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly pendingEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly appliedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly replayedRevocations: ReadonlyArray<SkillSyncBridgeReplayedRevocation>;
  readonly completedTransfers: ReadonlyArray<SkillSyncBridgeTransferRecord>;
  readonly pendingTransfers: ReadonlyArray<SkillSyncBridgePendingTransfer>;
  readonly environmentReports: ReadonlyMap<EnvironmentId, SkillSyncBridgeEnvironmentReport>;
  readonly failures: ReadonlyArray<SkillSyncBridgeFailure<ETag | ESkill>>;
  readonly status: SkillSyncBridgeStatus;
}

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

function formatErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = (error as { readonly message?: unknown }).message;
    if (typeof message === "string" && message.trim().length > 0) {
      return message;
    }
  }
  return String(error);
}

/**
 * Generate a path-safe `SkillTransferId` matching `SKILL_SAFE_SEGMENT_PATTERN` without
 * relying on Node-only `crypto` APIs so Web, Desktop, and React Native share the same code.
 */
export function generateSkillTransferId(
  generateUuid: () => string = generateTagUuidV4,
): SkillTransferId {
  const sanitized = generateUuid().replace(/[^a-zA-Z0-9._-]/g, "");
  const suffix = sanitized.length > 0 ? sanitized : "0";
  return SkillTransferId.make(`xfer-${suffix}`.slice(0, 128));
}

function hasPeerLinkTo(
  environment: SkillSyncBridgeEnvironmentInput,
  otherEnvironmentId: EnvironmentId,
): boolean {
  const peers = environment.trustedPeerEnvironmentIds;
  if (peers === undefined) return false;
  if (Array.isArray(peers)) return peers.includes(otherEnvironmentId);
  return (peers as ReadonlySet<EnvironmentId>).has(otherEnvironmentId);
}

function isTargetPeerTrustedForSource(
  source: SkillSyncBridgeEnvironmentInput,
  target: SkillSyncBridgeEnvironmentInput,
): boolean {
  if (
    source.trustedPeerEnvironmentIds !== undefined ||
    target.trustedPeerEnvironmentIds !== undefined
  ) {
    return (
      hasPeerLinkTo(source, target.environmentId) || hasPeerLinkTo(target, source.environmentId)
    );
  }
  return target.peerTrusted === true && source.peerTrusted !== false;
}

function summaryItemsSignature(items: ReadonlyArray<SkillSyncSummaryItem>): string {
  const sorted = [...items].sort((left, right) => compareStrings(left.skillId, right.skillId));
  return JSON.stringify(
    sorted.map((item) => [
      item.skillId,
      item.maxClock.physicalMs,
      item.maxClock.logical,
      item.maxClock.environmentId,
      item.desiredDigest,
      item.deletedAt,
    ]),
  );
}

function installationHoldsDigest(
  installation: SkillInstallation | undefined,
  digest: SkillDigest,
): boolean {
  if (installation === undefined) return false;
  return installation.installedDigest === digest || installation.localVersions.includes(digest);
}

function isInEnvironmentScope(definition: SkillDefinition, environmentId: EnvironmentId): boolean {
  const scope = definition.scope.value.environments;
  return scope.mode === "all" || scope.ids.includes(environmentId);
}

function isPolicyRevokedForSource(
  targetDef: SkillDefinition,
  sourceDef: SkillDefinition,
  sourceEnvironmentId: EnvironmentId,
): boolean {
  if (compareSkillClocks(targetDef.propagation.clock, sourceDef.propagation.clock) <= 0) {
    return false;
  }
  const policy = targetDef.propagation.value;
  if (policy.mode === "local-only") return true;
  if (policy.mode === "selected-environments") {
    return !policy.environmentIds.includes(sourceEnvironmentId);
  }
  return false;
}

function hasPendingBlobTransferForEnvironment(
  environment: SkillSyncBridgeEnvironmentInput,
  definitions: ReadonlyArray<SkillDefinition>,
  installations: ReadonlyArray<SkillInstallation>,
  bridgeOptedIn: boolean,
  allHealthyEnvs: ReadonlyArray<SkillSyncBridgeEnvironmentInput>,
): boolean {
  const defById = new Map<SkillId, SkillDefinition>();
  for (const def of definitions) {
    defById.set(def.id, def);
  }
  for (const inst of installations) {
    if (inst.status === "not-in-scope" || inst.status === "metadata-only") continue;
    const def = defById.get(inst.skillId);
    if (def === undefined) continue;
    if (def.deleted.value !== null || def.propagation.value.mode === "local-only") continue;
    if (!isInEnvironmentScope(def, environment.environmentId)) continue;
    const desiredDigest = def.desiredRelease.value.digest;
    const needsBlob =
      (inst.status === "waiting-transfer" && !installationHoldsDigest(inst, desiredDigest)) ||
      ((inst.status === "local-modified" || inst.status === "version-conflict") &&
        !installationHoldsDigest(inst, desiredDigest));
    if (!needsBlob) continue;
    const allowedBySomeSource = allHealthyEnvs.some(
      (candidate) =>
        candidate.environmentId !== environment.environmentId &&
        isEnvironmentAllowedByPropagation(def.propagation.value, environment.environmentId, {
          peerTrusted: isTargetPeerTrustedForSource(candidate, environment),
          bridgeOptedIn,
        }),
    );
    if (allowedBySomeSource) return true;
  }
  return false;
}

function applyRemoteResultToLocalDefinitions(
  current: ReadonlyArray<SkillDefinition>,
  sentDefinitions: ReadonlyArray<SkillDefinition>,
  result: SkillClientSyncApplyResult,
): ReadonlyArray<SkillDefinition> {
  const revoked = new Set<SkillId>(result.revokedSkillIds);
  const rejectedForSource = new Set<SkillId>(
    (result.snapshot.revocations ?? []).map((rev) => rev.skillId),
  );
  const localOnly: Array<SkillDefinition> = [];
  const shared: Array<SkillDefinition> = [];
  for (const def of current) {
    if (revoked.has(def.id)) continue;
    if (def.propagation.value.mode === "local-only") {
      localOnly.push(def);
    } else {
      shared.push(def);
    }
  }
  const localOnlyIds = new Set(localOnly.map((def) => def.id));
  const acceptedSent = sentDefinitions.filter(
    (def) =>
      !revoked.has(def.id) &&
      !rejectedForSource.has(def.id) &&
      !localOnlyIds.has(def.id) &&
      def.propagation.value.mode !== "local-only",
  );
  const incoming = [
    ...acceptedSent,
    ...result.changed.definitions,
    ...result.snapshot.definitions,
  ].filter((def) => !revoked.has(def.id) && def.propagation.value.mode !== "local-only");
  const mergedShared = mergeSkillDefinitions(shared, incoming).merged;
  return [...localOnly, ...mergedShared];
}

function removeRevokedDefinitions(
  current: ReadonlyArray<SkillDefinition>,
  revocations: ReadonlyArray<SkillSyncRevocation>,
  revokedSkillIds: ReadonlyArray<SkillId>,
): ReadonlyArray<SkillDefinition> {
  const explicitlyRevoked = new Set<SkillId>(revokedSkillIds);
  const revocationById = new Map<SkillId, SkillSyncRevocation>();
  for (const rev of revocations) {
    const existing = revocationById.get(rev.skillId);
    if (existing === undefined || compareSkillClocks(rev.clock, existing.clock) > 0) {
      revocationById.set(rev.skillId, rev);
    }
  }
  return current.filter((def) => {
    if (explicitlyRevoked.has(def.id)) return false;
    const rev = revocationById.get(def.id);
    if (rev === undefined) return true;
    return compareSkillClocks(def.propagation.clock, rev.clock) > 0;
  });
}

function toSummaryItems(
  definitions: ReadonlyArray<SkillDefinition>,
): ReadonlyArray<SkillSyncSummaryItem> {
  return definitions
    .filter((def) => def.propagation.value.mode !== "local-only")
    .map((def) => ({
      skillId: def.id,
      maxClock: maxSkillDefinitionClock(def),
      desiredDigest: def.desiredRelease.value.digest,
      deletedAt: def.deleted.value,
    }));
}

/**
 * Runs one Client Bridge pass: Tag Bridge first to unblock `pending-tags`, then summary probe,
 * propagation-filtered `skills.syncApply` with revocation replay, and serial 512 KiB chunk relay.
 */
export const runSkillSyncBridgeReconciliation = Effect.fn(
  "skillsSync.runSkillSyncBridgeReconciliation",
)(function* <ETag = unknown, ESkill = ETag>(
  input: SkillSyncBridgeReconciliationInput<ETag, ESkill>,
): Effect.fn.Return<SkillSyncBridgeReconciliationResult<ETag, ESkill>> {
  const environments: Array<SkillSyncBridgeEnvironmentInput> = [];
  const seenEnvIds = new Set<EnvironmentId>();
  for (const env of input.environments) {
    if (seenEnvIds.has(env.environmentId)) continue;
    seenEnvIds.add(env.environmentId);
    environments.push(env);
  }

  // Stage 0: capability, permission, and legacy server partitioning.
  const legacyEnvironmentIds: Array<EnvironmentId> = [];
  const skillEligibleEnvs: Array<SkillSyncBridgeEnvironmentInput> = [];
  const reportStateByEnv = new Map<
    EnvironmentId,
    {
      legacyServer: boolean;
      eligibleForTagSync: boolean;
      eligibleForSkillSync: boolean;
      bridgeOptedIn: boolean | null;
      pendingTransferCount: number;
      error: string | null;
    }
  >();

  for (const env of environments) {
    const legacyServer = env.capabilities?.skillSync !== true;
    const eligibleForTagSync =
      env.capabilities?.repositoryTags === true && env.hasTagWritePermission;
    const eligibleForSkillSync = !legacyServer && env.hasSkillManagePermission;
    if (legacyServer) {
      legacyEnvironmentIds.push(env.environmentId);
    } else if (eligibleForSkillSync) {
      skillEligibleEnvs.push(env);
    }
    reportStateByEnv.set(env.environmentId, {
      legacyServer,
      eligibleForTagSync,
      eligibleForSkillSync,
      bridgeOptedIn: null,
      pendingTransferCount: 0,
      error: null,
    });
  }

  let currentStatus: SkillSyncBridgeStatus = {
    running: true,
    lastReconciledAt: input.previousLastReconciledAt ?? null,
    activeTransfer: null,
    pendingEnvironmentIds: [],
    legacyEnvironmentIds: [...legacyEnvironmentIds],
    lastError: null,
  };

  const publishStatus = (patch: Partial<SkillSyncBridgeStatus>) => {
    currentStatus = {
      ...currentStatus,
      ...patch,
    };
    input.onStatusChange?.(currentStatus);
  };

  const failures: Array<SkillSyncBridgeFailure<ETag | ESkill>> = [];
  const recordFailure = Effect.fn("skillsSync.recordFailure")(function* (
    failure: SkillSyncBridgeFailure<ETag | ESkill>,
  ) {
    failures.push(failure);
    const message = formatErrorMessage(failure.error);
    const report = reportStateByEnv.get(failure.environmentId);
    if (report !== undefined && report.error === null) {
      report.error = message;
    }
    publishStatus({ lastError: message });
    if (input.onError === undefined) {
      yield* Effect.logWarning("Skill client bridge reconciliation step failed.", {
        stage: failure.stage,
        environmentId: failure.environmentId,
        skillId: failure.skillId,
        digest: failure.digest,
        error: failure.error,
      });
    } else {
      yield* input.onError(failure);
    }
  });

  const nowIso = Effect.suspend(() =>
    input.now !== undefined
      ? Effect.succeed(input.now())
      : DateTime.now.pipe(Effect.map((now) => IsoDateTime.make(DateTime.formatIso(now)))),
  );

  publishStatus({ running: true, activeTransfer: null, lastError: null });

  return yield* Effect.gen(function* () {
    // Stage 1: Always reconcile repository tags first so non-peer edge hosts resolve `pending-tags`.
    const tagResult = yield* reconcileConnectedTags({
      environments: environments.map((env) => ({
        environmentId: env.environmentId,
        capabilities: env.capabilities,
        hasWritePermission: env.hasTagWritePermission,
        snapshot: env.tagSnapshot,
      })),
      syncApply: input.transport.tagSyncApply,
      onError: (tagFailure) =>
        recordFailure({
          stage: "tags",
          environmentId: tagFailure.environmentId,
          error: tagFailure.error,
        }),
    });

    const pendingEnvironmentSet = new Set<EnvironmentId>();
    const appliedEnvironmentSet = new Set<EnvironmentId>();
    const replayedRevocations: Array<SkillSyncBridgeReplayedRevocation> = [];
    const completedTransfers: Array<SkillSyncBridgeTransferRecord> = [];
    const pendingTransfers: Array<SkillSyncBridgePendingTransfer> = [];

    const buildReports = (): ReadonlyMap<EnvironmentId, SkillSyncBridgeEnvironmentReport> => {
      const map = new Map<EnvironmentId, SkillSyncBridgeEnvironmentReport>();
      for (const [environmentId, state] of reportStateByEnv) {
        map.set(environmentId, {
          environmentId,
          ...state,
        });
      }
      return map;
    };

    const finalize = (shortCircuited: boolean) =>
      nowIso.pipe(
        Effect.map((reconciledAt): SkillSyncBridgeReconciliationResult<ETag, ESkill> => {
          const pendingEnvironmentIds = Array.from(pendingEnvironmentSet).sort(compareStrings);
          publishStatus({
            running: false,
            lastReconciledAt: reconciledAt,
            activeTransfer: null,
            pendingEnvironmentIds,
            legacyEnvironmentIds: [...legacyEnvironmentIds],
          });
          return {
            tagResult,
            shortCircuited,
            legacyEnvironmentIds: [...legacyEnvironmentIds],
            pendingEnvironmentIds,
            appliedEnvironmentIds: Array.from(appliedEnvironmentSet),
            replayedRevocations,
            completedTransfers,
            pendingTransfers,
            environmentReports: buildReports(),
            failures,
            status: currentStatus,
          };
        }),
      );

    if (skillEligibleEnvs.length < 2) {
      return yield* finalize(true);
    }

    // Stage 2: Lightweight summary probe + trust resolution.
    const summaryByEnv = new Map<EnvironmentId, SkillSyncSummaryResult>();
    const healthyEnvs: Array<SkillSyncBridgeEnvironmentInput> = [];

    for (const env of skillEligibleEnvs) {
      const summary = yield* input.transport.syncSummary(env.environmentId).pipe(
        Effect.matchEffect({
          onFailure: (error) => {
            pendingEnvironmentSet.add(env.environmentId);
            return recordFailure({
              stage: "summary",
              environmentId: env.environmentId,
              error,
            }).pipe(Effect.as(null));
          },
          onSuccess: (value) => Effect.succeed(value),
        }),
      );
      if (summary !== null) {
        summaryByEnv.set(env.environmentId, summary);
        healthyEnvs.push(env);
        const report = reportStateByEnv.get(env.environmentId);
        if (report !== undefined) {
          report.bridgeOptedIn = summary.skillSyncBridgeOptIn;
        }
      }
    }

    if (healthyEnvs.length < 2) {
      return yield* finalize(false);
    }

    const definitionsByEnv = new Map<EnvironmentId, ReadonlyArray<SkillDefinition>>();
    const installationsByEnv = new Map<EnvironmentId, ReadonlyArray<SkillInstallation>>();
    for (const env of healthyEnvs) {
      const loadedState =
        env.skillState !== undefined
          ? env.skillState
          : input.getSkillState !== undefined
            ? yield* input.getSkillState(env.environmentId)
            : undefined;
      definitionsByEnv.set(env.environmentId, loadedState?.definitions ?? []);
      installationsByEnv.set(env.environmentId, loadedState?.installations ?? []);
    }

    const firstSignature = summaryItemsSignature(
      summaryByEnv.get(healthyEnvs[0]!.environmentId)!.items,
    );
    const allSummariesIdentical = healthyEnvs.every(
      (env) => summaryItemsSignature(summaryByEnv.get(env.environmentId)!.items) === firstSignature,
    );
    const anyPendingBlobTransfer = healthyEnvs.some((env) =>
      hasPendingBlobTransferForEnvironment(
        env,
        definitionsByEnv.get(env.environmentId) ?? [],
        installationsByEnv.get(env.environmentId) ?? [],
        summaryByEnv.get(env.environmentId)!.skillSyncBridgeOptIn,
        healthyEnvs,
      ),
    );

    if (allSummariesIdentical && !anyPendingBlobTransfer) {
      return yield* finalize(true);
    }

    // Stage 3: Delta metadata reconciliation and symmetric offline revocation replay.
    const newlyAppliedSkillIdsByEnv = new Map<EnvironmentId, Set<SkillId>>();
    const touchedEnvIds = new Set<EnvironmentId>();
    const summaryItemsByEnv = new Map<EnvironmentId, Map<SkillId, SkillSyncSummaryItem>>();
    for (const env of healthyEnvs) {
      const itemMap = new Map<SkillId, SkillSyncSummaryItem>();
      for (const item of summaryByEnv.get(env.environmentId)!.items) {
        itemMap.set(item.skillId, item);
      }
      summaryItemsByEnv.set(env.environmentId, itemMap);
    }

    if (!allSummariesIdentical) {
      for (const sourceEnv of healthyEnvs) {
        const sourceSummary = summaryByEnv.get(sourceEnv.environmentId)!;
        for (const targetEnv of healthyEnvs) {
          if (sourceEnv.environmentId === targetEnv.environmentId) continue;
          const targetSummary = summaryByEnv.get(targetEnv.environmentId)!;
          const targetTrust = {
            peerTrusted: isTargetPeerTrustedForSource(sourceEnv, targetEnv),
            bridgeOptedIn: targetSummary.skillSyncBridgeOptIn,
          } as const;

          const sourceDefs = definitionsByEnv.get(sourceEnv.environmentId) ?? [];
          const targetDefs = definitionsByEnv.get(targetEnv.environmentId) ?? [];
          const targetDefById = new Map(targetDefs.map((def) => [def.id, def] as const));
          const targetSummaryMap = summaryItemsByEnv.get(targetEnv.environmentId)!;

          const sourceAllowedForTarget: Array<SkillDefinition> = [];
          for (const def of sourceDefs) {
            if (def.propagation.value.mode === "local-only") continue;
            if (def.deleted.value !== null) {
              if (targetDefById.has(def.id) || targetSummaryMap.has(def.id)) {
                sourceAllowedForTarget.push(def);
              }
              continue;
            }
            if (
              isEnvironmentAllowedByPropagation(
                def.propagation.value,
                targetEnv.environmentId,
                targetTrust,
              )
            ) {
              sourceAllowedForTarget.push(def);
            }
          }

          if (sourceAllowedForTarget.length === 0) continue;

          const targetSharedDefs = targetDefs.filter(
            (def) => def.propagation.value.mode !== "local-only",
          );
          const mergeOutcome = mergeSkillDefinitions(targetSharedDefs, sourceAllowedForTarget);
          const changedIds = new Set<SkillId>(mergeOutcome.changed.map((def) => def.id));

          const deltaDefinitions: Array<SkillDefinition> = [];
          for (const sourceDef of sourceAllowedForTarget) {
            const targetDef = targetDefById.get(sourceDef.id);
            if (targetDef === undefined) {
              const targetItem = targetSummaryMap.get(sourceDef.id);
              if (
                targetItem !== undefined &&
                compareSkillClocks(maxSkillDefinitionClock(sourceDef), targetItem.maxClock) <= 0 &&
                sourceDef.desiredRelease.value.digest === targetItem.desiredDigest &&
                sourceDef.deleted.value === targetItem.deletedAt
              ) {
                continue;
              }
              deltaDefinitions.push(sourceDef);
              continue;
            }
            if (
              changedIds.has(sourceDef.id) ||
              isPolicyRevokedForSource(targetDef, sourceDef, sourceEnv.environmentId)
            ) {
              deltaDefinitions.push(sourceDef);
            }
          }

          if (deltaDefinitions.length === 0) continue;

          const applyResult = yield* input.transport
            .syncApply(targetEnv.environmentId, {
              definitions: deltaDefinitions,
              sourceEnvironmentId: sourceEnv.environmentId,
              sourceBridgeOptedIn: sourceSummary.skillSyncBridgeOptIn,
            })
            .pipe(
              Effect.matchEffect({
                onFailure: (error) => {
                  pendingEnvironmentSet.add(targetEnv.environmentId);
                  return recordFailure({
                    stage: "apply",
                    environmentId: targetEnv.environmentId,
                    error,
                  }).pipe(Effect.as(null));
                },
                onSuccess: (value) => Effect.succeed(value),
              }),
            );

          if (applyResult === null) continue;

          appliedEnvironmentSet.add(targetEnv.environmentId);
          touchedEnvIds.add(targetEnv.environmentId);

          const updatedTargetDefs = applyRemoteResultToLocalDefinitions(
            targetDefs,
            deltaDefinitions,
            applyResult,
          );
          definitionsByEnv.set(targetEnv.environmentId, updatedTargetDefs);

          const updatedTargetSummary = new Map<SkillId, SkillSyncSummaryItem>(targetSummaryMap);
          for (const item of toSummaryItems(updatedTargetDefs)) {
            updatedTargetSummary.set(item.skillId, item);
          }
          for (const revokedId of applyResult.revokedSkillIds) {
            updatedTargetSummary.delete(revokedId);
          }
          summaryItemsByEnv.set(targetEnv.environmentId, updatedTargetSummary);

          let newlyApplied = newlyAppliedSkillIdsByEnv.get(targetEnv.environmentId);
          if (newlyApplied === undefined) {
            newlyApplied = new Set<SkillId>();
            newlyAppliedSkillIdsByEnv.set(targetEnv.environmentId, newlyApplied);
          }
          for (const def of applyResult.changed.definitions) {
            newlyApplied.add(def.id);
          }
          for (const def of deltaDefinitions) {
            if (
              updatedTargetDefs.some(
                (entry) =>
                  entry.id === def.id &&
                  entry.deleted.value === null &&
                  entry.propagation.value.mode !== "local-only",
              )
            ) {
              newlyApplied.add(def.id);
            }
          }

          const returnedRevocations = applyResult.snapshot.revocations;
          if (returnedRevocations !== undefined && returnedRevocations.length > 0) {
            const replayResult = yield* input.transport
              .syncApply(sourceEnv.environmentId, {
                definitions: [],
                revocations: returnedRevocations,
                sourceEnvironmentId: targetEnv.environmentId,
                sourceBridgeOptedIn: targetSummary.skillSyncBridgeOptIn,
              })
              .pipe(
                Effect.matchEffect({
                  onFailure: (error) => {
                    pendingEnvironmentSet.add(sourceEnv.environmentId);
                    return recordFailure({
                      stage: "revocation-replay",
                      environmentId: sourceEnv.environmentId,
                      error,
                    }).pipe(Effect.as(null));
                  },
                  onSuccess: (value) => Effect.succeed(value),
                }),
              );

            if (replayResult !== null) {
              touchedEnvIds.add(sourceEnv.environmentId);
              replayedRevocations.push({
                sourceEnvironmentId: sourceEnv.environmentId,
                targetEnvironmentId: targetEnv.environmentId,
                revocations: returnedRevocations,
              });
              const updatedSourceDefs = removeRevokedDefinitions(
                definitionsByEnv.get(sourceEnv.environmentId) ?? [],
                returnedRevocations,
                replayResult.revokedSkillIds,
              );
              definitionsByEnv.set(sourceEnv.environmentId, updatedSourceDefs);
              const removedSourceIds = new Set<SkillId>([
                ...replayResult.revokedSkillIds,
                ...returnedRevocations.map((rev) => rev.skillId),
              ]);
              const remainingSourceDefs = new Set(updatedSourceDefs.map((def) => def.id));
              installationsByEnv.set(
                sourceEnv.environmentId,
                (installationsByEnv.get(sourceEnv.environmentId) ?? []).filter(
                  (inst) =>
                    !removedSourceIds.has(inst.skillId) || remainingSourceDefs.has(inst.skillId),
                ),
              );
              const updatedSourceSummary = new Map(summaryItemsByEnv.get(sourceEnv.environmentId)!);
              for (const removedId of removedSourceIds) {
                if (!remainingSourceDefs.has(removedId)) {
                  updatedSourceSummary.delete(removedId);
                }
              }
              summaryItemsByEnv.set(sourceEnv.environmentId, updatedSourceSummary);
            }
          }
        }
      }

      if (input.getSkillState !== undefined && touchedEnvIds.size > 0) {
        for (const envId of touchedEnvIds) {
          const refreshed = yield* input.getSkillState(envId);
          if (refreshed !== undefined) {
            definitionsByEnv.set(envId, refreshed.definitions);
            installationsByEnv.set(envId, refreshed.installations);
          }
        }
      }
    }

    // Stage 4: Strict-serial (concurrency = 1) 512 KiB bounded chunked blob relay.
    for (const targetEnv of healthyEnvs) {
      const targetSummary = summaryByEnv.get(targetEnv.environmentId)!;
      const targetDefs = [...(definitionsByEnv.get(targetEnv.environmentId) ?? [])].sort(
        (left, right) => compareStrings(left.id, right.id),
      );
      const targetInstallations = installationsByEnv.get(targetEnv.environmentId) ?? [];
      const instBySkillId = new Map<SkillId, SkillInstallation>(
        targetInstallations.map((inst) => [inst.skillId, inst] as const),
      );
      const newlyApplied = newlyAppliedSkillIdsByEnv.get(targetEnv.environmentId);

      for (const def of targetDefs) {
        if (def.deleted.value !== null) continue;
        if (def.propagation.value.mode === "local-only") continue;
        if (!isInEnvironmentScope(def, targetEnv.environmentId)) continue;

        const digest = def.desiredRelease.value.digest;
        const inst = instBySkillId.get(def.id);
        if (inst !== undefined) {
          if (inst.status === "not-in-scope" || inst.status === "metadata-only") continue;
        }

        const needsTransfer =
          inst !== undefined
            ? (inst.status === "waiting-transfer" && !installationHoldsDigest(inst, digest)) ||
              ((inst.status === "local-modified" || inst.status === "version-conflict") &&
                !installationHoldsDigest(inst, digest)) ||
              (newlyApplied?.has(def.id) === true &&
                !installationHoldsDigest(inst, digest) &&
                inst.status !== "pending-tags" &&
                inst.status !== "downloading")
            : newlyApplied?.has(def.id) === true;

        if (!needsTransfer) continue;

        const targetPolicyAllowsAnySource =
          def.propagation.value.mode === "selected-environments"
            ? def.propagation.value.environmentIds.includes(targetEnv.environmentId)
            : targetSummary.skillSyncBridgeOptIn ||
              healthyEnvs.some(
                (candidate) =>
                  candidate.environmentId !== targetEnv.environmentId &&
                  isTargetPeerTrustedForSource(candidate, targetEnv),
              );

        if (!targetPolicyAllowsAnySource) continue;

        let selectedSource: SkillSyncBridgeEnvironmentInput | null = null;
        for (const candidate of healthyEnvs) {
          if (candidate.environmentId === targetEnv.environmentId) continue;
          const candidateTrust = {
            peerTrusted: isTargetPeerTrustedForSource(candidate, targetEnv),
            bridgeOptedIn: targetSummary.skillSyncBridgeOptIn,
          } as const;
          if (
            !isEnvironmentAllowedByPropagation(
              def.propagation.value,
              targetEnv.environmentId,
              candidateTrust,
            )
          ) {
            continue;
          }
          const candidateDef = (definitionsByEnv.get(candidate.environmentId) ?? []).find(
            (entry) => entry.id === def.id,
          );
          if (
            candidateDef !== undefined &&
            (candidateDef.deleted.value !== null ||
              candidateDef.propagation.value.mode === "local-only")
          ) {
            continue;
          }
          const candidateInst = (installationsByEnv.get(candidate.environmentId) ?? []).find(
            (entry) => entry.skillId === def.id,
          );
          if (installationHoldsDigest(candidateInst, digest)) {
            selectedSource = candidate;
            break;
          }
        }

        if (selectedSource === null) {
          pendingTransfers.push({
            skillId: def.id,
            digest,
            targetEnvironmentId: targetEnv.environmentId,
          });
          pendingEnvironmentSet.add(targetEnv.environmentId);
          const report = reportStateByEnv.get(targetEnv.environmentId);
          if (report !== undefined) {
            report.pendingTransferCount += 1;
          }
          continue;
        }

        const transferId = generateSkillTransferId(input.generateUuid);
        const sourceEnvId = selectedSource.environmentId;
        const targetEnvId = targetEnv.environmentId;
        let transferStartedOnTarget = false;
        let transferCompleted = false;
        let totalChunks = 1;
        let expectedTotalBytes: number | null = null;

        const abortTargetTransfer = () =>
          transferStartedOnTarget && !transferCompleted
            ? input.transport.blobAbortTransfer(targetEnvId, { transferId }).pipe(
                Effect.catch((abortError) =>
                  Effect.logWarning("Failed to abort incomplete skill blob transfer.", {
                    targetEnvironmentId: targetEnvId,
                    transferId,
                    error: abortError,
                  }),
                ),
              )
            : Effect.void;

        const transferOutcome = yield* Effect.gen(function* () {
          // Strict serial loop (concurrency = 1): each chunk is read, written, and dropped immediately.
          for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
            const chunk = yield* input.transport.blobReadChunk(sourceEnvId, {
              skillId: def.id,
              digest,
              chunkIndex,
            });
            if (chunkIndex === 0) {
              if (
                !Number.isInteger(chunk.totalChunks) ||
                chunk.totalChunks < 1 ||
                chunk.totalChunks > SKILL_BLOB_MAX_CHUNKS
              ) {
                return yield* new SkillManagerError({
                  operation: "skills.blobTransfer",
                  reason: "invalid-package",
                  diagnostics: "Skill blob chunk count is out of bounds.",
                });
              }
              totalChunks = chunk.totalChunks;
              expectedTotalBytes = chunk.totalBytes;
              publishStatus({
                activeTransfer: {
                  skillId: def.id,
                  digest,
                  sourceEnvironmentId: sourceEnvId,
                  targetEnvironmentId: targetEnvId,
                  completedChunks: 0,
                  totalChunks,
                },
              });
            }
            if (
              chunk.skillId !== def.id ||
              chunk.digest !== digest ||
              chunk.chunkIndex !== chunkIndex ||
              chunk.totalChunks !== totalChunks ||
              chunk.totalBytes !== expectedTotalBytes
            ) {
              return yield* new SkillManagerError({
                operation: "skills.blobTransfer",
                reason: "invalid-package",
                diagnostics: "Skill blob chunk metadata changed mid-transfer.",
              });
            }
            transferStartedOnTarget = true;
            const writeResult = yield* input.transport.blobWriteChunk(targetEnvId, {
              transferId,
              chunk,
            });
            if (writeResult.completed) {
              transferCompleted = true;
            }
            publishStatus({
              activeTransfer: {
                skillId: def.id,
                digest,
                sourceEnvironmentId: sourceEnvId,
                targetEnvironmentId: targetEnvId,
                completedChunks: chunkIndex + 1,
                totalChunks,
              },
            });
          }

          if (!transferCompleted) {
            return yield* new SkillManagerError({
              operation: "skills.blobTransfer",
              reason: "io",
              diagnostics: "Target environment did not confirm transfer completion.",
            });
          }
          return true as const;
        }).pipe(
          Effect.onInterrupt(() => abortTargetTransfer()),
          Effect.matchEffect({
            onFailure: (error) =>
              abortTargetTransfer().pipe(
                Effect.andThen(
                  recordFailure({
                    stage: "blob-transfer",
                    environmentId: targetEnvId,
                    skillId: def.id,
                    digest,
                    error: error as ESkill,
                  }),
                ),
                Effect.as(false as const),
              ),
            onSuccess: () => Effect.succeed(true as const),
          }),
        );

        publishStatus({ activeTransfer: null });

        if (!transferOutcome) {
          pendingEnvironmentSet.add(targetEnvId);
          pendingTransfers.push({
            skillId: def.id,
            digest,
            targetEnvironmentId: targetEnvId,
          });
          const report = reportStateByEnv.get(targetEnvId);
          if (report !== undefined) {
            report.pendingTransferCount += 1;
          }
          continue;
        }

        completedTransfers.push({
          transferId,
          skillId: def.id,
          digest,
          sourceEnvironmentId: sourceEnvId,
          targetEnvironmentId: targetEnvId,
          totalChunks,
        });

        const existingInst = instBySkillId.get(def.id);
        const nextLocalVersions =
          existingInst === undefined
            ? [digest]
            : existingInst.localVersions.includes(digest)
              ? existingInst.localVersions
              : [...existingInst.localVersions, digest];
        const nextInst: SkillInstallation =
          existingInst === undefined
            ? {
                skillId: def.id,
                environmentId: targetEnvId,
                installedDigest: digest,
                actualDigest: digest,
                availableUpstreamDigest: null,
                status: "installed",
                failureReason: null,
                failureDetail: null,
                localVersions: nextLocalVersions,
                cliExports: [],
                lastSyncedAt: null,
              }
            : {
                ...existingInst,
                installedDigest:
                  existingInst.status === "local-modified" ||
                  existingInst.status === "version-conflict"
                    ? existingInst.installedDigest
                    : digest,
                status:
                  existingInst.status === "local-modified" ||
                  existingInst.status === "version-conflict"
                    ? existingInst.status
                    : "installed",
                localVersions: nextLocalVersions,
              };
        instBySkillId.set(def.id, nextInst);
        installationsByEnv.set(targetEnvId, Array.from(instBySkillId.values()));
      }
    }

    return yield* finalize(false);
  }).pipe(
    Effect.onInterrupt(() =>
      Effect.sync(() => {
        publishStatus({ running: false, activeTransfer: null });
      }),
    ),
  );
});

export interface SkillSyncBridgeCoordinator<TResult, ERun = never> {
  readonly trigger: () => Effect.Effect<TResult, ERun>;
  readonly schedule: () => Effect.Effect<void>;
  readonly isRunning: () => boolean;
  readonly drain: Effect.Effect<void>;
}

/**
 * Single-flight coordinator ensuring at most one reconciliation pass executes at a time;
 * concurrent reconnect triggers coalesce into one sequential dirty rerun.
 */
export function createSkillSyncBridgeCoordinator<TResult, ERun = never>(
  run: () => Effect.Effect<TResult, ERun>,
): SkillSyncBridgeCoordinator<TResult, ERun> {
  type RunDeferred = Deferred.Deferred<TResult, ERun>;

  let inFlight = false;
  let activeDeferred: RunDeferred | null = null;
  let pendingDeferred: RunDeferred | null = null;

  const startWorker = Effect.fn("skillsSync.coordinatorWorker")(
    function* (firstDeferred: RunDeferred) {
      let current: RunDeferred | null = firstDeferred;
      while (current !== null) {
        const runningDeferred = current;
        const exit = yield* Effect.exit(run());
        current = yield* Effect.sync(() => {
          const next = pendingDeferred;
          if (next === null) {
            inFlight = false;
            activeDeferred = null;
          } else {
            pendingDeferred = null;
            activeDeferred = next;
          }
          Deferred.doneUnsafe(runningDeferred, exit);
          return next;
        });
      }
    },
    Effect.onInterrupt((interruptors) =>
      Effect.sync(() => {
        const exit = Exit.failCause(Cause.interrupt(interruptors.values().next().value));
        const active = activeDeferred;
        const pending = pendingDeferred;
        inFlight = false;
        activeDeferred = null;
        pendingDeferred = null;
        if (active !== null) Deferred.doneUnsafe(active, exit);
        if (pending !== null) Deferred.doneUnsafe(pending, exit);
      }),
    ),
    Effect.forkDetach({ startImmediately: true }),
    Effect.asVoid,
  );

  const enqueueRun = (): Effect.Effect<RunDeferred> =>
    Effect.uninterruptible(
      Effect.gen(function* () {
        if (!inFlight) {
          const deferred = Deferred.makeUnsafe<TResult, ERun>();
          inFlight = true;
          activeDeferred = deferred;
          yield* startWorker(deferred);
          return deferred;
        }
        if (pendingDeferred === null) {
          pendingDeferred = Deferred.makeUnsafe<TResult, ERun>();
        }
        return pendingDeferred;
      }),
    );

  const trigger: SkillSyncBridgeCoordinator<TResult, ERun>["trigger"] = () =>
    enqueueRun().pipe(Effect.flatMap((deferred) => Deferred.await(deferred)));

  const schedule: SkillSyncBridgeCoordinator<TResult, ERun>["schedule"] = () =>
    enqueueRun().pipe(Effect.asVoid);

  const drain: Effect.Effect<void> = Effect.suspend(() => {
    const target = pendingDeferred ?? activeDeferred;
    if (target === null) return Effect.void;
    return Deferred.await(target).pipe(Effect.ignore, Effect.andThen(drain));
  });

  return {
    trigger,
    schedule,
    isRunning: () => inFlight,
    drain,
  };
}
