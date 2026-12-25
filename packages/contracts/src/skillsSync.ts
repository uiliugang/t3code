import * as Schema from "effect/Schema";

import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { canonicalJsonDigest } from "./canonicalDigest.ts";
import { SkillFailureReason, SkillUpdatePolicy } from "./skills.ts";
import { TagId } from "./tags.ts";

export const SKILL_CLOCK_MAX_SKEW_MS = 86_400_000;
export const SKILL_BLOB_MAX_BYTES = 25 * 1024 * 1024;
export const SKILL_BLOB_MAX_FILES = 1000;
export const SKILL_BLOB_CHUNK_BYTES = 512 * 1024;
export const SKILL_BLOB_MAX_CHUNKS = Math.ceil(SKILL_BLOB_MAX_BYTES / SKILL_BLOB_CHUNK_BYTES);
export const SKILL_BLOB_CHUNK_BASE64_MAX_LENGTH = Math.ceil(SKILL_BLOB_CHUNK_BYTES / 3) * 4;

const SKILL_SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export const SkillId = TrimmedNonEmptyString.check(
  Schema.isPattern(SKILL_SAFE_SEGMENT_PATTERN),
).pipe(Schema.brand("SkillId"));
export type SkillId = typeof SkillId.Type;

export const SkillDigest = TrimmedNonEmptyString.check(
  Schema.isPattern(SKILL_SAFE_SEGMENT_PATTERN),
);
export type SkillDigest = typeof SkillDigest.Type;

export const SkillTransferId = TrimmedNonEmptyString.check(
  Schema.isPattern(SKILL_SAFE_SEGMENT_PATTERN),
);
export type SkillTransferId = typeof SkillTransferId.Type;

export const SkillClock = Schema.Struct({
  physicalMs: NonNegativeInt,
  logical: NonNegativeInt,
  environmentId: EnvironmentId,
});
export type SkillClock = typeof SkillClock.Type;

export const LwwField = <Value extends Schema.Top>(value: Value) =>
  Schema.Struct({
    value,
    clock: SkillClock,
  });
export interface LwwField<T> {
  readonly value: T;
  readonly clock: SkillClock;
}

export const ScopeSelection = <Id extends Schema.Top>(id: Id) =>
  Schema.Union([
    Schema.Struct({ mode: Schema.Literal("all") }),
    Schema.Struct({ mode: Schema.Literal("selected"), ids: Schema.Array(id) }),
  ]);
export type ScopeSelection<Id extends string> =
  | { readonly mode: "all" }
  | { readonly mode: "selected"; readonly ids: ReadonlyArray<Id> };

export const SkillPropagationPolicy = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("local-only"),
    originEnvironmentId: EnvironmentId,
  }),
  Schema.Struct({
    mode: Schema.Literal("selected-environments"),
    environmentIds: Schema.Array(EnvironmentId),
  }),
  Schema.Struct({
    mode: Schema.Literal("trusted-all"),
  }),
]);
export type SkillPropagationPolicy = typeof SkillPropagationPolicy.Type;

export const SkillScope = Schema.Struct({
  environments: ScopeSelection(EnvironmentId),
  tags: ScopeSelection(TagId),
});
export type SkillScope = typeof SkillScope.Type;

export const SkillSourceKind = Schema.Literals([
  "local",
  "skills",
  "mtskills",
  "clawhub",
  "marketplace",
  "git",
]);
export type SkillSourceKind = typeof SkillSourceKind.Type;

export const SkillSourceRef = Schema.Struct({
  kind: SkillSourceKind,
  sourceId: TrimmedNonEmptyString,
  locator: Schema.String,
  requestedSkill: Schema.String,
  registry: Schema.optionalKey(Schema.String),
});
export type SkillSourceRef = typeof SkillSourceRef.Type;

export const SkillDefinitionMeta = Schema.Struct({
  name: TrimmedNonEmptyString,
  description: Schema.String,
  source: SkillSourceRef,
  policy: SkillUpdatePolicy,
});
export type SkillDefinitionMeta = typeof SkillDefinitionMeta.Type;

export const SkillDesiredReleaseChangeKind = Schema.Literals(["manual", "upstream-auto"]);
export type SkillDesiredReleaseChangeKind = typeof SkillDesiredReleaseChangeKind.Type;

