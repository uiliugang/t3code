import {
  AuthProvidersManageScope,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  mergeSkillDefinitions,
  resolveCanonicalTagId,
  type SkillDefinition,
  type SkillDigest,
  type SkillId,
  type SkillInstallation,
  type SkillRelease,
  type SkillReleaseConflict,
  type SkillSyncedState,
  type TagId,
  type TagRegistrySnapshot,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import type * as EnvironmentRegistry from "../connection/registry.ts";
import { currentSession, requestGuarded } from "../rpc/client.ts";
import { createCommandPermissions } from "./commandPermissions.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
  createRuntimeCommand,
} from "./runtime.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";
import type { MergedTagRegistry } from "./tags.ts";
import {
  createSkillSyncBridgeCoordinator,
  INITIAL_SKILL_SYNC_BRIDGE_STATUS,
  runSkillSyncBridgeReconciliation,
  type SkillSyncBridgeActiveTransfer,
  type SkillSyncBridgeCoordinator,
  type SkillSyncBridgeEnvironmentInput,
  type SkillSyncBridgeReconciliationResult,
  type SkillSyncBridgeStatus,
} from "./skillsSync.ts";

export type { SkillSyncBridgeActiveTransfer, SkillSyncBridgeStatus };

export interface LocalOnlySkillEntry {
  readonly key: string;
  readonly originEnvironmentId: EnvironmentId;
  readonly skillId: SkillId;
  readonly definition: SkillDefinition;
  readonly installation: SkillInstallation | null;
  readonly latestRelease: SkillRelease | null;
}

export interface MergedSkillsRegistry {
  readonly definitions: ReadonlyArray<SkillDefinition>;
  readonly allDefinitions: ReadonlyArray<SkillDefinition>;
  readonly definitionsById: ReadonlyMap<SkillId, SkillDefinition>;
  readonly activeDefinitionsById: ReadonlyMap<SkillId, SkillDefinition>;
  readonly localOnlySkills: ReadonlyArray<LocalOnlySkillEntry>;
  readonly allLocalOnlySkills: ReadonlyArray<LocalOnlySkillEntry>;
  readonly localOnlyByKey: ReadonlyMap<string, LocalOnlySkillEntry>;
  readonly localOnlyByEnvironment: ReadonlyMap<EnvironmentId, ReadonlyArray<LocalOnlySkillEntry>>;
  readonly conflicts: ReadonlyArray<SkillReleaseConflict>;
  readonly definitionEnvironmentIdsBySkillId: ReadonlyMap<SkillId, ReadonlySet<EnvironmentId>>;
  readonly installationsBySkillId: ReadonlyMap<
    SkillId,
    ReadonlyMap<EnvironmentId, SkillInstallation>
  >;
  readonly releasesByKey: ReadonlyMap<string, SkillRelease>;
  readonly latestReleaseBySkillId: ReadonlyMap<SkillId, SkillRelease>;
  readonly connectedEnvironmentIds: ReadonlyArray<EnvironmentId>;
  readonly legacyEnvironmentIds: ReadonlySet<EnvironmentId>;
  readonly conflictCount: number;
  readonly localModifiedCount: number;
  readonly pendingTagsCount: number;
  readonly waitingTransferCount: number;
  readonly failedCount: number;
}

export type SkillSyncedStatesInput =
  | ReadonlyMap<EnvironmentId, SkillSyncedState>
  | ReadonlyArray<SkillSyncedState>;

export interface DeriveMergedSkillsRegistryOptions {
  readonly legacyEnvironmentIds?: ReadonlyArray<EnvironmentId> | undefined;
}

const compareStrings = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

export function skillReleaseKey(skillId: SkillId, digest: SkillDigest): string {
  return `${skillId}\0${digest}`;
}

export function localOnlySkillKey(originEnvironmentId: EnvironmentId, skillId: SkillId): string {
  return `${originEnvironmentId}\0${skillId}`;
}

export function normalizeCanonicalTagIds(
  rawIds: ReadonlyArray<TagId>,
  tagRegistry: Pick<MergedTagRegistry, "tagsById">,
): TagId[] {
  const result: TagId[] = [];
  const seen = new Set<TagId>();
  for (const rawId of rawIds) {
    const canonical = resolveCanonicalTagId(rawId, tagRegistry.tagsById) ?? rawId;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    result.push(canonical);
  }
  return result;
}

