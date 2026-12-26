import {
  compareSkillClocks,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  isEnvironmentAllowedByPropagation,
  IsoDateTime,
  maxSkillDefinitionClock,
  mergeSkillDefinitions,
  SKILL_BLOB_MAX_BYTES,
  SKILL_BLOB_MAX_CHUNKS,
  type SkillBlobAbortTransferInput,
  type SkillBlobChunk,
  type SkillBlobReadChunkInput,
  type SkillBlobWriteChunkInput,
  type SkillBlobWriteChunkResult,
  type SkillClientSyncApplyInput,
  type SkillClientSyncApplyResult,
  type SkillClock,
  type SkillDefinition,
  type SkillDigest,
  type SkillId,
  type SkillInstallation,
  SkillManagerError,
  type SkillPropagationPolicy,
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
  if (target.trustedPeerEnvironmentIds !== undefined) {
    return hasPeerLinkTo(target, source.environmentId);
  }
  return target.peerTrusted === true && source.peerTrusted !== false;
}

interface WinningPropagation {
  readonly policy: SkillPropagationPolicy;
  readonly clock: SkillClock;
  readonly sourceEnvironmentId: EnvironmentId;
}

function isOwnLocalOnlyDefinition(
  definition: SkillDefinition,
  environmentId: EnvironmentId,
): boolean {
  return (
    definition.propagation.value.mode === "local-only" &&
    definition.propagation.value.originEnvironmentId === environmentId
  );
}

function isExcludedByPropagationPolicy(
  policy: SkillPropagationPolicy,
  environmentId: EnvironmentId,
): boolean {
  if (policy.mode === "local-only") {
    return policy.originEnvironmentId !== environmentId;
  }
  if (policy.mode === "selected-environments") {
    return !policy.environmentIds.includes(environmentId);
  }
  return false;
}

function propagationStrictness(policy: SkillPropagationPolicy): number {
  switch (policy.mode) {
    case "local-only":
      return 2;
    case "selected-environments":
      return 1;
    case "trusted-all":
      return 0;
  }
}

function computeWinningPropagations(
  environments: ReadonlyArray<SkillSyncBridgeEnvironmentInput>,
  definitionsByEnv: ReadonlyMap<EnvironmentId, ReadonlyArray<SkillDefinition>>,
): Map<SkillId, WinningPropagation> {
  const winning = new Map<SkillId, WinningPropagation>();
  for (const env of environments) {
    for (const def of definitionsByEnv.get(env.environmentId) ?? []) {
      if (
        def.propagation.value.mode === "local-only" &&
        def.propagation.value.originEnvironmentId !== env.environmentId
      ) {
        continue;
      }
      const current = winning.get(def.id);
      if (current === undefined) {
        winning.set(def.id, {
          policy: def.propagation.value,
          clock: def.propagation.clock,
          sourceEnvironmentId: env.environmentId,
        });
        continue;
      }
      const clockCmp = compareSkillClocks(def.propagation.clock, current.clock);
      if (clockCmp > 0) {
        winning.set(def.id, {
          policy: def.propagation.value,
          clock: def.propagation.clock,
          sourceEnvironmentId: env.environmentId,
        });
        continue;
      }
      if (clockCmp === 0) {
        const nextStrictness = propagationStrictness(def.propagation.value);
        const currentStrictness = propagationStrictness(current.policy);
        if (
          nextStrictness > currentStrictness ||
          (nextStrictness === currentStrictness &&
            isExcludedByPropagationPolicy(current.policy, current.sourceEnvironmentId) &&
            !isExcludedByPropagationPolicy(def.propagation.value, env.environmentId))
        ) {
          winning.set(def.id, {
            policy: def.propagation.value,
            clock: def.propagation.clock,
            sourceEnvironmentId: env.environmentId,
          });
        }
      }
    }
  }
  return winning;
}