export const SkillDesiredRelease = Schema.Struct({
  digest: SkillDigest,
  baseDigest: Schema.optionalKey(SkillDigest),
  versionLabel: Schema.optionalKey(Schema.String),
  changeKind: SkillDesiredReleaseChangeKind,
  updatedByEnvironmentId: EnvironmentId,
});
export type SkillDesiredRelease = typeof SkillDesiredRelease.Type;

export const SkillDefinition = Schema.Struct({
  id: SkillId,
  createdAt: IsoDateTime,
  createdByEnvironmentId: EnvironmentId,
  meta: LwwField(SkillDefinitionMeta),
  desiredRelease: LwwField(SkillDesiredRelease),
  propagation: LwwField(SkillPropagationPolicy),
  scope: LwwField(SkillScope),
  deleted: LwwField(Schema.NullOr(IsoDateTime)),
});
export type SkillDefinition = typeof SkillDefinition.Type;

export const SkillNativeFeature = Schema.Literals(["hooks", "allowed-tools", "context-fork"]);
export type SkillNativeFeature = typeof SkillNativeFeature.Type;

export const SkillReleaseCapabilities = Schema.Struct({
  hasScripts: Schema.Boolean,
  hasReferences: Schema.Boolean,
  hasHooks: Schema.Boolean,
  allowedTools: Schema.optionalKey(Schema.Array(Schema.String)),
  contextMode: Schema.optionalKey(Schema.Literals(["inline", "fork"])),
  disableModelInvocation: Schema.Boolean,
  userInvocable: Schema.Boolean,
  nativeFeaturesRequired: Schema.Array(SkillNativeFeature),
});
export type SkillReleaseCapabilities = typeof SkillReleaseCapabilities.Type;

export const SkillRelease = Schema.Struct({
  skillId: SkillId,
  digest: SkillDigest,
  createdAt: IsoDateTime,
  label: Schema.optionalKey(Schema.String),
  declaredName: TrimmedNonEmptyString,
  description: Schema.String,
  capabilities: SkillReleaseCapabilities,
  fileCount: NonNegativeInt,
  totalBytes: NonNegativeInt,
});
export type SkillRelease = typeof SkillRelease.Type;

export const SkillInstallationStatus = Schema.Literals([
  "not-in-scope",
  "metadata-only",
  "pending-tags",
  "waiting-transfer",
  "downloading",
  "installed",
  "local-modified",
  "version-conflict",
  "source-unreachable",
  "failed",
]);
export type SkillInstallationStatus = typeof SkillInstallationStatus.Type;

export const SkillCliExportStatus = Schema.Literals([
  "exported",
  "conflict",
  "skipped-tag-scoped",
  "disabled",
]);
export type SkillCliExportStatus = typeof SkillCliExportStatus.Type;

export const SkillCliExport = Schema.Struct({
  targetId: Schema.String,
  directory: Schema.String,
  entryName: Schema.String,
  exportedDigest: Schema.NullOr(SkillDigest),
  status: SkillCliExportStatus,
});
export type SkillCliExport = typeof SkillCliExport.Type;

export const SkillInstallation = Schema.Struct({
  skillId: SkillId,
  environmentId: EnvironmentId,
  installedDigest: Schema.NullOr(SkillDigest),
  actualDigest: Schema.NullOr(SkillDigest),
  availableUpstreamDigest: Schema.NullOr(SkillDigest),
  status: SkillInstallationStatus,
  conflictDigests: Schema.optionalKey(Schema.Array(SkillDigest)),
  failureReason: Schema.NullOr(SkillFailureReason),
  failureDetail: Schema.NullOr(Schema.String),
  localVersions: Schema.Array(SkillDigest),
  cliExports: Schema.Array(SkillCliExport),
  lastSyncedAt: Schema.NullOr(IsoDateTime),
});
export type SkillInstallation = typeof SkillInstallation.Type;

export const EffectiveSkillOrigin = Schema.Literals(["managed", "project", "provider-native"]);
export type EffectiveSkillOrigin = typeof EffectiveSkillOrigin.Type;

export const EffectiveSkillDeliveryMode = Schema.Literals([
  "native-projection",
  "mcp-fallback",
  "provider-native",
]);
export type EffectiveSkillDeliveryMode = typeof EffectiveSkillDeliveryMode.Type;

export const EffectiveSkillDisabledReason = Schema.Literals([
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
]);
export type EffectiveSkillDisabledReason = typeof EffectiveSkillDisabledReason.Type;