export function buildTagScopeOptions(
  tagRegistry: Pick<MergedTagRegistry, "tags" | "tagsById" | "activeTagsById">,
  extraTagIds: ReadonlyArray<TagId>,
): ReadonlyArray<{ readonly id: TagId; readonly label: string }> {
  const list: Array<{ readonly id: TagId; readonly label: string }> = [];
  const seen = new Set<TagId>();
  for (const tag of tagRegistry.tags) {
    const canonical = resolveCanonicalTagId(tag.id, tagRegistry.tagsById) ?? tag.id;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const entity = tagRegistry.activeTagsById.get(canonical) ?? tag;
    list.push({ id: canonical, label: `#${entity.name}` });
  }
  for (const rawId of extraTagIds) {
    const canonical = resolveCanonicalTagId(rawId, tagRegistry.tagsById) ?? rawId;
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    const entity = tagRegistry.activeTagsById.get(canonical);
    list.push({ id: canonical, label: `#${entity?.name ?? canonical}` });
  }
  return list;
}

const EMPTY_MERGED_SKILLS_REGISTRY: MergedSkillsRegistry = Object.freeze({
  definitions: [],
  allDefinitions: [],
  definitionsById: new Map<SkillId, SkillDefinition>(),
  activeDefinitionsById: new Map<SkillId, SkillDefinition>(),
  localOnlySkills: [],
  allLocalOnlySkills: [],
  localOnlyByKey: new Map<string, LocalOnlySkillEntry>(),
  localOnlyByEnvironment: new Map<EnvironmentId, ReadonlyArray<LocalOnlySkillEntry>>(),
  conflicts: [],
  definitionEnvironmentIdsBySkillId: new Map<SkillId, ReadonlySet<EnvironmentId>>(),
  installationsBySkillId: new Map<SkillId, ReadonlyMap<EnvironmentId, SkillInstallation>>(),
  releasesByKey: new Map<string, SkillRelease>(),
  latestReleaseBySkillId: new Map<SkillId, SkillRelease>(),
  connectedEnvironmentIds: [],
  legacyEnvironmentIds: new Set<EnvironmentId>(),
  conflictCount: 0,
  localModifiedCount: 0,
  pendingTagsCount: 0,
  waitingTransferCount: 0,
  failedCount: 0,
});

function collectOrderedStates(
  statesByEnvironment: SkillSyncedStatesInput,
): ReadonlyArray<SkillSyncedState> {
  const deduped = new Map<EnvironmentId, SkillSyncedState>();
  const raw = Array.isArray(statesByEnvironment)
    ? statesByEnvironment
    : Array.from(statesByEnvironment.values());
  for (const state of raw) {
    deduped.set(state.environmentId, state);
  }
  return Array.from(deduped.values()).sort((left, right) =>
    compareStrings(left.environmentId, right.environmentId),
  );
}

/**
 * Pure cross-environment aggregator for synced skill states:
 * - merges non-`local-only` definitions via `mergeSkillDefinitions`
 * - isolates `local-only` definitions strictly by `(originEnvironmentId, skillId)`
 * - indexes per-environment installations, releases, anomaly counts, and legacy servers
 */