function isExcludedByWinningPropagation(
  winning: WinningPropagation | undefined,
  def: SkillDefinition,
  environmentId: EnvironmentId,
): boolean {
  if (winning === undefined) return false;
  if (!isExcludedByPropagationPolicy(winning.policy, environmentId)) return false;
  return compareSkillClocks(winning.clock, def.propagation.clock) >= 0;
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

function definitionCovers(
  candidate: SkillDefinition | undefined,
  expected: SkillDefinition,
): boolean {
  if (candidate === undefined) return false;
  return mergeSkillDefinitions([candidate], [expected]).changed.length === 0;
}

function definitionNeedsBlobTransfer(
  def: SkillDefinition,
  inst: SkillInstallation | undefined,
  targetEnvId: EnvironmentId,
): boolean {
  if (def.deleted.value !== null) return false;
  if (def.propagation.value.mode === "local-only") return false;
  if (!isInEnvironmentScope(def, targetEnvId)) return false;
  const desiredDigest = def.desiredRelease.value.digest;
  if (inst === undefined) return true;
  if (
    inst.status === "not-in-scope" ||
    inst.status === "metadata-only" ||
    inst.status === "downloading"
  ) {
    return false;
  }
  return !installationHoldsDigest(inst, desiredDigest);
}

function hasPendingBlobTransferForEnvironment(
  environment: SkillSyncBridgeEnvironmentInput,
  definitions: ReadonlyArray<SkillDefinition>,
  installations: ReadonlyArray<SkillInstallation>,
  bridgeOptedIn: boolean,
  allReadyEnvs: ReadonlyArray<SkillSyncBridgeEnvironmentInput>,
  winningPropagationBySkillId: ReadonlyMap<SkillId, WinningPropagation>,
): boolean {
  const instBySkillId = new Map<SkillId, SkillInstallation>(
    installations.map((inst) => [inst.skillId, inst] as const),
  );
  for (const def of definitions) {
    if (
      isExcludedByWinningPropagation(
        winningPropagationBySkillId.get(def.id),
        def,
        environment.environmentId,
      )
    ) {
      continue;
    }
    const inst = instBySkillId.get(def.id);
    if (!definitionNeedsBlobTransfer(def, inst, environment.environmentId)) continue;
    const allowedBySomeSource = allReadyEnvs.some(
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

function computeForwardDeltaDefinitions(input: {
  readonly sourceEnv: SkillSyncBridgeEnvironmentInput;
  readonly targetEnv: SkillSyncBridgeEnvironmentInput;
  readonly targetBridgeOptedIn: boolean;
  readonly sourceDefs: ReadonlyArray<SkillDefinition>;
  readonly targetDefs: ReadonlyArray<SkillDefinition>;
  readonly targetSummaryMap: ReadonlyMap<SkillId, SkillSyncSummaryItem>;
  readonly winningPropagationBySkillId: ReadonlyMap<SkillId, WinningPropagation>;
  readonly revokedClockByEnvAndSkill: ReadonlyMap<EnvironmentId, ReadonlyMap<SkillId, SkillClock>>;
}): ReadonlyArray<SkillDefinition> {
  const targetTrust = {
    peerTrusted: isTargetPeerTrustedForSource(input.sourceEnv, input.targetEnv),
    bridgeOptedIn: input.targetBridgeOptedIn,
  } as const;
  const targetDefById = new Map(input.targetDefs.map((def) => [def.id, def] as const));
  const sourceRevoked = input.revokedClockByEnvAndSkill.get(input.sourceEnv.environmentId);
  const targetRevoked = input.revokedClockByEnvAndSkill.get(input.targetEnv.environmentId);

  const sourceAllowedForTarget: Array<SkillDefinition> = [];
  for (const def of input.sourceDefs) {
    if (def.propagation.value.mode === "local-only") continue;
    const winning = input.winningPropagationBySkillId.get(def.id);
    if (
      isExcludedByWinningPropagation(winning, def, input.sourceEnv.environmentId) ||
      isExcludedByWinningPropagation(winning, def, input.targetEnv.environmentId)
    ) {
      continue;
    }
    const sourceRevClock = sourceRevoked?.get(def.id);
    if (
      sourceRevClock !== undefined &&
      compareSkillClocks(sourceRevClock, def.propagation.clock) >= 0
    ) {
      continue;
    }
    const targetRevClock = targetRevoked?.get(def.id);
    if (
      targetRevClock !== undefined &&
      compareSkillClocks(targetRevClock, def.propagation.clock) >= 0
    ) {
      continue;
    }
    const targetDef = targetDefById.get(def.id);
    if (
      targetDef !== undefined &&
      isOwnLocalOnlyDefinition(targetDef, input.targetEnv.environmentId)
    ) {
      continue;
    }
    if (def.deleted.value !== null) {
      if (targetDef !== undefined || input.targetSummaryMap.has(def.id)) {
        sourceAllowedForTarget.push(def);
      }
      continue;
    }
    if (
      isEnvironmentAllowedByPropagation(
        def.propagation.value,
        input.targetEnv.environmentId,
        targetTrust,
      )
    ) {
      sourceAllowedForTarget.push(def);
    }
  }

  if (sourceAllowedForTarget.length === 0) return [];

  const targetSharedDefs = input.targetDefs.filter(
    (def) => def.propagation.value.mode !== "local-only",
  );
  const mergeOutcome = mergeSkillDefinitions(targetSharedDefs, sourceAllowedForTarget);
  const changedIds = new Set<SkillId>(mergeOutcome.changed.map((def) => def.id));

  const deltaDefinitions: Array<SkillDefinition> = [];
  for (const sourceDef of sourceAllowedForTarget) {
    if (changedIds.has(sourceDef.id)) {
      deltaDefinitions.push(sourceDef);
    }
  }
  return deltaDefinitions;
}

function pickBlobSourceEnvironment(input: {
  readonly def: SkillDefinition;
  readonly digest: SkillDigest;
  readonly targetEnv: SkillSyncBridgeEnvironmentInput;
  readonly targetBridgeOptedIn: boolean;
  readonly readyEnvs: ReadonlyArray<SkillSyncBridgeEnvironmentInput>;
  readonly definitionsByEnv: ReadonlyMap<EnvironmentId, ReadonlyArray<SkillDefinition>>;
  readonly installationsByEnv: ReadonlyMap<EnvironmentId, ReadonlyArray<SkillInstallation>>;
}): SkillSyncBridgeEnvironmentInput | null {
  for (const candidate of input.readyEnvs) {
    if (candidate.environmentId === input.targetEnv.environmentId) continue;
    const candidateTrust = {
      peerTrusted: isTargetPeerTrustedForSource(candidate, input.targetEnv),
      bridgeOptedIn: input.targetBridgeOptedIn,
    } as const;
    if (
      !isEnvironmentAllowedByPropagation(
        input.def.propagation.value,
        input.targetEnv.environmentId,
        candidateTrust,
      )
    ) {
      continue;
    }
    const candidateDef = (input.definitionsByEnv.get(candidate.environmentId) ?? []).find(
      (entry) => entry.id === input.def.id,
    );
    if (
      candidateDef === undefined ||
      candidateDef.deleted.value !== null ||
      candidateDef.propagation.value.mode === "local-only" ||
      !isEnvironmentAllowedByPropagation(
        candidateDef.propagation.value,
        input.targetEnv.environmentId,
        candidateTrust,
      )
    ) {
      continue;
    }
    const candidateInst = (input.installationsByEnv.get(candidate.environmentId) ?? []).find(
      (entry) => entry.skillId === input.def.id,
    );
    if (installationHoldsDigest(candidateInst, input.digest)) {
      return candidate;
    }
  }
  return null;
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
  const returnedChangedIds = new Set<SkillId>(result.changed.definitions.map((def) => def.id));
  const returnedSnapshotIds = new Set<SkillId>(result.snapshot.definitions.map((def) => def.id));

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
  const acceptedSent: Array<SkillDefinition> = [];
  for (const def of sentDefinitions) {
    if (
      revoked.has(def.id) ||
      rejectedForSource.has(def.id) ||
      localOnlyIds.has(def.id) ||
      def.propagation.value.mode === "local-only"
    ) {
      continue;
    }
    // Trust authoritative server definitions when returned instead of overwriting them with client-sent copies.
    if (returnedChangedIds.has(def.id) || returnedSnapshotIds.has(def.id)) {
      continue;
    }
    if (def.propagation.value.mode === "trusted-all" && def.deleted.value === null) {
      continue;
    }
    acceptedSent.push(def);
  }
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

    const readyEnvs: Array<SkillSyncBridgeEnvironmentInput> = [];
    const definitionsByEnv = new Map<EnvironmentId, ReadonlyArray<SkillDefinition>>();
    const installationsByEnv = new Map<EnvironmentId, ReadonlyArray<SkillInstallation>>();
    for (const env of healthyEnvs) {
      const loadedState =
        env.skillState !== undefined
          ? env.skillState
          : input.getSkillState !== undefined
            ? yield* input.getSkillState(env.environmentId)
            : undefined;
      if (loadedState === undefined) {
        pendingEnvironmentSet.add(env.environmentId);
        continue;
      }
      readyEnvs.push(env);
      definitionsByEnv.set(env.environmentId, loadedState.definitions);
      installationsByEnv.set(env.environmentId, loadedState.installations);
    }

    if (readyEnvs.length < 2) {
      return yield* finalize(false);
    }

    const summaryItemsByEnv = new Map<EnvironmentId, Map<SkillId, SkillSyncSummaryItem>>();
    for (const env of readyEnvs) {
      const itemMap = new Map<SkillId, SkillSyncSummaryItem>();
      for (const item of summaryByEnv.get(env.environmentId)!.items) {
        itemMap.set(item.skillId, item);
      }
      summaryItemsByEnv.set(env.environmentId, itemMap);
    }

    let winningPropagationBySkillId = computeWinningPropagations(readyEnvs, definitionsByEnv);
    const revokedClockByEnvAndSkill = new Map<EnvironmentId, Map<SkillId, SkillClock>>();

    const hasProactiveRevocations = readyEnvs.some((env) =>
      (definitionsByEnv.get(env.environmentId) ?? []).some(
        (def) =>
          !isOwnLocalOnlyDefinition(def, env.environmentId) &&
          isExcludedByWinningPropagation(
            winningPropagationBySkillId.get(def.id),
            def,
            env.environmentId,
          ),
      ),
    );
    const hasForwardMetadataDelta =
      !hasProactiveRevocations &&
      readyEnvs.some((sourceEnv) =>
        readyEnvs.some((targetEnv) => {
          if (sourceEnv.environmentId === targetEnv.environmentId) return false;
          const targetSummary = summaryByEnv.get(targetEnv.environmentId)!;
          return (
            computeForwardDeltaDefinitions({
              sourceEnv,
              targetEnv,
              targetBridgeOptedIn: targetSummary.skillSyncBridgeOptIn,
              sourceDefs: definitionsByEnv.get(sourceEnv.environmentId) ?? [],
              targetDefs: definitionsByEnv.get(targetEnv.environmentId) ?? [],
              targetSummaryMap: summaryItemsByEnv.get(targetEnv.environmentId)!,
              winningPropagationBySkillId,
              revokedClockByEnvAndSkill,
            }).length > 0
          );
        }),
      );
    const anyPendingBlobTransfer = readyEnvs.some((env) =>
      hasPendingBlobTransferForEnvironment(
        env,
        definitionsByEnv.get(env.environmentId) ?? [],
        installationsByEnv.get(env.environmentId) ?? [],
        summaryByEnv.get(env.environmentId)!.skillSyncBridgeOptIn,
        readyEnvs,
        winningPropagationBySkillId,
      ),
    );

    if (!hasProactiveRevocations && !hasForwardMetadataDelta && !anyPendingBlobTransfer) {
      return yield* finalize(pendingEnvironmentSet.size === 0);
    }

    // Stage 3: Global winning-propagation revocations first, then forward delta sync and replay.
    const touchedEnvIds = new Set<EnvironmentId>();

    const recordRevokedClock = (envId: EnvironmentId, skillId: SkillId, clock: SkillClock) => {
      let map = revokedClockByEnvAndSkill.get(envId);
      if (map === undefined) {
        map = new Map<SkillId, SkillClock>();
        revokedClockByEnvAndSkill.set(envId, map);
      }
      const existing = map.get(skillId);
      if (existing === undefined || compareSkillClocks(clock, existing) > 0) {
        map.set(skillId, clock);
      }
    };

    const isRevokedForEnv = (
      envId: EnvironmentId,
      skillId: SkillId,
      clock: SkillClock,
    ): boolean => {
      const existing = revokedClockByEnvAndSkill.get(envId)?.get(skillId);
      return existing !== undefined && compareSkillClocks(existing, clock) >= 0;
    };

    const applyRevocationsToEnvironment = Effect.fn("skillsSync.applyRevocationsToEnvironment")(
      function* (
        targetEnvId: EnvironmentId,
        revocations: ReadonlyArray<SkillSyncRevocation>,
        originEnvId: EnvironmentId | undefined,
      ) {
        const toSend = revocations.filter(
          (rev) => !isRevokedForEnv(targetEnvId, rev.skillId, rev.clock),
        );
        if (toSend.length === 0) return;

        const effectiveSourceEnvId =
          originEnvId !== undefined && originEnvId !== targetEnvId ? originEnvId : undefined;
        const sourceSummary =
          effectiveSourceEnvId !== undefined ? summaryByEnv.get(effectiveSourceEnvId) : undefined;
        const replayResult = yield* input.transport
          .syncApply(targetEnvId, {
            definitions: [],
            revocations: toSend,
            ...(effectiveSourceEnvId !== undefined
              ? {
                  sourceEnvironmentId: effectiveSourceEnvId,
                  ...(sourceSummary !== undefined
                    ? { sourceBridgeOptedIn: sourceSummary.skillSyncBridgeOptIn }
                    : {}),
                }
              : {}),
          })
          .pipe(
            Effect.matchEffect({
              onFailure: (error) => {
                pendingEnvironmentSet.add(targetEnvId);
                return recordFailure({
                  stage: "revocation-replay",
                  environmentId: targetEnvId,
                  error,
                }).pipe(Effect.as(null));
              },
              onSuccess: (value) => Effect.succeed(value),
            }),
          );

        if (replayResult === null) return;

        appliedEnvironmentSet.add(targetEnvId);
        touchedEnvIds.add(targetEnvId);
        for (const rev of toSend) {
          recordRevokedClock(targetEnvId, rev.skillId, rev.clock);
        }
        replayedRevocations.push({
          sourceEnvironmentId: targetEnvId,
          targetEnvironmentId: effectiveSourceEnvId ?? targetEnvId,
          revocations: toSend,
        });

        const updatedDefs = removeRevokedDefinitions(
          definitionsByEnv.get(targetEnvId) ?? [],
          toSend,
          replayResult.revokedSkillIds,
        );
        definitionsByEnv.set(targetEnvId, updatedDefs);
        const removedIds = new Set<SkillId>([
          ...replayResult.revokedSkillIds,
          ...toSend.map((rev) => rev.skillId),
        ]);
        const remainingDefIds = new Set(updatedDefs.map((def) => def.id));
        installationsByEnv.set(
          targetEnvId,
          (installationsByEnv.get(targetEnvId) ?? []).filter(
            (inst) => !removedIds.has(inst.skillId) || remainingDefIds.has(inst.skillId),
          ),
        );
        const updatedSummary = new Map(summaryItemsByEnv.get(targetEnvId)!);
        for (const removedId of removedIds) {
          if (!remainingDefIds.has(removedId)) {
            updatedSummary.delete(removedId);
          }
        }
        summaryItemsByEnv.set(targetEnvId, updatedSummary);
      },
    );

    // Phase 3.1: Apply authoritative policy revocations across all environments before any push.
    if (hasProactiveRevocations) {
      const revokedAt = yield* nowIso;
      for (const targetEnv of readyEnvs) {
        const revocationsByOrigin = new Map<
          EnvironmentId | undefined,
          Array<SkillSyncRevocation>
        >();
        for (const def of definitionsByEnv.get(targetEnv.environmentId) ?? []) {
          if (isOwnLocalOnlyDefinition(def, targetEnv.environmentId)) continue;
          const winning = winningPropagationBySkillId.get(def.id);
          if (!isExcludedByWinningPropagation(winning, def, targetEnv.environmentId)) continue;
          const originKey =
            winning!.sourceEnvironmentId !== targetEnv.environmentId
              ? winning!.sourceEnvironmentId
              : undefined;
          let group = revocationsByOrigin.get(originKey);
          if (group === undefined) {
            group = [];
            revocationsByOrigin.set(originKey, group);
          }
          group.push({
            skillId: def.id,
            clock: winning!.clock,
            revokedAt,
          });
        }
        for (const [originEnvId, groupRevocations] of revocationsByOrigin) {
          yield* applyRevocationsToEnvironment(
            targetEnv.environmentId,
            groupRevocations,
            originEnvId,
          );
        }
      }
    }

    // Phase 3.2: Forward delta pushes guarded by global winning policy and revocation table.
    for (const sourceEnv of readyEnvs) {
      const sourceSummary = summaryByEnv.get(sourceEnv.environmentId)!;
      for (const targetEnv of readyEnvs) {
        if (sourceEnv.environmentId === targetEnv.environmentId) continue;
        const targetSummary = summaryByEnv.get(targetEnv.environmentId)!;
        const sourceDefs = definitionsByEnv.get(sourceEnv.environmentId) ?? [];
        const targetDefs = definitionsByEnv.get(targetEnv.environmentId) ?? [];
        const targetSummaryMap = summaryItemsByEnv.get(targetEnv.environmentId)!;

        const deltaDefinitions = computeForwardDeltaDefinitions({
          sourceEnv,
          targetEnv,
          targetBridgeOptedIn: targetSummary.skillSyncBridgeOptIn,
          sourceDefs,
          targetDefs,
          targetSummaryMap,
          winningPropagationBySkillId,
          revokedClockByEnvAndSkill,
        });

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
        winningPropagationBySkillId = computeWinningPropagations(readyEnvs, definitionsByEnv);

        const updatedTargetSummary = new Map<SkillId, SkillSyncSummaryItem>(targetSummaryMap);
        for (const item of toSummaryItems(updatedTargetDefs)) {
          updatedTargetSummary.set(item.skillId, item);
        }
        for (const revokedId of applyResult.revokedSkillIds) {
          updatedTargetSummary.delete(revokedId);
        }
        summaryItemsByEnv.set(targetEnv.environmentId, updatedTargetSummary);

        const updatedTargetDefById = new Map(
          updatedTargetDefs.map((entry) => [entry.id, entry] as const),
        );
        const targetRevokedIds = new Set<SkillId>(applyResult.revokedSkillIds);
        installationsByEnv.set(
          targetEnv.environmentId,
          (installationsByEnv.get(targetEnv.environmentId) ?? []).filter((inst) => {
            if (targetRevokedIds.has(inst.skillId)) return false;
            const updated = updatedTargetDefById.get(inst.skillId);
            if (updated === undefined) return true;
            if (updated.deleted.value !== null) return false;
            if (
              inst.status === "not-in-scope" &&
              isInEnvironmentScope(updated, targetEnv.environmentId)
            ) {
              return false;
            }
            return true;
          }),
        );

        const returnedRevocations = applyResult.snapshot.revocations;
        if (returnedRevocations !== undefined && returnedRevocations.length > 0) {
          yield* applyRevocationsToEnvironment(
            sourceEnv.environmentId,
            returnedRevocations,
            targetEnv.environmentId,
          );
          for (const rev of returnedRevocations) {
            recordRevokedClock(sourceEnv.environmentId, rev.skillId, rev.clock);
          }

          const targetDefAfterById = new Map(
            (definitionsByEnv.get(targetEnv.environmentId) ?? []).map(
              (entry) => [entry.id, entry] as const,
            ),
          );
          for (const otherEnv of readyEnvs) {
            if (
              otherEnv.environmentId === targetEnv.environmentId ||
              otherEnv.environmentId === sourceEnv.environmentId
            ) {
              continue;
            }
            const otherDefs = definitionsByEnv.get(otherEnv.environmentId) ?? [];
            const otherDefById = new Map(otherDefs.map((entry) => [entry.id, entry] as const));
            const revocationsForOther: Array<SkillSyncRevocation> = [];
            for (const rev of returnedRevocations) {
              const otherDef = otherDefById.get(rev.skillId);
              if (
                otherDef === undefined ||
                isOwnLocalOnlyDefinition(otherDef, otherEnv.environmentId)
              ) {
                continue;
              }
              const targetKnownDef = targetDefAfterById.get(rev.skillId);
              // Only fan out a source-specific revocation to another peer when we hold target's
              // propagation policy at or newer than `rev.clock` and it explicitly excludes `otherEnv`.
              if (
                targetKnownDef === undefined ||
                compareSkillClocks(targetKnownDef.propagation.clock, rev.clock) < 0 ||
                !isExcludedByPropagationPolicy(
                  targetKnownDef.propagation.value,
                  otherEnv.environmentId,
                )
              ) {
                continue;
              }
              const clockCmp = compareSkillClocks(rev.clock, otherDef.propagation.clock);
              if (clockCmp >= 0) {
                revocationsForOther.push(rev);
              }
            }
            if (revocationsForOther.length > 0) {
              yield* applyRevocationsToEnvironment(
                otherEnv.environmentId,
                revocationsForOther,
                targetEnv.environmentId,
              );
              for (const rev of revocationsForOther) {
                recordRevokedClock(otherEnv.environmentId, rev.skillId, rev.clock);
              }
            }
          }
        }
      }
    }

    // Retain Stage 3 authoritative definitions and only merge installations from snapshots that caught up.
    if (touchedEnvIds.size > 0) {
      for (const envId of touchedEnvIds) {
        const authDefs = definitionsByEnv.get(envId) ?? [];
        const authDefById = new Map(authDefs.map((def) => [def.id, def] as const));
        const mergedInstById = new Map<SkillId, SkillInstallation>();
        for (const inst of installationsByEnv.get(envId) ?? []) {
          if (authDefById.has(inst.skillId)) {
            mergedInstById.set(inst.skillId, inst);
          }
        }
        if (input.getSkillState !== undefined) {
          const refreshed = yield* input.getSkillState(envId);
          if (refreshed !== undefined) {
            const refreshedDefById = new Map(
              refreshed.definitions.map((def) => [def.id, def] as const),
            );
            const refreshedInstById = new Map(
              refreshed.installations.map((inst) => [inst.skillId, inst] as const),
            );
            for (const [skillId, authDef] of authDefById) {
              const refreshedDef = refreshedDefById.get(skillId);
              if (!definitionCovers(refreshedDef, authDef)) continue;
              const refreshedInst = refreshedInstById.get(skillId);
              if (refreshedInst !== undefined) {
                mergedInstById.set(skillId, refreshedInst);
              }
            }
          }
        }
        installationsByEnv.set(envId, Array.from(mergedInstById.values()));
      }
    }

    // Stage 4: Strict-serial (concurrency = 1) 512 KiB bounded chunked blob relay.
    for (const targetEnv of readyEnvs) {
      const targetSummary = summaryByEnv.get(targetEnv.environmentId)!;
      const targetDefs = [...(definitionsByEnv.get(targetEnv.environmentId) ?? [])].sort(
        (left, right) => compareStrings(left.id, right.id),
      );
      const targetInstallations = installationsByEnv.get(targetEnv.environmentId) ?? [];
      const instBySkillId = new Map<SkillId, SkillInstallation>(
        targetInstallations.map((inst) => [inst.skillId, inst] as const),
      );

      for (const def of targetDefs) {
        if (
          isExcludedByWinningPropagation(
            winningPropagationBySkillId.get(def.id),
            def,
            targetEnv.environmentId,
          ) ||
          isRevokedForEnv(targetEnv.environmentId, def.id, def.propagation.clock)
        ) {
          continue;
        }

        const inst = instBySkillId.get(def.id);
        if (!definitionNeedsBlobTransfer(def, inst, targetEnv.environmentId)) continue;

        const digest = def.desiredRelease.value.digest;
        const targetPolicyAllowsAnySource =
          def.propagation.value.mode === "selected-environments"
            ? def.propagation.value.environmentIds.includes(targetEnv.environmentId)
            : targetSummary.skillSyncBridgeOptIn ||
              readyEnvs.some(
                (candidate) =>
                  candidate.environmentId !== targetEnv.environmentId &&
                  isTargetPeerTrustedForSource(candidate, targetEnv),
              );

        if (!targetPolicyAllowsAnySource) continue;

        const selectedSource = pickBlobSourceEnvironment({
          def,
          digest,
          targetEnv,
          targetBridgeOptedIn: targetSummary.skillSyncBridgeOptIn,
          readyEnvs,
          definitionsByEnv,
          installationsByEnv,
        });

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
        let transferAborted = false;
        let totalChunks = 1;
        let expectedTotalBytes: number | null = null;

        const abortTargetTransfer = () => {
          if (transferAborted || !transferStartedOnTarget || transferCompleted) {
            return Effect.void;
          }
          transferAborted = true;
          return input.transport.blobAbortTransfer(targetEnvId, { transferId }).pipe(
            Effect.catchCause((abortCause) =>
              Effect.logWarning("Failed to abort incomplete skill blob transfer.", {
                targetEnvironmentId: targetEnvId,
                transferId,
                cause: abortCause,
              }),
            ),
          );
        };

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
                chunk.totalChunks > SKILL_BLOB_MAX_CHUNKS ||
                !Number.isInteger(chunk.totalBytes) ||
                chunk.totalBytes < 1 ||
                chunk.totalBytes > SKILL_BLOB_MAX_BYTES
              ) {
                return yield* new SkillManagerError({
                  operation: "skills.blobTransfer",
                  reason: "invalid-package",
                  diagnostics: "Skill blob chunk header is out of bounds.",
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
              if (chunkIndex < totalChunks - 1) {
                return yield* new SkillManagerError({
                  operation: "skills.blobTransfer",
                  reason: "invalid-package",
                  diagnostics:
                    "Target environment reported transfer completion before final chunk.",
                });
              }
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
          Effect.onError(() => abortTargetTransfer()),
          Effect.matchEffect({
            onFailure: (error) =>
              recordFailure({
                stage: "blob-transfer",
                environmentId: targetEnvId,
                skillId: def.id,
                digest,
                error: error as ESkill,
              }).pipe(Effect.as(false as const)),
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
                  existingInst.status === "version-conflict" ||
                  existingInst.status === "pending-tags"
                    ? existingInst.installedDigest
                    : digest,
                status:
                  existingInst.status === "local-modified" ||
                  existingInst.status === "version-conflict" ||
                  existingInst.status === "pending-tags"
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
    Effect.onError(() =>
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
    Effect.interruptible,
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