export const EffectiveSkill = Schema.Struct({
  skillId: SkillId,
  origin: EffectiveSkillOrigin,
  declaredName: TrimmedNonEmptyString,
  invocationName: TrimmedNonEmptyString,
  aliases: Schema.Array(TrimmedNonEmptyString),
  description: Schema.String,
  digest: Schema.NullOr(SkillDigest),
  packageDir: Schema.NullOr(Schema.String),
  deliveryMode: EffectiveSkillDeliveryMode,
  eligible: Schema.Boolean,
  enabled: Schema.Boolean,
  disabledReason: Schema.optionalKey(EffectiveSkillDisabledReason),
  scopeSummary: Schema.optionalKey(Schema.String),
  disableModelInvocation: Schema.Boolean,
  userInvocable: Schema.Boolean,
});
export type EffectiveSkill = typeof EffectiveSkill.Type;

export const SkillSyncSummaryItem = Schema.Struct({
  skillId: SkillId,
  maxClock: SkillClock,
  desiredDigest: SkillDigest,
  deletedAt: Schema.NullOr(IsoDateTime),
});
export type SkillSyncSummaryItem = typeof SkillSyncSummaryItem.Type;

export const SkillSyncRevocation = Schema.Struct({
  skillId: SkillId,
  clock: SkillClock,
  revokedAt: IsoDateTime,
});
export type SkillSyncRevocation = typeof SkillSyncRevocation.Type;

export const SkillSyncPayload = Schema.Struct({
  definitions: Schema.Array(SkillDefinition),
  revocations: Schema.optionalKey(Schema.Array(SkillSyncRevocation)),
});
export type SkillSyncPayload = typeof SkillSyncPayload.Type;

export const SkillSyncResult = Schema.Struct({
  changed: SkillSyncPayload,
  snapshot: SkillSyncPayload,
});
export type SkillSyncResult = typeof SkillSyncResult.Type;

export const SkillBlobManifestFile = Schema.Struct({
  path: TrimmedNonEmptyString,
  size: NonNegativeInt,
  mode: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0o777 })),
  sha256: Schema.optionalKey(TrimmedNonEmptyString),
});
export type SkillBlobManifestFile = typeof SkillBlobManifestFile.Type;

export const SkillBlobManifest = Schema.Struct({
  skillId: SkillId,
  digest: SkillDigest,
  totalBytes: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: SKILL_BLOB_MAX_BYTES })),
  fileCount: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: SKILL_BLOB_MAX_FILES })),
  chunkCount: PositiveInt,
  chunkSize: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SKILL_BLOB_CHUNK_BYTES })),
  files: Schema.optionalKey(
    Schema.Array(SkillBlobManifestFile).check(Schema.isMaxLength(SKILL_BLOB_MAX_FILES)),
  ),
});
export type SkillBlobManifest = typeof SkillBlobManifest.Type;

export const SkillBlobChunk = Schema.Struct({
  skillId: SkillId,
  digest: SkillDigest,
  chunkIndex: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: SKILL_BLOB_MAX_CHUNKS - 1 }),
  ),
  totalChunks: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SKILL_BLOB_MAX_CHUNKS })),
  totalBytes: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SKILL_BLOB_MAX_BYTES })),
  dataBase64: Schema.String.check(Schema.isMaxLength(SKILL_BLOB_CHUNK_BASE64_MAX_LENGTH)),
}).check(
  Schema.makeFilter(
    (chunk) => chunk.chunkIndex < chunk.totalChunks || "chunkIndex must be less than totalChunks.",
  ),
);
export type SkillBlobChunk = typeof SkillBlobChunk.Type;

export const SkillSyncedState = Schema.Struct({
  environmentId: EnvironmentId,
  definitions: Schema.Array(SkillDefinition),
  installations: Schema.Array(SkillInstallation),
  releases: Schema.Array(SkillRelease),
});
export type SkillSyncedState = typeof SkillSyncedState.Type;

export const SkillSyncSummaryResult = Schema.Struct({
  environmentId: EnvironmentId,
  items: Schema.Array(SkillSyncSummaryItem),
  skillSyncBridgeOptIn: Schema.Boolean,
});
export type SkillSyncSummaryResult = typeof SkillSyncSummaryResult.Type;