export function deriveMergedSkillsRegistry(
  statesByEnvironment: SkillSyncedStatesInput,
  options?: DeriveMergedSkillsRegistryOptions,
): MergedSkillsRegistry {
  const states = collectOrderedStates(statesByEnvironment);
  const legacyEnvironmentIds = new Set<EnvironmentId>(options?.legacyEnvironmentIds ?? []);
  if (states.length === 0 && legacyEnvironmentIds.size === 0) {
    return EMPTY_MERGED_SKILLS_REGISTRY;
  }

  let mergedShared: ReadonlyArray<SkillDefinition> = [];
  const conflictsByKey = new Map<string, SkillReleaseConflict>();
  const localOnlyRawByKey = new Map<
    string,
    { readonly originEnvironmentId: EnvironmentId; readonly definition: SkillDefinition }
  >();
  const definitionEnvironmentIdsBySkillId = new Map<SkillId, Set<EnvironmentId>>();
  const installationsBySkillId = new Map<SkillId, Map<EnvironmentId, SkillInstallation>>();
  const localOnlyInstallationsByEnv = new Map<EnvironmentId, Map<SkillId, SkillInstallation>>();
  const releasesByKey = new Map<string, SkillRelease>();
  const localOnlyReleasesByEnv = new Map<EnvironmentId, Map<string, SkillRelease>>();
  const releasesBySkillId = new Map<SkillId, Array<SkillRelease>>();

  for (const state of states) {
    const sharedFromEnv: Array<SkillDefinition> = [];
    const sharedSkillIdsInEnv = new Set<SkillId>();
    const localOnlySkillIdsInEnv = new Set<SkillId>();

    for (const definition of state.definitions) {
      if (definition.propagation.value.mode === "local-only") {
        // Reject foreign `local-only` definitions so one environment can never spoof another's.
        if (definition.propagation.value.originEnvironmentId !== state.environmentId) {
          continue;
        }
        localOnlySkillIdsInEnv.add(definition.id);
        const key = localOnlySkillKey(state.environmentId, definition.id);
        const existing = localOnlyRawByKey.get(key);
        const nextDefinition =
          existing === undefined
            ? definition
            : (mergeSkillDefinitions([existing.definition], [definition]).merged[0] ?? definition);
        localOnlyRawByKey.set(key, {
          originEnvironmentId: state.environmentId,
          definition: nextDefinition,
        });
      } else {
        sharedSkillIdsInEnv.add(definition.id);
        sharedFromEnv.push(definition);
        if (definition.deleted.value === null) {
          let holderEnvs = definitionEnvironmentIdsBySkillId.get(definition.id);
          if (holderEnvs === undefined) {
            holderEnvs = new Set<EnvironmentId>();
            definitionEnvironmentIdsBySkillId.set(definition.id, holderEnvs);
          }
          holderEnvs.add(state.environmentId);
        }
      }
    }

    if (sharedFromEnv.length > 0) {
      const mergedResult = mergeSkillDefinitions(mergedShared, sharedFromEnv);
      mergedShared = mergedResult.merged;
      for (const conflict of mergedResult.conflicts) {
        conflictsByKey.set(
          `${conflict.skillId}\0${conflict.winnerDigest}\0${conflict.loserDigest}`,
          conflict,
        );
      }
    }

    const envLocalOnlyInstallations = new Map<SkillId, SkillInstallation>();
    localOnlyInstallationsByEnv.set(state.environmentId, envLocalOnlyInstallations);
    for (const installation of state.installations) {
      if (sharedSkillIdsInEnv.has(installation.skillId)) {
        let envMap = installationsBySkillId.get(installation.skillId);
        if (envMap === undefined) {
          envMap = new Map<EnvironmentId, SkillInstallation>();
          installationsBySkillId.set(installation.skillId, envMap);
        }
        envMap.set(state.environmentId, installation);
      } else if (localOnlySkillIdsInEnv.has(installation.skillId)) {
        envLocalOnlyInstallations.set(installation.skillId, installation);
      }
    }

    const envLocalOnlyReleases = new Map<string, SkillRelease>();
    localOnlyReleasesByEnv.set(state.environmentId, envLocalOnlyReleases);
    for (const release of state.releases) {
      const key = skillReleaseKey(release.skillId, release.digest);
      if (sharedSkillIdsInEnv.has(release.skillId)) {
        if (!releasesByKey.has(key)) {
          releasesByKey.set(key, release);
        }
        let list = releasesBySkillId.get(release.skillId);
        if (list === undefined) {
          list = [];
          releasesBySkillId.set(release.skillId, list);
        }
        list.push(release);
      } else if (localOnlySkillIdsInEnv.has(release.skillId)) {
        envLocalOnlyReleases.set(key, release);
      }
    }
  }

  const definitionsById = new Map<SkillId, SkillDefinition>();
  const activeDefinitionsById = new Map<SkillId, SkillDefinition>();
  const definitions: Array<SkillDefinition> = [];
  for (const definition of mergedShared) {
    definitionsById.set(definition.id, definition);
    if (definition.deleted.value === null) {
      activeDefinitionsById.set(definition.id, definition);
      definitions.push(definition);
    }
  }

  const conflicts = Array.from(conflictsByKey.values())
    .filter((conflict) => {
      const finalDef = activeDefinitionsById.get(conflict.skillId);
      return (
        finalDef !== undefined && finalDef.desiredRelease.value.digest === conflict.winnerDigest
      );
    })
    .sort((left, right) => {
      const byId = compareStrings(left.skillId, right.skillId);
      if (byId !== 0) return byId;
      const byWinner = compareStrings(left.winnerDigest, right.winnerDigest);
      return byWinner !== 0 ? byWinner : compareStrings(left.loserDigest, right.loserDigest);
    });

  const latestReleaseBySkillId = new Map<SkillId, SkillRelease>();
  for (const definition of mergedShared) {
    const desiredKey = skillReleaseKey(definition.id, definition.desiredRelease.value.digest);
    const desiredRelease = releasesByKey.get(desiredKey);
    if (desiredRelease !== undefined) {
      latestReleaseBySkillId.set(definition.id, desiredRelease);
      continue;
    }
    const candidates = releasesBySkillId.get(definition.id);
    if (candidates !== undefined && candidates.length > 0) {
      const latest = [...candidates].sort((left, right) => {
        const byCreated = compareStrings(right.createdAt, left.createdAt);
        return byCreated !== 0 ? byCreated : compareStrings(left.digest, right.digest);
      })[0];
      if (latest !== undefined) {
        latestReleaseBySkillId.set(definition.id, latest);
      }
    }
  }

  const allLocalOnlySkills: Array<LocalOnlySkillEntry> = [];
  const localOnlySkills: Array<LocalOnlySkillEntry> = [];
  const localOnlyByKey = new Map<string, LocalOnlySkillEntry>();
  const localOnlyByEnvironmentMutable = new Map<EnvironmentId, Array<LocalOnlySkillEntry>>();

  for (const [key, item] of localOnlyRawByKey) {
    const envInst =
      localOnlyInstallationsByEnv.get(item.originEnvironmentId)?.get(item.definition.id) ?? null;
    const desiredDigest = item.definition.desiredRelease.value.digest;
    const envReleases = localOnlyReleasesByEnv.get(item.originEnvironmentId);
    const latestRelease =
      envReleases?.get(skillReleaseKey(item.definition.id, desiredDigest)) ??
      (envInst?.installedDigest != null
        ? (envReleases?.get(skillReleaseKey(item.definition.id, envInst.installedDigest)) ?? null)
        : null);
    const entry: LocalOnlySkillEntry = {
      key,
      originEnvironmentId: item.originEnvironmentId,
      skillId: item.definition.id,
      definition: item.definition,
      installation: envInst,
      latestRelease,
    };
    allLocalOnlySkills.push(entry);
    localOnlyByKey.set(key, entry);
    if (item.definition.deleted.value === null) {
      localOnlySkills.push(entry);
      let envList = localOnlyByEnvironmentMutable.get(item.originEnvironmentId);
      if (envList === undefined) {
        envList = [];
        localOnlyByEnvironmentMutable.set(item.originEnvironmentId, envList);
      }
      envList.push(entry);
    }
  }

  const compareLocalOnly = (left: LocalOnlySkillEntry, right: LocalOnlySkillEntry): number => {
    const byEnv = compareStrings(left.originEnvironmentId, right.originEnvironmentId);
    return byEnv !== 0 ? byEnv : compareStrings(left.skillId, right.skillId);
  };
  allLocalOnlySkills.sort(compareLocalOnly);
  localOnlySkills.sort(compareLocalOnly);

  const localOnlyByEnvironment = new Map<EnvironmentId, ReadonlyArray<LocalOnlySkillEntry>>();
  for (const [environmentId, entries] of localOnlyByEnvironmentMutable) {
    entries.sort(compareLocalOnly);
    localOnlyByEnvironment.set(environmentId, entries);
  }

  let conflictCount = 0;
  let localModifiedCount = 0;
  let pendingTagsCount = 0;
  let waitingTransferCount = 0;
  let failedCount = 0;

  const countInstallation = (installation: SkillInstallation) => {
    switch (installation.status) {
      case "version-conflict":
        conflictCount += 1;
        break;
      case "local-modified":
        localModifiedCount += 1;
        break;
      case "pending-tags":
        pendingTagsCount += 1;
        break;
      case "waiting-transfer":
        waitingTransferCount += 1;
        break;
      case "failed":
      case "source-unreachable":
        failedCount += 1;
        break;
      default:
        break;
    }
  };

  for (const [skillId, envMap] of installationsBySkillId) {
    if (!activeDefinitionsById.has(skillId)) continue;
    for (const installation of envMap.values()) {
      countInstallation(installation);
    }
  }

  for (const localEntry of localOnlySkills) {
    if (localEntry.installation !== null) {
      countInstallation(localEntry.installation);
    }
  }

  return {
    definitions,
    allDefinitions: mergedShared,
    definitionsById,
    activeDefinitionsById,
    localOnlySkills,
    allLocalOnlySkills,
    localOnlyByKey,
    localOnlyByEnvironment,
    conflicts,
    definitionEnvironmentIdsBySkillId,
    installationsBySkillId,
    releasesByKey,
    latestReleaseBySkillId,
    connectedEnvironmentIds: states.map((state) => state.environmentId),
    legacyEnvironmentIds,
    conflictCount,
    localModifiedCount,
    pendingTagsCount,
    waitingTransferCount,
    failedCount,
  };
}

