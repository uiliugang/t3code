import * as Schema from "effect/Schema";

import { Agent } from "./agent.ts";
import { AuthMcpClientAccess } from "./auth.ts";
import {
  EnvironmentId,
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ProviderOptionSelectionValue } from "./model.ts";
import { PeerLinkStatus } from "./peerLink.ts";
import { ProviderDriverKind, ProviderInstanceId } from "./providerInstance.ts";
import { RuntimeMode } from "./providerPolicy.ts";
import { VirtualModels } from "./settings.ts";

export const PEER_MODEL_CATALOG_ROUTE = "/peer/models/catalog" as const;

/** Sanitized closed-set reason why a peer provider cannot run tasks, without raw host diagnostics. */
export const PeerCatalogUnavailableReason = Schema.Literals([
  "disabled",
  "not_installed",
  "unauthenticated",
  "error",
  "unavailable",
  "quota_exhausted",
  "unsupported",
]);
export type PeerCatalogUnavailableReason = typeof PeerCatalogUnavailableReason.Type;

/** Tri-state quota telemetry so providers without usage reporting remain eligible. */
export const PeerCatalogQuotaStatus = Schema.Literals(["available", "exhausted", "unknown"]);
export type PeerCatalogQuotaStatus = typeof PeerCatalogQuotaStatus.Type;

export const PeerCatalogModelOption = Schema.Struct({
  id: Schema.String,
  values: Schema.Array(ProviderOptionSelectionValue),
  default: Schema.optional(ProviderOptionSelectionValue),
});
export type PeerCatalogModelOption = typeof PeerCatalogModelOption.Type;

export const PeerCatalogModel = Schema.Struct({
  slug: TrimmedNonEmptyString,
  name: TrimmedNonEmptyString,
  shortName: Schema.optional(TrimmedNonEmptyString),
  subProvider: Schema.optional(TrimmedNonEmptyString),
  options: Schema.optional(Schema.Array(PeerCatalogModelOption)),
  favorite: Schema.optional(Schema.Literal(true)),
  quotaStatus: Schema.optional(PeerCatalogQuotaStatus),
});
export type PeerCatalogModel = typeof PeerCatalogModel.Type;

export const PeerCatalogProvider = Schema.Struct({
  providerInstanceId: ProviderInstanceId,
  driverKind: ProviderDriverKind,
  displayName: Schema.NullOr(Schema.String),
  accentColor: Schema.optional(TrimmedNonEmptyString),
  models: Schema.Array(PeerCatalogModel),
  omittedModels: Schema.optional(NonNegativeInt),
  runtimeModes: Schema.optional(Schema.Array(RuntimeMode)),
  canRunChildTask: Schema.Boolean,
  quotaStatus: PeerCatalogQuotaStatus,
  unavailableReasons: Schema.Array(PeerCatalogUnavailableReason),
});
export type PeerCatalogProvider = typeof PeerCatalogProvider.Type;

export const PeerModelCatalogSnapshot = Schema.Struct({
  environmentId: EnvironmentId,
  environmentLabel: Schema.String,
  fetchedAt: IsoDateTime,
  providers: Schema.Array(PeerCatalogProvider),
  /** True when the peer only supplied a truncated legacy capability list rather than a full catalog. */
  partial: Schema.optional(Schema.Boolean),
  agents: Schema.optionalKey(Schema.Array(Agent)),
  virtualModels: Schema.optionalKey(VirtualModels),
  availableMcpServers: Schema.optionalKey(Schema.Array(Schema.String)),
  availableSkills: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type PeerModelCatalogSnapshot = typeof PeerModelCatalogSnapshot.Type;

export const PeerModelCatalogEntry = Schema.Struct({
  environmentId: EnvironmentId,
  label: Schema.String,
  access: AuthMcpClientAccess,
  status: PeerLinkStatus,
  partial: Schema.optional(Schema.Boolean),
  providers: Schema.Array(PeerCatalogProvider),
  fetchedAt: Schema.NullOr(IsoDateTime),
  agents: Schema.optionalKey(Schema.Array(Agent)),
  virtualModels: Schema.optionalKey(VirtualModels),
  availableMcpServers: Schema.optionalKey(Schema.Array(Schema.String)),
  availableSkills: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type PeerModelCatalogEntry = typeof PeerModelCatalogEntry.Type;

export const PeerModelCatalogListResult = Schema.Struct({
  environments: Schema.Array(PeerModelCatalogEntry),
});
export type PeerModelCatalogListResult = typeof PeerModelCatalogListResult.Type;

export const DelegatedTaskFallbackAttribution = Schema.Struct({
  requestedModel: Schema.NullOr(TrimmedNonEmptyString),
  requestedInstanceId: Schema.optional(ProviderInstanceId),
  requestedEnvironmentId: Schema.optional(EnvironmentId),
  requestedEnvironmentLabel: Schema.optional(TrimmedNonEmptyString),
  resolvedInstanceId: ProviderInstanceId,
  resolvedModel: TrimmedNonEmptyString,
  resolvedEnvironmentId: Schema.optional(EnvironmentId),
  resolvedEnvironmentLabel: Schema.optional(TrimmedNonEmptyString),
  virtualModelId: TrimmedNonEmptyString,
  reason: TrimmedNonEmptyString,
});
export type DelegatedTaskFallbackAttribution = typeof DelegatedTaskFallbackAttribution.Type;

export const DelegatedTaskAttachedLocalDiff = Schema.Struct({
  filesChanged: NonNegativeInt,
  truncated: Schema.Boolean,
});
export type DelegatedTaskAttachedLocalDiff = typeof DelegatedTaskAttachedLocalDiff.Type;

export const DELEGATED_FORK_MIN_TOKEN_CAP = 1_024;
export const DELEGATED_FORK_DEFAULT_TOKEN_CAP = 8_000;
export const DELEGATED_FORK_MAX_TOKEN_CAP = 16_000;

export const DelegatedTaskContextMode = Schema.Literals(["fresh", "fork_parent", "fork_thread"]);
export type DelegatedTaskContextMode = typeof DelegatedTaskContextMode.Type;

export const DelegatedTaskContextSource = Schema.Struct({
  mode: Schema.Literals(["fork_parent", "fork_thread"]),
  sourceThreadId: ThreadId,
  sourceThreadTitle: Schema.optional(TrimmedNonEmptyString),
  coveredRunOrdinals: Schema.optional(Schema.Struct({ from: PositiveInt, to: PositiveInt })),
  selectedItems: NonNegativeInt,
  omittedItems: NonNegativeInt,
  tokenBudget: PositiveInt,
  sourceWasRunning: Schema.Boolean,
});
export type DelegatedTaskContextSource = typeof DelegatedTaskContextSource.Type;

export const DelegatedTaskContextForkRequest = Schema.Struct({
  mode: Schema.Literals(["fork_parent", "fork_thread"]),
  sourceThreadId: ThreadId,
  maxTokens: PositiveInt,
});
export type DelegatedTaskContextForkRequest = typeof DelegatedTaskContextForkRequest.Type;

/** Stable settings key for per-peer-provider policies; percent-encodes `environmentId` to avoid `:` collisions. */
export function peerProviderPolicyKey(
  environmentId: EnvironmentId,
  providerInstanceId: ProviderInstanceId,
): string {
  return `${encodeURIComponent(environmentId)}:${providerInstanceId}`;
}