export const SkillClientSyncApplyInput = Schema.Struct({
  definitions: Schema.Array(SkillDefinition),
  revocations: Schema.optionalKey(Schema.Array(SkillSyncRevocation)),
  sourceEnvironmentId: Schema.optionalKey(EnvironmentId),
  sourceBridgeOptedIn: Schema.optionalKey(Schema.Boolean),
});
export type SkillClientSyncApplyInput = typeof SkillClientSyncApplyInput.Type;

export const SkillReleaseConflictSchema = Schema.Struct({
  skillId: SkillId,
  winnerDigest: SkillDigest,
  loserDigest: SkillDigest,
});
export type SkillReleaseConflict = typeof SkillReleaseConflictSchema.Type;

export const SkillClientSyncApplyResult = Schema.Struct({
  changed: SkillSyncPayload,
  snapshot: SkillSyncPayload,
  conflicts: Schema.Array(SkillReleaseConflictSchema),
  revokedSkillIds: Schema.Array(SkillId),
  clockSkewWarnings: NonNegativeInt,
});
export type SkillClientSyncApplyResult = typeof SkillClientSyncApplyResult.Type;

export const SkillUpdatePolicyOrScopeInput = Schema.Struct({
  skillId: SkillId,
  policy: Schema.optionalKey(SkillUpdatePolicy),
  propagation: Schema.optionalKey(SkillPropagationPolicy),
  scope: Schema.optionalKey(SkillScope),
  name: Schema.optionalKey(TrimmedNonEmptyString),
  description: Schema.optionalKey(Schema.String),
});
export type SkillUpdatePolicyOrScopeInput = typeof SkillUpdatePolicyOrScopeInput.Type;

export const SkillUpdatePolicyOrScopeResult = Schema.Struct({
  definition: SkillDefinition,
  installation: Schema.NullOr(SkillInstallation),
});
export type SkillUpdatePolicyOrScopeResult = typeof SkillUpdatePolicyOrScopeResult.Type;

export const SkillConflictResolution = Schema.Union([
  Schema.Struct({
    mode: Schema.Literal("accept-remote"),
    digest: Schema.optionalKey(SkillDigest),
  }),
  Schema.Struct({
    mode: Schema.Literal("publish-local"),
  }),
  Schema.Struct({
    mode: Schema.Literal("save-as-copy"),
    newName: Schema.optionalKey(
      TrimmedNonEmptyString.check(Schema.isPattern(SKILL_SAFE_SEGMENT_PATTERN)),
    ),
  }),
  Schema.Struct({
    mode: Schema.Literal("rollback"),
    digest: SkillDigest,
  }),
]);
export type SkillConflictResolution = typeof SkillConflictResolution.Type;

export const SkillResolveConflictInput = Schema.Struct({
  skillId: SkillId,
  resolution: SkillConflictResolution,
});
export type SkillResolveConflictInput = typeof SkillResolveConflictInput.Type;

export const SkillResolveConflictResult = Schema.Struct({
  definition: SkillDefinition,
  installation: SkillInstallation,
  copiedSkillId: Schema.optionalKey(SkillId),
});
export type SkillResolveConflictResult = typeof SkillResolveConflictResult.Type;

export const SkillCliExportInput = Schema.Struct({
  skillId: SkillId,
  targetId: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  entryName: Schema.optionalKey(
    TrimmedNonEmptyString.check(Schema.isPattern(SKILL_SAFE_SEGMENT_PATTERN)),
  ),
});
export type SkillCliExportInput = typeof SkillCliExportInput.Type;

export const SkillBlobReadChunkInput = Schema.Struct({
  skillId: SkillId,
  digest: SkillDigest,
  chunkIndex: Schema.Int.check(
    Schema.isBetween({ minimum: 0, maximum: SKILL_BLOB_MAX_CHUNKS - 1 }),
  ),
});
export type SkillBlobReadChunkInput = typeof SkillBlobReadChunkInput.Type;

export const SkillBlobWriteChunkInput = Schema.Struct({
  transferId: SkillTransferId,
  chunk: SkillBlobChunk,
});
export type SkillBlobWriteChunkInput = typeof SkillBlobWriteChunkInput.Type;

export const SkillBlobWriteChunkResult = Schema.Struct({
  completed: Schema.Boolean,
  receivedChunks: NonNegativeInt,
  totalChunks: PositiveInt,
  installedDigest: Schema.optionalKey(Schema.NullOr(SkillDigest)),
});
export type SkillBlobWriteChunkResult = typeof SkillBlobWriteChunkResult.Type;