export const DEFAULT_SKILL_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS = 5_000;

export const awaitSubscriptionAtomValue = <A, E>(
  atomRegistry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
  timeoutMs: number,
): Effect.Effect<A | undefined> =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* AtomRegistry.mount(atomRegistry, atom);
      const initial = atomRegistry.get(atom);
      if (AsyncResult.isSuccess(initial)) {
        return initial.value;
      }
      if (AsyncResult.isFailure(initial) && !initial.waiting) {
        return undefined;
      }
      const settled = yield* Effect.callback<A | undefined>((resume) => {
        const current = atomRegistry.get(atom);
        if (AsyncResult.isSuccess(current)) {
          resume(Effect.succeed(current.value));
          return;
        }
        if (AsyncResult.isFailure(current) && !current.waiting) {
          resume(Effect.undefined);
          return;
        }
        const unsubscribe = atomRegistry.subscribe(atom, (next) => {
          if (AsyncResult.isSuccess(next)) {
            unsubscribe();
            resume(Effect.succeed(next.value));
          } else if (AsyncResult.isFailure(next) && !next.waiting) {
            unsubscribe();
            resume(Effect.undefined);
          }
        });
        return Effect.sync(unsubscribe);
      }).pipe(Effect.timeoutOption(Duration.millis(timeoutMs)));
      return Option.getOrUndefined(settled);
    }),
  );