export const SkillBlobAbortTransferInput = Schema.Struct({
  transferId: SkillTransferId,
});
export type SkillBlobAbortTransferInput = typeof SkillBlobAbortTransferInput.Type;

const SKILL_PACKAGE_FILE_MAX_LINES = 2000;
const SKILL_PACKAGE_FILE_MAX_BYTES = 256 * 1024;

export const SkillReadPackageFileInput = Schema.Struct({
  skillId: SkillId,
  digest: Schema.optionalKey(SkillDigest),
  file: Schema.optionalKey(TrimmedNonEmptyString),
  startLine: Schema.optionalKey(PositiveInt),
  maxLines: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SKILL_PACKAGE_FILE_MAX_LINES })),
  ),
  maxBytes: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: SKILL_PACKAGE_FILE_MAX_BYTES })),
  ),
});
export type SkillReadPackageFileInput = typeof SkillReadPackageFileInput.Type;

export const SkillReadPackageFileResult = Schema.Struct({
  skillId: SkillId,
  digest: SkillDigest,
  file: TrimmedNonEmptyString,
  directory: Schema.String,
  text: Schema.String,
  truncated: Schema.Boolean,
  files: Schema.Array(TrimmedNonEmptyString),
});
export type SkillReadPackageFileResult = typeof SkillReadPackageFileResult.Type;

export interface MergeSkillDefinitionsResult {
  readonly merged: ReadonlyArray<SkillDefinition>;
  readonly changed: ReadonlyArray<SkillDefinition>;
  readonly conflicts: ReadonlyArray<SkillReleaseConflict>;
}

const compareStrings = (left: string, right: string): -1 | 0 | 1 =>
  left < right ? -1 : left > right ? 1 : 0;

export function compareSkillClocks(left: SkillClock, right: SkillClock): -1 | 0 | 1 {
  if (left.physicalMs !== right.physicalMs) {
    return left.physicalMs < right.physicalMs ? -1 : 1;
  }
  if (left.logical !== right.logical) {
    return left.logical < right.logical ? -1 : 1;
  }
  return compareStrings(left.environmentId, right.environmentId);
}

export function advanceSkillClock(
  last: SkillClock | null,
  nowMs: number,
  environmentId: EnvironmentId,
): SkillClock {
  const physicalNow = Math.max(0, Math.floor(nowMs));
  if (last === null || physicalNow > last.physicalMs) {
    return { physicalMs: physicalNow, logical: 0, environmentId };
  }
  return { physicalMs: last.physicalMs, logical: last.logical + 1, environmentId };
}

export function observeRemoteSkillClock(
  last: SkillClock | null,
  remote: SkillClock,
  nowMs: number,
  environmentId: EnvironmentId,
): { readonly next: SkillClock; readonly clockSkewWarning: boolean } {
  const physicalNow = Math.max(0, Math.floor(nowMs));
  // Guard against a severely fast peer clock poisoning the cluster high-water mark.
  if (remote.physicalMs - physicalNow > SKILL_CLOCK_MAX_SKEW_MS) {
    return {
      next:
        last === null
          ? { physicalMs: physicalNow, logical: 0, environmentId }
          : { physicalMs: last.physicalMs, logical: last.logical, environmentId },
      clockSkewWarning: true,
    };
  }
  const lastPhysical = last?.physicalMs ?? 0;
  const nextPhysical = Math.max(physicalNow, lastPhysical, remote.physicalMs);
  let nextLogical: number;
  if (last !== null && nextPhysical === last.physicalMs && nextPhysical === remote.physicalMs) {
    nextLogical = Math.max(last.logical, remote.logical);
  } else if (last !== null && nextPhysical === last.physicalMs) {
    nextLogical = last.logical;
  } else if (nextPhysical === remote.physicalMs) {
    nextLogical = remote.logical;
  } else {
    nextLogical = 0;
  }
  return {
    next: { physicalMs: nextPhysical, logical: nextLogical, environmentId },
    clockSkewWarning: false,
  };
}

export function maxSkillDefinitionClock(definition: SkillDefinition): SkillClock {
  const clocks = [
    definition.meta.clock,
    definition.desiredRelease.clock,
    definition.propagation.clock,
    definition.scope.clock,
    definition.deleted.clock,
  ];
  let best = clocks[0]!;
  for (let index = 1; index < clocks.length; index += 1) {
    const candidate = clocks[index]!;
    if (compareSkillClocks(candidate, best) > 0) {
      best = candidate;
    }
  }
  return best;
}

export function isEnvironmentAllowedByPropagation(
  policy: SkillPropagationPolicy,
  environmentId: EnvironmentId,
  options: { readonly peerTrusted: boolean; readonly bridgeOptedIn: boolean },
): boolean {
  switch (policy.mode) {
    case "local-only":
      return policy.originEnvironmentId === environmentId;
    case "selected-environments":
      return policy.environmentIds.includes(environmentId);
    case "trusted-all":
      return options.peerTrusted || options.bridgeOptedIn;
  }
}

const arraysEqual = <T>(left: ReadonlyArray<T>, right: ReadonlyArray<T>): boolean =>
  left.length === right.length && left.every((value, index) => value === right[index]);

const clocksEqual = (left: SkillClock, right: SkillClock): boolean =>
  left.physicalMs === right.physicalMs &&
  left.logical === right.logical &&
  left.environmentId === right.environmentId;

const scopeSelectionEqual = <Id extends string>(
  left: ScopeSelection<Id>,
  right: ScopeSelection<Id>,
): boolean => {
  if (left.mode !== right.mode) return false;
  return left.mode === "all" || (right.mode === "selected" && arraysEqual(left.ids, right.ids));
};

const propagationEqual = (left: SkillPropagationPolicy, right: SkillPropagationPolicy): boolean => {
  if (left.mode !== right.mode) return false;
  if (left.mode === "local-only" && right.mode === "local-only") {
    return left.originEnvironmentId === right.originEnvironmentId;
  }
  if (left.mode === "selected-environments" && right.mode === "selected-environments") {
    return arraysEqual(left.environmentIds, right.environmentIds);
  }
  return true;
};

const skillDefinitionsEqual = (left: SkillDefinition, right: SkillDefinition): boolean =>
  left.id === right.id &&
  left.createdAt === right.createdAt &&
  left.createdByEnvironmentId === right.createdByEnvironmentId &&
  clocksEqual(left.meta.clock, right.meta.clock) &&
  left.meta.value.name === right.meta.value.name &&
  left.meta.value.description === right.meta.value.description &&
  left.meta.value.policy === right.meta.value.policy &&
  left.meta.value.source.kind === right.meta.value.source.kind &&
  left.meta.value.source.sourceId === right.meta.value.source.sourceId &&
  left.meta.value.source.locator === right.meta.value.source.locator &&
  left.meta.value.source.requestedSkill === right.meta.value.source.requestedSkill &&
  left.meta.value.source.registry === right.meta.value.source.registry &&
  clocksEqual(left.desiredRelease.clock, right.desiredRelease.clock) &&
  left.desiredRelease.value.digest === right.desiredRelease.value.digest &&
  left.desiredRelease.value.baseDigest === right.desiredRelease.value.baseDigest &&
  left.desiredRelease.value.versionLabel === right.desiredRelease.value.versionLabel &&
  left.desiredRelease.value.changeKind === right.desiredRelease.value.changeKind &&
  left.desiredRelease.value.updatedByEnvironmentId ===
    right.desiredRelease.value.updatedByEnvironmentId &&
  clocksEqual(left.propagation.clock, right.propagation.clock) &&
  propagationEqual(left.propagation.value, right.propagation.value) &&
  clocksEqual(left.scope.clock, right.scope.clock) &&
  scopeSelectionEqual(left.scope.value.environments, right.scope.value.environments) &&
  scopeSelectionEqual(left.scope.value.tags, right.scope.value.tags) &&
  clocksEqual(left.deleted.clock, right.deleted.clock) &&
  left.deleted.value === right.deleted.value;

function pickLwwField<T>(
  left: LwwField<T>,
  right: LwwField<T>,
): { readonly winner: LwwField<T>; readonly loser: LwwField<T> } {
  const clockCmp = compareSkillClocks(left.clock, right.clock);
  if (clockCmp > 0) return { winner: left, loser: right };
  if (clockCmp < 0) return { winner: right, loser: left };
  return compareStrings(canonicalJsonDigest(left.value), canonicalJsonDigest(right.value)) >= 0
    ? { winner: left, loser: right }
    : { winner: right, loser: left };
}