export interface CreateSkillAtomsOptions {
  readonly skillSyncEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly marketplaceEnvironmentIdsAtom?: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly legacyEnvironmentIdsAtom?: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly connectedEnvironmentIdsAtom?: Atom.Atom<ReadonlyArray<EnvironmentId>>;
  readonly getEnvironmentCapabilities?: (
    atomRegistry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) =>
    | Pick<ExecutionEnvironmentCapabilities, "repositoryTags" | "skillSync" | "skillMarketplace">
    | undefined;
  readonly getTagSnapshot?: (
    atomRegistry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) => TagRegistrySnapshot | undefined | Effect.Effect<TagRegistrySnapshot | undefined>;
  readonly getTrustedPeerEnvironmentIds?: (
    atomRegistry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ) =>
    | ReadonlySet<EnvironmentId>
    | ReadonlyArray<EnvironmentId>
    | undefined
    | Effect.Effect<ReadonlySet<EnvironmentId> | ReadonlyArray<EnvironmentId> | undefined>;
  readonly subscriptionFirstFrameTimeoutMs?: number;
  readonly generateUuid?: () => string;
}

export interface ReconcileSkillsNowInput {
  readonly environments?: ReadonlyArray<SkillSyncBridgeEnvironmentInput> | undefined;
}

export function createSkillAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  options?: CreateSkillAtomsOptions,
) {
  const environmentSkillSyncAtom = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:skills:sync",
    tag: WS_METHODS.skillsSyncSubscribe,
    idleTtlMs: 0,
  });

  const environmentLegacySkillsAtom = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:skills:legacy",
    tag: WS_METHODS.skillsSubscribe,
    idleTtlMs: 0,
  });

  const skillSyncBridgeStatusAtom = Atom.make<SkillSyncBridgeStatus>(
    INITIAL_SKILL_SYNC_BRIDGE_STATUS,
  ).pipe(Atom.keepAlive, Atom.withLabel("skill-sync-bridge-status"));

  const makeMergedSkillsRegistryAtom = (
    skillSyncEnvironmentIdsAtom: Atom.Atom<ReadonlyArray<EnvironmentId>>,
    legacyEnvironmentIdsAtom?: Atom.Atom<ReadonlyArray<EnvironmentId>>,
  ): Atom.Atom<MergedSkillsRegistry> =>
    Atom.make((get) => {
      const envIds = get(skillSyncEnvironmentIdsAtom);
      const legacyIds = legacyEnvironmentIdsAtom === undefined ? [] : get(legacyEnvironmentIdsAtom);
      if (envIds.length === 0 && legacyIds.length === 0) {
        return EMPTY_MERGED_SKILLS_REGISTRY;
      }
      const statesByEnvironment = new Map<EnvironmentId, SkillSyncedState>();
      for (const environmentId of envIds) {
        const result = get(environmentSkillSyncAtom({ environmentId, input: {} }));
        if (AsyncResult.isSuccess(result)) {
          statesByEnvironment.set(environmentId, result.value);
        }
      }
      return deriveMergedSkillsRegistry(statesByEnvironment, {
        legacyEnvironmentIds: legacyIds,
      });
    }).pipe(Atom.withLabel("merged-skills-registry"));

  const mergedSkillsRegistryAtom =
    options === undefined
      ? Atom.make(EMPTY_MERGED_SKILLS_REGISTRY).pipe(Atom.withLabel("merged-skills-registry:empty"))
      : makeMergedSkillsRegistryAtom(
          options.skillSyncEnvironmentIdsAtom,
          options.legacyEnvironmentIdsAtom,
        );

  const tagSyncApply = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:bridge-tag-sync-apply",
    tag: WS_METHODS.tagsSyncApply,
  });
  const syncSummary = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:sync-summary",
    tag: WS_METHODS.skillsSyncSummary,
  });
  const syncApply = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:sync-apply",
    tag: WS_METHODS.skillsSyncApply,
  });
  const updatePolicyOrScope = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:update-policy-or-scope",
    tag: WS_METHODS.skillsUpdatePolicyOrScope,
  });
  const resolveConflict = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:resolve-conflict",
    tag: WS_METHODS.skillsResolveConflict,
  });
  const setCliExport = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:set-cli-export",
    tag: WS_METHODS.skillsSetCliExport,
  });
  const readPackageFile = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:read-package-file",
    tag: WS_METHODS.skillsReadPackageFile,
  });
  const mutate = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:mutate",
    tag: WS_METHODS.skillsMutate,
    concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
  });
  const inspect = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:inspect",
    tag: WS_METHODS.skillsInspect,
    concurrency: { mode: "singleFlight", key: ({ environmentId }) => environmentId },
  });
  const blobReadChunk = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:blob-read-chunk",
    tag: WS_METHODS.skillsBlobReadChunk,
  });
  const blobWriteChunk = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:blob-write-chunk",
    tag: WS_METHODS.skillsBlobWriteChunk,
  });
  const blobAbortTransfer = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:blob-abort-transfer",
    tag: WS_METHODS.skillsBlobAbortTransfer,
  });
  const marketplaceCatalog = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:marketplace-catalog",
    tag: WS_METHODS.skillsMarketplaceCatalog,
  });
  const marketplaceSearch = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:marketplace-search",
    tag: WS_METHODS.skillsMarketplaceSearch,
  });
  const marketplacePreview = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:marketplace-preview",
    tag: WS_METHODS.skillsMarketplacePreview,
  });
  const marketplaceInstall = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:marketplace-install",
    tag: WS_METHODS.skillsMarketplaceInstall,
    concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
  });

  const providersManagePermissions = createCommandPermissions(runtime, WS_METHODS.skillsSyncApply);
  const tagWritePermissions = createCommandPermissions(runtime, WS_METHODS.tagsSyncApply);
  const sessionAtoms = createEnvironmentSessionAtoms(runtime);
  const marketplaceEnvironmentIdsAtom =
    options?.marketplaceEnvironmentIdsAtom ??
    Atom.make((get): ReadonlyArray<EnvironmentId> => {
      const candidateIds =
        options?.connectedEnvironmentIdsAtom !== undefined
          ? get(options.connectedEnvironmentIdsAtom)
          : options !== undefined
            ? get(options.skillSyncEnvironmentIdsAtom)
            : [];
      if (candidateIds.length === 0) return [];
      return candidateIds.filter((environmentId) => {
        const initialCaps = get(sessionAtoms.initialConfigValueAtom(environmentId))?.environment
          .capabilities;
        const resolvedCaps =
          options?.getEnvironmentCapabilities !== undefined
            ? (options.getEnvironmentCapabilities(get.registry, environmentId) ?? initialCaps)
            : initialCaps;
        return resolvedCaps?.skillMarketplace === true;
      });
    }).pipe(Atom.withLabel("skill-marketplace-environment-ids"));
  const firstFrameTimeoutMs =
    options?.subscriptionFirstFrameTimeoutMs ?? DEFAULT_SKILL_SUBSCRIPTION_FIRST_FRAME_TIMEOUT_MS;

  const updateBridgeOptInRpc = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:skills:set-bridge-opt-in",
    tag: WS_METHODS.serverUpdateSettings,
    concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    execute: (input, registry, environmentId) =>
      currentSession().pipe(
        Effect.andThen(() => providersManagePermissions.authorize(registry, environmentId)),
        Effect.andThen(() => requestGuarded(WS_METHODS.serverUpdateSettings, input)),
      ),
  });

  const setBridgeOptIn = {
    label: updateBridgeOptInRpc.label,
    run: (
      registry: AtomRegistry.AtomRegistry,
      target: {
        readonly environmentId: EnvironmentId;
        readonly input: { readonly skillSyncBridgeOptIn: boolean };
      },
    ) =>
      updateBridgeOptInRpc.run(registry, {
        environmentId: target.environmentId,
        input: { patch: { skillSyncBridgeOptIn: target.input.skillSyncBridgeOptIn } },
      }),
    requiredScopes: () => [AuthProvidersManageScope] as const,
    permissionAtom: (environmentId: EnvironmentId | null) =>
      providersManagePermissions.permissionAtom(environmentId),
  };

  const readSkillState = (
    atomRegistry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ): SkillSyncedState | undefined => {
    const result = atomRegistry.get(environmentSkillSyncAtom({ environmentId, input: {} }));
    return AsyncResult.isSuccess(result) ? result.value : undefined;
  };

  const awaitSkillState = (
    atomRegistry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
  ): Effect.Effect<SkillSyncedState | undefined> =>
    awaitSubscriptionAtomValue(
      atomRegistry,
      environmentSkillSyncAtom({ environmentId, input: {} }),
      firstFrameTimeoutMs,
    );

  type BridgeReconciliationResult = SkillSyncBridgeReconciliationResult<unknown, unknown>;
  const coordinatorByRegistry = new WeakMap<
    AtomRegistry.AtomRegistry,
    SkillSyncBridgeCoordinator<BridgeReconciliationResult, never>
  >();
  const pendingInputByRegistry = new WeakMap<
    AtomRegistry.AtomRegistry,
    ReconcileSkillsNowInput | undefined
  >();

  const collectBridgeEnvironments = Effect.fn("skills.collectBridgeEnvironments")(function* (
    atomRegistry: AtomRegistry.AtomRegistry,
    input: ReconcileSkillsNowInput | undefined,
  ) {
    if (input?.environments !== undefined) {
      return yield* Effect.forEach(
        input.environments,
        Effect.fnUntraced(function* (env) {
          const [authorizedTagWrite, authorizedSkillManage] = yield* Effect.all([
            env.hasTagWritePermission
              ? tagWritePermissions.authorize(atomRegistry, env.environmentId).pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                )
              : Effect.succeed(false),
            env.hasSkillManagePermission
              ? providersManagePermissions.authorize(atomRegistry, env.environmentId).pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                )
              : Effect.succeed(false),
          ]);
          const hasTagWritePermission = env.hasTagWritePermission && authorizedTagWrite;
          const hasSkillManagePermission = env.hasSkillManagePermission && authorizedSkillManage;
          const skillState =
            env.skillState !== undefined
              ? env.skillState
              : hasSkillManagePermission && env.capabilities?.skillSync === true
                ? yield* awaitSkillState(atomRegistry, env.environmentId)
                : undefined;
          return {
            ...env,
            hasTagWritePermission,
            hasSkillManagePermission,
            ...(skillState !== undefined ? { skillState } : {}),
          };
        }),
        { concurrency: "unbounded" },
      );
    }

    const skillSyncIds =
      options === undefined ? [] : atomRegistry.get(options.skillSyncEnvironmentIdsAtom);
    const legacyIds =
      options?.legacyEnvironmentIdsAtom === undefined
        ? []
        : atomRegistry.get(options.legacyEnvironmentIdsAtom);
    const connectedIds =
      options?.connectedEnvironmentIdsAtom !== undefined
        ? atomRegistry.get(options.connectedEnvironmentIdsAtom)
        : Array.from(new Set([...skillSyncIds, ...legacyIds]));

    const skillSyncSet = new Set(skillSyncIds);
    return yield* Effect.forEach(
      connectedIds,
      Effect.fnUntraced(
        function* (environmentId): Effect.fn.Return<SkillSyncBridgeEnvironmentInput> {
          const [hasTagWritePermission, hasSkillManagePermission] = yield* Effect.all([
            tagWritePermissions.authorize(atomRegistry, environmentId).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
            providersManagePermissions.authorize(atomRegistry, environmentId).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
          ]);
          const resolvedCaps =
            options?.getEnvironmentCapabilities !== undefined
              ? options.getEnvironmentCapabilities(atomRegistry, environmentId)
              : atomRegistry.get(sessionAtoms.initialConfigValueAtom(environmentId))?.environment
                  .capabilities;
          const capabilities: Pick<
            ExecutionEnvironmentCapabilities,
            "repositoryTags" | "skillSync"
          > = {
            skillSync:
              resolvedCaps !== undefined
                ? resolvedCaps.skillSync === true
                : options?.getEnvironmentCapabilities === undefined &&
                  skillSyncSet.has(environmentId),
            repositoryTags: resolvedCaps?.repositoryTags === true,
          };
          const resolveMaybeEffect = <A>(value: A | Effect.Effect<A>): Effect.Effect<A> =>
            Effect.isEffect(value) ? value : Effect.succeed(value);
          const [tagSnapshot, trustedPeerEnvironmentIds, skillState] = yield* Effect.all(
            [
              hasTagWritePermission &&
              capabilities.repositoryTags === true &&
              options?.getTagSnapshot !== undefined
                ? resolveMaybeEffect(options.getTagSnapshot(atomRegistry, environmentId))
                : Effect.undefined,
              hasSkillManagePermission &&
              capabilities.skillSync === true &&
              options?.getTrustedPeerEnvironmentIds !== undefined
                ? resolveMaybeEffect(
                    options.getTrustedPeerEnvironmentIds(atomRegistry, environmentId),
                  )
                : Effect.undefined,
              hasSkillManagePermission && capabilities.skillSync === true
                ? awaitSkillState(atomRegistry, environmentId)
                : Effect.undefined,
            ],
            { concurrency: "unbounded" },
          );
          return {
            environmentId,
            capabilities,
            hasTagWritePermission,
            hasSkillManagePermission,
            ...(trustedPeerEnvironmentIds !== undefined ? { trustedPeerEnvironmentIds } : {}),
            ...(tagSnapshot !== undefined ? { tagSnapshot } : {}),
            ...(skillState !== undefined ? { skillState } : {}),
          };
        },
      ),
      { concurrency: "unbounded" },
    );
  });

  const getCoordinator = (atomRegistry: AtomRegistry.AtomRegistry) => {
    const existing = coordinatorByRegistry.get(atomRegistry);
    if (existing !== undefined) return existing;
    const coordinator = createSkillSyncBridgeCoordinator<BridgeReconciliationResult, never>(() =>
      Effect.gen(function* () {
        const pendingInput = pendingInputByRegistry.get(atomRegistry);
        pendingInputByRegistry.delete(atomRegistry);
        const environments = yield* collectBridgeEnvironments(atomRegistry, pendingInput);
        const previous = atomRegistry.get(skillSyncBridgeStatusAtom);
        return yield* runSkillSyncBridgeReconciliation({
          environments,
          previousLastReconciledAt: previous.lastReconciledAt,
          ...(options?.generateUuid !== undefined ? { generateUuid: options.generateUuid } : {}),
          getSkillState: (environmentId) =>
            Effect.sync(() => readSkillState(atomRegistry, environmentId)),
          onStatusChange: (status) => {
            atomRegistry.set(skillSyncBridgeStatusAtom, status);
          },
          transport: {
            tagSyncApply: (environmentId, applyInput) =>
              tagSyncApply.run(atomRegistry, { environmentId, input: applyInput }),
            syncSummary: (environmentId) =>
              syncSummary.run(atomRegistry, { environmentId, input: {} }),
            syncApply: (environmentId, applyInput) =>
              syncApply.run(atomRegistry, { environmentId, input: applyInput }),
            blobReadChunk: (environmentId, chunkInput) =>
              blobReadChunk.run(atomRegistry, { environmentId, input: chunkInput }),
            blobWriteChunk: (environmentId, chunkInput) =>
              blobWriteChunk.run(atomRegistry, { environmentId, input: chunkInput }),
            blobAbortTransfer: (environmentId, abortInput) =>
              blobAbortTransfer.run(atomRegistry, { environmentId, input: abortInput }),
          },
        });
      }),
    );
    coordinatorByRegistry.set(atomRegistry, coordinator);
    return coordinator;
  };

  const reconcileNow = createRuntimeCommand(runtime, {
    label: "skills:reconcile-now",
    execute: (input: ReconcileSkillsNowInput | undefined, atomRegistry) =>
      Effect.suspend(() => {
        if (input !== undefined) {
          pendingInputByRegistry.set(atomRegistry, input);
        }
        return getCoordinator(atomRegistry).trigger();
      }),
  });

  return {
    environmentSkillSyncAtom,
    environmentLegacySkillsAtom,
    mergedSkillsRegistryAtom,
    makeMergedSkillsRegistryAtom,
    marketplaceEnvironmentIdsAtom,
    skillSyncBridgeStatusAtom,
    syncSummary,
    syncApply,
    updatePolicyOrScope,
    resolveConflict,
    setCliExport,
    readPackageFile,
    mutate,
    inspect,
    marketplaceCatalog,
    marketplaceSearch,
    marketplacePreview,
    marketplaceInstall,
    setBridgeOptIn,
    reconcileNow,
  };
}