function pickEarliestCreation(
  left: Pick<SkillDefinition, "createdAt" | "createdByEnvironmentId">,
  right: Pick<SkillDefinition, "createdAt" | "createdByEnvironmentId">,
): Pick<SkillDefinition, "createdAt" | "createdByEnvironmentId"> {
  const byTime = compareStrings(left.createdAt, right.createdAt);
  if (byTime !== 0) return byTime < 0 ? left : right;
  return compareStrings(left.createdByEnvironmentId, right.createdByEnvironmentId) <= 0
    ? left
    : right;
}

function mergeDefinitionPair(
  left: SkillDefinition,
  right: SkillDefinition,
): { readonly merged: SkillDefinition; readonly conflict: SkillReleaseConflict | null } {
  const created = pickEarliestCreation(left, right);
  const meta = pickLwwField(left.meta, right.meta).winner;
  const releasePick = pickLwwField(left.desiredRelease, right.desiredRelease);
  const propagation = pickLwwField(left.propagation, right.propagation).winner;
  const scope = pickLwwField(left.scope, right.scope).winner;
  const deleted = pickLwwField(left.deleted, right.deleted).winner;

  const winnerRelease = releasePick.winner.value;
  const loserRelease = releasePick.loser.value;
  const isCausalFastForward =
    winnerRelease.baseDigest !== undefined && winnerRelease.baseDigest === loserRelease.digest;
  const conflict: SkillReleaseConflict | null =
    deleted.value === null &&
    winnerRelease.digest !== loserRelease.digest &&
    !isCausalFastForward &&
    (winnerRelease.changeKind === "manual" || loserRelease.changeKind === "manual")
      ? {
          skillId: left.id,
          winnerDigest: winnerRelease.digest,
          loserDigest: loserRelease.digest,
        }
      : null;

  return {
    merged: {
      id: left.id,
      createdAt: created.createdAt,
      createdByEnvironmentId: created.createdByEnvironmentId,
      meta,
      desiredRelease: releasePick.winner,
      propagation,
      scope,
      deleted,
    },
    conflict,
  };
}

export function mergeSkillDefinitions(
  local: ReadonlyArray<SkillDefinition>,
  remote: ReadonlyArray<SkillDefinition>,
): MergeSkillDefinitionsResult {
  const localById = new Map<SkillId, SkillDefinition>();
  for (const definition of local) {
    const existing = localById.get(definition.id);
    localById.set(
      definition.id,
      existing === undefined ? definition : mergeDefinitionPair(existing, definition).merged,
    );
  }

  const mergedById = new Map<SkillId, SkillDefinition>(localById);
  const conflictsByKey = new Map<string, SkillReleaseConflict>();

  for (const remoteDefinition of remote) {
    const existing = mergedById.get(remoteDefinition.id);
    if (existing === undefined) {
      mergedById.set(remoteDefinition.id, remoteDefinition);
      continue;
    }
    const { merged, conflict } = mergeDefinitionPair(existing, remoteDefinition);
    mergedById.set(remoteDefinition.id, merged);
    if (conflict !== null) {
      conflictsByKey.set(
        `${conflict.skillId}\0${conflict.winnerDigest}\0${conflict.loserDigest}`,
        conflict,
      );
    }
  }

  const merged = Array.from(mergedById.values()).sort((left, right) =>
    compareStrings(left.id, right.id),
  );
  const changed = merged.filter((definition) => {
    const previous = localById.get(definition.id);
    return previous === undefined || !skillDefinitionsEqual(previous, definition);
  });
  const conflicts = Array.from(conflictsByKey.values())
    .filter((conflict) => {
      const finalDefinition = mergedById.get(conflict.skillId);
      return (
        finalDefinition !== undefined &&
        finalDefinition.deleted.value === null &&
        finalDefinition.desiredRelease.value.digest === conflict.winnerDigest
      );
    })
    .sort((left, right) => {
      const byId = compareStrings(left.skillId, right.skillId);
      if (byId !== 0) return byId;
      const byWinner = compareStrings(left.winnerDigest, right.winnerDigest);
      return byWinner !== 0 ? byWinner : compareStrings(left.loserDigest, right.loserDigest);
    });

  return { merged, changed, conflicts };
}
