import * as NodeUtil from "node:util";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Base64 from "effect/encoding/Base64";
import * as Hex from "effect/encoding/Hex";
import {
  compareSkillClocks,
  defaultMarketplacePropagationForKind,
  EnvironmentId,
  isEnvironmentAllowedByPropagation,
  IsoDateTime,
  maxSkillDefinitionClock,
  mergeSkillDefinitions,
  SKILL_BLOB_CHUNK_BYTES,
  SKILL_BLOB_MAX_BYTES,
  SKILL_BLOB_MAX_FILES,
  SkillCatalog,
  skillFailureMessage,
  SkillAction,
  SkillId,
  SkillRelease,
  type SkillBlobManifest,
  type SkillBlobManifestFile,
  type SkillCliExport,
  type SkillCliExportInput,
  type SkillDefinition,
  type SkillDesiredReleaseChangeKind,
  type SkillDigest,
  type SkillEditAction,
  SkillJob,
  type SkillInspect,
  type SkillInspection,
  type SkillInstallation,
  type DiscoveredSkill,
  SkillManagerError,
  type ManagedSkill,
  type MarketplaceInstallResult,
  type SkillMutation,
  type SkillPropagationPolicy,
  type SkillReadPackageFileInput,
  type SkillReadPackageFileResult,
  type SkillReleaseConflict,
  type SkillResolveConflictInput,
  type SkillResolveConflictResult,
  type SkillScope,
  type SkillSnapshot,
  type SkillSource,
  type SkillSourceKind,
  type SkillSourceRef,
  type SkillSyncedState,
  type SkillSyncPayload,
  type SkillSyncRevocation,
  type SkillSyncSummaryItem,
  type SkillTarget,
  type SkillOrigin,
  type SkillCopySource,
  type SkillCopyPackage,
  type SkillCopyInput,
  type SkillCopyPreviewInput,
  type SkillCopyPreview,
  type SkillUpdatePolicy,
  type SkillUpdatePolicyOrScopeInput,
  type SkillUpdatePolicyOrScopeResult,
} from "@t3tools/contracts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import { routineSpan } from "@t3tools/shared/observability";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Semaphore from "effect/Semaphore";
import { makeSkillDiscovery } from "./SkillDiscovery.ts";
import { makeSkillStore } from "./SkillStore.ts";
import { makeSkillStorageGc } from "./SkillStorageGc.ts";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SkillMarketplaceArchive from "./SkillMarketplaceArchive.ts";
import * as SkillPackages from "./SkillPackages.ts";
import * as SkillHost from "./SkillHost.ts";
import * as SkillProjectionRegistry from "./SkillProjectionRegistry.ts";
import * as SkillSyncStore from "./SkillSyncStore.ts";
import { makeSkillCopy } from "./SkillCopy.ts";

const actionKey = Schema.encodeSync(Schema.fromJsonString(SkillAction));
const isSkillManagerError = Schema.is(SkillManagerError);
const SAFE_SKILL_SEGMENT = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const releaseCodec = Schema.fromJsonString(SkillRelease);
const encodeRelease = Schema.encodeEffect(releaseCodec);
const decodeRelease = Schema.decodeUnknownEffect(releaseCodec);
const textEncoder = new TextEncoder();

export interface SkillSyncDeltaEvent {
  readonly changed: SkillSyncPayload;
  readonly previousPropagations?: ReadonlyMap<SkillId, SkillPropagationPolicy> | undefined;
  readonly sourcePeerEnvironmentId?: EnvironmentId | undefined;
}

type TryMaterializeFromSourceReason =
  | "not-found"
  | "deleted"
  | "not-in-scope"
  | "non-portable-source"
  | "source-unavailable"
  | "digest-mismatch"
  | "fetch-failed";

export type TryMaterializeFromSourceResult =
  | { readonly materialized: true; readonly directory: string }
  | { readonly materialized: false; readonly reason: TryMaterializeFromSourceReason };

export interface ApplyRemoteDefinitionsInput {
  readonly definitions: ReadonlyArray<SkillDefinition>;
  readonly revocations?: ReadonlyArray<SkillSyncRevocation> | undefined;
  readonly sourcePeerEnvironmentId?: EnvironmentId | undefined;
}

export interface ApplyRemoteDefinitionsResult {
  readonly merged: ReadonlyArray<SkillDefinition>;
  readonly changed: ReadonlyArray<SkillDefinition>;
  readonly conflicts: ReadonlyArray<SkillReleaseConflict>;
  readonly revokedSkillIds: ReadonlyArray<SkillId>;
  readonly clockSkewWarnings: number;
}

export interface SkillVersionArchiveFile {
  readonly path: string;
  readonly contentsBase64: string;
  readonly mode: number;
  readonly size: number;
  readonly sha256: string;
}

export interface SkillVersionArchive {
  readonly skillId: SkillId;
  readonly digest: SkillDigest;
  readonly manifest: SkillBlobManifest;
  readonly release: SkillRelease;
  readonly files: ReadonlyArray<SkillVersionArchiveFile>;
}

export interface ImportVersionArchiveInput {
  readonly skillId: SkillId;
  readonly digest: SkillDigest;
  readonly files: ReadonlyArray<{
    readonly path: string;
    readonly contentsBase64: string;
    readonly mode: number;
  }>;
}

export interface ImportVersionArchiveResult {
  readonly release: SkillRelease;
  readonly directory: string;
  readonly installation: SkillInstallation | null;
}
// Edited file text can be large; job history and snapshots keep only what identifies the edit.
const compactJobInput = (input: SkillAction): SkillAction => {
  if (input.type !== "edit") return input;
  return {
    type: "edit",
    id: input.id,
    digest: input.digest,
    ...(input.file !== undefined ? { file: input.file } : {}),
    ...(input.delete === true ? { delete: true } : {}),
  };
};
const portableCopyOrigin = <A extends { readonly source: { readonly kind: SkillSource["kind"] } }>(
  origin: A | undefined,
) => (origin && origin.source.kind !== "local" ? origin : undefined);
const initial: SkillCatalog = {
  lastFailure: null,
  skills: [],
  customTargets: [],
  sources: [
    {
      id: "local",
      label: "Local import",
      kind: "local",
      enabled: true,
      executable: "",
      registry: "",
    },
    {
      id: "community",
      label: "Git / HTTP",
      kind: "skills",
      enabled: true,
      executable: "",
      registry: "https://registry.npmjs.org",
    },
    {
      id: "meituan",
      label: "Meituan Skills",
      kind: "mtskills",
      enabled: false,
      executable: "mtskills",
      registry: "http://r.npm.sankuai.com",
    },
  ],
};
const STORAGE_GC_FALLBACK_INTERVAL_MS = 60 * 60 * 1_000;
const SCHEDULE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1_000;
// Coalesce same-repo siblings whose daily check is nearly due so they share one fetchAll download.
const SCHEDULE_BATCH_COALESCE_LEAD_MS = 15 * 60 * 1_000;
const canShareRepoFetch = (source: SkillSource, locator: string): boolean =>
  source.kind !== "local" && locator !== "mt";
const isFetchJobAction = (
  action: SkillAction,
): action is Extract<SkillAction, { readonly type: "check" | "update" }> =>
  action.type === "check" || (action.type === "update" && action.digest === undefined);
export class SkillManager extends Context.Service<
  SkillManager,
  {
    readonly mutate: (input: SkillMutation) => Effect.Effect<void, SkillManagerError>;
    readonly edit: (
      input: SkillEditAction,
    ) => Effect.Effect<{ readonly digest: string }, SkillManagerError>;
    readonly inspect: (input: SkillInspect) => Effect.Effect<SkillInspection, SkillManagerError>;
    readonly exportSkill: (
      input: SkillCopySource,
    ) => Effect.Effect<SkillCopyPackage, SkillManagerError>;
    readonly previewCopy: (
      input: SkillCopyPreviewInput,
    ) => Effect.Effect<SkillCopyPreview, SkillManagerError>;
    readonly copy: (input: SkillCopyInput) => Effect.Effect<void, SkillManagerError>;
    readonly syncSummary: Effect.Effect<ReadonlyArray<SkillSyncSummaryItem>, SkillManagerError>;
    readonly getSyncedDefinition: (
      skillId: SkillId,
    ) => Effect.Effect<SkillDefinition | null, SkillManagerError>;
    readonly listSyncedState: Effect.Effect<SkillSyncedState, SkillManagerError>;
    readonly syncedChanges: Stream.Stream<SkillSyncedState, SkillManagerError>;
    readonly applyRemoteDefinitions: (
      input: ApplyRemoteDefinitionsInput,
    ) => Effect.Effect<ApplyRemoteDefinitionsResult, SkillManagerError>;
    readonly updateSkillPolicyOrScope: (
      input: SkillUpdatePolicyOrScopeInput,
    ) => Effect.Effect<SkillUpdatePolicyOrScopeResult, SkillManagerError>;
    readonly resolveConflict: (
      input: SkillResolveConflictInput,
    ) => Effect.Effect<SkillResolveConflictResult, SkillManagerError>;
    readonly setCliExport: (
      input: SkillCliExportInput,
    ) => Effect.Effect<SkillInstallation, SkillManagerError>;
    readonly exportVersionArchive: (input: {
      readonly skillId: SkillId;
      readonly digest: SkillDigest;
    }) => Effect.Effect<SkillVersionArchive, SkillManagerError>;
    readonly importVersionArchive: (
      input: ImportVersionArchiveInput,
    ) => Effect.Effect<ImportVersionArchiveResult, SkillManagerError>;
    readonly tryActivateLocalVersion: (input: {
      readonly skillId: SkillId;
      readonly digest: SkillDigest;
    }) => Effect.Effect<boolean, SkillManagerError>;
    readonly tryMaterializeFromSource: (input: {
      readonly skillId: SkillId;
      readonly digest: SkillDigest;
    }) => Effect.Effect<TryMaterializeFromSourceResult, SkillManagerError>;
    readonly readPackageFile: (
      input: SkillReadPackageFileInput,
    ) => Effect.Effect<SkillReadPackageFileResult, SkillManagerError>;
    readonly installFromVerifiedDirectory: (input: {
      readonly directory: string;
      readonly expectedDigest: SkillDigest;
      readonly source: SkillSourceRef;
      readonly versionLabel?: string | undefined;
      readonly propagation: SkillPropagationPolicy;
      readonly scope: SkillScope;
      readonly policy?: SkillUpdatePolicy | undefined;
    }) => Effect.Effect<MarketplaceInstallResult, SkillManagerError>;
    readonly syncChanges: Stream.Stream<SkillSyncDeltaEvent>;
    readonly tick: Effect.Effect<void>;
    readonly snapshot: Effect.Effect<SkillSnapshot, SkillManagerError>;
    readonly changes: Stream.Stream<SkillSnapshot, SkillManagerError>;
    readonly meituanSource: Stream.Stream<SkillSource | undefined>;
    readonly drain: Effect.Effect<void>;
  }
>()("t3/skills/SkillManager") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const packages = yield* SkillPackages.SkillPackages;
  const host = yield* SkillHost.SkillHost;
  const digester = yield* Digest.Digest;
  const syncStore = yield* SkillSyncStore.SkillSyncStore;
  const projectionRegistry = yield* SkillProjectionRegistry.SkillProjectionRegistry;
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const serverIdentity = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironmentIdentity);
  const environmentId = Option.isSome(serverEnvironment)
    ? yield* serverEnvironment.value.getEnvironmentId
    : Option.isSome(serverIdentity)
      ? yield* serverIdentity.value.getEnvironmentId
      : EnvironmentId.make("local");
  const discovery = yield* makeSkillDiscovery;
  const copies = yield* makeSkillCopy;
  const store = yield* makeSkillStore;
  const storageGc = yield* makeSkillStorageGc;
  const random = yield* SecureRandom.SecureRandom;
  const root = path.join(config.stateDir, "skills");
  const inside = (parent: string, child: string) =>
    child === parent || child.startsWith(parent + path.sep);
  const catalog = yield* store.load(initial);
  yield* syncStore.migrateLegacyCatalogIfNeeded(environmentId);
  const state = yield* Ref.make<SkillCatalog>(catalog);
  const revision = yield* SubscriptionRef.make(0);
  const syncedRevision = yield* SubscriptionRef.make(0);
  const bumpSyncedRevision = SubscriptionRef.update(syncedRevision, (n) => n + 1);
  const syncDeltaPubSub = yield* PubSub.unbounded<SkillSyncDeltaEvent>();
  const publishSyncDelta = (event: SkillSyncDeltaEvent) =>
    event.changed.definitions.length === 0 && (event.changed.revocations?.length ?? 0) === 0
      ? Effect.void
      : PubSub.publish(syncDeltaPubSub, event).pipe(Effect.asVoid);
  const writeLock = yield* Semaphore.make(1);
  const jobLock = yield* Semaphore.make(1);
  const copyLock = yield* Semaphore.make(1);
  const syncLock = yield* Semaphore.make(1);
  const runningJob = yield* Ref.make<string | null>(null);
  const editWaiters = yield* Ref.make<
    Map<string, Deferred.Deferred<{ readonly digest: string }, SkillManagerError>>
  >(new Map());
  yield* Effect.addFinalizer(() =>
    Ref.get(editWaiters).pipe(
      Effect.flatMap((waiters) =>
        Effect.gen(function* () {
          if (waiters.size === 0) return;
          yield* Ref.set(editWaiters, new Map());
          for (const waiter of waiters.values())
            yield* Deferred.fail(
              waiter,
              new SkillManagerError({ operation: "edit", reason: "interrupted" }),
            ).pipe(Effect.ignore);
        }),
      ),
      Effect.ignore,
    ),
  );
  const batchFetchCache = yield* Ref.make<
    Map<
      string,
      {
        readonly staging: string;
        readonly candidates: ReadonlyArray<{
          readonly name: string;
          readonly description: string;
          readonly directory: string;
        }>;
      }
    >
  >(new Map());
  yield* Effect.addFinalizer(() =>
    Ref.get(batchFetchCache).pipe(
      Effect.flatMap((cache) =>
        Effect.forEach(
          [...cache.values()],
          (entry) => fs.remove(entry.staging, { recursive: true, force: true }).pipe(Effect.ignore),
          { discard: true },
        ),
      ),
      Effect.ignore,
    ),
  );
  const discoveries = yield* Ref.make<ReadonlyArray<DiscoveredSkill>>([]);
  const populatedTargets = yield* Ref.make<ReadonlySet<string>>(new Set());
  const scannedAt = yield* Ref.make<string | undefined>(undefined);
  const operation = yield* Ref.make<string | null>(null);
  const gcDirty = yield* Ref.make(true);
  const lastGcAt = yield* Ref.make<number | null>(null);
  const now = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const save = Effect.fn("SkillManager.save")(function* (
    next: SkillCatalog,
    options?: { readonly markGcDirty?: boolean },
  ) {
    yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        yield* store.saveCatalog(next);
        yield* Ref.set(state, { ...next, jobs: (yield* Ref.get(state)).jobs ?? [] });
        // Set inside the lock, after the write, so a GC that clears the flag while this save
        // waits cannot swallow the dirty signal.
        if (options?.markGcDirty !== false) yield* Ref.set(gcDirty, true);
        yield* SubscriptionRef.update(revision, (n) => n + 1);
      }),
    );
  });
  const saveJobs = Effect.fn("SkillManager.saveJobs")(function* (
    update: (jobs: ReadonlyArray<SkillJob>) => ReadonlyArray<SkillJob>,
  ) {
    yield* writeLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(state);
        const { retained, pruned } = yield* store.saveJobs(update(current.jobs ?? []));
        yield* Ref.set(state, { ...current, jobs: retained });
        // Set inside the lock, after the write, so a GC that clears the flag while this save
        // waits cannot swallow the dirty signal.
        yield* Ref.set(gcDirty, true);
        yield* SubscriptionRef.update(revision, (n) => n + 1);
        for (const job of pruned) {
          if (job.input.type === "copy")
            yield* copies.discard(job.input.workKey).pipe(Effect.ignore);
        }
      }),
    );
  });
  const replace = Effect.fn("SkillManager.replace")(function* (skill: ManagedSkill) {
    const current = yield* Ref.get(state);
    yield* save({
      ...current,
      skills: current.skills.some((entry) => entry.id === skill.id)
        ? current.skills.map((entry) => (entry.id === skill.id ? skill : entry))
        : [...current.skills, skill],
    });
  });
  const get = Effect.fn("SkillManager.get")(function* (id: string) {
    const skill = (yield* Ref.get(state)).skills.find((entry) => entry.id === id);
    if (!skill) return yield* new SkillManagerError({ operation: "read", reason: "not-found" });
    return skill;
  });
  const canonicalDirectory = Effect.fn("SkillManager.canonicalDirectory", {
    attributes: routineSpan,
  })((directory: string) =>
    fs.realPath(directory).pipe(Effect.orElseSucceed(() => path.resolve(directory))),
  );
  const resolveTargets = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    const hostList = yield* host.targets;
    const hostIds = new Set(hostList.map((target) => target.id));
    const targets = new Map(hostList.map((target) => [target.id, target]));
    for (const target of current.customTargets) targets.set(target.id, target);
    const resolved = yield* Effect.forEach([...targets.values()], (target) =>
      canonicalDirectory(target.directory).pipe(
        Effect.map((directory) => ({
          ...target,
          directory,
          enabled: !current.targetSettings?.some(
            (setting) => setting.directory === directory && setting.state === "disabled",
          ),
        })),
      ),
    );
    const isRemoved = (directory: string) =>
      current.targetSettings?.some(
        (setting) => setting.directory === directory && setting.state === "removed",
      ) ?? false;
    return {
      active: resolved.filter((target) => !isRemoved(target.directory)),
      removed: resolved.filter((target) => hostIds.has(target.id) && isRemoved(target.directory)),
    };
  });
  const allTargets = resolveTargets.pipe(Effect.map((result) => result.active));
  const hostTargetSummary = Effect.gen(function* () {
    const hostList = yield* host.targets;
    const resolved = yield* Effect.forEach(hostList, (target) =>
      canonicalDirectory(target.directory).pipe(
        Effect.map((directory) => ({ id: target.id, label: target.label, directory })),
      ),
    );
    return {
      directories: new Set(resolved.map((target) => target.directory)),
      signature: resolved
        .map((target) => `${target.id}\0${target.label}\0${target.directory}`)
        .toSorted()
        .join("\n"),
    };
  });
  const selectedTargets = Effect.fn("SkillManager.selectedTargets")(function* (
    targets: ReadonlyArray<SkillTarget>,
    selection: ReadonlyArray<string>,
    key: "id" | "directory" = "id",
  ) {
    const selected: SkillTarget[] = [];
    for (const value of new Set(selection)) {
      const target = targets.find((entry) => entry[key] === value);
      if (!target)
        return yield* new SkillManagerError({ operation: "target", reason: "not-found" });
      if (!target.enabled)
        return yield* new SkillManagerError({ operation: "target", reason: "target-disabled" });
      if (!selected.some((entry) => entry.directory === target.directory)) selected.push(target);
    }
    return selected;
  });
  const activePath = (id: string) => path.join(root, "active", id);
  const withCopiedOrigin = <A extends { identity?: string; origin?: SkillOrigin }>(
    description: A,
    current: SkillCatalog,
  ) => {
    const copied = current.copiedOrigins?.find((entry) => entry.directory === description.identity);
    if (!copied) return description;
    const source = current.sources.find((entry) => entry.id === copied.origin.sourceId);
    return source && source.kind !== "local"
      ? { ...description, origin: copied.origin }
      : description;
  };
  const versionPath = (id: string, digest: string) => path.join(root, "versions", id, digest);
  const baselinePath = (id: string, digest: string) => path.join(root, "baselines", id, digest);
  const packagePath = Effect.fn("SkillManager.packagePath")(function* (id: string, digest: string) {
    const baseline = baselinePath(id, digest);
    if (yield* fs.exists(baseline)) return baseline;
    const directVersion = versionPath(id, digest);
    if (yield* fs.exists(directVersion)) return directVersion;
    const normalizedId = SkillSyncStore.legacySkillIdToSkillId(id);
    if (normalizedId !== id) {
      const normalizedVersion = versionPath(normalizedId, digest);
      if (yield* fs.exists(normalizedVersion)) return normalizedVersion;
    }
    return directVersion;
  });
  const truncateUtf8Bytes = (text: string, maxBytes: number) => {
    if (textEncoder.encode(text).length <= maxBytes) {
      return { text, truncated: false };
    }
    let endOffset = 0;
    let bytes = 0;
    for (const char of text) {
      const charBytes = textEncoder.encode(char).length;
      if (bytes + charBytes > maxBytes) break;
      bytes += charBytes;
      endOffset += char.length;
    }
    return { text: text.slice(0, endOffset), truncated: true };
  };
  const isAllowedOnThisEnvironment = (definition: SkillDefinition): boolean => {
    const inEnvScope =
      definition.scope.value.environments.mode === "all" ||
      definition.scope.value.environments.ids.includes(environmentId);
    const allowedByPropagation = isEnvironmentAllowedByPropagation(
      definition.propagation.value,
      environmentId,
      { peerTrusted: true, bridgeOptedIn: false },
    );
    return inEnvScope && allowedByPropagation;
  };
  const canHaveGlobalCliBindings = (definition: SkillDefinition | null): boolean =>
    definition === null ||
    (definition.deleted.value === null &&
      definition.scope.value.tags.mode === "all" &&
      isAllowedOnThisEnvironment(definition));
  const canLegacySkillHaveGlobalCliBindings = Effect.fnUntraced(function* (legacySkillId: string) {
    const skillId = SkillSyncStore.legacySkillIdToSkillId(legacySkillId);
    const definition = yield* syncStore
      .getDefinition(skillId)
      .pipe(Effect.orElseSucceed(() => null));
    return canHaveGlobalCliBindings(definition);
  });
  const mirrorLegacyBindingsToCliExports = (
    skill: ManagedSkill,
    digest: SkillDigest | null,
    existingExports: ReadonlyArray<SkillCliExport>,
    allowExports: boolean,
    removedDirectories?: ReadonlySet<string>,
  ): ReadonlyArray<SkillCliExport> => {
    const result: Array<SkillCliExport> = existingExports.map((entry) =>
      removedDirectories?.has(entry.directory)
        ? { ...entry, exportedDigest: null, status: "disabled" as const }
        : entry,
    );
    for (const binding of skill.bindings) {
      if (!allowExports && binding.status !== "linked") continue;
      const entryName = binding.entryName ?? skill.name;
      const matchIndex = result.findIndex(
        (entry) => entry.targetId === binding.id || entry.directory === binding.directory,
      );
      if (binding.status === "linked") {
        const mirrored: SkillCliExport = {
          targetId: binding.id,
          directory: binding.directory,
          entryName,
          exportedDigest: digest,
          status: "exported",
        };
        if (matchIndex >= 0) {
          result[matchIndex] = mirrored;
        } else {
          result.push(mirrored);
        }
      } else if (matchIndex < 0) {
        result.push({
          targetId: binding.id,
          directory: binding.directory,
          entryName,
          exportedDigest: null,
          status: binding.status === "conflict" ? "conflict" : "disabled",
        });
      }
    }
    return result;
  };
  // Release cache and immutable version helpers share the enclosing SkillManager operation span.
  const RELEASE_MEMORY_CACHE_MAX = 1_024;
  const releaseMemoryCache = new Map<string, SkillRelease>();
  const releaseVersionLocks = yield* KeyedLock.make<string>();
  let releaseCacheGeneration = 0;
  const releaseMemoryCacheKey = (skillId: SkillId, digest: string) => `${skillId}\0${digest}`;
  const rememberRelease = (release: SkillRelease) => {
    const key = releaseMemoryCacheKey(release.skillId, release.digest);
    releaseMemoryCache.delete(key);
    if (releaseMemoryCache.size >= RELEASE_MEMORY_CACHE_MAX) {
      const oldestKey = releaseMemoryCache.keys().next().value;
      if (oldestKey !== undefined) releaseMemoryCache.delete(oldestKey);
    }
    releaseMemoryCache.set(key, release);
  };
  const invalidateReleaseCache = (skillId?: SkillId, digest?: string) => {
    releaseCacheGeneration += 1;
    if (skillId !== undefined && digest !== undefined) {
      releaseMemoryCache.delete(`${skillId}\0${digest}`);
    } else {
      releaseMemoryCache.clear();
    }
  };
  const writeReleaseCacheFile = Effect.fnUntraced(function* (
    directory: string,
    release: SkillRelease,
  ) {
    const encoded = yield* encodeRelease(release);
    const stagingDir = path.join(root, "staging");
    yield* fs.makeDirectory(stagingDir, { recursive: true });
    const target = path.join(directory, SkillPackages.SKILL_RELEASE_CACHE_FILE);
    const temp = path.join(
      stagingDir,
      `.tmp-release-${yield* random.uuidV4().pipe(Effect.orDie)}.json`,
    );
    yield* fs.writeFileString(temp, encoded).pipe(
      Effect.andThen(fs.rename(temp, target)),
      Effect.onError(() => fs.remove(temp, { force: true }).pipe(Effect.ignore)),
    );
  });
  const pruneSkillVersionsOnDisk = Effect.fnUntraced(function* (
    skillId: SkillId,
    extraDirIds: ReadonlyArray<string> = [],
  ) {
    let keptLeased = false;
    for (const dirId of new Set<string>([skillId, ...extraDirIds])) {
      const versionsDir = path.join(root, "versions", dirId);
      const storedDigests = yield* fs
        .readDirectory(versionsDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      let dirKeptLeased = false;
      for (const storedDigest of storedDigests) {
        const pruned = yield* releaseVersionLocks.withLock(
          releaseMemoryCacheKey(skillId, storedDigest),
          projectionRegistry
            .pruneVersionIfUnleased(
              SkillProjectionRegistry.formatSkillVersionKey(skillId, storedDigest),
              fs
                .remove(path.join(versionsDir, storedDigest), { recursive: true, force: true })
                .pipe(
                  Effect.as(true),
                  Effect.orElseSucceed(() => false),
                ),
            )
            .pipe(
              Effect.tap((didPrune) =>
                didPrune
                  ? Effect.sync(() => invalidateReleaseCache(skillId, storedDigest))
                  : Effect.void,
              ),
            ),
        );
        if (!pruned) {
          dirKeptLeased = true;
          keptLeased = true;
        }
      }
      if (!dirKeptLeased) {
        const remaining = yield* fs
          .readDirectory(versionsDir)
          .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
        if (remaining.length === 0) {
          yield* fs.remove(versionsDir, { recursive: true, force: true }).pipe(Effect.ignore);
        }
      }
    }
    return keptLeased;
  });
  // Shares the enclosing SkillManager span; loops over every synced release on each state read.
  const readOrCacheReleaseLocked = Effect.fnUntraced(function* (
    skillId: SkillId,
    digest: SkillDigest,
    label?: string,
  ) {
    const cacheKey = releaseMemoryCacheKey(skillId, digest);
    const lockedCached = releaseMemoryCache.get(cacheKey);
    if (lockedCached !== undefined) {
      rememberRelease(lockedCached);
      return lockedCached;
    }
    const readGeneration = releaseCacheGeneration;
    const directory = versionPath(skillId, digest);
    if (!(yield* fs.exists(path.join(directory, "SKILL.md")))) return null;
    const cacheFile = path.join(directory, SkillPackages.SKILL_RELEASE_CACHE_FILE);
    if (yield* fs.exists(cacheFile)) {
      const decoded = yield* fs
        .readFileString(cacheFile)
        .pipe(Effect.flatMap(decodeRelease), Effect.option);
      if (
        decoded._tag === "Some" &&
        decoded.value.skillId === skillId &&
        decoded.value.digest === digest
      ) {
        if (releaseCacheGeneration === readGeneration) {
          rememberRelease(decoded.value);
        }
        return decoded.value;
      }
    }
    const extracted = yield* packages.extractRelease({
      directory,
      skillId,
      createdAt: IsoDateTime.make(yield* now),
      ...(label !== undefined ? { label } : {}),
    });
    const release: SkillRelease =
      extracted.digest === digest ? extracted : { ...extracted, digest };
    if (releaseCacheGeneration === readGeneration) {
      yield* writeReleaseCacheFile(directory, release);
      if (releaseCacheGeneration === readGeneration) {
        rememberRelease(release);
      }
    }
    return release;
  });
  const readOrCacheRelease = Effect.fnUntraced(function* (
    skillId: SkillId,
    digest: SkillDigest,
    label?: string,
  ) {
    const cacheKey = releaseMemoryCacheKey(skillId, digest);
    const cached = releaseMemoryCache.get(cacheKey);
    if (cached !== undefined) {
      rememberRelease(cached);
      return cached;
    }
    return yield* releaseVersionLocks.withLock(
      cacheKey,
      readOrCacheReleaseLocked(skillId, digest, label),
    );
  });
  const storeImmutableVersion = Effect.fn("SkillManager.storeImmutableVersion")(function* (
    skillId: SkillId,
    sourceDir: string,
    options?: {
      readonly expectedDigest?: SkillDigest | undefined;
      readonly label?: string | undefined;
    },
  ) {
    const inspected = yield* packages.inspect(sourceDir);
    let useRuntimeCache = false;
    let digest = inspected.digest;
    if (options?.expectedDigest !== undefined && inspected.digest !== options.expectedDigest) {
      if (!(yield* packages.matchesDigest(inspected, options.expectedDigest))) {
        return yield* new SkillManagerError({ operation: "version", reason: "invalid-package" });
      }
      useRuntimeCache = true;
      digest = options.expectedDigest;
    }
    const destination = versionPath(skillId, digest);
    if (yield* fs.exists(path.join(destination, "SKILL.md"))) {
      const existing = yield* readOrCacheRelease(skillId, digest, options?.label);
      if (existing !== null) return existing;
    }
    const staging = path.join(root, "staging", yield* random.uuidV4().pipe(Effect.orDie));
    const stagedDir = path.join(staging, "package");
    return yield* Effect.gen(function* () {
      const stagedPkg = yield* packages.inspect(sourceDir, stagedDir, useRuntimeCache);
      const extracted = yield* packages.extractRelease({
        directory: stagedDir,
        skillId,
        createdAt: IsoDateTime.make(yield* now),
        ...(options?.label !== undefined ? { label: options.label } : {}),
        inspected: stagedPkg,
      });
      const release: SkillRelease =
        extracted.digest === digest ? extracted : { ...extracted, digest };
      yield* writeReleaseCacheFile(stagedDir, release);
      yield* fs.makeDirectory(path.dirname(destination), { recursive: true });
      return yield* releaseVersionLocks.withLock(
        releaseMemoryCacheKey(skillId, digest),
        Effect.gen(function* () {
          if (!(yield* fs.exists(path.join(destination, "SKILL.md")))) {
            yield* fs
              .rename(stagedDir, destination)
              .pipe(
                Effect.catch((cause) =>
                  fs
                    .exists(path.join(destination, "SKILL.md"))
                    .pipe(Effect.flatMap((exists) => (exists ? Effect.void : Effect.fail(cause)))),
                ),
              );
            invalidateReleaseCache(skillId, digest);
          }
          return (yield* readOrCacheReleaseLocked(skillId, digest, options?.label)) ?? release;
        }),
      );
    }).pipe(
      Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
    );
  });
  // CLI export and local-modification helpers share the enclosing SkillManager operation span.
  const validateExternalExportDirectory = Effect.fnUntraced(function* (directory: string) {
    if (!path.isAbsolute(directory) || directory.includes("\0")) {
      return yield* new SkillManagerError({ operation: "cli-export", reason: "invalid-package" });
    }
    const resolved = path.resolve(directory);
    if (path.dirname(resolved) === resolved) {
      return yield* new SkillManagerError({ operation: "cli-export", reason: "invalid-package" });
    }
    let ancestor = resolved;
    while (!(yield* fs.exists(ancestor))) ancestor = path.dirname(ancestor);
    const canonical = path.resolve(yield* fs.realPath(ancestor), path.relative(ancestor, resolved));
    const storage = yield* fs
      .realPath(config.stateDir)
      .pipe(Effect.orElseSucceed(() => config.stateDir));
    if (inside(storage, canonical) || inside(canonical, storage)) {
      return yield* new SkillManagerError({ operation: "cli-export", reason: "invalid-package" });
    }
    return canonical;
  });
  const backupExternalPath = Effect.fnUntraced(function* (
    category: string,
    skillId: string,
    sourcePath: string,
  ) {
    const backup = path.join(
      root,
      "backups",
      category,
      skillId,
      yield* random.uuidV4().pipe(Effect.orDie),
    );
    yield* fs.makeDirectory(path.dirname(backup), { recursive: true });
    yield* fs.rename(sourcePath, backup);
    return backup;
  });
  const backupModifiedExportCopy = Effect.fnUntraced(function* (
    category: string,
    skillId: SkillId,
    cliExport: SkillCliExport,
  ) {
    const exportPath = path.join(cliExport.directory, cliExport.entryName);
    const stat = yield* fs.lstat(exportPath).pipe(Effect.option);
    if (stat._tag === "None") return null;
    if (stat.value.type === "Directory") {
      const inspected = yield* packages.inspect(exportPath).pipe(Effect.option);
      const unmodified =
        inspected._tag === "Some" &&
        cliExport.exportedDigest !== null &&
        inspected.value.digest === cliExport.exportedDigest;
      if (!unmodified) {
        return yield* backupExternalPath(category, skillId, exportPath);
      }
      yield* fs.remove(exportPath, { recursive: true, force: true });
      return null;
    }
    if (stat.value.type === "SymbolicLink") {
      const linkTarget = yield* readLink(exportPath);
      const current = yield* Ref.get(state);
      const isOwnedSymlink =
        linkTarget !== null &&
        (linkTarget === activePath(skillId) ||
          inside(path.join(root, "versions", skillId), linkTarget) ||
          current.skills.some(
            (entry) =>
              SkillSyncStore.legacySkillIdToSkillId(entry.id) === skillId &&
              linkTarget === activePath(entry.id),
          ));
      if (isOwnedSymlink) {
        yield* fs.remove(exportPath, { force: true });
      }
    }
    return null;
  });
  const isExportPathOwnedByAnotherSkill = Effect.fnUntraced(function* (
    skillId: SkillId,
    directory: string,
    entryName: string,
  ) {
    const canonicalDir = yield* canonicalDirectory(directory);
    const exportPath = path.join(canonicalDir, entryName);
    const existingLink = yield* readLink(exportPath);
    const current = yield* Ref.get(state);
    if (
      existingLink !== null &&
      current.skills.some(
        (other) =>
          SkillSyncStore.legacySkillIdToSkillId(other.id) !== skillId &&
          existingLink === activePath(other.id),
      )
    ) {
      return true;
    }
    const installations = yield* syncStore.listInstallations;
    for (const other of installations) {
      if (other.skillId === skillId) continue;
      for (const exp of other.cliExports) {
        if (exp.status !== "exported") continue;
        if (
          (yield* canonicalDirectory(exp.directory)) === canonicalDir &&
          exp.entryName === entryName
        ) {
          return true;
        }
      }
    }
    return false;
  });
  const writeAtomicCliExportCopy = Effect.fn("SkillManager.writeAtomicCliExportCopy")(function* (
    skillId: SkillId,
    digest: SkillDigest,
    targetDirectory: string,
    entryName: string,
    existingExport: SkillCliExport | undefined,
  ) {
    if (!SAFE_SKILL_SEGMENT.test(entryName)) {
      return yield* new SkillManagerError({ operation: "cli-export", reason: "invalid-package" });
    }
    const canonicalDir = yield* validateExternalExportDirectory(targetDirectory);
    if (yield* isExportPathOwnedByAnotherSkill(skillId, canonicalDir, entryName)) {
      return { status: "conflict" as const, exportedDigest: null, directory: canonicalDir };
    }
    const sourceDir = versionPath(skillId, digest);
    if (!(yield* fs.exists(path.join(sourceDir, "SKILL.md")))) {
      return yield* new SkillManagerError({ operation: "cli-export", reason: "not-found" });
    }
    yield* fs.makeDirectory(canonicalDir, { recursive: true });
    const tempRoot = yield* fs.makeTempDirectoryScoped({
      directory: canonicalDir,
      prefix: ".t3-cli-export-",
    });
    const prepared = path.join(tempRoot, "package");
    const copied = yield* packages.inspect(sourceDir, prepared);
    if (!(yield* packages.matchesDigest(copied, digest))) {
      return yield* new SkillManagerError({ operation: "cli-export", reason: "invalid-package" });
    }
    const exportPath = path.join(canonicalDir, entryName);
    const existingStat = yield* fs.lstat(exportPath).pipe(Effect.option);
    let backupPath: string | null = null;
    let trashPath: string | null = null;
    if (existingStat._tag === "Some") {
      const existingLink =
        existingStat.value.type === "SymbolicLink" ? yield* readLink(exportPath) : null;
      const isOwnedLegacyLink = existingLink !== null && existingLink === activePath(skillId);
      const isUnmodifiedPreviousCopy =
        existingStat.value.type === "Directory" &&
        existingExport?.exportedDigest !== null &&
        existingExport?.exportedDigest !== undefined &&
        (yield* packages.inspect(exportPath).pipe(
          Effect.map((pkg) => pkg.digest === existingExport.exportedDigest),
          Effect.orElseSucceed(() => false),
        ));
      if (isOwnedLegacyLink || isUnmodifiedPreviousCopy) {
        trashPath = path.join(tempRoot, "previous");
        yield* fs.rename(exportPath, trashPath);
      } else {
        backupPath = yield* backupExternalPath("cli-exports", skillId, exportPath);
      }
    }
    yield* fs.rename(prepared, exportPath).pipe(
      Effect.tapError(() => {
        if (trashPath !== null) return fs.rename(trashPath, exportPath).pipe(Effect.ignore);
        if (backupPath !== null) return fs.rename(backupPath, exportPath).pipe(Effect.ignore);
        return Effect.void;
      }),
    );
    return { status: "exported" as const, exportedDigest: digest, directory: canonicalDir };
  }, Effect.scoped);
  const revokeInstallationCliExports = Effect.fnUntraced(function* (
    skillId: SkillId,
    installation: SkillInstallation,
    targetStatus: "skipped-tag-scoped" | "disabled",
    backupCategory = "cli-exports",
  ) {
    const nextExports: Array<SkillCliExport> = [];
    const touchedDirectories: Array<string> = [];
    let changed = false;
    for (const cliExport of installation.cliExports) {
      if (cliExport.status === "exported") {
        yield* backupModifiedExportCopy(backupCategory, skillId, cliExport);
        touchedDirectories.push(cliExport.directory);
        nextExports.push({
          ...cliExport,
          exportedDigest: null,
          status: targetStatus,
        });
        changed = true;
      } else {
        nextExports.push(cliExport);
      }
    }
    return { cliExports: nextExports, touchedDirectories, changed };
  });
  const evaluateInstallationLocalModifications = Effect.fnUntraced(function* (
    installation: SkillInstallation,
  ) {
    if (
      installation.installedDigest === null ||
      installation.status === "not-in-scope" ||
      installation.status === "metadata-only"
    ) {
      return installation;
    }

    let modifiedExportDigest: SkillDigest | null = null;
    for (const cliExport of installation.cliExports) {
      if (cliExport.status !== "exported" || cliExport.exportedDigest === null) continue;
      const exportPath = path.join(cliExport.directory, cliExport.entryName);
      const stat = yield* fs.lstat(exportPath).pipe(Effect.option);
      if (stat._tag !== "Some" || stat.value.type !== "Directory") continue;
      const inspected = yield* packages.inspect(exportPath).pipe(Effect.option);
      if (inspected._tag === "Some" && inspected.value.digest !== cliExport.exportedDigest) {
        modifiedExportDigest = inspected.value.digest;
        break;
      }
    }

    let actualDigest: SkillDigest | null = installation.installedDigest;
    let modified = false;
    if (modifiedExportDigest !== null) {
      actualDigest = modifiedExportDigest;
      modified = true;
    } else if (
      installation.actualDigest !== null &&
      installation.actualDigest !== installation.installedDigest &&
      !installation.localVersions.includes(installation.actualDigest) &&
      (yield* fs.exists(
        path.join(versionPath(installation.skillId, installation.actualDigest), "SKILL.md"),
      ))
    ) {
      actualDigest = installation.actualDigest;
      modified = true;
    }

    let status: SkillInstallation["status"] = installation.status;
    if (modified) {
      status = "local-modified";
    } else if (status === "local-modified") {
      actualDigest = installation.installedDigest;
      if ((installation.conflictDigests?.length ?? 0) > 0) {
        status = "version-conflict";
      } else {
        const def = yield* syncStore.getDefinition(installation.skillId);
        if (def !== null && def.deleted.value === null && !isAllowedOnThisEnvironment(def)) {
          status = "not-in-scope";
        } else if (
          def !== null &&
          def.deleted.value === null &&
          def.desiredRelease.value.digest !== installation.installedDigest &&
          !(yield* fs.exists(
            path.join(
              versionPath(installation.skillId, def.desiredRelease.value.digest),
              "SKILL.md",
            ),
          ))
        ) {
          status = "waiting-transfer";
        } else {
          status = "installed";
        }
      }
    }

    if (actualDigest === installation.actualDigest && status === installation.status) {
      return installation;
    }
    return {
      ...installation,
      actualDigest,
      status,
    } satisfies SkillInstallation;
  });
  const detectInstallationLocalModifications = Effect.fnUntraced(function* (
    installation: SkillInstallation,
  ) {
    const updated = yield* evaluateInstallationLocalModifications(installation);
    if (updated === installation) return installation;
    yield* syncStore.saveInstallation(updated);
    return updated;
  });
  const findLocalModifiedSourceDir = Effect.fnUntraced(function* (installation: SkillInstallation) {
    for (const cliExport of installation.cliExports) {
      if (cliExport.status !== "exported" || cliExport.exportedDigest === null) continue;
      const exportPath = path.join(cliExport.directory, cliExport.entryName);
      const stat = yield* fs.lstat(exportPath).pipe(Effect.option);
      if (stat._tag !== "Some" || stat.value.type !== "Directory") continue;
      const inspected = yield* packages.inspect(exportPath).pipe(Effect.option);
      if (inspected._tag === "Some" && inspected.value.digest !== cliExport.exportedDigest) {
        return { directory: exportPath, digest: inspected.value.digest, sourceExport: cliExport };
      }
    }
    if (installation.actualDigest !== null) {
      const draftDir = versionPath(installation.skillId, installation.actualDigest);
      if (yield* fs.exists(path.join(draftDir, "SKILL.md"))) {
        return { directory: draftDir, digest: installation.actualDigest, sourceExport: undefined };
      }
    }
    return null;
  });
  const refreshActiveCliExports = Effect.fnUntraced(function* (
    skillId: SkillId,
    definition: SkillDefinition,
    installation: SkillInstallation,
    digest: SkillDigest,
  ) {
    if (definition.scope.value.tags.mode !== "all") {
      const revoked = yield* revokeInstallationCliExports(
        skillId,
        installation,
        "skipped-tag-scoped",
      );
      return { cliExports: revoked.cliExports, touchedDirectories: revoked.touchedDirectories };
    }
    const nextExports: Array<SkillCliExport> = [];
    const touchedDirectories: Array<string> = [];
    for (const cliExport of installation.cliExports) {
      if (cliExport.status !== "exported") {
        nextExports.push(cliExport);
        continue;
      }
      const exportPath = path.join(cliExport.directory, cliExport.entryName);
      const stat = yield* fs.lstat(exportPath).pipe(Effect.option);
      // Do not overwrite legacy symlinks managed by bindings; only refresh real copy exports.
      if (stat._tag === "Some" && stat.value.type === "SymbolicLink") {
        nextExports.push({ ...cliExport, exportedDigest: digest });
        continue;
      }
      const written = yield* writeAtomicCliExportCopy(
        skillId,
        digest,
        cliExport.directory,
        cliExport.entryName,
        cliExport,
      );
      touchedDirectories.push(written.directory);
      nextExports.push({
        ...cliExport,
        directory: written.directory,
        exportedDigest: written.exportedDigest,
        status: written.status,
      });
    }
    return { cliExports: nextExports, touchedDirectories };
  });
  // Sync-table mirror helpers share the enclosing mutation/activation span and serialize via syncLock.
  const resolveSyncChangeKind = Effect.fnUntraced(function* (
    skill: ManagedSkill,
    explicit?: SkillDesiredReleaseChangeKind,
  ): Effect.fn.Return<SkillDesiredReleaseChangeKind> {
    if (explicit !== undefined) return explicit;
    const jobId = yield* Ref.get(runningJob);
    const activeJob = (yield* Ref.get(state)).jobs?.find((entry) => entry.id === jobId);
    if (
      activeJob?.origin === "schedule" ||
      (activeJob?.input.type === "check" && skill.policy === "automatic")
    ) {
      return "upstream-auto";
    }
    return "manual";
  });
  const syncManagedSkillState = Effect.fnUntraced(function* (
    skill: ManagedSkill,
    digest: SkillDigest,
    options?: {
      readonly changeKind?: SkillDesiredReleaseChangeKind | undefined;
      readonly versionLabel?: string | undefined;
    },
  ) {
    yield* syncLock.withPermits(1)(
      Effect.gen(function* () {
        const skillId = SkillSyncStore.legacySkillIdToSkillId(skill.id);
        const existingDef = yield* syncStore.getDefinition(skillId);
        const existingInst = yield* syncStore.getInstallation(skillId);
        const currentCatalog = yield* Ref.get(state);
        const source = currentCatalog.sources.find((entry) => entry.id === skill.sourceId);
        const preservedMarketplaceKind =
          source?.kind === "git" &&
          existingDef !== null &&
          existingDef.meta.value.source.sourceId === skill.sourceId &&
          existingDef.meta.value.source.kind === "marketplace";
        const sourceKind: SkillSourceKind = preservedMarketplaceKind
          ? "marketplace"
          : (source?.kind ??
            (skill.sourceId === "meituan"
              ? "mtskills"
              : skill.sourceId === "local"
                ? "local"
                : "skills"));
        const isLocalOnly =
          skill.sourceId === "meituan" ||
          skill.sourceId === "local" ||
          defaultMarketplacePropagationForKind(sourceKind) === "local-only" ||
          skill.snapshotOnly === true;
        const clock = yield* syncStore.advanceClock(environmentId);
        const nowIso = IsoDateTime.make(yield* now);
        const changeKind = yield* resolveSyncChangeKind(skill, options?.changeKind);
        const versionLabel =
          options?.versionLabel ?? skill.versions.find((entry) => entry.digest === digest)?.label;
        const metaValue = {
          name: skill.name,
          description: skill.description,
          source: {
            kind: sourceKind,
            sourceId: skill.sourceId,
            locator: skill.locator,
            requestedSkill: skill.requestedSkill,
            ...(source?.registry ? { registry: source.registry } : {}),
          },
          policy: skill.policy,
        };

        let nextDef: SkillDefinition;
        if (existingDef === null) {
          nextDef = {
            id: skillId,
            createdAt: nowIso,
            createdByEnvironmentId: environmentId,
            meta: { value: metaValue, clock },
            desiredRelease: {
              value: {
                digest,
                ...(versionLabel !== undefined ? { versionLabel } : {}),
                changeKind,
                updatedByEnvironmentId: environmentId,
              },
              clock,
            },
            propagation: {
              value: isLocalOnly
                ? { mode: "local-only", originEnvironmentId: environmentId }
                : { mode: "trusted-all" },
              clock,
            },
            scope: {
              value: {
                environments: { mode: "selected", ids: [environmentId] },
                tags: { mode: "all" },
              },
              clock,
            },
            deleted: { value: null, clock },
          };
        } else {
          const prevDigest = existingDef.desiredRelease.value.digest;
          const releaseChanged = prevDigest !== digest || existingDef.deleted.value !== null;
          nextDef = {
            ...existingDef,
            meta: { value: metaValue, clock },
            desiredRelease: releaseChanged
              ? {
                  value: {
                    digest,
                    ...(prevDigest !== digest ? { baseDigest: prevDigest } : {}),
                    ...(versionLabel !== undefined ? { versionLabel } : {}),
                    changeKind,
                    updatedByEnvironmentId: environmentId,
                  },
                  clock,
                }
              : existingDef.desiredRelease,
            deleted:
              existingDef.deleted.value !== null ? { value: null, clock } : existingDef.deleted,
          };
        }

        yield* syncStore.upsertDefinitions([nextDef]);

        const localVersions = Array.from(
          new Set([
            ...(existingInst?.localVersions ?? []),
            ...skill.versions.map((entry) => entry.digest),
            digest,
          ]),
        );
        const mirroredCliExports = mirrorLegacyBindingsToCliExports(
          skill,
          digest,
          existingInst?.cliExports ?? [],
          canHaveGlobalCliBindings(nextDef),
        );
        const baseInstallation: SkillInstallation = {
          skillId,
          environmentId,
          installedDigest: digest,
          actualDigest: digest,
          availableUpstreamDigest: skill.availableDigest === digest ? null : skill.availableDigest,
          status: "installed",
          failureReason: skill.failureReason ?? null,
          failureDetail: skill.failure,
          localVersions,
          cliExports: mirroredCliExports,
          lastSyncedAt: nowIso,
        };

        const refreshedExports =
          existingInst !== null && existingInst.installedDigest !== digest
            ? yield* refreshActiveCliExports(skillId, nextDef, baseInstallation, digest)
            : { cliExports: baseInstallation.cliExports, touchedDirectories: [] };

        yield* syncStore.saveInstallation({
          ...baseInstallation,
          cliExports: refreshedExports.cliExports,
        });
        yield* bumpSyncedRevision;
        yield* publishSyncDelta({ changed: { definitions: [nextDef] } });
      }),
    );
  });
  const syncManagedSkillMetaOnly = Effect.fnUntraced(function* (skill: ManagedSkill) {
    yield* syncLock.withPermits(1)(
      Effect.gen(function* () {
        const skillId = SkillSyncStore.legacySkillIdToSkillId(skill.id);
        const existingDef = yield* syncStore.getDefinition(skillId);
        if (existingDef === null || existingDef.deleted.value !== null) return;
        const currentCatalog = yield* Ref.get(state);
        const source = currentCatalog.sources.find((entry) => entry.id === skill.sourceId);
        const preservedMarketplaceKind =
          source?.kind === "git" &&
          existingDef.meta.value.source.sourceId === skill.sourceId &&
          existingDef.meta.value.source.kind === "marketplace";
        const sourceKind: SkillSourceKind = preservedMarketplaceKind
          ? "marketplace"
          : (source?.kind ??
            (skill.sourceId === "meituan"
              ? "mtskills"
              : skill.sourceId === "local"
                ? "local"
                : "skills"));
        const clock = yield* syncStore.advanceClock(environmentId);
        const nextDef: SkillDefinition = {
          ...existingDef,
          meta: {
            value: {
              name: skill.name,
              description: skill.description,
              source: {
                kind: sourceKind,
                sourceId: skill.sourceId,
                locator: skill.locator,
                requestedSkill: skill.requestedSkill,
                ...(source?.registry ? { registry: source.registry } : {}),
              },
              policy: skill.policy,
            },
            clock,
          },
        };
        yield* syncStore.upsertDefinitions([nextDef]);
        yield* bumpSyncedRevision;
        yield* publishSyncDelta({ changed: { definitions: [nextDef] } });
      }),
    );
  });
  const recordSyncTombstone = Effect.fnUntraced(function* (legacySkillId: string) {
    yield* syncLock.withPermits(1)(
      Effect.gen(function* () {
        const skillId = SkillSyncStore.legacySkillIdToSkillId(legacySkillId);
        const existingDef = yield* syncStore.getDefinition(skillId);
        const existingInst = yield* syncStore.getInstallation(skillId);
        let syncedChanged = false;
        if (existingInst !== null) {
          yield* revokeInstallationCliExports(skillId, existingInst, "disabled", "deleted");
          yield* syncStore.deleteInstallation(skillId);
          syncedChanged = true;
        }
        if (existingDef !== null && existingDef.deleted.value === null) {
          const clock = yield* syncStore.advanceClock(environmentId);
          const tombstone: SkillDefinition = {
            ...existingDef,
            deleted: { value: IsoDateTime.make(yield* now), clock },
          };
          yield* syncStore.upsertDefinitions([tombstone]);
          yield* publishSyncDelta({ changed: { definitions: [tombstone] } });
          syncedChanged = true;
        }
        if (syncedChanged) {
          yield* bumpSyncedRevision;
        }
      }),
    );
  });
  const linkPath = (skill: ManagedSkill, target: SkillTarget & { readonly entryName?: string }) =>
    path.join(target.directory, target.entryName ?? skill.name);
  const readLink = Effect.fn("SkillManager.readLink", { attributes: routineSpan })(function* (
    file: string,
  ) {
    return yield* fs.readLink(file).pipe(
      Effect.map((target) => path.resolve(path.dirname(file), target)),
      Effect.catchTags({
        PlatformError: (error) => {
          const cause = error.reason.cause;
          const notLink =
            typeof cause === "object" &&
            cause !== null &&
            "code" in cause &&
            cause.code === "EINVAL";
          return error.reason._tag === "NotFound" || notLink
            ? Effect.succeed(null)
            : Effect.fail(error);
        },
      }),
    );
  });
  const filePresent = Effect.fn("SkillManager.filePresent", { attributes: routineSpan })(function* (
    file: string,
  ) {
    return (yield* readLink(file)) !== null || (yield* fs.exists(file));
  });
  const externalPluginDirectory = /(?:^|[/\\])(?:plugins|\.system|\.plugin-cache)(?:[/\\]|$)/;
  // Read and edit through managed storage only: the original import locator may be gone and is
  // not authoritative for a T3-managed copy.
  const resolveManagedActiveDirectory = Effect.fn("SkillManager.resolveManagedActiveDirectory")(
    function* (skill: ManagedSkill, operation: string) {
      const realRoot = yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => root));
      const managedRelative = (candidate: string) => {
        if (inside(realRoot, candidate)) return path.relative(realRoot, candidate);
        if (inside(root, candidate)) return path.relative(root, candidate);
        return undefined;
      };
      // Strictly inside managed storage: the root itself is not a skill directory.
      const isManaged = (candidate: string) => {
        const relative = managedRelative(candidate);
        return (
          relative !== undefined && relative.length > 0 && !externalPluginDirectory.test(relative)
        );
      };
      const outside = (candidate: string) =>
        new SkillManagerError({
          operation,
          reason: "invalid-package",
          diagnostics: `The active skill location resolves outside managed storage: ${candidate}`,
        });
      const link = activePath(skill.id);
      const info = yield* fs.lstat(link).pipe(Effect.option);
      if (info._tag === "Some" && info.value.type === "SymbolicLink") {
        const target = yield* readLink(link);
        if (target === null || !isManaged(target)) return yield* outside(target ?? link);
        const real = yield* fs.realPath(link).pipe(Effect.option);
        if (real._tag === "Some") {
          if (!isManaged(real.value)) return yield* outside(real.value);
          return real.value;
        }
        // A broken link that still points inside managed storage falls back to the stored copy.
      } else if (info._tag === "Some") {
        const real = yield* fs.realPath(link).pipe(Effect.option);
        if (real._tag === "Some") {
          if (!isManaged(real.value)) return yield* outside(real.value);
          return real.value;
        }
      }
      const fallbacks: Array<string> = [];
      if (skill.workKey) fallbacks.push(path.join(root, "working", skill.id, skill.workKey));
      if (skill.activeDigest) fallbacks.push(yield* packagePath(skill.id, skill.activeDigest));
      for (const fallback of fallbacks) {
        const real = yield* fs.realPath(fallback).pipe(Effect.option);
        if (real._tag === "Some" && isManaged(real.value)) return real.value;
      }
      return yield* new SkillManagerError({ operation, reason: "not-found" });
    },
  );
  const detach = Effect.fn("SkillManager.detach")(function* (
    skill: ManagedSkill,
    target: SkillTarget,
  ) {
    const file = linkPath(skill, target);
    const existingLink = yield* readLink(file);
    if (existingLink === activePath(skill.id)) yield* fs.remove(file);
    else if (
      (yield* filePresent(file)) &&
      !(yield* Ref.get(state)).skills.some(
        (other) => other.id !== skill.id && existingLink === activePath(other.id),
      )
    )
      return yield* new SkillManagerError({ operation: "detach", reason: "conflict" });
  });
  const backupDivergedLegacyActive = Effect.fnUntraced(function* (
    legacySkill: ManagedSkill,
    skillId: SkillId,
    backupCategory: string,
  ) {
    if (!legacySkill.activeDigest) return;
    const inspectedActive = yield* packages.inspect(activePath(legacySkill.id)).pipe(Effect.option);
    if (
      inspectedActive._tag === "Some" &&
      inspectedActive.value.digest !== legacySkill.activeDigest
    ) {
      const backup = path.join(
        root,
        "backups",
        backupCategory,
        skillId,
        yield* random.uuidV4().pipe(Effect.orDie),
      );
      yield* fs.makeDirectory(path.dirname(backup), { recursive: true });
      yield* packages.inspect(inspectedActive.value.directory, backup);
    }
  });
  const revokeLegacyBindingsForSkill = Effect.fnUntraced(function* (
    skillId: SkillId,
    backupCategory: string,
  ) {
    const currentCatalog = yield* Ref.get(state);
    const matching = currentCatalog.skills.filter(
      (entry) => SkillSyncStore.legacySkillIdToSkillId(entry.id) === skillId,
    );
    const touchedDirs = new Set<string>();
    const clearedIds = new Set<string>();
    for (const legacySkill of matching) {
      if (legacySkill.bindings.length === 0 && legacySkill.bindingScope !== "all") continue;
      if (legacySkill.bindings.length > 0) {
        yield* backupDivergedLegacyActive(legacySkill, skillId, backupCategory);
      }
      for (const binding of legacySkill.bindings) {
        const file = linkPath(legacySkill, binding);
        if ((yield* readLink(file)) === activePath(legacySkill.id)) {
          yield* fs.remove(file).pipe(Effect.ignore);
          touchedDirs.add(binding.directory);
        }
      }
      clearedIds.add(legacySkill.id);
    }
    if (clearedIds.size > 0) {
      const latestCatalog = yield* Ref.get(state);
      yield* save({
        ...latestCatalog,
        skills: latestCatalog.skills.map((entry) => {
          if (!clearedIds.has(entry.id)) return entry;
          const { bindingScope: _droppedScope, ...withoutScope } = entry;
          return {
            ...withoutScope,
            bindings: [],
            excludedDirectories: [],
            ...(entry.failureReason === "conflict"
              ? {
                  status: entry.activeDigest ? ("ready" as const) : entry.status,
                  failure: null,
                  failureReason: null,
                }
              : {}),
          };
        }),
      });
    }
    return touchedDirs;
  });
  const purgeLegacySkillsForSkill = Effect.fnUntraced(function* (
    skillId: SkillId,
    backupCategory: "revoked" | "deleted",
  ) {
    const currentCatalog = yield* Ref.get(state);
    const matching = currentCatalog.skills.filter(
      (entry) => SkillSyncStore.legacySkillIdToSkillId(entry.id) === skillId,
    );
    const touchedDirs = new Set<string>();
    const removedLegacyIds = new Set<string>();
    const extraLegacyDirIds: Array<string> = [];
    for (const legacySkill of matching) {
      removedLegacyIds.add(legacySkill.id);
      if (legacySkill.id !== skillId) {
        extraLegacyDirIds.push(legacySkill.id);
      }
      yield* backupDivergedLegacyActive(legacySkill, skillId, backupCategory);
      for (const binding of legacySkill.bindings) {
        const file = linkPath(legacySkill, binding);
        if ((yield* readLink(file)) === activePath(legacySkill.id)) {
          yield* fs.remove(file).pipe(Effect.ignore);
          touchedDirs.add(binding.directory);
        }
      }
      if (yield* filePresent(activePath(legacySkill.id))) {
        yield* fs.remove(activePath(legacySkill.id)).pipe(Effect.ignore);
      }
      yield* fs
        .remove(path.join(root, "baselines", legacySkill.id), {
          recursive: true,
          force: true,
        })
        .pipe(Effect.ignore);
      yield* fs
        .remove(path.join(root, "working", legacySkill.id), {
          recursive: true,
          force: true,
        })
        .pipe(Effect.ignore);
    }
    yield* fs
      .remove(path.join(root, "baselines", skillId), {
        recursive: true,
        force: true,
      })
      .pipe(Effect.ignore);
    yield* fs
      .remove(path.join(root, "working", skillId), {
        recursive: true,
        force: true,
      })
      .pipe(Effect.ignore);
    return { touchedDirs, removedLegacyIds, extraLegacyDirIds };
  });
  const syncLegacyBindingsToInstallation = Effect.fnUntraced(function* (
    skill: ManagedSkill,
    removedDirectories?: ReadonlySet<string>,
  ) {
    const skillId = SkillSyncStore.legacySkillIdToSkillId(skill.id);
    yield* syncLock.withPermits(1)(
      Effect.gen(function* () {
        const inst = yield* syncStore.getInstallation(skillId);
        if (inst === null) return;
        const def = yield* syncStore.getDefinition(skillId);
        const allowExports = canHaveGlobalCliBindings(def);
        const nextCliExports = mirrorLegacyBindingsToCliExports(
          skill,
          skill.activeDigest ?? inst.installedDigest,
          inst.cliExports,
          allowExports,
          removedDirectories,
        );
        if (!NodeUtil.isDeepStrictEqual(inst.cliExports, nextCliExports)) {
          yield* syncStore.saveInstallation({ ...inst, cliExports: nextCliExports });
          yield* bumpSyncedRevision;
        }
      }),
    );
  });
  const syncBindings = Effect.fn("SkillManager.syncBindings")(function* (
    skill: ManagedSkill,
    directories?: ReadonlySet<string>,
  ) {
    if (!(yield* canLegacySkillHaveGlobalCliBindings(skill.id))) {
      const skillId = SkillSyncStore.legacySkillIdToSkillId(skill.id);
      if (skill.bindings.length > 0) {
        yield* backupDivergedLegacyActive(skill, skillId, "cli-exports");
        for (const target of skill.bindings) {
          const file = linkPath(skill, target);
          if ((yield* readLink(file)) === activePath(skill.id)) {
            yield* fs.remove(file).pipe(Effect.ignore);
          }
        }
      }
      const { bindingScope: _droppedScope, ...withoutScope } = skill;
      return { ...withoutScope, bindings: [], excludedDirectories: [] };
    }
    if (skill.bindings.length > 0 && skill.activeDigest) {
      const link = activePath(skill.id);
      if (!(yield* filePresent(link))) {
        const expected = skill.workKey
          ? path.join(root, "working", skill.id, skill.workKey)
          : yield* packagePath(skill.id, skill.activeDigest);
        if (yield* fs.exists(path.join(expected, "SKILL.md"))) {
          yield* fs.makeDirectory(path.dirname(link), { recursive: true });
          const temporary = `${link}.next`;
          if (yield* filePresent(temporary)) yield* fs.remove(temporary);
          yield* fs.symlink(expected, temporary);
          yield* fs.rename(temporary, link);
        }
      }
    }
    const bindings: Array<ManagedSkill["bindings"][number]> = [];
    for (const target of skill.bindings) {
      if (directories && !directories.has(target.directory)) {
        bindings.push(target);
        continue;
      }
      const file = linkPath(skill, target);
      const result = yield* Effect.gen(function* () {
        yield* fs.makeDirectory(target.directory, { recursive: true });
        const existingLink = yield* readLink(file);
        if (existingLink === activePath(skill.id)) return "linked" as const;
        if (
          (yield* Ref.get(state)).skills.some(
            (other) => other.id !== skill.id && existingLink === activePath(other.id),
          )
        )
          return "conflict" as const;
        if (yield* filePresent(file)) {
          let backup: string | undefined;
          for (const entry of skill.backups ?? [])
            if (entry.original === file && !(yield* filePresent(entry.backup))) {
              backup = entry.backup;
              break;
            }
          if (!backup) {
            backup = path.join(
              root,
              "backups",
              skill.id,
              yield* random.uuidV4().pipe(Effect.orDie),
            );
            skill = { ...skill, backups: [...(skill.backups ?? []), { original: file, backup }] };
            // Journal the destination before moving files so restart recovery retains the original.
            yield* replace(skill);
          }
          yield* fs.makeDirectory(path.dirname(backup), { recursive: true });
          yield* fs.rename(file, backup);
          yield* fs.symlink(activePath(skill.id), file).pipe(
            Effect.tapError(() =>
              Effect.gen(function* () {
                if (!(yield* filePresent(file))) yield* fs.rename(backup, file);
              }),
            ),
          );
        } else yield* fs.symlink(activePath(skill.id), file);
        return "linked" as const;
      }).pipe(Effect.result);
      bindings.push({ ...target, status: result._tag === "Success" ? result.success : "missing" });
    }
    return { ...skill, bindings };
  });
  const switchActive = Effect.fn("SkillManager.switchActive")(function* (skill: ManagedSkill) {
    if (!skill.activeDigest) return skill;
    const link = activePath(skill.id);
    const expected = skill.workKey
      ? path.join(root, "working", skill.id, skill.workKey)
      : versionPath(skill.id, skill.activeDigest);
    if (!(yield* fs.exists(path.join(expected, "SKILL.md"))))
      return yield* new SkillManagerError({ operation: "activate", reason: "not-found" });
    yield* fs.makeDirectory(path.dirname(link), { recursive: true });
    const existing = yield* readLink(link);
    if (existing !== expected) {
      if (existing === null && (yield* fs.exists(link)))
        return yield* new SkillManagerError({ operation: "activate", reason: "conflict" });
      const temporary = `${link}.next`;
      if (yield* filePresent(temporary)) yield* fs.remove(temporary);
      yield* fs.symlink(expected, temporary);
      yield* fs.rename(temporary, link);
    }
    return yield* syncBindings(skill);
  });
  const validateEditInput = Effect.fn("SkillManager.validateEditInput")(function* (
    input: SkillEditAction,
  ) {
    const targetFile = input.file ?? "SKILL.md";
    const problem = SkillPackages.validateRelativeSkillPath(targetFile, { forbidReserved: true });
    if (problem)
      return yield* new SkillManagerError({
        operation: "edit",
        reason: "invalid-package",
        diagnostics: problem,
      });
    const invalid = (diagnostics: string) =>
      new SkillManagerError({ operation: "edit", reason: "invalid-package", diagnostics });
    const isDelete = input.delete === true;
    const hasContent = input.content !== undefined;
    const hasReplace = input.oldText !== undefined || input.newText !== undefined;
    if ([isDelete, hasContent, hasReplace].filter(Boolean).length !== 1)
      return yield* invalid("Use exactly one of `delete`, `content`, or `oldText` with `newText`.");
    if (isDelete) {
      if (input.file === undefined)
        return yield* invalid("Deleting a file requires an explicit `file` path.");
      if (targetFile.toLowerCase() === "skill.md")
        return yield* invalid("SKILL.md cannot be deleted.");
      if (input.replaceAll !== undefined)
        return yield* invalid("`replaceAll` only applies to text replacement.");
    }
    if (hasContent && input.replaceAll !== undefined)
      return yield* invalid("`replaceAll` only applies to text replacement.");
    if (
      hasReplace &&
      (input.oldText === undefined || input.oldText.length === 0 || input.newText === undefined)
    )
      return yield* invalid("Provide both a non-empty `oldText` and a `newText`.");
    for (const text of [input.content, input.oldText, input.newText])
      if (text?.includes("\0")) return yield* invalid("Skill text files cannot contain NUL bytes.");
    for (const text of [input.content, input.oldText, input.newText])
      if (
        text !== undefined &&
        new TextEncoder().encode(text).length > SkillPackages.MAX_SKILL_TEXT_FILE_BYTES
      )
        return yield* invalid(
          `Skill text files are limited to ${SkillPackages.MAX_SKILL_TEXT_FILE_BYTES} bytes.`,
        );
  });
  const applyEdit = Effect.fn("SkillManager.applyEdit")(
    function* (input: SkillEditAction) {
      yield* validateEditInput(input);
      const targetFile = input.file ?? "SKILL.md";
      const skill = yield* get(input.id);
      if (!skill.activeDigest)
        return yield* new SkillManagerError({ operation: "edit", reason: "not-found" });
      if (skill.status === "removing" || skill.status === "fetching")
        return yield* new SkillManagerError({
          operation: "edit",
          reason: "conflict",
          diagnostics: "The skill is being removed or fetched. Try again when it is ready.",
        });
      const activeReal = yield* resolveManagedActiveDirectory(skill, "edit");
      const currentPkg = yield* packages.inspect(activeReal);
      if (currentPkg.digest !== input.digest)
        return yield* new SkillManagerError({
          operation: "edit",
          reason: "candidate-changed",
          diagnostics: `Expected digest ${input.digest}, but current active digest is ${currentPkg.digest}.`,
        });
      const staging = path.join(root, "staging", yield* random.uuidV4().pipe(Effect.orDie));
      const stagedDir = path.join(staging, "package");
      return yield* Effect.gen(function* () {
        // Copy first so symlinks and runtime caches never leak into the edited package.
        yield* packages.inspect(activeReal, stagedDir);
        const stagedRoot = yield* fs.realPath(stagedDir);
        const targetPath = path.join(stagedRoot, ...targetFile.split("/"));
        const invalid = (diagnostics: string) =>
          new SkillManagerError({ operation: "edit", reason: "invalid-package", diagnostics });
        if (input.delete === true) {
          const info = yield* fs.lstat(targetPath).pipe(Effect.option);
          if (info._tag === "None")
            return yield* new SkillManagerError({ operation: "edit", reason: "not-found" });
          if (info.value.type !== "File")
            return yield* invalid(`${targetFile} is not a regular file.`);
          const real = yield* fs.realPath(targetPath);
          if (!inside(stagedRoot, real))
            return yield* invalid(`${targetFile} escapes the package.`);
          yield* fs.remove(targetPath);
          let parent = path.dirname(targetPath);
          while (parent !== stagedRoot && inside(stagedRoot, parent)) {
            if ((yield* fs.readDirectory(parent)).length > 0) break;
            yield* fs.remove(parent, { recursive: true, force: true });
            parent = path.dirname(parent);
          }
        } else if (input.content !== undefined) {
          const segments = targetFile.split("/");
          let ancestor = stagedRoot;
          for (const segment of segments.slice(0, -1)) {
            ancestor = path.join(ancestor, segment);
            const info = yield* fs.lstat(ancestor).pipe(Effect.option);
            if (info._tag === "Some" && info.value.type !== "Directory")
              return yield* invalid(
                `Cannot create ${targetFile} because ${path.relative(stagedRoot, ancestor)} is not a directory.`,
              );
          }
          const existing = yield* fs.lstat(targetPath).pipe(Effect.option);
          if (existing._tag === "Some" && existing.value.type !== "File")
            return yield* invalid(`${targetFile} is not a regular file.`);
          const parent = path.dirname(targetPath);
          yield* fs.makeDirectory(parent, { recursive: true });
          const realParent = yield* fs.realPath(parent);
          if (!inside(stagedRoot, realParent))
            return yield* invalid(`${targetFile} escapes the package.`);
          yield* fs.writeFileString(targetPath, input.content);
          if (existing._tag === "Some") yield* fs.chmod(targetPath, existing.value.mode & 0o777);
        } else {
          const info = yield* fs.lstat(targetPath).pipe(Effect.option);
          if (info._tag === "None")
            return yield* new SkillManagerError({ operation: "edit", reason: "not-found" });
          if (info.value.type !== "File")
            return yield* invalid(`${targetFile} is not a regular file.`);
          const real = yield* fs.realPath(targetPath);
          if (!inside(stagedRoot, real))
            return yield* invalid(`${targetFile} escapes the package.`);
          const contents = yield* fs.readFile(targetPath);
          if (contents.includes(0) || contents.length > SkillPackages.MAX_SKILL_TEXT_FILE_BYTES)
            return yield* invalid(
              `Skill text files are limited to ${SkillPackages.MAX_SKILL_TEXT_FILE_BYTES} bytes and cannot contain NUL bytes.`,
            );
          const decodedText = yield* Effect.try({
            try: () => new TextDecoder("utf-8", { fatal: true }).decode(contents),
            catch: () =>
              new SkillManagerError({
                operation: "edit",
                reason: "invalid-package",
                diagnostics: "Skill text files must be valid UTF-8.",
              }),
          });
          // `String.replace` would expand `$&`/`$1` in the replacement; split/join is literal.
          const parts = decodedText.split(input.oldText!);
          const matches = parts.length - 1;
          if (matches === 0)
            return yield* new SkillManagerError({
              operation: "edit",
              reason: "conflict",
              diagnostics: `\`oldText\` was not found in ${targetFile}.`,
            });
          if (matches > 1 && input.replaceAll !== true)
            return yield* new SkillManagerError({
              operation: "edit",
              reason: "conflict",
              diagnostics: `\`oldText\` occurs ${matches} times in ${targetFile}; pass \`replaceAll: true\` to replace every occurrence.`,
            });
          const nextText = parts.join(input.newText!);
          if (new TextEncoder().encode(nextText).length > SkillPackages.MAX_SKILL_TEXT_FILE_BYTES)
            return yield* invalid(
              `Skill text files are limited to ${SkillPackages.MAX_SKILL_TEXT_FILE_BYTES} bytes.`,
            );
          yield* fs.writeFileString(targetPath, nextText);
          yield* fs.chmod(targetPath, info.value.mode & 0o777);
        }
        const nextPkg = yield* packages.inspect(stagedDir);
        if (nextPkg.name !== skill.name)
          return yield* invalid(
            `Editing ${targetFile} changed the skill name from ${skill.name} to ${nextPkg.name}; keep the SKILL.md name unchanged.`,
          );
        let updatedSkill = skill;
        const skillId = SkillSyncStore.legacySkillIdToSkillId(skill.id);
        if (currentPkg.digest !== skill.activeDigest) {
          const preservedBaseline = baselinePath(skill.id, currentPkg.digest);
          if (!(yield* fs.exists(preservedBaseline)))
            yield* packages.inspect(currentPkg.directory, preservedBaseline);
          yield* storeImmutableVersion(skillId, currentPkg.directory, {
            expectedDigest: currentPkg.digest,
          });
          updatedSkill = {
            ...skill,
            versions: skill.versions.some((version) => version.digest === currentPkg.digest)
              ? skill.versions
              : [...skill.versions, { digest: currentPkg.digest, createdAt: yield* now }],
          };
        }
        const nextWorkKey = yield* random.uuidV4().pipe(Effect.orDie);
        const nextBaseline = baselinePath(skill.id, nextPkg.digest);
        if (!(yield* fs.exists(nextBaseline))) yield* packages.inspect(stagedRoot, nextBaseline);
        yield* storeImmutableVersion(skillId, stagedRoot, {
          expectedDigest: nextPkg.digest,
          label: nextPkg.version,
        });
        yield* packages.inspect(stagedRoot, path.join(root, "working", skill.id, nextWorkKey));
        const versions = updatedSkill.versions.some((version) => version.digest === nextPkg.digest)
          ? updatedSkill.versions
          : [
              ...updatedSkill.versions,
              {
                digest: nextPkg.digest,
                createdAt: yield* now,
                ...(nextPkg.version ? { label: nextPkg.version } : {}),
              },
            ];
        const availableDigest =
          updatedSkill.availableDigest === nextPkg.digest ? null : updatedSkill.availableDigest;
        const linked = yield* jobLock.withPermits(1)(
          Effect.gen(function* () {
            // Keep the healthy baseline until the switch succeeds so a failed edit rolls back
            // cleanly instead of leaving the skill stuck in pending/applying.
            const { pendingActivation: _pending, ...committedSkill } = updatedSkill;
            const desired: ManagedSkill = {
              ...committedSkill,
              pendingActivation: { digest: nextPkg.digest, workKey: nextWorkKey },
              status: "pending",
              phase: "applying",
            };
            yield* replace(desired);
            const linked = yield* switchActive({
              ...committedSkill,
              activeDigest: nextPkg.digest,
              workKey: nextWorkKey,
            }).pipe(Effect.tapError(() => replace(skill)));
            const failed = linked.bindings.some((binding) => binding.status !== "linked");
            const finalSkill: ManagedSkill = {
              ...linked,
              description: nextPkg.description,
              activeDigest: nextPkg.digest,
              workKey: nextWorkKey,
              availableDigest,
              policy: "pinned",
              policyOrigin: "explicit",
              cancelledDigest: null,
              versions,
              status: failed ? "failed" : "ready",
              phase: "prepared",
              failure: failed
                ? "Some targets could not be linked. Resolve conflicts and retry the bindings."
                : null,
              failureReason: failed ? "conflict" : null,
              failureDiagnostics: null,
            };
            yield* replace(finalSkill);
            yield* syncManagedSkillState(finalSkill, nextPkg.digest, {
              changeKind: "manual",
              versionLabel: nextPkg.version,
            });
            const finishedAt = yield* now;
            yield* saveJobs((jobs) =>
              jobs.map((job) =>
                job.skillId === skill.id && job.status === "waiting"
                  ? { ...job, status: "cancelled", finishedAt }
                  : job,
              ),
            );
            return linked;
          }),
        );
        yield* host.refresh(linked.bindings);
        return { digest: nextPkg.digest };
      }).pipe(
        Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
      );
    },
    copyLock.withPermits(1),
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "edit", reason: "io", cause }),
    ),
  );
  const refreshDiscovery = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    const managed = new Set(
      current.skills.flatMap((skill) =>
        skill.bindings.map((target) => path.join(linkPath(skill, target), "SKILL.md")),
      ),
    );
    const installations = yield* syncStore.listInstallations.pipe(
      Effect.orElseSucceed(() => [] as ReadonlyArray<SkillInstallation>),
    );
    for (const inst of installations) {
      for (const cliExport of inst.cliExports) {
        if (cliExport.status !== "exported") continue;
        const canonicalDir = yield* canonicalDirectory(cliExport.directory);
        managed.add(path.join(cliExport.directory, cliExport.entryName, "SKILL.md"));
        managed.add(path.join(canonicalDir, cliExport.entryName, "SKILL.md"));
      }
    }
    const result = yield* discovery.scan(
      yield* allTargets,
      yield* host.discovered,
      root,
      managed,
      current.targetSettings?.map((setting) => setting.directory) ?? [],
    );
    yield* Ref.set(
      discoveries,
      result.discovered.map((entry) => withCopiedOrigin(entry, current)),
    );
    yield* Ref.set(populatedTargets, result.populatedDirectories);
    yield* Ref.set(scannedAt, yield* now);
    yield* SubscriptionRef.update(revision, (n) => n + 1);
  });
  const reconcileAllSkills = Effect.fn("SkillManager.reconcileAllSkills")(function* () {
    const current = yield* Ref.get(state);
    const registered = yield* allTargets;
    const activeByDir = new Map<string, SkillTarget>();
    for (const target of registered) {
      if (!activeByDir.has(target.directory)) activeByDir.set(target.directory, target);
    }
    const enabledByDir = new Map<string, SkillTarget>();
    for (const target of registered) {
      if (target.enabled !== false && !enabledByDir.has(target.directory))
        enabledByDir.set(target.directory, target);
    }
    const busy = yield* host.busy.pipe(Effect.orElseSucceed(() => true));
    const touched: SkillTarget[] = [];
    let anyChanged = false;
    const updatedSkills: ManagedSkill[] = [];
    const changedLegacySkills: Array<{
      readonly skill: ManagedSkill;
      readonly removedDirs: ReadonlySet<string>;
    }> = [];
    for (const skill of current.skills) {
      if (
        skill.activeDigest === null ||
        skill.status === "removing" ||
        skill.status === "fetching"
      ) {
        updatedSkills.push(skill);
        continue;
      }
      const allowedGlobalBindings = yield* canLegacySkillHaveGlobalCliBindings(skill.id);
      if (!allowedGlobalBindings) {
        if (!busy && (skill.bindings.length > 0 || skill.bindingScope === "all")) {
          const skillId = SkillSyncStore.legacySkillIdToSkillId(skill.id);
          const removedDirs = new Set<string>();
          if (skill.bindings.length > 0) {
            yield* backupDivergedLegacyActive(skill, skillId, "cli-exports");
          }
          for (const binding of skill.bindings) {
            const directory = yield* canonicalDirectory(binding.directory);
            const file = linkPath(skill, { ...binding, directory });
            if ((yield* readLink(file)) === activePath(skill.id)) {
              yield* fs.remove(file).pipe(Effect.ignore);
            }
            removedDirs.add(binding.directory);
            removedDirs.add(directory);
            const live = activeByDir.get(directory);
            if (live) touched.push(live);
          }
          const { bindingScope: _droppedScope, ...withoutScope } = skill;
          const cleaned: ManagedSkill = {
            ...withoutScope,
            bindings: [],
            excludedDirectories: [],
          };
          updatedSkills.push(cleaned);
          changedLegacySkills.push({ skill: cleaned, removedDirs });
          anyChanged = true;
        } else {
          updatedSkills.push(skill);
        }
        continue;
      }
      let next = skill;
      let skillChanged = false;
      const removedDirs = new Set<string>();
      const canonicalBindings = yield* Effect.forEach(next.bindings, (binding) =>
        canonicalDirectory(binding.directory).pipe(
          Effect.map((directory) => ({ binding, directory })),
        ),
      );
      const refreshedBindings: Array<ManagedSkill["bindings"][number]> = [];
      for (const { binding, directory } of canonicalBindings) {
        const live = activeByDir.get(directory);
        if (next.bindingScope === "all" && !live && !busy) {
          const file = linkPath(next, { ...binding, directory });
          if ((yield* readLink(file)) === activePath(next.id))
            yield* fs.remove(file).pipe(Effect.ignore);
          removedDirs.add(binding.directory);
          removedDirs.add(directory);
          skillChanged = true;
          continue;
        }
        if (live && (binding.label !== live.label || binding.directory !== directory)) {
          refreshedBindings.push({ ...binding, label: live.label, directory });
          skillChanged = true;
        } else {
          refreshedBindings.push(binding);
        }
      }
      if (skillChanged) next = { ...next, bindings: refreshedBindings };
      if (next.bindingScope === "all") {
        const excluded = new Set(
          yield* Effect.forEach(next.excludedDirectories ?? [], (directory) =>
            canonicalDirectory(directory),
          ),
        );
        const existingDirs = new Set(
          yield* Effect.forEach(next.bindings, (binding) => canonicalDirectory(binding.directory)),
        );
        const toAdd: SkillTarget[] = [];
        for (const [directory, target] of enabledByDir) {
          if (excluded.has(directory) || existingDirs.has(directory)) continue;
          toAdd.push(target);
        }
        if (toAdd.length > 0) {
          const addDirs = new Set(toAdd.map((target) => target.directory));
          const candidate: ManagedSkill = {
            ...next,
            bindings: [
              ...next.bindings,
              ...toAdd.map((target) => ({ ...target, status: "missing" as const })),
            ],
          };
          next = yield* syncBindings(candidate, addDirs);
          touched.push(...toAdd);
          skillChanged = true;
        }
      }
      if (skillChanged) {
        anyChanged = true;
        changedLegacySkills.push({ skill: next, removedDirs });
      }
      updatedSkills.push(next);
    }
    if (anyChanged) {
      const latest = yield* Ref.get(state);
      yield* save({
        ...latest,
        skills: latest.skills.map(
          (existing) => updatedSkills.find((entry) => entry.id === existing.id) ?? existing,
        ),
      });
      for (const entry of changedLegacySkills) {
        yield* syncLegacyBindingsToInstallation(
          entry.skill,
          entry.removedDirs.size > 0 ? entry.removedDirs : undefined,
        ).pipe(Effect.ignore);
      }
    }
    if (touched.length > 0) yield* host.refresh(touched);
  });
  const configureTarget = Effect.fn("SkillManager.configureTarget")(function* (
    targetId: string,
    nextState: "enabled" | "disabled" | "removed",
  ) {
    const current = yield* Ref.get(state);
    const resolvedTargets = yield* resolveTargets;
    const candidates =
      nextState === "enabled"
        ? [...resolvedTargets.active, ...resolvedTargets.removed]
        : resolvedTargets.active;
    const target = candidates.find((entry) => entry.id === targetId);
    if (!target) return yield* new SkillManagerError({ operation: "target", reason: "not-found" });
    const group = candidates.filter((entry) => entry.directory === target.directory);
    if (nextState === "removed") {
      if (group.some((entry) => entry.id === "directory:shared"))
        return yield* new SkillManagerError({ operation: "target", reason: "conflict" });
      const scanned = yield* discovery.scan(group, yield* host.discovered, root, new Set());
      if (scanned.populatedDirectories.has(target.directory))
        return yield* new SkillManagerError({ operation: "target", reason: "conflict" });
    }
    const affected: Array<{
      skill: ManagedSkill;
      removed: ManagedSkill["bindings"];
      retained: ManagedSkill["bindings"];
    }> = [];
    const affectedExportSkillIds = new Set<SkillId>();
    if (nextState !== "enabled") {
      for (const skill of current.skills) {
        const removed: Array<ManagedSkill["bindings"][number]> = [];
        const retained: Array<ManagedSkill["bindings"][number]> = [];
        for (const binding of skill.bindings) {
          if (
            group.some((entry) => entry.id === binding.id) ||
            (yield* canonicalDirectory(binding.directory)) === target.directory
          )
            removed.push(binding);
          else retained.push(binding);
        }
        if (removed.length) affected.push({ skill, removed, retained });
      }
      const existingInstallations = yield* syncStore.listInstallations.pipe(
        Effect.orElseSucceed(() => [] as ReadonlyArray<SkillInstallation>),
      );
      for (const inst of existingInstallations) {
        for (const cliExport of inst.cliExports) {
          if (cliExport.status !== "exported") continue;
          if (
            group.some((entry) => entry.id === cliExport.targetId) ||
            (yield* canonicalDirectory(cliExport.directory)) === target.directory
          ) {
            affectedExportSkillIds.add(inst.skillId);
            break;
          }
        }
      }
      if ((affected.length > 0 || affectedExportSkillIds.size > 0) && (yield* host.busy))
        return yield* new SkillManagerError({ operation: "target", reason: "busy" });
      for (const entry of affected)
        for (const binding of entry.removed) {
          const file = linkPath(entry.skill, binding);
          // Disabling a location removes owned links while preserving user-owned files.
          if ((yield* readLink(file)) === activePath(entry.skill.id)) yield* fs.remove(file);
        }
    }
    yield* save({
      ...current,
      lastFailure: null,
      lastFailureReason: null,
      lastFailureDiagnostics: null,
      targetSettings: [
        ...(current.targetSettings ?? []).filter(
          (setting) => setting.directory !== target.directory,
        ),
        ...(nextState === "enabled" ? [] : [{ directory: target.directory, state: nextState }]),
      ],
      customTargets:
        nextState === "removed"
          ? current.customTargets.filter((entry) => !group.some((member) => member.id === entry.id))
          : current.customTargets,
      skills: current.skills.map((skill) => {
        const entry = affected.find((item) => item.skill.id === skill.id);
        return entry ? { ...skill, bindings: entry.retained } : skill;
      }),
    });
    if (nextState !== "enabled") {
      yield* syncLock.withPermits(1)(
        Effect.gen(function* () {
          const installations = yield* syncStore.listInstallations.pipe(
            Effect.orElseSucceed(() => [] as ReadonlyArray<SkillInstallation>),
          );
          let updatedAny = false;
          for (const inst of installations) {
            let changed = false;
            const nextExports: Array<SkillCliExport> = [];
            for (const cliExport of inst.cliExports) {
              const matchesTarget =
                group.some((entry) => entry.id === cliExport.targetId) ||
                (yield* canonicalDirectory(cliExport.directory)) === target.directory;
              if (matchesTarget && cliExport.status === "exported") {
                yield* backupModifiedExportCopy("cli-exports", inst.skillId, cliExport);
                nextExports.push({
                  ...cliExport,
                  exportedDigest: null,
                  status: "disabled",
                });
                changed = true;
              } else {
                nextExports.push(cliExport);
              }
            }
            if (changed) {
              const reconciled = yield* evaluateInstallationLocalModifications({
                ...inst,
                cliExports: nextExports,
              });
              yield* syncStore.saveInstallation({ ...reconciled, cliExports: nextExports });
              updatedAny = true;
            }
          }
          if (updatedAny) {
            yield* bumpSyncedRevision;
          }
        }),
      );
    }
    yield* host.refresh([...group, ...affected.flatMap((entry) => entry.removed)]);
    if (nextState === "enabled") yield* reconcileAllSkills();
  });
  const inspect = Effect.fn("SkillManager.inspect")(
    function* (input: SkillInspect) {
      if (input.type === "adopt") {
        const description = withCopiedOrigin(
          yield* discovery.describe(input.path),
          yield* Ref.get(state),
        );
        const data = yield* packages.inspect(description.identity);
        return {
          name: data.name,
          description: data.description,
          digest: data.digest,
          candidateDigest: null,
          directory: description.identity,
          ...(description.origin ? { origin: description.origin } : {}),
          external: description.external,
          files: data.files.map((file) => ({
            path: file.path,
            status: "unchanged" as const,
            before: file.text,
            after: file.text,
          })),
          truncated: data.truncated,
        };
      }
      if (input.type === "view") {
        if (input.file !== undefined) {
          const problem = SkillPackages.validateRelativeSkillPath(input.file);
          if (problem)
            return yield* new SkillManagerError({
              operation: "inspect",
              reason: "invalid-package",
              diagnostics: problem,
            });
        }
        let directory: string;
        let external = false;
        let origin: SkillOrigin | undefined;
        if ("id" in input.source) {
          const skill = yield* get(input.source.id);
          if (!skill.activeDigest)
            return yield* new SkillManagerError({ operation: "inspect", reason: "not-found" });
          directory = yield* resolveManagedActiveDirectory(skill, "inspect");
        } else {
          const description = withCopiedOrigin(
            yield* discovery.describe(input.source.path),
            yield* Ref.get(state),
          );
          directory = description.identity;
          external = description.external;
          origin = description.origin;
        }
        const data = yield* packages.inspect(directory);
        if (input.file && !data.files.some((entry) => entry.path === input.file))
          return yield* new SkillManagerError({ operation: "inspect", reason: "not-found" });
        const requestedFile =
          input.file ??
          (data.files.some((entry) => entry.path === "SKILL.md")
            ? "SKILL.md"
            : data.files[0]?.path);
        const selected = requestedFile
          ? yield* packages.readFileText(directory, requestedFile, {
              ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
              ...(input.maxLines !== undefined ? { maxLines: input.maxLines } : {}),
            })
          : undefined;
        const ranged =
          input.file !== undefined || input.startLine !== undefined || input.maxLines !== undefined;
        return {
          name: data.name,
          description: data.description,
          digest: data.digest,
          candidateDigest: null,
          directory,
          ...(origin ? { origin } : {}),
          external,
          files: data.files.map((file) => ({
            path: file.path,
            status: "unchanged" as const,
            before: "",
            after: file.path === requestedFile ? (selected?.text ?? "") : ranged ? "" : file.text,
          })),
          truncated: selected
            ? ranged
              ? selected.truncated
              : selected.truncated ||
                data.files.some((file) => file.path !== requestedFile && file.truncated)
            : data.truncated,
        };
      }
      const skill = yield* get(input.id);
      const directory = skill.activeDigest
        ? yield* resolveManagedActiveDirectory(skill, "inspect")
        : undefined;
      const current = directory ? yield* packages.inspect(directory) : undefined;
      const candidateDigest =
        skill.availableDigest ??
        (current && current.digest !== skill.activeDigest ? skill.activeDigest : null);
      const candidate = candidateDigest
        ? yield* packages.inspect(yield* packagePath(skill.id, candidateDigest))
        : undefined;
      const before = new Map(current?.files.map((file) => [file.path, file]) ?? []);
      const after = new Map(
        candidate?.files.map((file) => [file.path, file]) ??
          current?.files.map((file) => [file.path, file]) ??
          [],
      );
      return {
        name: skill.name,
        description: skill.description,
        digest: current?.digest ?? candidate?.digest ?? skill.id,
        candidateDigest,
        ...(directory ? { directory } : {}),
        external: false,
        truncated: Boolean(current?.truncated || candidate?.truncated),
        files: [...new Set([...before.keys(), ...after.keys()])].toSorted().map((file) => ({
          path: file,
          status: !before.has(file)
            ? ("added" as const)
            : !after.has(file)
              ? ("removed" as const)
              : before.get(file)?.hash !== after.get(file)?.hash
                ? ("changed" as const)
                : ("unchanged" as const),
          before: before.get(file)?.text ?? "",
          after: after.get(file)?.text ?? "",
        })),
      };
    },
    copyLock.withPermits(1),
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "inspect", reason: "io", cause }),
    ),
  );
  const assertUnmodified = Effect.fn("SkillManager.assertUnmodified")(function* (
    skill: ManagedSkill,
  ) {
    if (!skill.activeDigest) return;
    if (yield* fs.exists(activePath(skill.id))) {
      const actual = yield* packages.inspect(activePath(skill.id));
      if (actual.digest !== skill.activeDigest) {
        const baseline = yield* packagePath(skill.id, skill.activeDigest);
        const original = yield* packages.inspect(baseline);
        if (
          actual.digest !== original.digest ||
          !(yield* packages.matchesDigest(original, skill.activeDigest))
        )
          return yield* new SkillManagerError({ operation: "activate", reason: "local-changes" });
      }
    }
    const skillId = SkillSyncStore.legacySkillIdToSkillId(skill.id);
    const modifiedViaCliExport = yield* syncLock.withPermits(1)(
      Effect.gen(function* () {
        const inst = yield* syncStore.getInstallation(skillId);
        if (inst === null) return false;
        const checked = yield* detectInstallationLocalModifications(inst);
        let installationChanged = checked !== inst;
        if (checked.status !== "local-modified") {
          if (installationChanged) yield* bumpSyncedRevision;
          return false;
        }
        if (
          skill.availableDigest !== null &&
          skill.availableDigest !== checked.installedDigest &&
          checked.availableUpstreamDigest !== skill.availableDigest
        ) {
          yield* syncStore.saveInstallation({
            ...checked,
            availableUpstreamDigest: skill.availableDigest,
          });
          installationChanged = true;
        }
        if (installationChanged) yield* bumpSyncedRevision;
        return true;
      }),
    );
    if (modifiedViaCliExport) {
      return yield* new SkillManagerError({ operation: "activate", reason: "local-changes" });
    }
  });
  const activate = Effect.fn("SkillManager.activate")(function* (
    skill: ManagedSkill,
    digest: string,
    allowModified = false,
    options?: {
      readonly deferWhenBusy?: boolean | undefined;
      readonly changeKind?: SkillDesiredReleaseChangeKind | undefined;
    },
  ) {
    const jobId = yield* Ref.get(runningJob);
    const cancelled = (yield* Ref.get(state)).jobs?.some(
      (job) => job.id === jobId && job.status === "cancelled",
    );
    if (cancelled || (!allowModified && skill.cancelledDigest === digest)) {
      yield* replace({
        ...skill,
        status: "ready",
        cancelledDigest: digest,
        availableDigest: digest,
      });
      return;
    }
    if (!allowModified) yield* assertUnmodified(skill);
    const candidate = yield* packages.inspect(yield* packagePath(skill.id, digest));
    if (!(yield* packages.matchesDigest(candidate, digest)))
      return yield* new SkillManagerError({ operation: "activate", reason: "candidate-changed" });
    const deferWhenBusy = options?.deferWhenBusy ?? skill.bindings.length > 0;
    if (deferWhenBusy && (yield* host.busy)) {
      yield* replace({
        ...skill,
        availableDigest: digest,
        status: "pending",
        phase: "waiting",
        failure: null,
        failureReason: null,
      });
      return;
    }
    const skillId = SkillSyncStore.legacySkillIdToSkillId(skill.id);
    if (allowModified && skill.activeDigest && (yield* fs.exists(activePath(skill.id)))) {
      const current = yield* packages.inspect(activePath(skill.id));
      if (current.digest !== skill.activeDigest) {
        const preserved = baselinePath(skill.id, current.digest);
        if (!(yield* fs.exists(preserved))) yield* packages.inspect(current.directory, preserved);
        yield* storeImmutableVersion(skillId, current.directory, {
          expectedDigest: current.digest,
        });
        skill = {
          ...skill,
          versions: [
            ...skill.versions.filter((version) => version.digest !== current.digest),
            { digest: current.digest, createdAt: yield* now },
          ],
        };
      }
    }
    const matchingVersionLabel = skill.versions.find((entry) => entry.digest === digest)?.label;
    yield* storeImmutableVersion(skillId, candidate.directory, {
      expectedDigest: digest,
      label: matchingVersionLabel ?? candidate.version,
    });
    const workKey = yield* random.uuidV4().pipe(Effect.orDie);
    yield* packages.inspect(candidate.directory, path.join(root, "working", skill.id, workKey));
    const linked = yield* jobLock.withPermits(1)(
      Effect.gen(function* () {
        if (
          (yield* Ref.get(state)).jobs?.some(
            (job) => job.id === jobId && job.status === "cancelled",
          )
        ) {
          yield* replace({
            ...skill,
            status: "ready",
            cancelledDigest: digest,
            availableDigest: digest,
          });
          return null;
        }
        // Persist the desired version first so recovery can complete an interrupted link switch.
        const desired: ManagedSkill = {
          ...skill,
          pendingActivation: { digest, workKey },
          availableDigest: digest,
          status: "pending",
          phase: "applying",
          failure: null,
          failureReason: null,
        };
        yield* replace(desired);
        const { pendingActivation: _pending, ...committed } = desired;
        const linked = yield* switchActive({
          ...committed,
          activeDigest: digest,
          workKey,
          availableDigest: null,
        });
        const failed = linked.bindings.some((target) => target.status !== "linked");
        const finalSkill: ManagedSkill = {
          ...linked,
          status: failed ? "failed" : "ready",
          phase: "prepared",
          failureReason: failed ? "conflict" : skill.snapshotOnly ? "needs-source" : null,
          failure: failed
            ? "Some targets could not be linked. Resolve conflicts and retry the bindings."
            : null,
        };
        yield* replace(finalSkill);
        yield* syncManagedSkillState(finalSkill, digest, {
          changeKind: options?.changeKind,
          versionLabel: matchingVersionLabel ?? candidate.version,
        });
        const finishedAt = yield* now;
        yield* saveJobs((jobs) =>
          jobs.map((job) =>
            job.id === jobId
              ? {
                  ...job,
                  status: failed ? "failed" : "completed",
                  reason: failed ? "conflict" : null,
                  finishedAt,
                }
              : job,
          ),
        );
        return linked;
      }),
    );
    if (!linked) return;
    const failed = linked.bindings.some((target) => target.status !== "linked");
    yield* host.refresh(linked.bindings);
    const finishedAt = yield* now;
    yield* saveJobs((jobs) =>
      jobs.map((job) =>
        job.skillId === skill.id && job.status === "waiting"
          ? {
              ...job,
              status: failed ? "failed" : "completed",
              reason: failed ? "conflict" : null,
              finishedAt,
            }
          : job,
      ),
    );
  });
  const fetchPackageForSkill = Effect.fn("SkillManager.fetchPackageForSkill")(function* (
    source: SkillSource,
    skill: ManagedSkill,
    staging: string,
  ) {
    const cacheKey = `${source.kind}\0${source.id}\0${skill.locator}`;
    const canShareRepo = canShareRepoFetch(source, skill.locator);
    const matchCandidate = (
      candidates: ReadonlyArray<{
        readonly name: string;
        readonly description: string;
        readonly directory: string;
      }>,
    ) => {
      const wanted = skill.requestedSkill || (skill.activeDigest ? skill.name : "");
      if (!wanted) return candidates.length === 1 ? candidates[0] : undefined;
      return candidates.find(
        (candidate) => candidate.name === wanted || path.basename(candidate.directory) === wanted,
      );
    };
    if (canShareRepo) {
      let cached = (yield* Ref.get(batchFetchCache)).get(cacheKey);
      if (!cached) {
        const current = yield* Ref.get(state);
        const queuedSiblings = (current.jobs ?? []).some((job) => {
          if (job.status !== "queued") return false;
          const jobInput = job.input;
          if (!isFetchJobAction(jobInput)) return false;
          const sibling = current.skills.find((entry) => entry.id === jobInput.id);
          return (
            sibling !== undefined &&
            sibling.id !== skill.id &&
            sibling.sourceId === source.id &&
            sibling.locator === skill.locator
          );
        });
        if (queuedSiblings) {
          const sharedStaging = path.join(
            root,
            "staging",
            yield* random.uuidV4().pipe(Effect.orDie),
          );
          const all = yield* packages
            .fetchAll({ source, locator: skill.locator, staging: sharedStaging })
            .pipe(
              Effect.onError(() =>
                fs.remove(sharedStaging, { recursive: true, force: true }).pipe(Effect.ignore),
              ),
            );
          cached = { staging: sharedStaging, candidates: all.candidates };
          yield* Ref.update(batchFetchCache, (map) => {
            const next = new Map(map);
            next.set(cacheKey, cached!);
            return next;
          });
        }
      }
      if (cached) {
        const matched = matchCandidate(cached.candidates);
        if (matched) {
          return yield* packages.inspect(matched.directory, path.join(staging, "package"));
        }
      }
    }
    return yield* packages.fetch({
      source,
      locator: skill.locator,
      skill: skill.requestedSkill,
      staging,
    });
  });
  const fetchVersion = Effect.fn("SkillManager.fetchVersion")(function* (
    skill: ManagedSkill,
    apply: boolean,
  ) {
    if (skill.snapshotOnly)
      return yield* new SkillManagerError({ operation: "fetch", reason: "needs-source" });
    const matchedSource = (yield* Ref.get(state)).sources.find(
      (entry) => entry.id === skill.sourceId,
    );
    if (!matchedSource)
      return yield* new SkillManagerError({ operation: "fetch", reason: "not-found" });
    const definition = yield* syncStore
      .getDefinition(SkillSyncStore.legacySkillIdToSkillId(skill.id))
      .pipe(Effect.orElseSucceed(() => null));
    const source: SkillSource =
      matchedSource.kind === "git" &&
      definition?.meta.value.source.kind === "marketplace" &&
      definition.meta.value.source.sourceId === skill.sourceId
        ? { ...matchedSource, kind: "marketplace" }
        : matchedSource;
    yield* replace({
      ...skill,
      status: "fetching",
      phase: "downloading",
      failureReason: null,
      failure: null,
      failureDiagnostics: null,
      checkedAt: yield* now,
    });
    const staging = path.join(root, "staging", yield* random.uuidV4().pipe(Effect.orDie));
    yield* Effect.gen(function* () {
      const fetched = yield* fetchPackageForSkill(source, skill, staging);
      if (skill.activeDigest && fetched.name !== skill.name)
        return yield* new SkillManagerError({ operation: "update", reason: "invalid-package" });
      const baseline = baselinePath(skill.id, fetched.digest);
      if (!(yield* fs.exists(baseline))) yield* packages.inspect(fetched.directory, baseline);
      yield* storeImmutableVersion(
        SkillSyncStore.legacySkillIdToSkillId(skill.id),
        fetched.directory,
        { expectedDigest: fetched.digest, label: fetched.version },
      );
      const date = yield* now;
      const next: ManagedSkill = {
        ...skill,
        name: fetched.name,
        description: fetched.description,
        checkedAt: date,
        status: "ready",
        phase: "prepared",
        failure: null,
        failureReason: null,
        failureDiagnostics: null,
        availableDigest: fetched.digest === skill.activeDigest ? null : fetched.digest,
        versions: skill.versions.some((version) => version.digest === fetched.digest)
          ? skill.versions
          : [
              ...skill.versions,
              {
                digest: fetched.digest,
                createdAt: date,
                ...(fetched.version ? { label: fetched.version } : {}),
              },
            ],
      };
      yield* replace(next);
      const needsApply =
        fetched.digest !== skill.activeDigest ||
        skill.status === "pending" ||
        skill.bindings.some((binding) => binding.status !== "linked");
      if (fetched.digest !== skill.activeDigest) yield* assertUnmodified(next);
      if (apply && needsApply) yield* activate(next, fetched.digest);
      else if (!needsApply) {
        const finishedAt = yield* now;
        yield* saveJobs((jobs) =>
          jobs.map((job) =>
            job.skillId === skill.id && job.status === "waiting"
              ? { ...job, status: "completed", finishedAt }
              : job,
          ),
        );
      }
    }).pipe(
      Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
    );
  });
  const remove = Effect.fn("SkillManager.remove")(function* (skill: ManagedSkill) {
    const neverInstalled =
      skill.activeDigest === null &&
      skill.versions.length === 0 &&
      skill.status !== "pending" &&
      !skill.bindings.some((binding) => binding.status === "linked");
    if (!neverInstalled && (yield* host.busy))
      return yield* new SkillManagerError({ operation: "remove", reason: "busy" });
    if (skill.status !== "removing") yield* assertUnmodified(skill);
    yield* replace({ ...skill, status: "removing" });
    if (!neverInstalled) {
      for (const target of skill.bindings) yield* detach(skill, target);
    }
    yield* recordSyncTombstone(skill.id);
    yield* restoreBackups(skill);
    if (yield* filePresent(activePath(skill.id))) yield* fs.remove(activePath(skill.id));
    const skillId = SkillSyncStore.legacySkillIdToSkillId(skill.id);
    yield* pruneSkillVersionsOnDisk(skillId, skill.id !== skillId ? [skill.id] : []);
    yield* fs.remove(path.join(root, "baselines", skill.id), { recursive: true, force: true });
    yield* fs.remove(path.join(root, "working", skill.id), { recursive: true, force: true });
    const current = yield* Ref.get(state);
    yield* save({ ...current, skills: current.skills.filter((entry) => entry.id !== skill.id) });
    yield* host.refresh(skill.bindings);
  });
  const restoreBackups = Effect.fn("SkillManager.restoreBackups")(function* (skill: ManagedSkill) {
    const restored = new Set<string>();
    for (const entry of skill.backups ?? []) {
      // Restore the earliest original; later replacements remain available in the backup archive.
      if (restored.has(entry.original)) continue;
      restored.add(entry.original);
      if (!(yield* filePresent(entry.backup))) continue;
      if ((yield* readLink(entry.original)) === activePath(skill.id))
        yield* fs.remove(entry.original);
      if (yield* filePresent(entry.original))
        return yield* new SkillManagerError({ operation: "restore", reason: "conflict" });
      yield* fs.rename(entry.backup, entry.original);
    }
  });
  const unmanage = Effect.fn("SkillManager.unmanage")(function* (
    skill: ManagedSkill,
    restore: boolean,
  ) {
    if (yield* host.busy)
      return yield* new SkillManagerError({ operation: "unmanage", reason: "busy" });
    restore = skill.pendingUnmanage?.restore ?? restore;
    const managedActiveDir =
      skill.activeDigest || (yield* fs.exists(activePath(skill.id)))
        ? yield* resolveManagedActiveDirectory(skill, "unmanage")
        : null;
    const digest =
      skill.pendingUnmanage?.digest ??
      (managedActiveDir
        ? (yield* packages.inspect(managedActiveDir)).digest
        : (skill.versions[0]?.digest ?? ""));
    skill = { ...skill, pendingUnmanage: { restore, digest } };
    yield* replace(skill);
    for (const target of skill.bindings) {
      const file = linkPath(skill, target);
      const existing = yield* readLink(file);
      if (existing !== activePath(skill.id) && (yield* filePresent(file))) {
        const backup = skill.backups?.find((entry) => entry.original === file);
        if (restore && backup && !(yield* filePresent(backup.backup))) continue;
        if ((yield* packages.inspect(file)).digest !== digest)
          return yield* new SkillManagerError({ operation: "unmanage", reason: "conflict" });
      }
    }
    for (const target of skill.bindings) {
      const file = linkPath(skill, target);
      const existing = yield* readLink(file);
      if (restore && skill.backups?.some((entry) => entry.original === file)) continue;
      if ((yield* filePresent(file)) && existing !== activePath(skill.id)) continue;
      if (skill.activeDigest && managedActiveDir) {
        const temporary = `${file}.t3-preserve-${skill.id}`;
        yield* fs.remove(temporary, { recursive: true, force: true });
        yield* fs.copy(yield* fs.realPath(managedActiveDir), temporary);
        if (existing === activePath(skill.id)) yield* fs.remove(file);
        yield* fs.rename(temporary, file);
      }
    }
    if (restore) yield* restoreBackups(skill);
    // Unassigned library versions and original backups remain available after management ends.
    const skillId = SkillSyncStore.legacySkillIdToSkillId(skill.id);
    const preservedBindingPaths = new Set(
      yield* Effect.forEach(skill.bindings, (binding) =>
        canonicalDirectory(binding.directory).pipe(
          Effect.map((dir) => path.join(dir, binding.entryName ?? skill.name)),
        ),
      ),
    );
    const cleanedExportDirs = new Set<string>();
    yield* syncLock.withPermits(1)(
      Effect.gen(function* () {
        const existingInst = yield* syncStore.getInstallation(skillId);
        if (existingInst !== null) {
          for (const cliExport of existingInst.cliExports) {
            if (cliExport.status !== "exported") continue;
            const exportCanonicalDir = yield* canonicalDirectory(cliExport.directory);
            const exportKey = path.join(exportCanonicalDir, cliExport.entryName);
            if (preservedBindingPaths.has(exportKey)) continue;
            yield* backupModifiedExportCopy("unmanage", skillId, cliExport);
            cleanedExportDirs.add(exportCanonicalDir);
          }
        }
        const existingDef = yield* syncStore.getDefinition(skillId);
        if (existingDef === null || existingDef.deleted.value !== null) {
          if (existingInst !== null) {
            yield* syncStore.deleteInstallation(skillId);
            yield* bumpSyncedRevision;
          }
          return;
        }
        const prop = existingDef.propagation.value;
        const envScope = existingDef.scope.value.environments;
        const onlyThisEnv =
          (envScope.mode === "selected" && envScope.ids.every((id) => id === environmentId)) ||
          (prop.mode === "selected-environments" &&
            prop.environmentIds.every((id) => id === environmentId));
        const clock = yield* syncStore.advanceClock(environmentId);
        const nowIso = IsoDateTime.make(yield* now);
        if (prop.mode === "local-only" || onlyThisEnv) {
          yield* syncStore.deleteInstallation(skillId);
          const nextDef: SkillDefinition = {
            ...existingDef,
            deleted: { value: nowIso, clock },
          };
          yield* syncStore.upsertDefinitions([nextDef]);
          yield* publishSyncDelta({ changed: { definitions: [nextDef] } });
        } else if (envScope.mode === "selected") {
          yield* syncStore.deleteInstallation(skillId);
          const nextDef: SkillDefinition = {
            ...existingDef,
            scope: {
              value: {
                ...existingDef.scope.value,
                environments: {
                  mode: "selected",
                  ids: envScope.ids.filter((id) => id !== environmentId),
                },
              },
              clock,
            },
          };
          yield* syncStore.upsertDefinitions([nextDef]);
          yield* publishSyncDelta({ changed: { definitions: [nextDef] } });
        } else if (prop.mode === "selected-environments") {
          yield* syncStore.deleteInstallation(skillId);
          const nextDef: SkillDefinition = {
            ...existingDef,
            scope: {
              value: {
                ...existingDef.scope.value,
                environments: {
                  mode: "selected",
                  ids: prop.environmentIds.filter((id) => id !== environmentId),
                },
              },
              clock,
            },
          };
          yield* syncStore.upsertDefinitions([nextDef]);
          yield* publishSyncDelta({ changed: { definitions: [nextDef] } });
        } else {
          // Keep trusted-all + all-environments intact for other peers, but opt out locally.
          yield* syncStore.saveInstallation({
            skillId,
            environmentId,
            installedDigest: null,
            actualDigest: null,
            availableUpstreamDigest: existingDef.desiredRelease.value.digest,
            status: "metadata-only",
            failureReason: null,
            failureDetail: null,
            localVersions: [],
            cliExports: [],
            lastSyncedAt: nowIso,
          });
        }
        yield* bumpSyncedRevision;
      }),
    );
    const current = yield* Ref.get(state);
    yield* save({ ...current, skills: current.skills.filter((entry) => entry.id !== skill.id) });
    if (yield* filePresent(activePath(skill.id))) yield* fs.remove(activePath(skill.id));
    const extraRefreshTargets =
      cleanedExportDirs.size > 0
        ? (yield* allTargets).filter((target) => cleanedExportDirs.has(target.directory))
        : [];
    yield* host.refresh([...skill.bindings, ...extraRefreshTargets]);
  });
  const abortAdoption = Effect.fn("SkillManager.abortAdoption")(function* (skill: ManagedSkill) {
    yield* restoreBackups(skill);
    const skillId = SkillSyncStore.legacySkillIdToSkillId(skill.id);
    yield* syncLock.withPermits(1)(
      Effect.gen(function* () {
        yield* syncStore.deleteInstallation(skillId).pipe(Effect.ignore);
        yield* syncStore.deleteDefinition(skillId).pipe(Effect.ignore);
        yield* bumpSyncedRevision;
      }),
    );
    const current = yield* Ref.get(state);
    yield* save({ ...current, skills: current.skills.filter((entry) => entry.id !== skill.id) });
  });
  const adopt = Effect.fn("SkillManager.adopt")(function* (
    input: Extract<SkillAction, { type: "adopt" }>,
  ) {
    const description = withCopiedOrigin(
      yield* discovery.describe(input.path),
      yield* Ref.get(state),
    );
    if (description.external)
      return yield* new SkillManagerError({ operation: "adopt", reason: "external" });
    const current = yield* Ref.get(state);
    const existing = current.skills.find((skill) => skill.adoptedFrom === description.identity);
    if (existing && (input.mode !== "takeover" || existing.bindings.length))
      return yield* new SkillManagerError({ operation: "adopt", reason: "conflict" });
    if (input.mode === "takeover" && (yield* host.busy))
      return yield* new SkillManagerError({ operation: "adopt", reason: "busy" });
    const data = yield* packages.inspect(description.identity);
    if (data.digest !== input.digest)
      return yield* new SkillManagerError({ operation: "adopt", reason: "candidate-changed" });
    if (existing && existing.activeDigest !== data.digest)
      return yield* new SkillManagerError({ operation: "adopt", reason: "candidate-changed" });
    const id = (yield* Ref.get(runningJob)) ?? (yield* random.uuidV4().pipe(Effect.orDie));
    const registered = yield* allTargets;
    const targets = yield* selectedTargets(registered, input.targetIds);
    const bindingScope = input.bindingScope;
    const excludedDirectories =
      bindingScope === "all"
        ? [
            ...new Set(
              registered
                .filter(
                  (target) =>
                    target.enabled !== false &&
                    !targets.some((selected) => selected.directory === target.directory),
                )
                .map((target) => target.directory),
            ),
          ]
        : [];
    const requestedOrigin = input.origin ?? description.origin;
    const source = current.sources.find(
      (entry) => entry.id === (existing?.sourceId ?? requestedOrigin?.sourceId ?? "local"),
    );
    if (!source) return yield* new SkillManagerError({ operation: "adopt", reason: "not-found" });
    const backups: Array<{ original: string; backup: string }> = [];
    const bindings: Array<ManagedSkill["bindings"][number]> = [];
    for (const target of targets) {
      const discovered = (yield* Ref.get(discoveries)).find(
        (entry) => entry.identity === description.identity,
      );
      const originalPath = discovered?.paths?.find(
        (file) => path.dirname(path.dirname(file)) === target.directory,
      );
      const entryName = originalPath ? path.basename(path.dirname(originalPath)) : data.name;
      const file = path.join(target.directory, entryName);
      if (yield* filePresent(file)) {
        const existingLink = yield* readLink(file);
        if (
          current.skills.some(
            (other) => other.id !== existing?.id && existingLink === activePath(other.id),
          )
        )
          return yield* new SkillManagerError({ operation: "adopt", reason: "conflict" });
        if (
          input.mode !== "takeover" ||
          ((yield* fs.realPath(file)) !== description.identity &&
            (yield* packages.inspect(file)).digest !== data.digest)
        )
          return yield* new SkillManagerError({ operation: "adopt", reason: "conflict" });
        if (!existing)
          backups.push({
            original: file,
            backup: path.join(root, "backups", id, String(backups.length)),
          });
      }
      bindings.push({ ...target, entryName, status: "missing" });
    }
    const locator = existing?.locator ?? requestedOrigin?.locator ?? description.identity;
    const localSource =
      source.kind === "local"
        ? yield* fs.realPath(locator).pipe(Effect.orElseSucceed(() => locator))
        : null;
    const snapshotOnly =
      input.mode === "takeover" &&
      localSource !== null &&
      (localSource === description.identity || localSource.startsWith(root + path.sep));
    if (existing) {
      const jobId = yield* Ref.get(runningJob);
      yield* saveJobs((jobs) =>
        jobs.map((job) =>
          job.id === jobId
            ? { ...job, skillId: existing.id, beforeDigest: existing.activeDigest }
            : job,
        ),
      );
      yield* activate({ ...existing, bindings, snapshotOnly }, data.digest, false, {
        deferWhenBusy: true,
        changeKind: "manual",
      });
      return;
    }
    yield* storeImmutableVersion(SkillSyncStore.legacySkillIdToSkillId(id), description.identity, {
      expectedDigest: data.digest,
      label: data.version,
    });
    yield* packages.inspect(description.identity, baselinePath(id, data.digest));
    const skill: ManagedSkill = {
      id,
      name: data.name,
      description: data.description,
      sourceId: source.id,
      sourceLabel: source.label,
      locator,
      requestedSkill: requestedOrigin?.skill ?? "",
      activeDigest: null,
      availableDigest: data.digest,
      versions: [
        {
          digest: data.digest,
          createdAt: yield* now,
          ...(data.version ? { label: data.version } : {}),
        },
      ],
      bindings,
      ...(bindingScope ? { bindingScope } : {}),
      ...(excludedDirectories.length ? { excludedDirectories } : {}),
      policy: input.policy ?? "automatic",
      policyOrigin: input.policy ? "explicit" : "default",
      status: "pending",
      failure: null,
      failureReason: snapshotOnly ? "needs-source" : null,
      checkedAt: yield* now,
      snapshotOnly,
      adoptedFrom: description.identity,
      backups,
      adoptionState: "preparing",
    };
    if (input.mode === "takeover" && (yield* host.busy))
      return yield* new SkillManagerError({ operation: "adopt", reason: "busy" });
    yield* replace(skill);
    yield* Effect.gen(function* () {
      for (const entry of backups) {
        yield* fs.makeDirectory(path.dirname(entry.backup), { recursive: true });
        yield* fs.rename(entry.original, entry.backup);
      }
      yield* activate(skill, data.digest, false, { deferWhenBusy: true, changeKind: "manual" });
      if (input.mode === "takeover" && !(yield* get(id)).activeDigest)
        return yield* new SkillManagerError({ operation: "adopt", reason: "busy" });
      yield* replace({ ...(yield* get(id)), adoptionState: "complete" });
    }).pipe(Effect.tapError(() => abortAdoption(skill)));
  });
  const commitCopiedOrigin = Effect.fn("SkillManager.commitCopiedOrigin")(function* (
    input: Extract<SkillAction, { type: "copy" }>,
    directory: string,
  ) {
    const current = yield* Ref.get(state);
    const copiedDirectory = path.join(directory, input.name);
    const origin = portableCopyOrigin(input.origin);
    let source =
      origin &&
      current.sources.find(
        (entry) => entry.kind === origin.source.kind && entry.registry === origin.source.registry,
      );
    if (origin && !source) {
      source = {
        ...origin.source,
        id: current.sources.some((entry) => entry.id === origin.source.id)
          ? yield* random.uuidV4().pipe(Effect.orDie)
          : origin.source.id,
        executable: origin.source.kind === "mtskills" ? "mtskills" : "",
      };
    }
    yield* save({
      ...current,
      sources:
        source && !current.sources.some((entry) => entry.id === source.id)
          ? [...current.sources, source]
          : current.sources,
      copiedOrigins: [
        ...(current.copiedOrigins ?? []).filter((entry) => entry.directory !== copiedDirectory),
        ...(origin && source
          ? [
              {
                directory: copiedDirectory,
                origin: {
                  sourceId: source.id,
                  locator: origin.locator,
                  skill: origin.skill,
                  evidence: path.join(copiedDirectory, "SKILL.md"),
                },
              },
            ]
          : []),
      ],
    });
  });
  const applyCopy = Effect.fn("SkillManager.applyCopy")(function* (
    input: Extract<SkillAction, { type: "copy" }>,
  ) {
    if (yield* host.busy)
      return yield* new SkillManagerError({ operation: "copy", reason: "busy" });
    const { directory } = yield* copies.preview({
      directory: input.directory,
      names: [input.name],
    });
    const beforeCopy = yield* Ref.get(state);
    yield* save({
      ...beforeCopy,
      skills: beforeCopy.skills.map((skill) => ({
        ...skill,
        bindings: skill.bindings.filter(
          (binding) =>
            !(
              path.resolve(binding.directory) === directory &&
              (binding.entryName ?? skill.name) === input.name
            ),
        ),
      })),
    });
    yield* copies
      .apply(input, commitCopiedOrigin(input, directory))
      .pipe(Effect.tapError(() => save(beforeCopy)));
    yield* refreshDiscovery;
    yield* host.refresh(yield* allTargets);
  }, copyLock.withPermits(1));
  const execute = Effect.fn("SkillManager.execute")(function* (input: SkillAction) {
    const current = yield* Ref.get(state);
    if (["install", "check", "update", "source.prepare", "source.check"].includes(input.type)) {
      const sourceId =
        "sourceId" in input
          ? input.sourceId
          : "id" in input
            ? current.skills.find((skill) => skill.id === input.id)?.sourceId
            : undefined;
      const source = current.sources.find((source) => source.id === sourceId);
      if (
        source?.kind === "mtskills" &&
        (!source.enabled || !(yield* settings.getSettings).meituanIntegrationEnabled)
      )
        return yield* new SkillManagerError({ operation: input.type, reason: "source-disabled" });
    }
    yield* save({
      ...current,
      lastFailure: null,
      lastFailureReason: null,
      lastFailureDiagnostics: null,
    });
    switch (input.type) {
      case "copy":
        yield* applyCopy(input);
        return;
      case "edit":
        yield* applyEdit(input);
        return;
      case "refresh":
        yield* reconcileAllSkills();
        yield* refreshDiscovery;
        return;
      case "source.check": {
        const source = current.sources.find((entry) => entry.id === input.sourceId);
        if (!source)
          return yield* new SkillManagerError({ operation: "source.check", reason: "not-found" });
        const result = yield* packages.diagnose(source).pipe(Effect.result);
        const health = {
          checkedAt: yield* now,
          reason: result._tag === "Failure" ? result.failure.reason : null,
          detail:
            result._tag === "Failure"
              ? (result.failure.diagnostics ?? result.failure.message)
              : source.kind === "local"
                ? "Local storage is available."
                : "Installer is available. Authentication and package access are checked during download.",
        };
        yield* save({
          ...current,
          sources: current.sources.map((entry) =>
            entry.id === source.id ? { ...entry, health } : entry,
          ),
        });
        if (result._tag === "Failure") return yield* result.failure;
        return;
      }
      case "source.prepare": {
        const source = current.sources.find((entry) => entry.id === input.sourceId);
        if (!source)
          return yield* new SkillManagerError({ operation: "prepare", reason: "not-found" });
        const executable = yield* packages.prepare(source);
        yield* save({
          ...current,
          lastFailure: null,
          sources: current.sources.map((entry) =>
            entry.id === source.id ? { ...entry, executable } : entry,
          ),
        });
        return;
      }
      case "source.remove": {
        const copiedOrigins = yield* Effect.filter(current.copiedOrigins ?? [], (entry) =>
          fs.exists(path.join(entry.directory, "SKILL.md")),
        );
        if (
          current.skills.some((skill) => skill.sourceId === input.sourceId) ||
          copiedOrigins.some((entry) => entry.origin.sourceId === input.sourceId)
        )
          return yield* new SkillManagerError({ operation: "source", reason: "conflict" });
        yield* save({
          ...current,
          lastFailure: null,
          copiedOrigins,
          sources: current.sources.filter((source) => source.id !== input.sourceId),
        });
        return;
      }
      case "target.remove": {
        yield* configureTarget(input.targetId, "removed");
        return;
      }
      case "target.configure": {
        yield* configureTarget(input.targetId, input.enabled ? "enabled" : "disabled");
        return;
      }
      case "source.save": {
        if (input.source.kind === "git" || input.source.kind === "marketplace") {
          if (input.source.registry.trim().length === 0) {
            return yield* new SkillManagerError({
              operation: "source",
              reason: "invalid-package",
              diagnostics: "Custom git and marketplace sources require a non-empty registry URL.",
            });
          }
          const hashIndex = input.source.registry.indexOf("#");
          const base =
            hashIndex === -1 ? input.source.registry : input.source.registry.slice(0, hashIndex);
          const ref = hashIndex === -1 ? undefined : input.source.registry.slice(hashIndex + 1);
          if (
            hashIndex !== -1 &&
            (base.length === 0 || ref === undefined || !SkillMarketplaceArchive.isSafeGitRef(ref))
          ) {
            return yield* new SkillManagerError({
              operation: "source",
              reason: "invalid-package",
            });
          }
          if (
            input.source.kind === "marketplace" &&
            SkillMarketplaceArchive.isJsonManifestUrl(base)
          ) {
            yield* SkillMarketplaceArchive.validateMarketplaceHttpUrl(base, {
              allowHttp: SkillMarketplaceArchive.isLocalLoopbackHttpUrl(base),
              operation: "source",
            });
          } else {
            yield* SkillMarketplaceArchive.validateGitCloneUrl(base).pipe(
              Effect.mapError(
                (cause) =>
                  new SkillManagerError({ operation: "source", reason: "invalid-package", cause }),
              ),
            );
          }
        } else if (input.source.registry && !/^https?:\/\//.test(input.source.registry)) {
          return yield* new SkillManagerError({ operation: "source", reason: "invalid-package" });
        }
        const existing = current.sources.find((source) => source.id === input.source.id);
        if (
          existing &&
          existing.kind !== input.source.kind &&
          current.skills.some((skill) => skill.sourceId === existing.id)
        )
          return yield* new SkillManagerError({ operation: "source", reason: "conflict" });
        yield* save({
          ...current,
          lastFailure: null,
          sources: [
            ...current.sources.filter((source) => source.id !== input.source.id),
            input.source,
          ],
        });
        return;
      }
      case "target.save": {
        if (!path.isAbsolute(input.target.directory))
          return yield* new SkillManagerError({ operation: "target", reason: "invalid-package" });
        const directory = yield* canonicalDirectory(input.target.directory);
        const bindings = current.skills
          .flatMap((skill) => skill.bindings)
          .filter((binding) => binding.id === input.target.id);
        if (
          (yield* Effect.forEach(bindings, (binding) =>
            canonicalDirectory(binding.directory),
          )).some((existing) => existing !== directory)
        )
          return yield* new SkillManagerError({ operation: "target", reason: "conflict" });
        yield* save({
          ...current,
          lastFailure: null,
          targetSettings: (current.targetSettings ?? []).filter(
            (setting) => setting.directory !== directory,
          ),
          customTargets: [
            ...current.customTargets.filter((target) => target.id !== input.target.id),
            { ...input.target, directory },
          ],
        });
        yield* reconcileAllSkills();
        return;
      }
      case "adopt":
        yield* adopt(input);
        return;
      case "install": {
        const source = current.sources.find((entry) => entry.id === input.sourceId);
        if (!source)
          return yield* new SkillManagerError({ operation: "install", reason: "not-found" });
        if (!source.enabled)
          return yield* new SkillManagerError({ operation: "install", reason: "source-disabled" });
        const existing = current.skills.find(
          (entry) =>
            entry.sourceId === source.id &&
            entry.locator === input.locator &&
            entry.requestedSkill === input.skill,
        );
        if (existing)
          return yield* new SkillManagerError({ operation: "install", reason: "conflict" });
        const registered = yield* allTargets;
        const targets = yield* selectedTargets(registered, input.targetIds);
        const bindingScope = input.bindingScope;
        const excludedDirectories =
          bindingScope === "all"
            ? [
                ...new Set(
                  registered
                    .filter(
                      (target) =>
                        target.enabled !== false &&
                        !targets.some((selected) => selected.directory === target.directory),
                    )
                    .map((target) => target.directory),
                ),
              ]
            : [];
        const id = (yield* Ref.get(runningJob)) ?? (yield* random.uuidV4().pipe(Effect.orDie));
        if (
          !(yield* canLegacySkillHaveGlobalCliBindings(id)) &&
          (targets.length > 0 || bindingScope === "all")
        ) {
          return yield* new SkillManagerError({
            operation: "install",
            reason: "conflict",
            diagnostics: "Tag-scoped or out-of-scope skills cannot have global CLI bindings.",
          });
        }
        const sourceLabel =
          source.id === "community" &&
          (/^https:\/\/github\.com\//.test(input.locator) ||
            /^[\w.-]+\/[\w.-]+(?:@.*)?$/.test(input.locator))
            ? "GitHub"
            : source.label;
        const baseSkill: ManagedSkill = {
          id,
          name: id,
          description: "",
          sourceId: source.id,
          sourceLabel,
          locator: input.locator,
          requestedSkill: input.skill,
          versions: [],
          activeDigest: null,
          availableDigest: null,
          bindings: targets.map((target) => ({ ...target, status: "missing" })),
          ...(bindingScope ? { bindingScope } : {}),
          ...(excludedDirectories.length ? { excludedDirectories } : {}),
          policy: input.policy ?? "automatic",
          policyOrigin: input.policy ? "explicit" : "default",
          status: "fetching",
          failure: null,
          checkedAt: null,
        };
        const staging = path.join(root, "staging", yield* random.uuidV4().pipe(Effect.orDie));
        yield* Effect.gen(function* () {
          const fetched = yield* packages
            .fetch({
              source,
              locator: input.locator,
              skill: input.skill,
              staging,
            })
            .pipe(
              Effect.tapError((cause) =>
                isSkillManagerError(cause) &&
                cause.reason === "select-skill" &&
                cause.choices?.length
                  ? replace({
                      ...baseSkill,
                      status: "failed",
                      failure: cause.message,
                      failureReason: cause.reason,
                      choices: cause.choices,
                    })
                  : Effect.void,
              ),
            );
          const baseline = baselinePath(baseSkill.id, fetched.digest);
          if (!(yield* fs.exists(baseline))) yield* packages.inspect(fetched.directory, baseline);
          yield* storeImmutableVersion(
            SkillSyncStore.legacySkillIdToSkillId(baseSkill.id),
            fetched.directory,
            { expectedDigest: fetched.digest, label: fetched.version },
          );
          const date = yield* now;
          const next: ManagedSkill = {
            ...baseSkill,
            name: fetched.name,
            description: fetched.description,
            checkedAt: date,
            status: "ready",
            phase: "prepared",
            failure: null,
            failureReason: null,
            failureDiagnostics: null,
            availableDigest: fetched.digest,
            versions: [
              {
                digest: fetched.digest,
                createdAt: date,
                ...(fetched.version ? { label: fetched.version } : {}),
              },
            ],
          };
          yield* replace(next);
          yield* activate(next, fetched.digest, false, { changeKind: "manual" });
        }).pipe(
          Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
        );
        return;
      }
      default: {
        const skill = yield* get(input.id);
        const runningJobValue = yield* Ref.get(runningJob);
        switch (input.type) {
          case "cancel":
            yield* replace({
              ...skill,
              status: "ready",
              phase: "prepared",
              cancelledDigest: skill.availableDigest,
              failure: null,
              failureReason: null,
            });
            break;
          case "policy": {
            const clearedNeedsSource =
              (input.policy === "pinned" || input.policy === "manual") &&
              skill.failureReason === "needs-source";
            const nextPolicySkill: ManagedSkill = {
              ...skill,
              policy: input.policy,
              policyOrigin: "explicit",
              cancelledDigest: null,
              status:
                input.policy !== "automatic" && skill.status === "pending"
                  ? "ready"
                  : clearedNeedsSource && skill.status === "failed" && skill.activeDigest
                    ? "ready"
                    : skill.status,
              ...(clearedNeedsSource ? { failure: null, failureReason: null } : {}),
            };
            yield* replace(nextPolicySkill);
            yield* syncManagedSkillMetaOnly(nextPolicySkill);
            if (input.policy !== "automatic") {
              const finishedAt = yield* now;
              yield* saveJobs((jobs) =>
                jobs.map((job) =>
                  job.skillId === skill.id && job.status === "waiting"
                    ? { ...job, status: "cancelled", finishedAt }
                    : job,
                ),
              );
            }
            break;
          }
          case "select":
            yield* fetchVersion({ ...skill, requestedSkill: input.skill, choices: [] }, true);
            break;
          case "origin": {
            const source = current.sources.find((entry) => entry.id === input.sourceId);
            if (!source)
              return yield* new SkillManagerError({ operation: "origin", reason: "not-found" });
            if (source.kind === "local") {
              const real = yield* fs.realPath(input.locator);
              if (real.startsWith(root + path.sep))
                return yield* new SkillManagerError({
                  operation: "origin",
                  reason: "needs-source",
                });
            }
            const hasUnlinkedBindings = skill.bindings.some(
              (binding) => binding.status !== "linked",
            );
            const hasNonOriginFailureReason =
              skill.failureReason === "conflict" ||
              skill.failureReason === "local-changes" ||
              skill.failureReason === "target-disabled";
            const preserveNonOriginFailure = hasUnlinkedBindings || hasNonOriginFailureReason;
            const canRecoverReady =
              skill.status === "pending" ||
              (skill.status === "failed" &&
                skill.activeDigest !== null &&
                !preserveNonOriginFailure);
            const restoreBindingConflict = hasUnlinkedBindings && !hasNonOriginFailureReason;
            const nextOriginSkill: ManagedSkill = {
              ...skill,
              sourceId: source.id,
              sourceLabel: source.label,
              locator: input.locator,
              requestedSkill: input.skill,
              snapshotOnly: false,
              checkedAt: null,
              availableDigest: null,
              choices: [],
              ...(canRecoverReady
                ? {
                    status: "ready",
                    phase: "prepared",
                    failure: null,
                    failureReason: null,
                    failureDiagnostics: null,
                  }
                : restoreBindingConflict
                  ? {
                      failure:
                        "Some targets could not be linked. Resolve conflicts and retry the bindings.",
                      failureReason: "conflict",
                      failureDiagnostics: null,
                    }
                  : !preserveNonOriginFailure && skill.status !== "failed"
                    ? { failure: null, failureReason: null, failureDiagnostics: null }
                    : {}),
              cancelledDigest: null,
            };
            yield* replace(nextOriginSkill);
            yield* syncManagedSkillMetaOnly(nextOriginSkill);
            if (skill.status === "pending") {
              const finishedAt = yield* now;
              yield* saveJobs((jobs) =>
                jobs.map((job) =>
                  job.skillId === skill.id && job.status === "waiting"
                    ? {
                        ...job,
                        status: "cancelled",
                        finishedAt,
                        afterDigest: job.beforeDigest ?? null,
                      }
                    : job,
                ),
              );
            }
            break;
          }
          case "resolve": {
            if (!skill.activeDigest)
              return yield* new SkillManagerError({ operation: "resolve", reason: "not-found" });
            if (input.resolution === "upstream") {
              if ((skill.availableDigest ?? skill.activeDigest) !== input.digest)
                return yield* new SkillManagerError({
                  operation: "resolve",
                  reason: "candidate-changed",
                });
              if (yield* host.busy) {
                yield* replace({
                  ...skill,
                  availableDigest: input.digest,
                  status: "pending",
                  phase: "waiting",
                  failure: null,
                  failureReason: null,
                });
                return yield* new SkillManagerError({ operation: "resolve", reason: "busy" });
              }
              yield* activate(skill, input.digest, true);
            } else {
              const preserved = yield* packages.inspect(activePath(skill.id));
              if (preserved.digest !== input.digest)
                return yield* new SkillManagerError({
                  operation: "resolve",
                  reason: "candidate-changed",
                });
              const dest = baselinePath(skill.id, preserved.digest);
              if (!(yield* fs.exists(dest))) yield* packages.inspect(preserved.directory, dest);
              const next = {
                ...skill,
                policy: "pinned" as const,
                policyOrigin: "explicit" as const,
                versions: [
                  ...skill.versions.filter((version) => version.digest !== preserved.digest),
                  { digest: preserved.digest, createdAt: yield* now },
                ],
              };
              if (yield* host.busy) {
                yield* replace({
                  ...next,
                  availableDigest: preserved.digest,
                  status: "pending",
                  phase: "waiting",
                  failure: null,
                  failureReason: null,
                });
                return yield* new SkillManagerError({ operation: "resolve", reason: "busy" });
              }
              yield* activate(next, preserved.digest, true);
            }
            break;
          }
          case "unmanage":
            yield* unmanage(skill, input.restore);
            break;
          case "check":
            yield* fetchVersion(skill, skill.policy === "automatic");
            break;
          case "update": {
            const scheduled =
              current.jobs?.find((job) => job.id === runningJobValue)?.origin === "schedule";
            if (
              scheduled &&
              ((input.digest && input.digest !== skill.availableDigest) ||
                (skill.status !== "pending" &&
                  (skill.policy !== "automatic" ||
                    (input.digest &&
                      (skill.status !== "ready" ||
                        input.digest === skill.cancelledDigest ||
                        !current.sources.some(
                          (source) => source.id === skill.sourceId && source.enabled,
                        ))))))
            ) {
              yield* saveJobs((jobs) =>
                jobs.map((job) =>
                  job.id === runningJobValue ? { ...job, status: "cancelled" } : job,
                ),
              );
              break;
            }
            if (skill.policy === "pinned")
              return yield* new SkillManagerError({ operation: "update", reason: "pinned" });
            if (input.digest && input.digest !== skill.availableDigest)
              return yield* new SkillManagerError({
                operation: "update",
                reason: "candidate-changed",
              });
            if (scheduled && !input.digest && skill.status !== "pending")
              yield* fetchVersion(skill, true);
            else if (skill.availableDigest)
              yield* activate(
                scheduled ? skill : { ...skill, cancelledDigest: null },
                skill.availableDigest,
              );
            else if (skill.status === "pending" && skill.activeDigest)
              yield* activate(skill, skill.activeDigest);
            else yield* fetchVersion(skill, true);
            break;
          }
          case "rollback": {
            if (!skill.versions.some((version) => version.digest === input.digest))
              return yield* new SkillManagerError({ operation: "rollback", reason: "not-found" });
            yield* activate(
              { ...skill, policy: "pinned", policyOrigin: "explicit", cancelledDigest: null },
              input.digest,
              false,
              { changeKind: "manual" },
            );
            break;
          }
          case "remove":
            yield* remove(skill);
            break;
          case "configure": {
            const change = input.locationChange;
            const allowedGlobalBindings = yield* canLegacySkillHaveGlobalCliBindings(skill.id);
            const requestsGlobalBindings =
              change?.mode === "add" ||
              input.bindingScope === "all" ||
              (input.targetIds !== undefined && input.targetIds.length > 0);
            if (!allowedGlobalBindings && requestsGlobalBindings) {
              return yield* new SkillManagerError({
                operation: "configure",
                reason: "conflict",
                diagnostics: "Tag-scoped or out-of-scope skills cannot have global CLI bindings.",
              });
            }
            const registered = yield* allTargets;
            const scopeOnly =
              !change && input.targetIds === undefined && input.bindingScope !== undefined;
            const previousBindings = yield* Effect.forEach(skill.bindings, (binding) =>
              canonicalDirectory(binding.directory).pipe(
                Effect.map((directory) => ({ binding, directory })),
              ),
            );
            const previousDirSet = new Set(previousBindings.map((entry) => entry.directory));
            const targets = !allowedGlobalBindings
              ? []
              : scopeOnly
                ? input.bindingScope === "all"
                  ? [
                      ...new Map(
                        registered
                          .filter(
                            (target) =>
                              target.enabled !== false && !previousDirSet.has(target.directory),
                          )
                          .map((target) => [target.directory, target] as const),
                      ).values(),
                    ]
                  : []
                : yield* change
                    ? selectedTargets(registered, change.directories, "directory")
                    : selectedTargets(registered, input.targetIds ?? []);
            const selectedDirectories = new Set(targets.map((target) => target.directory));
            const retainedBindings = !allowedGlobalBindings
              ? []
              : change || scopeOnly
                ? previousBindings
                    .filter(({ directory }) => !selectedDirectories.has(directory))
                    .map(({ binding }) => binding)
                : [];
            const removedDirectories = new Set<string>();
            if (!scopeOnly || !allowedGlobalBindings) {
              for (const { binding, directory } of previousBindings)
                if (
                  !allowedGlobalBindings ||
                  (change
                    ? change.mode === "remove" && selectedDirectories.has(directory)
                    : !selectedDirectories.has(directory))
                ) {
                  const file = linkPath(skill, { ...binding, directory });
                  if ((yield* readLink(file)) === activePath(skill.id)) yield* fs.remove(file);
                  removedDirectories.add(binding.directory);
                  removedDirectories.add(directory);
                }
            }
            const nextBindingScope = !allowedGlobalBindings
              ? undefined
              : (input.bindingScope ?? skill.bindingScope);
            const nextExcludedDirectories = (() => {
              if (!allowedGlobalBindings || nextBindingScope !== "all") return [];
              if (scopeOnly) return [];
              if (change) {
                const nextSet = new Set(skill.excludedDirectories ?? []);
                for (const directory of selectedDirectories) {
                  if (change.mode === "remove") nextSet.add(directory);
                  else nextSet.delete(directory);
                }
                return [...nextSet];
              }
              return [
                ...new Set(
                  registered
                    .filter(
                      (target) =>
                        target.enabled !== false && !selectedDirectories.has(target.directory),
                    )
                    .map((target) => target.directory),
                ),
              ];
            })();
            const previousResult = current.jobs?.findLast(
              (job) =>
                job.skillId === skill.id && (job.status === "completed" || job.status === "failed"),
            );
            const recovered =
              skill.activeDigest &&
              (skill.failureReason === "target-disabled" ||
                (skill.failureReason === "needs-source" &&
                  !change &&
                  (input.policy === "pinned" || input.policy === "manual")) ||
                (skill.failureReason === "conflict" &&
                  retainedBindings.every((binding) => binding.status === "linked")) ||
                (previousResult?.status === "failed" &&
                  previousResult.input.type === "configure" &&
                  previousResult.reason === skill.failureReason &&
                  ["not-found", "busy", "io", "interrupted"].includes(skill.failureReason ?? "")));
            const { bindingScope: _existingBindingScope, ...skillWithoutBindingScope } = skill;
            const next: ManagedSkill = {
              ...skillWithoutBindingScope,
              ...(input.policy !== undefined
                ? { policy: input.policy, policyOrigin: "explicit" as const }
                : {}),
              ...(nextBindingScope !== undefined ? { bindingScope: nextBindingScope } : {}),
              excludedDirectories: nextExcludedDirectories,
              status: recovered && skill.status !== "pending" ? ("ready" as const) : skill.status,
              bindings: !allowedGlobalBindings
                ? []
                : [
                    ...retainedBindings,
                    ...(change?.mode === "remove"
                      ? []
                      : targets.map((target) => ({
                          ...previousBindings.find((entry) => entry.directory === target.directory)
                            ?.binding,
                          ...target,
                          status: "missing" as const,
                        }))),
                  ],
            };
            yield* replace(next);
            const linked =
              allowedGlobalBindings &&
              skill.activeDigest &&
              change?.mode !== "remove" &&
              (!scopeOnly || targets.length > 0)
                ? yield* syncBindings(next, change || scopeOnly ? selectedDirectories : undefined)
                : next;
            const failed =
              allowedGlobalBindings &&
              Boolean(skill.activeDigest) &&
              linked.bindings
                .slice(retainedBindings.length)
                .some((binding) => binding.status !== "linked");
            const configuredSkill: ManagedSkill = {
              ...linked,
              status: next.status === "pending" ? "pending" : failed ? "failed" : next.status,
              failure: failed
                ? "Some targets could not be linked. Resolve conflicts and retry the bindings."
                : recovered
                  ? null
                  : skill.failure,
              failureReason: failed ? "conflict" : recovered ? null : (skill.failureReason ?? null),
              failureDiagnostics: recovered ? null : (skill.failureDiagnostics ?? null),
            };
            yield* replace(configuredSkill);
            yield* syncLegacyBindingsToInstallation(
              configuredSkill,
              removedDirectories.size > 0 ? removedDirectories : undefined,
            ).pipe(Effect.ignore);
            yield* host.refresh(
              change || scopeOnly
                ? registered.filter((target) => selectedDirectories.has(target.directory))
                : [...skill.bindings, ...linked.bindings],
            );
            break;
          }
        }
      }
    }
  });
  const process = Effect.fn("SkillManager.process")(function* (id: string) {
    const job = yield* jobLock.withPermits(1)(
      Effect.gen(function* () {
        const queued = (yield* Ref.get(state)).jobs?.find((entry) => entry.id === id);
        if (!queued || queued.status !== "queued") return;
        yield* saveJobs((jobs) =>
          jobs.map((entry) => (entry.id === id ? { ...entry, status: "running" } : entry)),
        );
        return queued;
      }),
    );
    if (!job) return;
    const input = job.input;
    const skillId =
      "id" in input
        ? input.id
        : input.type === "install" || input.type === "adopt"
          ? id
          : undefined;
    const before = skillId
      ? (yield* Ref.get(state)).skills.find((skill) => skill.id === skillId)?.activeDigest
      : undefined;
    yield* Ref.set(runningJob, id);
    yield* Ref.set(operation, input.type);
    yield* saveJobs((jobs) =>
      jobs.map((entry) =>
        entry.id === id
          ? {
              ...entry,
              status: "running",
              ...(skillId ? { skillId } : {}),
              beforeDigest: before ?? null,
            }
          : entry,
      ),
    );
    yield* execute(input).pipe(
      Effect.matchEffect({
        onFailure: Effect.fn("SkillManager.recordFailure")(function* (cause) {
          const error = isSkillManagerError(cause)
            ? cause
            : new SkillManagerError({ operation: input.type, reason: "io", cause });
          // A rejected edit leaves the healthy skill intact; only the job and its caller fail.
          if (input.type === "edit") {
            const current = yield* Ref.get(state);
            yield* save({
              ...current,
              lastFailure: error.message,
              lastFailureReason: error.reason,
              lastFailureDiagnostics: error.diagnostics ?? null,
            });
            const finishedAt = yield* now;
            yield* saveJobs((jobs) =>
              jobs.map((entry) =>
                entry.id === id
                  ? {
                      ...entry,
                      input: compactJobInput(input),
                      status: "failed",
                      reason: error.reason,
                      ...(error.diagnostics ? { diagnostics: error.diagnostics } : {}),
                      finishedAt,
                    }
                  : entry,
              ),
            );
            const waiter = (yield* Ref.get(editWaiters)).get(id);
            if (waiter) yield* Deferred.fail(waiter, error);
            return;
          }
          if (
            (input.type === "copy" ||
              input.type === "resolve" ||
              (input.type === "adopt" && input.mode === "takeover")) &&
            error.reason === "busy"
          ) {
            yield* saveJobs((jobs) =>
              jobs.map((entry) =>
                entry.id === id
                  ? { ...entry, status: "waiting", finishedAt: null, reason: null }
                  : entry,
              ),
            );
            return;
          }
          const current = yield* Ref.get(state);
          const failedId = current.jobs?.find((entry) => entry.id === id)?.skillId ?? skillId;
          const attemptedAt = yield* now;
          yield* save({
            ...current,
            lastFailure: error.message,
            lastFailureReason: error.reason,
            lastFailureDiagnostics: error.diagnostics ?? null,
            skills: current.skills.map((skill) =>
              skill.id === failedId
                ? {
                    ...skill,
                    status:
                      error.reason === "busy" || error.reason === "pinned"
                        ? skill.status
                        : "failed",
                    failure: error.message,
                    failureReason: error.reason,
                    failureDiagnostics: error.diagnostics ?? null,
                    choices: error.choices ?? skill.choices ?? [],
                    lastAttemptAt: attemptedAt,
                  }
                : skill,
            ),
          });
          const finishedAt = yield* now;
          yield* saveJobs((jobs) =>
            jobs.map((entry) =>
              entry.id === id
                ? {
                    ...entry,
                    status: "failed",
                    reason: error.reason,
                    ...(error.diagnostics ? { diagnostics: error.diagnostics } : {}),
                    finishedAt,
                  }
                : entry,
            ),
          );
        }),
        onSuccess: Effect.fn("SkillManager.recordSuccess")(function* () {
          const completed = yield* Ref.get(state);
          const resultingId = completed.jobs?.find((entry) => entry.id === id)?.skillId ?? skillId;
          const resultingSkill = resultingId
            ? completed.skills.find((skill) => skill.id === resultingId)
            : undefined;
          const change = input.type === "configure" ? input.locationChange : undefined;
          const changeDirectories = change
            ? new Set(
                yield* Effect.forEach(change.directories, (directory) =>
                  canonicalDirectory(directory),
                ),
              )
            : undefined;
          const failed =
            input.type === "configure"
              ? change
                ? change.mode === "add" &&
                  Boolean(resultingSkill?.activeDigest) &&
                  (yield* Effect.forEach(resultingSkill?.bindings ?? [], (binding) =>
                    canonicalDirectory(binding.directory).pipe(
                      Effect.map(
                        (directory) =>
                          (changeDirectories?.has(directory) ?? false) &&
                          binding.status !== "linked",
                      ),
                    ),
                  )).some(Boolean)
                : resultingSkill?.failureReason === "conflict"
              : resultingSkill?.status === "failed";
          const waiting = input.type !== "configure" && resultingSkill?.status === "pending";
          const after =
            input.type === "configure" || input.type === "edit"
              ? resultingSkill?.activeDigest
              : (resultingSkill?.availableDigest ?? resultingSkill?.activeDigest);
          const finishedAt = yield* now;
          yield* saveJobs((jobs) =>
            jobs.map((entry) =>
              entry.id === id
                ? {
                    ...entry,
                    input: compactJobInput(input),
                    status:
                      entry.status === "cancelled"
                        ? "cancelled"
                        : failed
                          ? "failed"
                          : waiting
                            ? "waiting"
                            : "completed",
                    reason:
                      failed && entry.status !== "cancelled"
                        ? (resultingSkill?.failureReason ?? "io")
                        : entry.reason,
                    finishedAt: waiting && entry.status !== "cancelled" ? null : finishedAt,
                    afterDigest:
                      (entry.status === "cancelled" ? entry.beforeDigest : after) ?? null,
                  }
                : entry,
            ),
          );
          if (input.type === "edit") {
            const waiter = (yield* Ref.get(editWaiters)).get(id);
            if (waiter) {
              if (failed)
                yield* Deferred.fail(
                  waiter,
                  new SkillManagerError({
                    operation: "edit",
                    reason: resultingSkill?.failureReason ?? "conflict",
                    diagnostics: `Edited files were saved as ${resultingSkill?.activeDigest ?? "a new version"}, but not all target links could be updated. Resolve the conflicts and retry.`,
                  }),
                );
              else if (resultingSkill?.activeDigest)
                yield* Deferred.succeed(waiter, { digest: resultingSkill.activeDigest });
              else
                yield* Deferred.fail(
                  waiter,
                  new SkillManagerError({ operation: "edit", reason: "not-found" }),
                );
            }
          }
        }),
      }),
      Effect.ensuring(
        Ref.set(operation, null).pipe(
          Effect.andThen(Ref.set(runningJob, null)),
          Effect.andThen(
            Effect.gen(function* () {
              const cache = yield* Ref.get(batchFetchCache);
              if (cache.size === 0) return;
              const current = yield* Ref.get(state);
              const activeKeys = new Set<string>();
              for (const pending of current.jobs ?? []) {
                if (pending.status !== "queued" && pending.status !== "running") continue;
                const pendingInput = pending.input;
                if (!isFetchJobAction(pendingInput)) continue;
                const entry = current.skills.find((skill) => skill.id === pendingInput.id);
                if (entry) activeKeys.add(`${entry.sourceId}\0${entry.locator}`);
              }
              const stale: Array<{ key: string; staging: string }> = [];
              for (const [key, entry] of cache) {
                const separatorIndex = key.indexOf("\0");
                const baseKey = separatorIndex === -1 ? key : key.slice(separatorIndex + 1);
                if (!activeKeys.has(baseKey)) stale.push({ key, staging: entry.staging });
              }
              if (stale.length === 0) return;
              yield* Ref.update(batchFetchCache, (map) => {
                const next = new Map(map);
                for (const item of stale) next.delete(item.key);
                return next;
              });
              for (const item of stale) {
                yield* fs
                  .remove(item.staging, { recursive: true, force: true })
                  .pipe(Effect.ignore);
              }
            }).pipe(Effect.ignore),
          ),
          Effect.andThen(SubscriptionRef.update(revision, (n) => n + 1)),
        ),
      ),
      // Never leave an edit caller waiting if the job exits without recording a terminal state.
      Effect.ensuring(
        Effect.gen(function* () {
          const waiter = (yield* Ref.get(editWaiters)).get(id);
          if (!waiter) return;
          yield* Ref.update(editWaiters, (waiters) => {
            const next = new Map(waiters);
            next.delete(id);
            return next;
          });
          yield* Deferred.fail(
            waiter,
            new SkillManagerError({ operation: "edit", reason: "interrupted" }),
          ).pipe(Effect.ignore);
        }).pipe(Effect.ignore),
      ),
    );
    if (
      [
        "install",
        "adopt",
        "remove",
        "unmanage",
        "configure",
        "target.save",
        "target.remove",
        "target.configure",
      ].includes(input.type)
    )
      yield* refreshDiscovery;
  });
  const worker = yield* makeDrainableWorker(process);
  const enqueue = Effect.fn("SkillManager.enqueue")(
    function* (input: SkillMutation, origin: SkillJob["origin"] = "user") {
      const operations = input.type === "batch" ? input.operations : [input];
      if (operations.length === 0) return;
      yield* jobLock.withPermits(1)(
        Effect.gen(function* () {
          for (const action of operations) {
            if (action.type === "edit") yield* validateEditInput(action);
          }
          const seen = new Set<string>();
          const pendingJobs: Array<SkillJob> = [];
          const flushPendingJobs = Effect.gen(function* () {
            if (pendingJobs.length === 0) return;
            const batch = pendingJobs.splice(0, pendingJobs.length);
            yield* saveJobs((jobs) => [...jobs, ...batch]);
            for (const job of batch) yield* worker.enqueue(job.id);
          });
          for (let action of operations) {
            if (seen.has(actionKey(action))) continue;
            seen.add(actionKey(action));
            if (action.type === "cancel") {
              yield* flushPendingJobs;
              const adoptionId = action.id;
              const adoption = (yield* Ref.get(state)).jobs?.find(
                (job) =>
                  job.id === adoptionId &&
                  job.input.type === "adopt" &&
                  (job.status === "queued" || job.status === "waiting"),
              );
              if (adoption) {
                const finishedAt = yield* now;
                yield* saveJobs((jobs) =>
                  jobs.map((job) =>
                    job.id === adoption.id ? { ...job, status: "cancelled", finishedAt } : job,
                  ),
                );
                const skill = (yield* Ref.get(state)).skills.find(
                  (entry) => entry.id === adoption.skillId,
                );
                if (!skill) continue;
                action = { type: "cancel", id: skill.id };
              }
              const skillId = action.id;
              const finishedAt = yield* now;
              yield* saveJobs((jobs) =>
                jobs.map((job) =>
                  (job.status === "queued" ||
                    job.status === "running" ||
                    job.status === "waiting") &&
                  "id" in job.input &&
                  job.input.id === skillId &&
                  ["update", "check", "rollback", "resolve"].includes(job.input.type)
                    ? { ...job, status: "cancelled", finishedAt }
                    : job,
                ),
              );
            }
            const current = yield* Ref.get(state);
            const key = actionKey(action);
            if (
              current.jobs?.some(
                (job) =>
                  (job.status === "queued" ||
                    job.status === "running" ||
                    (job.status === "waiting" &&
                      (job.input.type === "adopt" ||
                        job.input.type === "copy" ||
                        job.input.type === "resolve"))) &&
                  actionKey(job.input) === key,
              )
            )
              continue;
            const job: SkillJob = {
              id: yield* random.uuidV4().pipe(Effect.orDie),
              input: action,
              origin,
              status: "queued",
              createdAt: yield* now,
              finishedAt: null,
              reason: null,
            };
            pendingJobs.push(job);
          }
          yield* flushPendingJobs;
        }),
      );
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "queue", reason: "io", cause }),
    ),
  );
  const startup = yield* Ref.get(state);
  for (const skill of startup.skills) {
    const policyOriginMissing = !skill.policyOrigin;
    const normalized: ManagedSkill = policyOriginMissing
      ? { ...skill, policyOrigin: "legacy" }
      : skill;
    if (normalized.adoptionState === "preparing") {
      const restored = yield* abortAdoption(normalized).pipe(Effect.result);
      if (restored._tag === "Failure")
        yield* replace({
          ...normalized,
          status: "failed",
          failureReason: "conflict",
          failure: skillFailureMessage("conflict"),
        });
      else if (
        policyOriginMissing &&
        (yield* Ref.get(state)).skills.some((entry) => entry.id === normalized.id)
      )
        yield* replace(normalized);
    } else if (normalized.pendingUnmanage) {
      if (policyOriginMissing) yield* replace(normalized);
      yield* enqueue(
        { type: "unmanage", id: normalized.id, restore: normalized.pendingUnmanage.restore },
        "recovery",
      );
    } else if (normalized.pendingActivation && !(yield* host.busy)) {
      const { pendingActivation, ...previous } = normalized;
      const linked = yield* switchActive({
        ...previous,
        activeDigest: pendingActivation.digest,
        workKey: pendingActivation.workKey,
        availableDigest: null,
      }).pipe(Effect.result);
      if (linked._tag === "Success")
        yield* replace({
          ...linked.success,
          status: linked.success.bindings.some((binding) => binding.status !== "linked")
            ? "failed"
            : "ready",
          phase: "prepared",
        });
      else
        yield* replace({
          ...normalized,
          status: "failed",
          failureReason: "interrupted",
          failure: skillFailureMessage("interrupted"),
        });
    } else if (normalized.status === "removing") {
      if (policyOriginMissing) yield* replace(normalized);
      yield* enqueue({ type: "remove", id: normalized.id }, "recovery");
    } else if (normalized.status === "fetching")
      yield* replace({
        ...normalized,
        status: "failed",
        failure: skillFailureMessage("interrupted"),
        failureReason: "interrupted",
      });
    else if (normalized.activeDigest && !(yield* host.busy)) {
      const result = yield* switchActive(normalized).pipe(Effect.result);
      if (result._tag === "Success") {
        const linked = result.success;
        const failed = linked.bindings.some((binding) => binding.status !== "linked");
        const updated: ManagedSkill = {
          ...linked,
          policyOrigin: linked.policyOrigin ?? "legacy",
          status:
            linked.availableDigest && linked.status === "pending"
              ? "pending"
              : failed
                ? "failed"
                : linked.status === "pending"
                  ? "ready"
                  : linked.failureReason === "conflict"
                    ? "ready"
                    : linked.status,
          failure: failed
            ? skillFailureMessage("conflict")
            : linked.failureReason === "conflict"
              ? null
              : linked.failure,
          failureReason: failed
            ? "conflict"
            : linked.failureReason === "conflict"
              ? null
              : (linked.failureReason ?? null),
        };
        const persisted =
          (yield* Ref.get(state)).skills.find((entry) => entry.id === normalized.id) ?? skill;
        if (!NodeUtil.isDeepStrictEqual(persisted, updated)) yield* replace(updated);
      } else if (policyOriginMissing) {
        const persisted = (yield* Ref.get(state)).skills.find(
          (entry) => entry.id === normalized.id,
        );
        if (!persisted?.policyOrigin) yield* replace(normalized);
      }
    } else if (policyOriginMissing) yield* replace(normalized);
  }
  if (!(yield* host.busy)) {
    yield* reconcileAllSkills().pipe(
      Effect.catch((cause) => Effect.logWarning("Skill startup reconcile failed", cause)),
    );
  }
  for (const job of (yield* Ref.get(state)).jobs ?? []) {
    if (job.status !== "running" || job.input.type !== "copy") continue;
    const input = job.input;
    const target = path.join(input.directory, input.name);
    const stat = yield* fs.lstat(target).pipe(Effect.option);
    if (stat._tag === "None" || stat.value.type !== "Directory") continue;
    const matches = yield* packages.inspect(target).pipe(
      Effect.flatMap((pkg) => packages.matchesDigest(pkg, input.digest)),
      Effect.orElseSucceed(() => false),
    );
    if (matches) yield* commitCopiedOrigin(input, input.directory);
  }
  const recoveredAt = yield* now;
  yield* saveJobs((jobs) =>
    jobs.map((job) =>
      job.status === "running"
        ? {
            ...job,
            input: compactJobInput(job.input),
            status: "failed",
            reason: "interrupted",
            finishedAt: recoveredAt,
          }
        : job,
    ),
  );
  for (const job of (yield* Ref.get(state)).jobs ?? [])
    if (job.status === "queued") yield* worker.enqueue(job.id);
  const tick = Effect.gen(function* () {
    const busy = yield* host.busy;
    if (!busy) {
      yield* jobLock.withPermits(1)(
        Effect.gen(function* () {
          const catalog = yield* Ref.get(state);
          const staleWaitingIds = new Set<string>();
          const waiting: SkillJob[] = [];
          for (const job of catalog.jobs ?? []) {
            if (job.status !== "waiting") continue;
            if (
              (job.input.type === "copy" ||
                (job.input.type === "adopt" && job.input.mode === "takeover")) &&
              !catalog.skills.some((skill) => skill.id === job.skillId)
            ) {
              waiting.push(job);
            } else if (job.input.type === "resolve") {
              const skill = catalog.skills.find((entry) => entry.id === job.skillId);
              if (skill && (skill.status === "pending" || skill.failureReason === "local-changes"))
                waiting.push(job);
              else staleWaitingIds.add(job.id);
            }
          }
          if (staleWaitingIds.size || waiting.length) {
            const requeueIds = new Set(waiting.map((job) => job.id));
            const finishedAt = yield* now;
            yield* saveJobs((jobs) =>
              jobs.map((job) =>
                staleWaitingIds.has(job.id)
                  ? { ...job, status: "cancelled", finishedAt }
                  : requeueIds.has(job.id)
                    ? { ...job, status: "queued", finishedAt: null }
                    : job,
              ),
            );
            for (const job of waiting) yield* worker.enqueue(job.id);
          }
        }),
      );
      const gcSnapshot = yield* Ref.get(state);
      const idleForGc =
        (yield* Ref.get(runningJob)) === null &&
        !(gcSnapshot.jobs ?? []).some((job) => job.status === "queued" || job.status === "running");
      const gcTime = yield* Clock.currentTimeMillis;
      const lastGc = yield* Ref.get(lastGcAt);
      const gcDue =
        (yield* Ref.get(gcDirty)) ||
        lastGc === null ||
        gcTime - lastGc >= STORAGE_GC_FALLBACK_INTERVAL_MS;
      if (idleForGc && gcDue) {
        // Clear before collecting so mutations racing the GC re-mark it dirty.
        yield* Ref.set(gcDirty, false);
        yield* syncLock.withPermits(1)(
          Effect.gen(function* () {
            const [definitions, installations, revokedCleanupSkillIds, leaseSnapshot] =
              yield* Effect.all([
                syncStore.listDefinitions.pipe(
                  Effect.orElseSucceed(() => [] as ReadonlyArray<SkillDefinition>),
                ),
                syncStore.listInstallations.pipe(
                  Effect.orElseSucceed(() => [] as ReadonlyArray<SkillInstallation>),
                ),
                syncStore.listRevokedCleanupSkillIds.pipe(
                  Effect.orElseSucceed(() => [] as ReadonlyArray<SkillId>),
                ),
                projectionRegistry.leaseSnapshot,
              ]);
            const installationBySkillId = new Map(
              installations.map((inst) => [inst.skillId, inst] as const),
            );
            const gcResult = yield* storageGc
              .collect({
                root,
                skills: (yield* Ref.get(state)).skills,
                definitions,
                installations,
                revokedCleanupSkillIds,
                activeLeasedVersions: leaseSnapshot.activeVersions,
                activeLeasedProjections: leaseSnapshot.activeProjections,
                projectionReleasedAt: leaseSnapshot.projectionReleasedAt,
              })
              .pipe(
                Effect.onInterrupt(() => Effect.sync(() => invalidateReleaseCache())),
                Effect.orElseSucceed(() => ({
                  removedWorking: 0,
                  removedVersions: 0,
                  removedStaging: 0,
                  removedProjections: 0,
                  trimmedVersions: new Map<string, ManagedSkill["versions"]>(),
                  trimmedInstallationVersions: new Map<SkillId, ReadonlyArray<SkillDigest>>(),
                  cleanedRevokedSkillIds: [] as ReadonlyArray<SkillId>,
                })),
              );
            yield* Ref.set(lastGcAt, gcTime);
            if (gcResult.removedVersions > 0) {
              invalidateReleaseCache();
            }
            if (gcResult.trimmedVersions.size > 0) {
              const latest = yield* Ref.get(state);
              yield* save(
                {
                  ...latest,
                  skills: latest.skills.map((skill) => {
                    const trimmed = gcResult.trimmedVersions.get(skill.id);
                    return trimmed ? { ...skill, versions: trimmed } : skill;
                  }),
                },
                { markGcDirty: false },
              );
            }
            let trimmedAnyInstallation = false;
            for (const [skillId, trimmedLocalVersions] of gcResult.trimmedInstallationVersions) {
              const snapshotInst = installationBySkillId.get(skillId);
              if (snapshotInst === undefined) continue;
              const keptAtGc = new Set(trimmedLocalVersions);
              const nextLocalVersions = snapshotInst.localVersions.filter((digest) =>
                keptAtGc.has(digest),
              );
              if (nextLocalVersions.length !== snapshotInst.localVersions.length) {
                const saved = yield* syncStore
                  .saveInstallation({ ...snapshotInst, localVersions: nextLocalVersions })
                  .pipe(
                    Effect.as(true),
                    Effect.orElseSucceed(() => false),
                  );
                if (saved) trimmedAnyInstallation = true;
              }
            }
            if (trimmedAnyInstallation) {
              yield* bumpSyncedRevision;
            }
            for (const revokedSkillId of gcResult.cleanedRevokedSkillIds) {
              yield* syncStore.clearRevokedCleanup(revokedSkillId).pipe(Effect.ignore);
            }
            if (revokedCleanupSkillIds.length > gcResult.cleanedRevokedSkillIds.length) {
              yield* Ref.set(gcDirty, true);
            }
          }),
        );
      }
    }
    const current = yield* Ref.get(state);
    const time = yield* Clock.currentTimeMillis;
    const meituanEnabled = (yield* settings.getSettings).meituanIntegrationEnabled;
    const sourcesById = new Map(current.sources.map((entry) => [entry.id, entry] as const));
    const checkElapsedMs = (skill: ManagedSkill) =>
      time -
      Math.max(
        skill.checkedAt ? Date.parse(skill.checkedAt) : 0,
        skill.lastAttemptAt ? Date.parse(skill.lastAttemptAt) : 0,
      );
    const isDailyCheckEligible = (skill: ManagedSkill, source: SkillSource | undefined) =>
      (skill.policy === "automatic" || skill.policy === "notify") &&
      skill.activeDigest !== null &&
      skill.status !== "fetching" &&
      source?.enabled === true;
    const dueShareableRepos = new Set<string>();
    for (const skill of current.skills) {
      if (skill.status === "pending" && skill.availableDigest) continue;
      const source = sourcesById.get(skill.sourceId);
      if (
        skill.snapshotOnly ||
        !source ||
        (source.kind === "mtskills" && (!meituanEnabled || !source.enabled))
      )
        continue;
      if (
        isDailyCheckEligible(skill, source) &&
        canShareRepoFetch(source, skill.locator) &&
        checkElapsedMs(skill) >= SCHEDULE_CHECK_INTERVAL_MS
      ) {
        dueShareableRepos.add(`${source.id}\0${skill.locator}`);
      }
    }
    const scheduledEntries: Array<SkillAction | { readonly groupKey: string }> = [];
    const groupedFetches = new Map<string, Array<SkillAction>>();
    for (const skill of current.skills) {
      if (skill.status === "pending" && skill.availableDigest) {
        const hasPendingResolve = (current.jobs ?? []).some(
          (job) =>
            job.skillId === skill.id &&
            job.input.type === "resolve" &&
            (job.status === "queued" || job.status === "running" || job.status === "waiting"),
        );
        if (!hasPendingResolve && !(yield* host.busy))
          scheduledEntries.push(
            skill.policy === "pinned"
              ? { type: "rollback", id: skill.id, digest: skill.availableDigest }
              : { type: "update", id: skill.id, digest: skill.availableDigest },
          );
        continue;
      }
      const source = sourcesById.get(skill.sourceId);
      if (
        skill.snapshotOnly ||
        (source?.kind === "mtskills" && (!meituanEnabled || !source.enabled))
      )
        continue;
      const elapsedMs = checkElapsedMs(skill);
      const shareKey =
        source !== undefined && canShareRepoFetch(source, skill.locator)
          ? `${source.id}\0${skill.locator}`
          : null;
      if (
        isDailyCheckEligible(skill, source) &&
        (elapsedMs >= SCHEDULE_CHECK_INTERVAL_MS ||
          (shareKey !== null &&
            dueShareableRepos.has(shareKey) &&
            elapsedMs >= SCHEDULE_CHECK_INTERVAL_MS - SCHEDULE_BATCH_COALESCE_LEAD_MS))
      ) {
        const action: SkillAction = {
          type: skill.policy === "automatic" ? "update" : "check",
          id: skill.id,
        };
        if (shareKey !== null) {
          const group = groupedFetches.get(shareKey);
          if (group !== undefined) {
            group.push(action);
          } else {
            groupedFetches.set(shareKey, [action]);
            scheduledEntries.push({ groupKey: shareKey });
          }
        } else {
          scheduledEntries.push(action);
        }
      } else if (
        skill.policy === "automatic" &&
        skill.status === "ready" &&
        skill.availableDigest &&
        skill.availableDigest !== skill.cancelledDigest &&
        source?.enabled &&
        (skill.bindings.length === 0 || !(yield* host.busy))
      ) {
        scheduledEntries.push({ type: "update", id: skill.id, digest: skill.availableDigest });
      }
    }
    const scheduledOperations: Array<SkillAction> = [];
    for (const entry of scheduledEntries) {
      if ("groupKey" in entry) {
        scheduledOperations.push(...(groupedFetches.get(entry.groupKey) ?? []));
      } else {
        scheduledOperations.push(entry);
      }
    }
    if (scheduledOperations.length > 0) {
      yield* enqueue({ type: "batch", operations: scheduledOperations }, "schedule");
    }
  }).pipe(Effect.catch((cause) => Effect.logWarning("Skill update scheduling failed", cause)));
  const settingsChanges = yield* settings.subscribeChanges;
  const knownHostTargets = yield* Ref.make(
    yield* hostTargetSummary.pipe(
      Effect.orElseSucceed(() => ({ directories: new Set<string>(), signature: "" })),
    ),
  );
  yield* settingsChanges.pipe(
    Stream.runForEach(() =>
      Effect.gen(function* () {
        const previous = yield* Ref.get(knownHostTargets);
        const next = yield* hostTargetSummary;
        if (next.signature === previous.signature) return;
        yield* Ref.set(knownHostTargets, next);
        const newlyAdded = [...next.directories].filter((dir) => !previous.directories.has(dir));
        if (newlyAdded.length) {
          const current = yield* Ref.get(state);
          if (
            current.targetSettings?.some(
              (setting) => setting.state === "removed" && newlyAdded.includes(setting.directory),
            )
          ) {
            yield* save({
              ...current,
              targetSettings: (current.targetSettings ?? []).filter(
                (setting) =>
                  !(setting.state === "removed" && newlyAdded.includes(setting.directory)),
              ),
            });
          }
        }
        yield* reconcileAllSkills();
        yield* refreshDiscovery;
      }).pipe(Effect.catch((cause) => Effect.logWarning("Skill target sync failed", cause))),
    ),
    Effect.forkScoped,
  );
  yield* refreshDiscovery;
  yield* tick.pipe(Effect.repeat(Schedule.spaced("1 minute")), Effect.forkScoped);
  const snapshot = Effect.gen(function* () {
    const current = yield* Ref.get(state);
    const populated = yield* Ref.get(populatedTargets);
    const { active: targets, removed: removedTargets } = yield* resolveTargets;
    const directories = new Map(
      yield* Effect.forEach(
        new Set(
          current.skills.flatMap((skill) => skill.bindings.map((binding) => binding.directory)),
        ),
        (directory) =>
          canonicalDirectory(directory).pipe(
            Effect.map((canonical) => [directory, canonical] as const),
          ),
      ),
    );
    return {
      ...current,
      incrementalLocationChanges: true,
      ...(current.jobs && {
        jobs: current.jobs.map((job) => {
          // Edit jobs carry whole file bodies until they finish; never echo those on the wire.
          const compacted = compactJobInput(job.input);
          if (compacted.type !== "configure")
            return compacted === job.input ? job : { ...job, input: compacted };
          const input = compacted;
          if (!input.locationChange && input.policy !== undefined && input.targetIds !== undefined)
            return job;
          const directories = input.locationChange?.directories;
          const skill = current.skills.find((entry) => entry.id === input.id);
          // Older clients decode location and scope jobs as full configure requests in the history.
          return {
            ...job,
            input: {
              ...input,
              policy: input.policy ?? skill?.policy ?? "automatic",
              targetIds:
                input.targetIds ??
                (directories
                  ? targets
                      .filter((target) => directories.includes(target.directory))
                      .map((target) => target.id)
                  : (skill?.bindings.map((binding) => binding.id) ?? [])),
            },
          };
        }),
      }),
      skills: current.skills.map((skill) => {
        skill = {
          ...skill,
          bindings: skill.bindings.map((binding) => ({
            ...binding,
            directory: directories.get(binding.directory) ?? binding.directory,
          })),
        };
        if (skill.failureReason === "needs-source") {
          skill = {
            ...skill,
            failureReason: null,
            failure: null,
            status: skill.status === "failed" && skill.activeDigest ? "ready" : skill.status,
          };
        }
        if (!skill.failureReason && (skill.policy === "automatic" || skill.policy === "notify")) {
          if (skill.snapshotOnly) return { ...skill, failureReason: "needs-source" as const };
          if (current.sources.some((source) => source.id === skill.sourceId && !source.enabled))
            return { ...skill, failureReason: "source-disabled" as const };
        }
        return skill;
      }),
      operation: yield* Ref.get(operation),
      targets: targets.map((target) => ({
        ...target,
        hasSkills: populated.has(target.directory),
      })),
      ...(removedTargets.length ? { removedTargets } : {}),
      discovered: yield* Ref.get(discoveries),
      scannedAt: (yield* Ref.get(scannedAt)) ?? (yield* now),
    };
  }).pipe(
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "snapshot", reason: "io", cause }),
    ),
  );
  const syncSummary = Effect.gen(function* () {
    const definitions = yield* syncStore.listDefinitions;
    return definitions.map((definition): SkillSyncSummaryItem => ({
      skillId: definition.id,
      maxClock: maxSkillDefinitionClock(definition),
      desiredDigest: definition.desiredRelease.value.digest,
      deletedAt: definition.deleted.value,
    }));
  }).pipe(Effect.withSpan("SkillManager.syncSummary"));

  const getSyncedDefinition = Effect.fn("SkillManager.getSyncedDefinition")(function* (
    skillId: SkillId,
  ) {
    return yield* syncStore.getDefinition(skillId);
  });

  const listSyncedState = Effect.gen(function* () {
    const { definitions, installations } = yield* syncLock.withPermits(1)(
      Effect.gen(function* () {
        const definitions = yield* syncStore.listDefinitions;
        const rawInstallations = yield* syncStore.listInstallations;
        const detectedInstallations = yield* Effect.forEach(
          rawInstallations,
          detectInstallationLocalModifications,
        );
        const definitionsById = new Map(definitions.map((def) => [def.id, def] as const));
        const legacyBySkillId = new Map(
          (yield* Ref.get(state)).skills.map(
            (entry) => [SkillSyncStore.legacySkillIdToSkillId(entry.id), entry] as const,
          ),
        );
        const installations = detectedInstallations.map((inst) => {
          const legacySkill = legacyBySkillId.get(inst.skillId);
          if (legacySkill === undefined || legacySkill.bindings.length === 0) return inst;
          const def = definitionsById.get(inst.skillId) ?? null;
          const mirrored = mirrorLegacyBindingsToCliExports(
            legacySkill,
            legacySkill.activeDigest ?? inst.installedDigest,
            inst.cliExports,
            canHaveGlobalCliBindings(def),
          );
          return mirrored.length === inst.cliExports.length &&
            NodeUtil.isDeepStrictEqual(mirrored, inst.cliExports)
            ? inst
            : { ...inst, cliExports: mirrored };
        });
        return { definitions, installations };
      }),
    );
    const releasePairs = new Map<
      string,
      { readonly skillId: SkillId; readonly digest: SkillDigest }
    >();
    for (const def of definitions) {
      if (def.deleted.value !== null) continue;
      const digest = def.desiredRelease.value.digest;
      releasePairs.set(`${def.id}\0${digest}`, { skillId: def.id, digest });
    }
    for (const inst of installations) {
      if (inst.installedDigest !== null) {
        releasePairs.set(`${inst.skillId}\0${inst.installedDigest}`, {
          skillId: inst.skillId,
          digest: inst.installedDigest,
        });
      }
      if (inst.actualDigest !== null) {
        releasePairs.set(`${inst.skillId}\0${inst.actualDigest}`, {
          skillId: inst.skillId,
          digest: inst.actualDigest,
        });
      }
    }
    const resolvedReleases = yield* Effect.forEach(
      [...releasePairs.values()],
      (pair) => readOrCacheRelease(pair.skillId, pair.digest),
      { concurrency: 8 },
    );
    const releases = resolvedReleases.filter(
      (release): release is SkillRelease => release !== null,
    );
    return {
      environmentId,
      definitions,
      installations,
      releases,
    } satisfies SkillSyncedState;
  }).pipe(
    Effect.withSpan("SkillManager.listSyncedState"),
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "listSyncedState", reason: "io", cause }),
    ),
  );

  const applyRemoteDefinitions = Effect.fn("SkillManager.applyRemoteDefinitions")(
    function* (input: ApplyRemoteDefinitionsInput) {
      const outcome = yield* syncLock.withPermits(1)(
        Effect.gen(function* () {
          const incomingClocks: Array<SkillDefinition["meta"]["clock"]> = [];
          for (const def of input.definitions) {
            incomingClocks.push(
              def.meta.clock,
              def.desiredRelease.clock,
              def.propagation.clock,
              def.scope.clock,
              def.deleted.clock,
            );
          }
          for (const revocation of input.revocations ?? []) {
            incomingClocks.push(revocation.clock);
          }
          const { clockSkewWarnings } = yield* syncStore.observeClocks(
            incomingClocks,
            environmentId,
          );

          const localBefore = yield* syncStore.listDefinitions;
          const localById = new Map(localBefore.map((def) => [def.id, def] as const));
          const revokedSkillIds: Array<SkillId> = [];
          const revokedSet = new Set<SkillId>();
          const refreshedDirs = new Set<string>();
          const revokedLegacyIds = new Set<string>();

          for (const revocation of input.revocations ?? []) {
            const existingDef = localById.get(revocation.skillId);
            if (
              existingDef === undefined ||
              compareSkillClocks(revocation.clock, existingDef.propagation.clock) < 0
            ) {
              continue;
            }
            const existingInst = yield* syncStore.getInstallation(revocation.skillId);
            if (existingInst !== null) {
              const checkedInst = yield* detectInstallationLocalModifications(existingInst);
              if (
                checkedInst.status === "local-modified" &&
                checkedInst.actualDigest !== null &&
                checkedInst.actualDigest !== checkedInst.installedDigest
              ) {
                const draftDir = versionPath(checkedInst.skillId, checkedInst.actualDigest);
                if (yield* fs.exists(path.join(draftDir, "SKILL.md"))) {
                  const backup = path.join(
                    root,
                    "backups",
                    "revoked",
                    checkedInst.skillId,
                    yield* random.uuidV4().pipe(Effect.orDie),
                  );
                  yield* fs.makeDirectory(path.dirname(backup), { recursive: true });
                  yield* packages.inspect(draftDir, backup);
                }
              }
              const revokedExports = yield* revokeInstallationCliExports(
                revocation.skillId,
                checkedInst,
                "disabled",
                "revoked",
              );
              for (const dir of revokedExports.touchedDirectories) refreshedDirs.add(dir);
              yield* syncStore.deleteInstallation(revocation.skillId);
            }

            const purged = yield* purgeLegacySkillsForSkill(revocation.skillId, "revoked");
            for (const dir of purged.touchedDirs) refreshedDirs.add(dir);
            for (const legacyId of purged.removedLegacyIds) revokedLegacyIds.add(legacyId);

            yield* syncStore.deleteDefinition(revocation.skillId);
            const keptLeased = yield* pruneSkillVersionsOnDisk(
              revocation.skillId,
              purged.extraLegacyDirIds,
            );
            if (keptLeased) {
              yield* syncStore.markRevokedForCleanup(revocation.skillId, revocation.revokedAt);
            } else {
              yield* syncStore.clearRevokedCleanup(revocation.skillId);
            }

            localById.delete(revocation.skillId);
            revokedSkillIds.push(revocation.skillId);
            revokedSet.add(revocation.skillId);
          }

          if (revokedLegacyIds.size > 0) {
            const latestCatalog = yield* Ref.get(state);
            const remainingSkills = latestCatalog.skills.filter(
              (entry) => !revokedLegacyIds.has(entry.id),
            );
            if (remainingSkills.length !== latestCatalog.skills.length) {
              yield* save({ ...latestCatalog, skills: remainingSkills });
            }
          }

          const remainingLocal = Array.from(localById.values());
          const incomingDefinitions = input.definitions.filter((def) => !revokedSet.has(def.id));
          const mergedResult = mergeSkillDefinitions(remainingLocal, incomingDefinitions);
          if (mergedResult.changed.length > 0) {
            yield* syncStore.upsertDefinitions(mergedResult.changed);
          }

          const mergedById = new Map(mergedResult.merged.map((def) => [def.id, def] as const));
          const conflictsBySkillId = new Map<SkillId, Array<SkillReleaseConflict>>();
          for (const conflict of mergedResult.conflicts) {
            const list = conflictsBySkillId.get(conflict.skillId);
            if (list === undefined) {
              conflictsBySkillId.set(conflict.skillId, [conflict]);
            } else {
              list.push(conflict);
            }
          }
          const affectedDefsById = new Map<SkillId, SkillDefinition>();
          for (const def of mergedResult.changed) {
            affectedDefsById.set(def.id, def);
          }
          for (const conflict of mergedResult.conflicts) {
            const def = mergedById.get(conflict.skillId);
            if (def !== undefined) affectedDefsById.set(def.id, def);
          }
          const nowIso = IsoDateTime.make(yield* now);

          for (const def of affectedDefsById.values()) {
            const rawInst = yield* syncStore.getInstallation(def.id);
            const checkedInst =
              rawInst === null ? null : yield* detectInstallationLocalModifications(rawInst);

            if (def.deleted.value !== null) {
              if (checkedInst !== null) {
                if (
                  checkedInst.status === "local-modified" &&
                  checkedInst.actualDigest !== null &&
                  checkedInst.actualDigest !== checkedInst.installedDigest
                ) {
                  const draftDir = versionPath(checkedInst.skillId, checkedInst.actualDigest);
                  if (yield* fs.exists(path.join(draftDir, "SKILL.md"))) {
                    const backup = path.join(
                      root,
                      "backups",
                      "deleted",
                      checkedInst.skillId,
                      yield* random.uuidV4().pipe(Effect.orDie),
                    );
                    yield* fs.makeDirectory(path.dirname(backup), { recursive: true });
                    yield* packages.inspect(draftDir, backup);
                  }
                }
                const revoked = yield* revokeInstallationCliExports(
                  def.id,
                  checkedInst,
                  "disabled",
                  "deleted",
                );
                for (const dir of revoked.touchedDirectories) refreshedDirs.add(dir);
                yield* syncStore.deleteInstallation(def.id);
              }
              const purged = yield* purgeLegacySkillsForSkill(def.id, "deleted");
              for (const dir of purged.touchedDirs) refreshedDirs.add(dir);
              if (purged.removedLegacyIds.size > 0) {
                const latestCatalog = yield* Ref.get(state);
                const remainingSkills = latestCatalog.skills.filter(
                  (entry) => !purged.removedLegacyIds.has(entry.id),
                );
                if (remainingSkills.length !== latestCatalog.skills.length) {
                  yield* save({ ...latestCatalog, skills: remainingSkills });
                }
              }
              yield* pruneSkillVersionsOnDisk(def.id, purged.extraLegacyDirIds);
              continue;
            }

            const allowedHere = isAllowedOnThisEnvironment(def);
            const desiredDigest = def.desiredRelease.value.digest;
            const baseInst: SkillInstallation = checkedInst ?? {
              skillId: def.id,
              environmentId,
              installedDigest: null,
              actualDigest: null,
              availableUpstreamDigest: null,
              status: allowedHere ? "waiting-transfer" : "not-in-scope",
              failureReason: null,
              failureDetail: null,
              localVersions: [],
              cliExports: [],
              lastSyncedAt: nowIso,
            };

            if (!allowedHere) {
              const revoked = yield* revokeInstallationCliExports(def.id, baseInst, "disabled");
              for (const dir of revoked.touchedDirectories) refreshedDirs.add(dir);
              const legacyTouched = yield* revokeLegacyBindingsForSkill(def.id, "cli-exports");
              for (const dir of legacyTouched) refreshedDirs.add(dir);
              const reconciled = yield* evaluateInstallationLocalModifications({
                ...baseInst,
                cliExports: revoked.cliExports,
              });
              yield* syncStore.saveInstallation({
                ...reconciled,
                availableUpstreamDigest: desiredDigest,
                status: "not-in-scope",
                cliExports: revoked.cliExports,
                lastSyncedAt: nowIso,
              });
              continue;
            }

            if (baseInst.status === "metadata-only") {
              yield* syncStore.saveInstallation({
                ...baseInst,
                availableUpstreamDigest: desiredDigest,
                lastSyncedAt: nowIso,
              });
              continue;
            }

            let effectiveInst = baseInst;
            if (def.scope.value.tags.mode !== "all") {
              const revoked = yield* revokeInstallationCliExports(
                def.id,
                effectiveInst,
                "skipped-tag-scoped",
              );
              for (const dir of revoked.touchedDirectories) refreshedDirs.add(dir);
              const legacyTouched = yield* revokeLegacyBindingsForSkill(def.id, "cli-exports");
              for (const dir of legacyTouched) refreshedDirs.add(dir);
              effectiveInst = yield* evaluateInstallationLocalModifications({
                ...effectiveInst,
                cliExports: revoked.cliExports,
              });
            }

            const skillConflicts = conflictsBySkillId.get(def.id) ?? [];
            const hasUnresolvedConflict =
              effectiveInst.status === "version-conflict" ||
              (effectiveInst.status !== "local-modified" &&
                (effectiveInst.conflictDigests?.length ?? 0) > 0);
            const isLocalModified = effectiveInst.status === "local-modified";
            const desiredExistsLocally = yield* fs.exists(
              path.join(versionPath(def.id, desiredDigest), "SKILL.md"),
            );

            if (skillConflicts.length > 0 || hasUnresolvedConflict) {
              const conflictDigests = Array.from(
                new Set([
                  ...(effectiveInst.conflictDigests ?? []),
                  ...skillConflicts.flatMap((entry) => [entry.winnerDigest, entry.loserDigest]),
                ]),
              );
              const localVersions = Array.from(
                new Set([
                  ...effectiveInst.localVersions,
                  ...(desiredExistsLocally ? [desiredDigest] : []),
                  ...(effectiveInst.installedDigest ? [effectiveInst.installedDigest] : []),
                ]),
              );
              yield* syncStore.saveInstallation({
                ...effectiveInst,
                availableUpstreamDigest:
                  desiredDigest === effectiveInst.installedDigest ? null : desiredDigest,
                status: "version-conflict",
                conflictDigests,
                localVersions,
                lastSyncedAt: nowIso,
              });
              continue;
            }

            if (isLocalModified) {
              const localVersions = Array.from(
                new Set([
                  ...effectiveInst.localVersions,
                  ...(desiredExistsLocally ? [desiredDigest] : []),
                ]),
              );
              yield* syncStore.saveInstallation({
                ...effectiveInst,
                availableUpstreamDigest:
                  desiredDigest === effectiveInst.installedDigest ? null : desiredDigest,
                status: "local-modified",
                localVersions,
                lastSyncedAt: nowIso,
              });
              continue;
            }

            if (desiredExistsLocally) {
              yield* readOrCacheRelease(
                def.id,
                desiredDigest,
                def.desiredRelease.value.versionLabel,
              );
              const refreshed =
                def.scope.value.tags.mode === "all" &&
                effectiveInst.installedDigest !== desiredDigest
                  ? yield* refreshActiveCliExports(def.id, def, effectiveInst, desiredDigest)
                  : { cliExports: effectiveInst.cliExports, touchedDirectories: [] };
              for (const dir of refreshed.touchedDirectories) refreshedDirs.add(dir);
              const localVersions = Array.from(
                new Set([...effectiveInst.localVersions, desiredDigest]),
              );
              yield* syncStore.saveInstallation({
                ...effectiveInst,
                installedDigest: desiredDigest,
                actualDigest: desiredDigest,
                availableUpstreamDigest: null,
                status: "installed",
                localVersions,
                cliExports: refreshed.cliExports,
                lastSyncedAt: nowIso,
              });
            } else {
              yield* syncStore.saveInstallation({
                ...effectiveInst,
                availableUpstreamDigest: desiredDigest,
                status: "waiting-transfer",
                lastSyncedAt: nowIso,
              });
            }
          }

          if (refreshedDirs.size > 0) {
            const registered = yield* allTargets;
            const affectedTargets = registered.filter((target) =>
              refreshedDirs.has(target.directory),
            );
            if (affectedTargets.length > 0) yield* host.refresh(affectedTargets);
          }
          if (
            mergedResult.changed.length > 0 ||
            mergedResult.conflicts.length > 0 ||
            revokedSkillIds.length > 0
          ) {
            yield* Ref.set(gcDirty, true);
            yield* SubscriptionRef.update(revision, (n) => n + 1);
            yield* bumpSyncedRevision;
          }

          const previousPropagations = new Map<SkillId, SkillPropagationPolicy>();
          for (const def of mergedResult.changed) {
            const prior = localById.get(def.id);
            if (
              prior !== undefined &&
              compareSkillClocks(prior.propagation.clock, def.propagation.clock) !== 0
            ) {
              previousPropagations.set(def.id, prior.propagation.value);
            }
          }

          if (mergedResult.changed.length > 0) {
            yield* publishSyncDelta({
              changed: { definitions: mergedResult.changed },
              ...(previousPropagations.size > 0 ? { previousPropagations } : {}),
              ...(input.sourcePeerEnvironmentId !== undefined
                ? { sourcePeerEnvironmentId: input.sourcePeerEnvironmentId }
                : {}),
            });
          }

          return {
            result: {
              merged: mergedResult.merged,
              changed: mergedResult.changed,
              conflicts: mergedResult.conflicts,
              revokedSkillIds,
              clockSkewWarnings,
            } satisfies ApplyRemoteDefinitionsResult,
            shouldRefreshDiscovery: refreshedDirs.size > 0 || revokedSkillIds.length > 0,
          };
        }),
      );
      if (outcome.shouldRefreshDiscovery) {
        yield* refreshDiscovery;
      }
      return outcome.result;
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "applyRemoteDefinitions", reason: "io", cause }),
    ),
  );

  const updateSkillPolicyOrScope = Effect.fn("SkillManager.updateSkillPolicyOrScope")(
    function* (input: SkillUpdatePolicyOrScopeInput) {
      const outcome = yield* syncLock.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* syncStore.getDefinition(input.skillId);
          if (existing === null || existing.deleted.value !== null) {
            return yield* new SkillManagerError({
              operation: "updateSkillPolicyOrScope",
              reason: "not-found",
            });
          }
          if (
            input.propagation?.mode === "local-only" &&
            input.propagation.originEnvironmentId !== environmentId
          ) {
            return yield* new SkillManagerError({
              operation: "updateSkillPolicyOrScope",
              reason: "conflict",
              diagnostics:
                "Local-only propagation must be written on the skill's origin environment.",
            });
          }
          const clock = yield* syncStore.advanceClock(environmentId);
          const metaChanged =
            input.policy !== undefined ||
            input.name !== undefined ||
            input.description !== undefined;
          const nextDef: SkillDefinition = {
            ...existing,
            meta: metaChanged
              ? {
                  value: {
                    ...existing.meta.value,
                    ...(input.name !== undefined ? { name: input.name } : {}),
                    ...(input.description !== undefined ? { description: input.description } : {}),
                    ...(input.policy !== undefined ? { policy: input.policy } : {}),
                  },
                  clock,
                }
              : existing.meta,
            propagation:
              input.propagation !== undefined
                ? { value: input.propagation, clock }
                : existing.propagation,
            scope: input.scope !== undefined ? { value: input.scope, clock } : existing.scope,
          };
          yield* syncStore.upsertDefinitions([nextDef]);

          let nextInstallation = yield* syncStore.getInstallation(input.skillId);
          const touchedDirs = new Set<string>();
          if (!canHaveGlobalCliBindings(nextDef)) {
            const legacyTouched = yield* revokeLegacyBindingsForSkill(input.skillId, "cli-exports");
            for (const dir of legacyTouched) touchedDirs.add(dir);
          }
          if (nextInstallation !== null) {
            nextInstallation = yield* evaluateInstallationLocalModifications(nextInstallation);
            const allowedHere = isAllowedOnThisEnvironment(nextDef);
            if (!allowedHere) {
              const revoked = yield* revokeInstallationCliExports(
                input.skillId,
                nextInstallation,
                "disabled",
              );
              for (const dir of revoked.touchedDirectories) touchedDirs.add(dir);
              const reconciled = yield* evaluateInstallationLocalModifications({
                ...nextInstallation,
                cliExports: revoked.cliExports,
              });
              nextInstallation = {
                ...reconciled,
                status: "not-in-scope",
                cliExports: revoked.cliExports,
              };
            } else {
              if (nextDef.scope.value.tags.mode !== "all") {
                const revoked = yield* revokeInstallationCliExports(
                  input.skillId,
                  nextInstallation,
                  "skipped-tag-scoped",
                );
                for (const dir of revoked.touchedDirectories) touchedDirs.add(dir);
                nextInstallation = yield* evaluateInstallationLocalModifications({
                  ...nextInstallation,
                  cliExports: revoked.cliExports,
                });
              }
              if (nextInstallation.status === "not-in-scope") {
                const desiredDigest = nextDef.desiredRelease.value.digest;
                const existsLocally = yield* fs.exists(
                  path.join(versionPath(input.skillId, desiredDigest), "SKILL.md"),
                );
                if ((nextInstallation.conflictDigests?.length ?? 0) > 0) {
                  nextInstallation = {
                    ...nextInstallation,
                    availableUpstreamDigest:
                      desiredDigest === nextInstallation.installedDigest ? null : desiredDigest,
                    status: "version-conflict",
                  };
                } else {
                  nextInstallation = {
                    ...nextInstallation,
                    installedDigest: existsLocally
                      ? desiredDigest
                      : nextInstallation.installedDigest,
                    actualDigest: existsLocally ? desiredDigest : nextInstallation.actualDigest,
                    availableUpstreamDigest: existsLocally ? null : desiredDigest,
                    status: existsLocally ? "installed" : "waiting-transfer",
                  };
                }
              }
            }
            yield* syncStore.saveInstallation(nextInstallation);
          }

          if (input.policy !== undefined) {
            const currentCatalog = yield* Ref.get(state);
            const legacySkill = currentCatalog.skills.find(
              (entry) => SkillSyncStore.legacySkillIdToSkillId(entry.id) === input.skillId,
            );
            if (legacySkill !== undefined && legacySkill.policy !== input.policy) {
              yield* replace({
                ...legacySkill,
                policy: input.policy,
                policyOrigin: "explicit",
              });
            }
          }

          if (touchedDirs.size > 0) {
            const registered = yield* allTargets;
            const affected = registered.filter((target) => touchedDirs.has(target.directory));
            if (affected.length > 0) yield* host.refresh(affected);
          }
          yield* Ref.set(gcDirty, true);
          yield* SubscriptionRef.update(revision, (n) => n + 1);
          yield* bumpSyncedRevision;
          const previousPropagations =
            input.propagation !== undefined
              ? new Map<SkillId, SkillPropagationPolicy>([
                  [existing.id, existing.propagation.value],
                ])
              : undefined;
          yield* publishSyncDelta({
            changed: { definitions: [nextDef] },
            ...(previousPropagations !== undefined ? { previousPropagations } : {}),
          });
          return {
            result: { definition: nextDef, installation: nextInstallation },
            shouldRefreshDiscovery: touchedDirs.size > 0,
          };
        }),
      );
      if (outcome.shouldRefreshDiscovery) {
        yield* refreshDiscovery;
      }
      return outcome.result;
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "updateSkillPolicyOrScope", reason: "io", cause }),
    ),
  );

  // Conflict-resolution export cleanup shares the enclosing resolveConflict span.
  const reconcileExportsForUnfetchedTarget = Effect.fnUntraced(function* (
    skillId: SkillId,
    definition: SkillDefinition,
    installation: SkillInstallation,
  ) {
    if (definition.scope.value.tags.mode !== "all") {
      const revoked = yield* revokeInstallationCliExports(
        skillId,
        installation,
        "skipped-tag-scoped",
      );
      return { cliExports: revoked.cliExports, touchedDirectories: revoked.touchedDirectories };
    }
    if (
      installation.installedDigest !== null &&
      (yield* fs.exists(path.join(versionPath(skillId, installation.installedDigest), "SKILL.md")))
    ) {
      return yield* refreshActiveCliExports(
        skillId,
        definition,
        installation,
        installation.installedDigest,
      );
    }
    const revoked = yield* revokeInstallationCliExports(skillId, installation, "disabled");
    return { cliExports: revoked.cliExports, touchedDirectories: revoked.touchedDirectories };
  });

  const resolveConflict = Effect.fn("SkillManager.resolveConflict")(
    function* (input: SkillResolveConflictInput) {
      if (!SAFE_SKILL_SEGMENT.test(input.skillId)) {
        return yield* new SkillManagerError({
          operation: "resolveConflict",
          reason: "invalid-package",
        });
      }
      const outcome = yield* syncLock.withPermits(1)(
        Effect.gen(function* () {
          const existingDef = yield* syncStore.getDefinition(input.skillId);
          const rawInst = yield* syncStore.getInstallation(input.skillId);
          if (existingDef === null || existingDef.deleted.value !== null || rawInst === null) {
            return yield* new SkillManagerError({
              operation: "resolveConflict",
              reason: "not-found",
            });
          }
          const installation = yield* detectInstallationLocalModifications(rawInst);
          const nowIso = IsoDateTime.make(yield* now);
          const touchedDirs = new Set<string>();

          switch (input.resolution.mode) {
            case "accept-remote": {
              const targetDigest =
                input.resolution.digest ?? existingDef.desiredRelease.value.digest;
              if (!SAFE_SKILL_SEGMENT.test(targetDigest)) {
                return yield* new SkillManagerError({
                  operation: "resolveConflict",
                  reason: "invalid-package",
                });
              }
              const existsLocally = yield* fs.exists(
                path.join(versionPath(input.skillId, targetDigest), "SKILL.md"),
              );
              const refreshed = existsLocally
                ? yield* refreshActiveCliExports(
                    input.skillId,
                    existingDef,
                    installation,
                    targetDigest,
                  )
                : yield* reconcileExportsForUnfetchedTarget(
                    input.skillId,
                    existingDef,
                    installation,
                  );
              for (const dir of refreshed.touchedDirectories) touchedDirs.add(dir);
              const { conflictDigests: _cleared, ...instWithoutConflicts } = installation;
              const nextInst: SkillInstallation = {
                ...instWithoutConflicts,
                installedDigest: existsLocally ? targetDigest : installation.installedDigest,
                actualDigest: existsLocally ? targetDigest : installation.installedDigest,
                availableUpstreamDigest: existsLocally ? null : targetDigest,
                status: existsLocally ? "installed" : "waiting-transfer",
                localVersions: Array.from(
                  new Set([
                    ...installation.localVersions,
                    ...(existsLocally ? [targetDigest] : []),
                  ]),
                ),
                cliExports: refreshed.cliExports,
                lastSyncedAt: nowIso,
              };
              yield* syncStore.saveInstallation(nextInst);
              if (touchedDirs.size > 0) {
                const registered = yield* allTargets;
                const affected = registered.filter((target) => touchedDirs.has(target.directory));
                if (affected.length > 0) yield* host.refresh(affected);
              }
              yield* Ref.set(gcDirty, true);
              yield* SubscriptionRef.update(revision, (n) => n + 1);
              yield* bumpSyncedRevision;
              return {
                result: {
                  definition: existingDef,
                  installation: nextInst,
                } satisfies SkillResolveConflictResult,
                shouldRefreshDiscovery: touchedDirs.size > 0,
              };
            }
            case "publish-local": {
              const modifiedSource = yield* findLocalModifiedSourceDir(installation);
              if (modifiedSource === null) {
                return yield* new SkillManagerError({
                  operation: "resolveConflict",
                  reason: "not-found",
                });
              }
              const release = yield* storeImmutableVersion(
                input.skillId,
                modifiedSource.directory,
                { expectedDigest: modifiedSource.digest },
              );
              const clock = yield* syncStore.advanceClock(environmentId);
              const prevDigest = existingDef.desiredRelease.value.digest;
              const nextDef: SkillDefinition = {
                ...existingDef,
                meta: {
                  value: {
                    ...existingDef.meta.value,
                    name: release.declaredName,
                    description: release.description,
                    policy: "pinned",
                  },
                  clock,
                },
                desiredRelease: {
                  value: {
                    digest: release.digest,
                    ...(prevDigest !== release.digest ? { baseDigest: prevDigest } : {}),
                    ...(release.label !== undefined ? { versionLabel: release.label } : {}),
                    changeKind: "manual",
                    updatedByEnvironmentId: environmentId,
                  },
                  clock,
                },
              };
              yield* syncStore.upsertDefinitions([nextDef]);

              const updatedExports: Array<SkillCliExport> = [];
              for (const cliExport of installation.cliExports) {
                if (cliExport.status !== "exported") {
                  updatedExports.push(cliExport);
                  continue;
                }
                if (
                  modifiedSource.sourceExport !== undefined &&
                  cliExport.targetId === modifiedSource.sourceExport.targetId &&
                  cliExport.directory === modifiedSource.sourceExport.directory &&
                  cliExport.entryName === modifiedSource.sourceExport.entryName
                ) {
                  updatedExports.push({ ...cliExport, exportedDigest: release.digest });
                  continue;
                }
                const written = yield* writeAtomicCliExportCopy(
                  input.skillId,
                  release.digest,
                  cliExport.directory,
                  cliExport.entryName,
                  cliExport,
                );
                touchedDirs.add(written.directory);
                updatedExports.push({
                  ...cliExport,
                  directory: written.directory,
                  exportedDigest: written.exportedDigest,
                  status: written.status,
                });
              }
              const { conflictDigests: _cleared, ...instWithoutConflicts } = installation;
              const nextInst: SkillInstallation = {
                ...instWithoutConflicts,
                installedDigest: release.digest,
                actualDigest: release.digest,
                availableUpstreamDigest: null,
                status: "installed",
                localVersions: Array.from(new Set([...installation.localVersions, release.digest])),
                cliExports: updatedExports,
                lastSyncedAt: nowIso,
              };
              yield* syncStore.saveInstallation(nextInst);
              if (touchedDirs.size > 0) {
                const registered = yield* allTargets;
                const affected = registered.filter((target) => touchedDirs.has(target.directory));
                if (affected.length > 0) yield* host.refresh(affected);
              }
              yield* Ref.set(gcDirty, true);
              yield* SubscriptionRef.update(revision, (n) => n + 1);
              yield* bumpSyncedRevision;
              yield* publishSyncDelta({ changed: { definitions: [nextDef] } });
              return {
                result: {
                  definition: nextDef,
                  installation: nextInst,
                } satisfies SkillResolveConflictResult,
                shouldRefreshDiscovery: touchedDirs.size > 0,
              };
            }
            case "save-as-copy": {
              const modifiedSource = yield* findLocalModifiedSourceDir(installation);
              if (modifiedSource === null) {
                return yield* new SkillManagerError({
                  operation: "resolveConflict",
                  reason: "not-found",
                });
              }
              const copiedSkillId = SkillId.make(yield* random.uuidV4().pipe(Effect.orDie));
              const staging = path.join(root, "staging", yield* random.uuidV4().pipe(Effect.orDie));
              const stagedCopy = path.join(staging, "package");
              const copyRelease = yield* Effect.gen(function* () {
                yield* packages.inspect(modifiedSource.directory, stagedCopy);
                if (input.resolution.mode === "save-as-copy" && input.resolution.newName) {
                  const newName = input.resolution.newName.trim();
                  if (!SAFE_SKILL_SEGMENT.test(newName)) {
                    return yield* new SkillManagerError({
                      operation: "resolveConflict",
                      reason: "invalid-package",
                    });
                  }
                  const skillMdPath = path.join(stagedCopy, "SKILL.md");
                  const rawSkillMd = yield* fs.readFileString(skillMdPath);
                  const replaced = rawSkillMd.replace(
                    /^(---\r?\n[\s\S]*?^name:\s*)([^\r\n]+)([\s\S]*?\r?\n---)/m,
                    `$1${newName}$3`,
                  );
                  yield* fs.writeFileString(skillMdPath, replaced);
                }
                return yield* storeImmutableVersion(copiedSkillId, stagedCopy);
              }).pipe(
                Effect.ensuring(
                  fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore),
                ),
              );

              const clock = yield* syncStore.advanceClock(environmentId);
              const copiedDef: SkillDefinition = {
                id: copiedSkillId,
                createdAt: nowIso,
                createdByEnvironmentId: environmentId,
                meta: {
                  value: {
                    name: copyRelease.declaredName,
                    description: copyRelease.description,
                    source: {
                      kind: "local",
                      sourceId: "local",
                      locator: versionPath(copiedSkillId, copyRelease.digest),
                      requestedSkill: "",
                    },
                    policy: "pinned",
                  },
                  clock,
                },
                desiredRelease: {
                  value: {
                    digest: copyRelease.digest,
                    ...(copyRelease.label !== undefined ? { versionLabel: copyRelease.label } : {}),
                    changeKind: "manual",
                    updatedByEnvironmentId: environmentId,
                  },
                  clock,
                },
                propagation: {
                  value: { mode: "local-only", originEnvironmentId: environmentId },
                  clock,
                },
                scope: {
                  value: {
                    environments: { mode: "selected", ids: [environmentId] },
                    tags: existingDef.scope.value.tags,
                  },
                  clock,
                },
                deleted: { value: null, clock },
              };
              const copiedInst: SkillInstallation = {
                skillId: copiedSkillId,
                environmentId,
                installedDigest: copyRelease.digest,
                actualDigest: copyRelease.digest,
                availableUpstreamDigest: null,
                status: "installed",
                failureReason: null,
                failureDetail: null,
                localVersions: [copyRelease.digest],
                cliExports: [],
                lastSyncedAt: nowIso,
              };
              yield* syncStore.upsertDefinitions([copiedDef]);
              yield* syncStore.saveInstallation(copiedInst);

              const desiredDigest = existingDef.desiredRelease.value.digest;
              const desiredExists = yield* fs.exists(
                path.join(versionPath(input.skillId, desiredDigest), "SKILL.md"),
              );
              const refreshed = desiredExists
                ? yield* refreshActiveCliExports(
                    input.skillId,
                    existingDef,
                    installation,
                    desiredDigest,
                  )
                : yield* reconcileExportsForUnfetchedTarget(
                    input.skillId,
                    existingDef,
                    installation,
                  );
              for (const dir of refreshed.touchedDirectories) touchedDirs.add(dir);
              const { conflictDigests: _cleared, ...instWithoutConflicts } = installation;
              const nextOriginalInst: SkillInstallation = {
                ...instWithoutConflicts,
                installedDigest: desiredExists ? desiredDigest : installation.installedDigest,
                actualDigest: desiredExists ? desiredDigest : installation.installedDigest,
                availableUpstreamDigest: desiredExists ? null : desiredDigest,
                status: desiredExists ? "installed" : "waiting-transfer",
                cliExports: refreshed.cliExports,
                lastSyncedAt: nowIso,
              };
              yield* syncStore.saveInstallation(nextOriginalInst);
              if (touchedDirs.size > 0) {
                const registered = yield* allTargets;
                const affected = registered.filter((target) => touchedDirs.has(target.directory));
                if (affected.length > 0) yield* host.refresh(affected);
              }
              yield* Ref.set(gcDirty, true);
              yield* SubscriptionRef.update(revision, (n) => n + 1);
              yield* bumpSyncedRevision;
              yield* publishSyncDelta({ changed: { definitions: [copiedDef] } });
              return {
                result: {
                  definition: existingDef,
                  installation: nextOriginalInst,
                  copiedSkillId,
                } satisfies SkillResolveConflictResult,
                shouldRefreshDiscovery: touchedDirs.size > 0,
              };
            }
            case "rollback": {
              const targetDigest = input.resolution.digest;
              if (!SAFE_SKILL_SEGMENT.test(targetDigest)) {
                return yield* new SkillManagerError({
                  operation: "resolveConflict",
                  reason: "invalid-package",
                });
              }
              if (
                !(yield* fs.exists(path.join(versionPath(input.skillId, targetDigest), "SKILL.md")))
              ) {
                return yield* new SkillManagerError({
                  operation: "resolveConflict",
                  reason: "not-found",
                });
              }
              const release = yield* readOrCacheRelease(input.skillId, targetDigest);
              const clock = yield* syncStore.advanceClock(environmentId);
              const prevDigest = existingDef.desiredRelease.value.digest;
              const nextDef: SkillDefinition = {
                ...existingDef,
                meta: {
                  value: {
                    ...existingDef.meta.value,
                    policy: "pinned",
                  },
                  clock,
                },
                desiredRelease: {
                  value: {
                    digest: targetDigest,
                    ...(prevDigest !== targetDigest ? { baseDigest: prevDigest } : {}),
                    ...(release?.label !== undefined ? { versionLabel: release.label } : {}),
                    changeKind: "manual",
                    updatedByEnvironmentId: environmentId,
                  },
                  clock,
                },
              };
              yield* syncStore.upsertDefinitions([nextDef]);
              const refreshed = yield* refreshActiveCliExports(
                input.skillId,
                nextDef,
                installation,
                targetDigest,
              );
              for (const dir of refreshed.touchedDirectories) touchedDirs.add(dir);
              const { conflictDigests: _cleared, ...instWithoutConflicts } = installation;
              const nextInst: SkillInstallation = {
                ...instWithoutConflicts,
                installedDigest: targetDigest,
                actualDigest: targetDigest,
                availableUpstreamDigest: null,
                status: "installed",
                localVersions: Array.from(new Set([...installation.localVersions, targetDigest])),
                cliExports: refreshed.cliExports,
                lastSyncedAt: nowIso,
              };
              yield* syncStore.saveInstallation(nextInst);
              if (touchedDirs.size > 0) {
                const registered = yield* allTargets;
                const affected = registered.filter((target) => touchedDirs.has(target.directory));
                if (affected.length > 0) yield* host.refresh(affected);
              }
              yield* Ref.set(gcDirty, true);
              yield* SubscriptionRef.update(revision, (n) => n + 1);
              yield* bumpSyncedRevision;
              yield* publishSyncDelta({ changed: { definitions: [nextDef] } });
              return {
                result: {
                  definition: nextDef,
                  installation: nextInst,
                } satisfies SkillResolveConflictResult,
                shouldRefreshDiscovery: touchedDirs.size > 0,
              };
            }
          }
        }),
      );
      if (outcome.shouldRefreshDiscovery) {
        yield* refreshDiscovery;
      }
      return outcome.result;
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "resolveConflict", reason: "io", cause }),
    ),
  );

  const setCliExport = Effect.fn("SkillManager.setCliExport")(
    function* (input: SkillCliExportInput) {
      if (!SAFE_SKILL_SEGMENT.test(input.skillId)) {
        return yield* new SkillManagerError({
          operation: "cli-export",
          reason: "invalid-package",
        });
      }
      const { nextInstallation, target } = yield* syncLock.withPermits(1)(
        Effect.gen(function* () {
          const definition = yield* syncStore.getDefinition(input.skillId);
          const installation = yield* syncStore.getInstallation(input.skillId);
          if (definition === null || definition.deleted.value !== null || installation === null) {
            return yield* new SkillManagerError({ operation: "cli-export", reason: "not-found" });
          }
          const registered = yield* allTargets;
          const target = registered.find((entry) => entry.id === input.targetId);
          if (target === undefined) {
            return yield* new SkillManagerError({ operation: "cli-export", reason: "not-found" });
          }
          if (target.enabled === false) {
            return yield* new SkillManagerError({
              operation: "cli-export",
              reason: "target-disabled",
            });
          }
          const existingExport = installation.cliExports.find(
            (entry) => entry.targetId === target.id || entry.directory === target.directory,
          );
          const entryName =
            input.entryName ?? existingExport?.entryName ?? definition.meta.value.name;
          if (!SAFE_SKILL_SEGMENT.test(entryName)) {
            return yield* new SkillManagerError({
              operation: "cli-export",
              reason: "invalid-package",
            });
          }

          let nextExport: SkillCliExport;
          if (!input.enabled) {
            // Only touch disk for an export actively owned by this skill; never touch unowned or conflicting paths.
            if (existingExport !== undefined && existingExport.status === "exported") {
              yield* backupModifiedExportCopy("cli-exports", input.skillId, existingExport);
            }
            const currentCatalog = yield* Ref.get(state);
            const matchingLegacy = currentCatalog.skills.find(
              (entry) => SkillSyncStore.legacySkillIdToSkillId(entry.id) === input.skillId,
            );
            if (matchingLegacy !== undefined && matchingLegacy.bindings.length > 0) {
              const retained: Array<ManagedSkill["bindings"][number]> = [];
              let removedLegacyBinding = false;
              for (const binding of matchingLegacy.bindings) {
                const bindingDir = yield* canonicalDirectory(binding.directory);
                if (binding.id === target.id || bindingDir === target.directory) {
                  const file = linkPath(matchingLegacy, { ...binding, directory: bindingDir });
                  if ((yield* readLink(file)) === activePath(matchingLegacy.id)) {
                    yield* fs.remove(file).pipe(Effect.ignore);
                  }
                  removedLegacyBinding = true;
                } else {
                  retained.push(binding);
                }
              }
              if (removedLegacyBinding) {
                const excluded =
                  matchingLegacy.bindingScope === "all"
                    ? Array.from(
                        new Set([...(matchingLegacy.excludedDirectories ?? []), target.directory]),
                      )
                    : (matchingLegacy.excludedDirectories ?? []);
                yield* replace({
                  ...matchingLegacy,
                  bindings: retained,
                  excludedDirectories: excluded,
                });
              }
            }
            nextExport = {
              targetId: target.id,
              directory: target.directory,
              entryName,
              exportedDigest: null,
              status: "disabled",
            };
          } else {
            if (!isAllowedOnThisEnvironment(definition)) {
              return yield* new SkillManagerError({
                operation: "cli-export",
                reason: "conflict",
                diagnostics:
                  "Skill is not in scope or allowed by propagation for this environment.",
              });
            }
            if (definition.scope.value.tags.mode !== "all") {
              nextExport = {
                targetId: target.id,
                directory: target.directory,
                entryName,
                exportedDigest: null,
                status: "skipped-tag-scoped",
              };
            } else {
              const digest = installation.installedDigest;
              if (digest === null) {
                return yield* new SkillManagerError({
                  operation: "cli-export",
                  reason: "not-found",
                });
              }
              const written = yield* writeAtomicCliExportCopy(
                input.skillId,
                digest,
                target.directory,
                entryName,
                existingExport,
              );
              nextExport = {
                targetId: target.id,
                directory: written.directory,
                entryName,
                exportedDigest: written.exportedDigest,
                status: written.status,
              };
            }
          }

          const remaining = installation.cliExports.filter(
            (entry) => entry.targetId !== target.id && entry.directory !== target.directory,
          );
          const nextInstallation = yield* evaluateInstallationLocalModifications({
            ...installation,
            cliExports: [...remaining, nextExport],
          });
          yield* syncStore.saveInstallation(nextInstallation);
          yield* SubscriptionRef.update(revision, (n) => n + 1);
          yield* bumpSyncedRevision;
          return { nextInstallation, target };
        }),
      );
      yield* host.refresh([target]);
      yield* refreshDiscovery;
      return nextInstallation;
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "cli-export", reason: "io", cause }),
    ),
  );

  const exportVersionArchive = Effect.fn("SkillManager.exportVersionArchive")(
    function* (input: { readonly skillId: SkillId; readonly digest: SkillDigest }) {
      if (!SAFE_SKILL_SEGMENT.test(input.skillId) || !SAFE_SKILL_SEGMENT.test(input.digest)) {
        return yield* new SkillManagerError({
          operation: "exportVersionArchive",
          reason: "invalid-package",
        });
      }
      const directory = (yield* fs.exists(
        path.join(versionPath(input.skillId, input.digest), "SKILL.md"),
      ))
        ? versionPath(input.skillId, input.digest)
        : baselinePath(input.skillId, input.digest);
      if (!(yield* fs.exists(path.join(directory, "SKILL.md")))) {
        return yield* new SkillManagerError({
          operation: "exportVersionArchive",
          reason: "not-found",
        });
      }
      const pkg = yield* packages.inspect(directory);
      if (!(yield* packages.matchesDigest(pkg, input.digest))) {
        return yield* new SkillManagerError({
          operation: "exportVersionArchive",
          reason: "invalid-package",
        });
      }
      if (pkg.files.length > SKILL_BLOB_MAX_FILES || pkg.totalBytes > SKILL_BLOB_MAX_BYTES) {
        return yield* new SkillManagerError({
          operation: "exportVersionArchive",
          reason: "invalid-package",
        });
      }
      const files: Array<SkillVersionArchiveFile> = [];
      const manifestFiles: Array<SkillBlobManifestFile> = [];
      let totalBytes = 0;
      for (const file of pkg.files) {
        const location = path.join(directory, ...file.path.split("/"));
        const bytes = yield* fs.readFile(location);
        const mode = (yield* fs.stat(location)).mode & 0o777;
        const sha256 = Hex.encode(yield* digester.digest(Digest.sha256, bytes).pipe(Effect.orDie));
        totalBytes += bytes.length;
        if (totalBytes > SKILL_BLOB_MAX_BYTES) {
          return yield* new SkillManagerError({
            operation: "exportVersionArchive",
            reason: "invalid-package",
          });
        }
        files.push({
          path: file.path,
          contentsBase64: Base64.encode(bytes),
          mode,
          size: bytes.length,
          sha256,
        });
        manifestFiles.push({
          path: file.path,
          size: bytes.length,
          mode,
          sha256,
        });
      }
      const release =
        (yield* readOrCacheRelease(input.skillId, input.digest)) ??
        (yield* packages.extractRelease({
          directory,
          skillId: input.skillId,
          createdAt: IsoDateTime.make(yield* now),
          inspected: pkg,
        }));
      const manifest: SkillBlobManifest = {
        skillId: input.skillId,
        digest: input.digest,
        totalBytes,
        fileCount: files.length,
        chunkCount: Math.max(1, Math.ceil(totalBytes / SKILL_BLOB_CHUNK_BYTES)),
        chunkSize: SKILL_BLOB_CHUNK_BYTES,
        files: manifestFiles,
      };
      return {
        skillId: input.skillId,
        digest: input.digest,
        manifest,
        release,
        files,
      } satisfies SkillVersionArchive;
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "exportVersionArchive", reason: "io", cause }),
    ),
  );

  const importVersionArchive = Effect.fn("SkillManager.importVersionArchive")(
    function* (input: ImportVersionArchiveInput) {
      if (
        !SAFE_SKILL_SEGMENT.test(input.skillId) ||
        !SAFE_SKILL_SEGMENT.test(input.digest) ||
        input.files.length === 0 ||
        input.files.length > SKILL_BLOB_MAX_FILES
      ) {
        return yield* new SkillManagerError({
          operation: "importVersionArchive",
          reason: "invalid-package",
        });
      }
      const precheckDef = yield* syncStore.getDefinition(input.skillId);
      if (
        precheckDef === null ||
        precheckDef.deleted.value !== null ||
        !isAllowedOnThisEnvironment(precheckDef)
      ) {
        return yield* new SkillManagerError({
          operation: "importVersionArchive",
          reason:
            precheckDef === null || precheckDef.deleted.value !== null ? "not-found" : "conflict",
          diagnostics: "Skill definition is missing, deleted, or not allowed on this environment.",
        });
      }
      const staging = path.join(root, "staging", yield* random.uuidV4().pipe(Effect.orDie));
      const stagedDir = path.join(staging, "package");
      return yield* Effect.gen(function* () {
        yield* fs.makeDirectory(stagedDir, { recursive: true });
        const seen = new Set<string>();
        let totalBytes = 0;
        for (const file of input.files) {
          const problem = SkillPackages.validateRelativeSkillPath(file.path, {
            forbidReserved: true,
          });
          if (problem !== null || seen.has(file.path)) {
            return yield* new SkillManagerError({
              operation: "importVersionArchive",
              reason: "invalid-package",
              ...(problem !== null ? { diagnostics: problem } : {}),
            });
          }
          seen.add(file.path);
          const decoded = yield* Effect.fromResult(Base64.decode(file.contentsBase64)).pipe(
            Effect.mapError(
              (cause) =>
                new SkillManagerError({
                  operation: "importVersionArchive",
                  reason: "invalid-package",
                  cause,
                }),
            ),
          );
          totalBytes += decoded.length;
          if (totalBytes > SKILL_BLOB_MAX_BYTES) {
            return yield* new SkillManagerError({
              operation: "importVersionArchive",
              reason: "invalid-package",
            });
          }
          const targetFile = path.join(stagedDir, ...file.path.split("/"));
          yield* fs.makeDirectory(path.dirname(targetFile), { recursive: true });
          yield* fs.writeFile(targetFile, decoded);
          yield* fs.chmod(targetFile, file.mode & 0o777);
        }
        const { release, nextInstallation } = yield* syncLock.withPermits(1)(
          Effect.gen(function* () {
            const definition = yield* syncStore.getDefinition(input.skillId);
            if (
              definition === null ||
              definition.deleted.value !== null ||
              !isAllowedOnThisEnvironment(definition)
            ) {
              return yield* new SkillManagerError({
                operation: "importVersionArchive",
                reason:
                  definition === null || definition.deleted.value !== null
                    ? "not-found"
                    : "conflict",
                diagnostics:
                  "Skill definition is missing, deleted, or not allowed on this environment.",
              });
            }
            const release = yield* storeImmutableVersion(input.skillId, stagedDir, {
              expectedDigest: input.digest,
            });
            const rawInst = yield* syncStore.getInstallation(input.skillId);
            const checkedInst =
              rawInst === null ? null : yield* detectInstallationLocalModifications(rawInst);
            const nowIso = IsoDateTime.make(yield* now);
            const base: SkillInstallation = checkedInst ?? {
              skillId: input.skillId,
              environmentId,
              installedDigest: null,
              actualDigest: null,
              availableUpstreamDigest: null,
              status: "waiting-transfer",
              failureReason: null,
              failureDetail: null,
              localVersions: [],
              cliExports: [],
              lastSyncedAt: nowIso,
            };
            const localVersions = Array.from(new Set([...base.localVersions, input.digest]));
            const shouldActivate =
              definition.desiredRelease.value.digest === input.digest &&
              base.status !== "local-modified" &&
              base.status !== "version-conflict" &&
              base.status !== "metadata-only";
            if (!shouldActivate) {
              const updated: SkillInstallation = { ...base, localVersions, lastSyncedAt: nowIso };
              yield* syncStore.saveInstallation(updated);
              return { release, nextInstallation: updated };
            }
            const refreshed =
              definition.scope.value.tags.mode === "all"
                ? yield* refreshActiveCliExports(input.skillId, definition, base, input.digest)
                : { cliExports: base.cliExports, touchedDirectories: [] };
            const updated: SkillInstallation = {
              ...base,
              installedDigest: input.digest,
              actualDigest: input.digest,
              availableUpstreamDigest: null,
              status: "installed",
              localVersions,
              cliExports: refreshed.cliExports,
              lastSyncedAt: nowIso,
            };
            yield* syncStore.saveInstallation(updated);
            if (refreshed.touchedDirectories.length > 0) {
              const registered = yield* allTargets;
              const dirSet = new Set(refreshed.touchedDirectories);
              const affected = registered.filter((target) => dirSet.has(target.directory));
              if (affected.length > 0) yield* host.refresh(affected);
            }
            return { release, nextInstallation: updated };
          }),
        );
        yield* Ref.set(gcDirty, true);
        yield* SubscriptionRef.update(revision, (n) => n + 1);
        yield* bumpSyncedRevision;
        return {
          release,
          directory: versionPath(input.skillId, input.digest),
          installation: nextInstallation,
        } satisfies ImportVersionArchiveResult;
      }).pipe(
        Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
      );
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "importVersionArchive", reason: "io", cause }),
    ),
  );

  const tryActivateLocalVersion = Effect.fn("SkillManager.tryActivateLocalVersion")(
    function* (input: { readonly skillId: SkillId; readonly digest: SkillDigest }) {
      if (!SAFE_SKILL_SEGMENT.test(input.skillId) || !SAFE_SKILL_SEGMENT.test(input.digest)) {
        return false;
      }
      const versionDir = versionPath(input.skillId, input.digest);
      const baselineDir = baselinePath(input.skillId, input.digest);
      const hasVersion = yield* fs.exists(path.join(versionDir, "SKILL.md"));
      const sourceDir = hasVersion
        ? versionDir
        : (yield* fs.exists(path.join(baselineDir, "SKILL.md")))
          ? baselineDir
          : null;
      if (sourceDir === null) return false;
      const inspected = yield* packages.inspect(sourceDir).pipe(Effect.option);
      if (
        inspected._tag === "None" ||
        !(yield* packages
          .matchesDigest(inspected.value, input.digest)
          .pipe(Effect.orElseSucceed(() => false)))
      ) {
        return false;
      }
      const outcome = yield* syncLock.withPermits(1)(
        Effect.gen(function* () {
          const definition = yield* syncStore.getDefinition(input.skillId);
          if (
            definition === null ||
            definition.deleted.value !== null ||
            !isAllowedOnThisEnvironment(definition)
          ) {
            return { activated: false, touchedDirectories: [] as ReadonlyArray<string> };
          }
          if (!hasVersion) {
            yield* storeImmutableVersion(input.skillId, sourceDir, {
              expectedDigest: input.digest,
              label: definition.desiredRelease.value.versionLabel,
            });
          } else {
            yield* readOrCacheRelease(
              input.skillId,
              input.digest,
              definition.desiredRelease.value.versionLabel,
            );
          }
          const rawInst = yield* syncStore.getInstallation(input.skillId);
          const checkedInst =
            rawInst === null ? null : yield* detectInstallationLocalModifications(rawInst);
          const nowIso = IsoDateTime.make(yield* now);
          const base: SkillInstallation = checkedInst ?? {
            skillId: input.skillId,
            environmentId,
            installedDigest: null,
            actualDigest: null,
            availableUpstreamDigest: null,
            status: "waiting-transfer",
            failureReason: null,
            failureDetail: null,
            localVersions: [],
            cliExports: [],
            lastSyncedAt: nowIso,
          };
          const localVersions = Array.from(new Set([...base.localVersions, input.digest]));
          const shouldActivate =
            definition.desiredRelease.value.digest === input.digest &&
            base.status !== "local-modified" &&
            base.status !== "version-conflict" &&
            base.status !== "metadata-only";
          if (!shouldActivate) {
            if (!base.localVersions.includes(input.digest)) {
              yield* syncStore.saveInstallation({ ...base, localVersions, lastSyncedAt: nowIso });
              yield* Ref.set(gcDirty, true);
              yield* SubscriptionRef.update(revision, (n) => n + 1);
              yield* bumpSyncedRevision;
            } else if (!hasVersion || checkedInst !== rawInst) {
              if (!hasVersion) yield* Ref.set(gcDirty, true);
              yield* bumpSyncedRevision;
            }
            return { activated: true, touchedDirectories: [] as ReadonlyArray<string> };
          }
          const refreshed =
            definition.scope.value.tags.mode === "all" && base.installedDigest !== input.digest
              ? yield* refreshActiveCliExports(input.skillId, definition, base, input.digest)
              : { cliExports: base.cliExports, touchedDirectories: [] as ReadonlyArray<string> };
          yield* syncStore.saveInstallation({
            ...base,
            installedDigest: input.digest,
            actualDigest: input.digest,
            availableUpstreamDigest: null,
            status: "installed",
            failureReason: null,
            failureDetail: null,
            localVersions,
            cliExports: refreshed.cliExports,
            lastSyncedAt: nowIso,
          });
          yield* Ref.set(gcDirty, true);
          yield* SubscriptionRef.update(revision, (n) => n + 1);
          yield* bumpSyncedRevision;
          return { activated: true, touchedDirectories: refreshed.touchedDirectories };
        }),
      );
      if (outcome.touchedDirectories.length > 0) {
        const registered = yield* allTargets;
        const dirSet = new Set(outcome.touchedDirectories);
        const affected = registered.filter((target) => dirSet.has(target.directory));
        if (affected.length > 0) yield* host.refresh(affected);
        yield* refreshDiscovery;
      }
      return outcome.activated;
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "tryActivateLocalVersion", reason: "io", cause }),
    ),
  );

  const tryMaterializeFromSource = Effect.fn("SkillManager.tryMaterializeFromSource")(
    function* (input: { readonly skillId: SkillId; readonly digest: SkillDigest }) {
      if (!SAFE_SKILL_SEGMENT.test(input.skillId) || !SAFE_SKILL_SEGMENT.test(input.digest)) {
        return {
          materialized: false,
          reason: "not-found",
        } satisfies TryMaterializeFromSourceResult;
      }
      const definition = yield* syncStore.getDefinition(input.skillId);
      if (definition === null) {
        return {
          materialized: false,
          reason: "not-found",
        } satisfies TryMaterializeFromSourceResult;
      }
      if (definition.deleted.value !== null) {
        return {
          materialized: false,
          reason: "deleted",
        } satisfies TryMaterializeFromSourceResult;
      }
      if (!isAllowedOnThisEnvironment(definition)) {
        return {
          materialized: false,
          reason: "not-in-scope",
        } satisfies TryMaterializeFromSourceResult;
      }
      const sourceRef = definition.meta.value.source;
      if (sourceRef.kind === "local" || sourceRef.locator.trim().length === 0) {
        return {
          materialized: false,
          reason: "non-portable-source",
        } satisfies TryMaterializeFromSourceResult;
      }
      const sources = (yield* Ref.get(state)).sources;
      const registryMatches = (entry: SkillSource) =>
        sourceRef.registry === undefined ||
        sourceRef.registry === "" ||
        entry.registry === sourceRef.registry;
      const matchedSource =
        sources.find(
          (entry) =>
            entry.enabled &&
            entry.id === sourceRef.sourceId &&
            (entry.kind === sourceRef.kind ||
              (sourceRef.kind === "marketplace" && entry.kind === "git")) &&
            registryMatches(entry),
        ) ??
        sources.find(
          (entry) => entry.enabled && entry.kind === sourceRef.kind && registryMatches(entry),
        ) ??
        (sourceRef.kind === "marketplace"
          ? sources.find((entry) => entry.enabled && entry.kind === "git" && registryMatches(entry))
          : undefined);
      if (matchedSource === undefined) {
        return {
          materialized: false,
          reason: "source-unavailable",
        } satisfies TryMaterializeFromSourceResult;
      }
      const matchingSource: SkillSource =
        matchedSource.kind === sourceRef.kind
          ? matchedSource
          : { ...matchedSource, kind: sourceRef.kind };
      if (
        matchingSource.kind === "mtskills" &&
        !(yield* settings.getSettings).meituanIntegrationEnabled
      ) {
        return {
          materialized: false,
          reason: "source-unavailable",
        } satisfies TryMaterializeFromSourceResult;
      }
      const staging = path.join(root, "staging", yield* random.uuidV4().pipe(Effect.orDie));
      return yield* Effect.gen(function* () {
        const fetched = yield* packages
          .fetch({
            source: matchingSource,
            locator: sourceRef.locator,
            skill: sourceRef.requestedSkill,
            staging,
          })
          .pipe(
            Effect.tapError((cause) =>
              Effect.logDebug("Upstream skill fetch failed; falling back to peer transfer", {
                skillId: input.skillId,
                digest: input.digest,
                sourceId: matchingSource.id,
                cause,
              }),
            ),
            Effect.option,
          );
        if (fetched._tag === "None") {
          return {
            materialized: false,
            reason: "fetch-failed",
          } satisfies TryMaterializeFromSourceResult;
        }
        const inspected = yield* packages.inspect(fetched.value.directory).pipe(Effect.option);
        if (inspected._tag === "None") {
          return {
            materialized: false,
            reason: "fetch-failed",
          } satisfies TryMaterializeFromSourceResult;
        }
        if (inspected.value.digest !== input.digest) {
          return {
            materialized: false,
            reason: "digest-mismatch",
          } satisfies TryMaterializeFromSourceResult;
        }
        const outcome = yield* syncLock.withPermits(1)(
          Effect.gen(function* () {
            const currentDef = yield* syncStore.getDefinition(input.skillId);
            if (currentDef === null) {
              return {
                result: {
                  materialized: false,
                  reason: "not-found",
                } satisfies TryMaterializeFromSourceResult,
                touchedDirectories: [] as ReadonlyArray<string>,
              };
            }
            if (currentDef.deleted.value !== null) {
              return {
                result: {
                  materialized: false,
                  reason: "deleted",
                } satisfies TryMaterializeFromSourceResult,
                touchedDirectories: [] as ReadonlyArray<string>,
              };
            }
            if (!isAllowedOnThisEnvironment(currentDef)) {
              return {
                result: {
                  materialized: false,
                  reason: "not-in-scope",
                } satisfies TryMaterializeFromSourceResult,
                touchedDirectories: [] as ReadonlyArray<string>,
              };
            }
            yield* storeImmutableVersion(input.skillId, fetched.value.directory, {
              expectedDigest: input.digest,
              label: currentDef.desiredRelease.value.versionLabel,
            });
            const rawInst = yield* syncStore.getInstallation(input.skillId);
            const checkedInst =
              rawInst === null ? null : yield* detectInstallationLocalModifications(rawInst);
            const nowIso = IsoDateTime.make(yield* now);
            const base: SkillInstallation = checkedInst ?? {
              skillId: input.skillId,
              environmentId,
              installedDigest: null,
              actualDigest: null,
              availableUpstreamDigest: null,
              status: "waiting-transfer",
              failureReason: null,
              failureDetail: null,
              localVersions: [],
              cliExports: [],
              lastSyncedAt: nowIso,
            };
            const localVersions = Array.from(new Set([...base.localVersions, input.digest]));
            const shouldActivate =
              currentDef.desiredRelease.value.digest === input.digest &&
              base.status !== "local-modified" &&
              base.status !== "version-conflict" &&
              base.status !== "metadata-only";
            let touchedDirectories: ReadonlyArray<string> = [];
            if (shouldActivate) {
              const refreshed =
                currentDef.scope.value.tags.mode === "all"
                  ? yield* refreshActiveCliExports(input.skillId, currentDef, base, input.digest)
                  : { cliExports: base.cliExports, touchedDirectories: [] };
              touchedDirectories = refreshed.touchedDirectories;
              yield* syncStore.saveInstallation({
                ...base,
                installedDigest: input.digest,
                actualDigest: input.digest,
                availableUpstreamDigest: null,
                status: "installed",
                failureReason: null,
                failureDetail: null,
                localVersions,
                cliExports: refreshed.cliExports,
                lastSyncedAt: nowIso,
              });
            } else {
              yield* syncStore.saveInstallation({
                ...base,
                localVersions,
                lastSyncedAt: nowIso,
              });
            }
            yield* Ref.set(gcDirty, true);
            yield* SubscriptionRef.update(revision, (n) => n + 1);
            yield* bumpSyncedRevision;
            return {
              result: {
                materialized: true,
                directory: versionPath(input.skillId, input.digest),
              } satisfies TryMaterializeFromSourceResult,
              touchedDirectories,
            };
          }),
        );
        if (outcome.touchedDirectories.length > 0) {
          const registered = yield* allTargets;
          const dirSet = new Set(outcome.touchedDirectories);
          const affected = registered.filter((target) => dirSet.has(target.directory));
          if (affected.length > 0) yield* host.refresh(affected);
          yield* refreshDiscovery;
        }
        return outcome.result;
      }).pipe(
        Effect.ensuring(fs.remove(staging, { recursive: true, force: true }).pipe(Effect.ignore)),
      );
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "tryMaterializeFromSource", reason: "io", cause }),
    ),
  );

  const readPackageFile = Effect.fn("SkillManager.readPackageFile")(
    function* (input: SkillReadPackageFileInput) {
      if (
        !SAFE_SKILL_SEGMENT.test(input.skillId) ||
        (input.digest !== undefined && !SAFE_SKILL_SEGMENT.test(input.digest))
      ) {
        return yield* new SkillManagerError({
          operation: "readPackageFile",
          reason: "invalid-package",
        });
      }
      const targetFile = input.file ?? "SKILL.md";
      const problem = SkillPackages.validateRelativeSkillPath(targetFile, { forbidReserved: true });
      if (problem !== null) {
        return yield* new SkillManagerError({
          operation: "readPackageFile",
          reason: "invalid-package",
          diagnostics: problem,
        });
      }
      const installation = yield* syncStore.getInstallation(input.skillId);
      const definition = yield* syncStore.getDefinition(input.skillId);
      const digest =
        input.digest ??
        installation?.installedDigest ??
        (definition?.deleted.value === null ? definition.desiredRelease.value.digest : null) ??
        (yield* Ref.get(state)).skills.find(
          (entry) => SkillSyncStore.legacySkillIdToSkillId(entry.id) === input.skillId,
        )?.activeDigest ??
        null;
      if (digest === null) {
        return yield* new SkillManagerError({ operation: "readPackageFile", reason: "not-found" });
      }
      if (!SAFE_SKILL_SEGMENT.test(digest)) {
        return yield* new SkillManagerError({
          operation: "readPackageFile",
          reason: "invalid-package",
        });
      }
      const versionDir = versionPath(input.skillId, digest);
      const directory = (yield* fs.exists(path.join(versionDir, "SKILL.md")))
        ? versionDir
        : baselinePath(input.skillId, digest);
      if (!(yield* fs.exists(path.join(directory, "SKILL.md")))) {
        return yield* new SkillManagerError({ operation: "readPackageFile", reason: "not-found" });
      }
      const inspected = yield* packages.inspect(directory);
      const rawRead = yield* packages.readFileText(directory, targetFile, {
        ...(input.startLine !== undefined ? { startLine: input.startLine } : {}),
        ...(input.maxLines !== undefined ? { maxLines: input.maxLines } : {}),
      });
      const capped =
        input.maxBytes !== undefined
          ? truncateUtf8Bytes(
              rawRead.text,
              Math.max(1, Math.min(input.maxBytes, SkillPackages.MAX_SKILL_TEXT_FILE_BYTES)),
            )
          : { text: rawRead.text, truncated: false };
      return {
        skillId: input.skillId,
        digest,
        file: targetFile,
        directory: yield* fs.realPath(directory),
        text: capped.text,
        truncated: rawRead.truncated || capped.truncated,
        files: inspected.files.map((entry) => entry.path),
      } satisfies SkillReadPackageFileResult;
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "readPackageFile", reason: "io", cause }),
    ),
  );

  const defaultSourceLabelForKind = (kind: SkillSourceKind, sourceId: string): string => {
    switch (kind) {
      case "skillhub":
        return "Tencent SkillHub";
      case "clawhub":
        return "ClawHub";
      case "mtskills":
        return "Meituan Skills";
      case "skills":
        return "skills.sh";
      default:
        return sourceId;
    }
  };

  const defaultSourceRegistryForKind = (kind: SkillSourceKind): string => {
    switch (kind) {
      case "skillhub":
        return "https://api.skillhub.cn";
      case "clawhub":
        return "https://clawhub.ai";
      case "skills":
        return "https://registry.npmjs.org";
      default:
        return "";
    }
  };

  const installFromVerifiedDirectory = Effect.fn("SkillManager.installFromVerifiedDirectory")(
    function* (input: {
      readonly directory: string;
      readonly expectedDigest: SkillDigest;
      readonly source: SkillSourceRef;
      readonly versionLabel?: string | undefined;
      readonly propagation: SkillPropagationPolicy;
      readonly scope: SkillScope;
      readonly policy?: SkillUpdatePolicy | undefined;
    }) {
      if (
        input.propagation.mode === "local-only" &&
        input.propagation.originEnvironmentId !== environmentId
      ) {
        return yield* new SkillManagerError({
          operation: "install",
          reason: "conflict",
          diagnostics: "Local-only propagation must be written on the skill's origin environment.",
        });
      }

      const outcome = yield* syncLock.withPermits(1)(
        Effect.gen(function* () {
          if (!(yield* fs.exists(path.join(input.directory, "SKILL.md")))) {
            return yield* new SkillManagerError({
              operation: "install",
              reason: "candidate-changed",
              diagnostics: "Skill package digest changed after preview.",
            });
          }

          const inspected = yield* packages.inspect(input.directory);
          if (inspected.digest !== input.expectedDigest) {
            return yield* new SkillManagerError({
              operation: "install",
              reason: "candidate-changed",
              diagnostics: "Skill package digest changed after preview.",
            });
          }

          const skillId = SkillSyncStore.legacySkillIdToSkillId(inspected.name);
          const digest = inspected.digest;
          const versionLabel = input.versionLabel ?? inspected.version;
          const release = yield* storeImmutableVersion(skillId, input.directory, {
            expectedDigest: digest,
            ...(versionLabel !== undefined ? { label: versionLabel } : {}),
          });

          const existingDef = yield* syncStore.getDefinition(skillId);
          const existingInst = yield* syncStore.getInstallation(skillId);
          const existingLegacyBefore = (yield* Ref.get(state)).skills.find(
            (entry) =>
              entry.id === skillId || SkillSyncStore.legacySkillIdToSkillId(entry.id) === skillId,
          );
          const touchedDirs = new Set<string>();
          if (existingInst !== null) {
            const checkedInst = yield* detectInstallationLocalModifications(existingInst);
            const revokedExports = yield* revokeInstallationCliExports(
              skillId,
              checkedInst,
              "disabled",
            );
            for (const dir of revokedExports.touchedDirectories) {
              touchedDirs.add(dir);
            }
          }
          if (existingLegacyBefore !== undefined) {
            const legacyTouched = yield* revokeLegacyBindingsForSkill(skillId, "cli-exports");
            for (const dir of legacyTouched) {
              touchedDirs.add(dir);
            }
          }

          const clock = yield* syncStore.advanceClock(environmentId);
          const nowIso = IsoDateTime.make(yield* now);
          const policy: SkillUpdatePolicy = input.policy ?? "automatic";

          const metaValue = {
            name: inspected.name,
            description: inspected.description,
            source: input.source,
            policy,
          };
          const prevDigest = existingDef?.desiredRelease.value.digest;
          const desiredReleaseValue = {
            digest,
            ...(prevDigest !== undefined && prevDigest !== digest
              ? { baseDigest: prevDigest }
              : {}),
            ...(versionLabel !== undefined ? { versionLabel } : {}),
            changeKind: "manual" as const,
            updatedByEnvironmentId: environmentId,
          };
          const definition: SkillDefinition =
            existingDef === null
              ? {
                  id: skillId,
                  createdAt: nowIso,
                  createdByEnvironmentId: environmentId,
                  meta: { value: metaValue, clock },
                  desiredRelease: { value: desiredReleaseValue, clock },
                  propagation: { value: input.propagation, clock },
                  scope: { value: input.scope, clock },
                  deleted: { value: null, clock },
                }
              : {
                  ...existingDef,
                  meta: { value: metaValue, clock },
                  desiredRelease: { value: desiredReleaseValue, clock },
                  propagation: { value: input.propagation, clock },
                  scope: { value: input.scope, clock },
                  deleted: { value: null, clock },
                };

          yield* syncStore.upsertDefinitions([definition]);

          const allowedHere = isAllowedOnThisEnvironment(definition);
          const localVersions = Array.from(
            new Set([...(existingInst?.localVersions ?? []), digest]),
          );
          const installation: SkillInstallation = {
            skillId,
            environmentId,
            installedDigest: allowedHere ? digest : null,
            actualDigest: allowedHere ? digest : null,
            availableUpstreamDigest: null,
            status: allowedHere ? "installed" : "not-in-scope",
            failureReason: null,
            failureDetail: null,
            localVersions,
            cliExports: [],
            lastSyncedAt: nowIso,
          };
          yield* syncStore.saveInstallation(installation);

          yield* writeLock.withPermits(1)(
            Effect.gen(function* () {
              const current = yield* Ref.get(state);
              const existingSource = current.sources.find(
                (entry) => entry.id === input.source.sourceId,
              );
              const resolvedSource: SkillSource = existingSource ?? {
                id: input.source.sourceId,
                label: defaultSourceLabelForKind(input.source.kind, input.source.sourceId),
                kind: input.source.kind,
                enabled: true,
                executable: input.source.kind === "mtskills" ? "mtskills" : "",
                registry: input.source.registry ?? defaultSourceRegistryForKind(input.source.kind),
              };
              const nextSources = existingSource
                ? current.sources
                : [...current.sources, resolvedSource];

              const existingLegacy = current.skills.find(
                (entry) =>
                  entry.id === skillId ||
                  SkillSyncStore.legacySkillIdToSkillId(entry.id) === skillId,
              );
              const activeLinkId = existingLegacy?.id ?? skillId;
              if (yield* filePresent(activePath(activeLinkId))) {
                yield* fs.remove(activePath(activeLinkId)).pipe(Effect.ignore);
              }
              if (activeLinkId !== skillId && (yield* filePresent(activePath(skillId)))) {
                yield* fs.remove(activePath(skillId)).pipe(Effect.ignore);
              }
              const existingVersions = existingLegacy?.versions ?? [];
              const nextVersions = existingVersions.some((entry) => entry.digest === digest)
                ? existingVersions.map((entry) =>
                    entry.digest === digest
                      ? {
                          digest,
                          createdAt: entry.createdAt,
                          ...(versionLabel !== undefined
                            ? { label: versionLabel }
                            : entry.label !== undefined
                              ? { label: entry.label }
                              : {}),
                        }
                      : entry,
                  )
                : [
                    ...existingVersions,
                    {
                      digest,
                      createdAt: nowIso,
                      ...(versionLabel !== undefined ? { label: versionLabel } : {}),
                    },
                  ];

              const nextLegacySkill: ManagedSkill = {
                id: existingLegacy?.id ?? skillId,
                name: inspected.name,
                description: inspected.description,
                sourceId: resolvedSource.id,
                sourceLabel: resolvedSource.label,
                locator: input.source.locator,
                requestedSkill: input.source.requestedSkill,
                versions: nextVersions,
                activeDigest: allowedHere ? digest : null,
                availableDigest: null,
                bindings: [],
                ...(existingLegacy?.backups !== undefined
                  ? { backups: existingLegacy.backups }
                  : {}),
                policy,
                policyOrigin: input.policy !== undefined ? "explicit" : "default",
                status: "ready",
                failure: null,
                failureReason: null,
                checkedAt: nowIso,
              };

              const nextCatalog: SkillCatalog = {
                ...current,
                sources: nextSources,
                skills: existingLegacy
                  ? current.skills.map((entry) =>
                      entry.id === existingLegacy.id ? nextLegacySkill : entry,
                    )
                  : [...current.skills, nextLegacySkill],
              };
              yield* store.saveCatalog(nextCatalog);
              yield* Ref.set(state, { ...nextCatalog, jobs: current.jobs ?? [] });
              yield* Ref.set(gcDirty, true);
              yield* SubscriptionRef.update(revision, (n) => n + 1);
            }),
          );

          yield* bumpSyncedRevision;
          const wasShared =
            existingDef !== null && existingDef.propagation.value.mode !== "local-only";
          if (definition.propagation.value.mode !== "local-only" || wasShared) {
            const previousPropagations =
              existingDef !== null
                ? new Map<SkillId, SkillPropagationPolicy>([
                    [definition.id, existingDef.propagation.value],
                  ])
                : undefined;
            yield* publishSyncDelta({
              changed: { definitions: [definition] },
              ...(previousPropagations !== undefined ? { previousPropagations } : {}),
            });
          }

          return {
            result: {
              skillId,
              definition,
              installation,
              release,
            } satisfies MarketplaceInstallResult,
            touchedDirs,
          };
        }),
      );
      if (outcome.touchedDirs.size > 0) {
        const registered = yield* allTargets;
        const affected = registered.filter((target) => outcome.touchedDirs.has(target.directory));
        if (affected.length > 0) yield* host.refresh(affected);
        yield* refreshDiscovery;
      }
      return outcome.result;
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "install", reason: "io", cause }),
    ),
  );

  return SkillManager.of({
    syncSummary,
    getSyncedDefinition,
    listSyncedState,
    syncedChanges: SubscriptionRef.changes(syncedRevision).pipe(
      Stream.mapEffect(() => listSyncedState),
    ),
    applyRemoteDefinitions,
    updateSkillPolicyOrScope,
    resolveConflict,
    setCliExport,
    exportVersionArchive,
    importVersionArchive,
    tryActivateLocalVersion,
    tryMaterializeFromSource,
    readPackageFile,
    installFromVerifiedDirectory,
    syncChanges: Stream.fromPubSub(syncDeltaPubSub),
    exportSkill: Effect.fn("SkillManager.exportSkill")(
      function* (input: SkillCopySource) {
        const current = yield* Ref.get(state);
        const managed = "id" in input ? yield* get(input.id) : undefined;
        const directory = managed
          ? yield* resolveManagedActiveDirectory(managed, "copy")
          : "path" in input && path.basename(input.path) === "SKILL.md"
            ? path.dirname(input.path)
            : "path" in input
              ? input.path
              : "";
        let origin =
          managed && !managed.snapshotOnly
            ? {
                sourceId: managed.sourceId,
                locator: managed.locator,
                skill: managed.requestedSkill,
              }
            : undefined;
        if ("path" in input) {
          const description = withCopiedOrigin(yield* discovery.describe(input.path), current);
          if (description.external)
            return yield* new SkillManagerError({ operation: "copy", reason: "external" });
          origin = description.origin;
        }
        const source = current.sources.find((entry) => entry.id === origin?.sourceId);
        const pkg = yield* copies.exportPackage(directory);
        return {
          ...pkg,
          // Local source paths are private to the exporting machine and break updates elsewhere.
          ...(origin && source && source.kind !== "local"
            ? {
                origin: {
                  source: {
                    id: source.id,
                    label: source.label,
                    kind: source.kind,
                    enabled: source.enabled,
                    registry: source.registry,
                  },
                  locator: origin.locator,
                  skill: origin.skill,
                },
              }
            : {}),
        };
      },
      copyLock.withPermits(1),
      Effect.mapError((cause) =>
        isSkillManagerError(cause)
          ? cause
          : new SkillManagerError({ operation: "copy", reason: "io", cause }),
      ),
    ),
    previewCopy: Effect.fn("SkillManager.previewCopy")(
      copies.preview,
      Effect.mapError((cause) =>
        isSkillManagerError(cause)
          ? cause
          : new SkillManagerError({ operation: "copy", reason: "io", cause }),
      ),
    ),
    copy: Effect.fn("SkillManager.copy")(
      function* (input: SkillCopyInput) {
        const preview = yield* copies.preview({
          directory: input.directory,
          names: [input.package.name],
        });
        const workKey = yield* random.uuidV4().pipe(Effect.orDie);
        yield* copies.stage(input.package, workKey);
        const origin = portableCopyOrigin(input.package.origin);
        yield* enqueue({
          type: "copy",
          name: input.package.name,
          directory: preview.directory,
          digest: input.package.digest,
          workKey,
          ...(origin ? { origin } : {}),
        }).pipe(Effect.onError(() => copies.discard(workKey).pipe(Effect.ignore)));
      },
      Effect.mapError((cause) =>
        isSkillManagerError(cause)
          ? cause
          : new SkillManagerError({ operation: "copy", reason: "io", cause }),
      ),
    ),
    mutate: enqueue,
    edit: Effect.fn("SkillManager.edit")(
      function* (input: SkillEditAction) {
        // Reject statically invalid edits before they reach job history.
        yield* validateEditInput(input);
        const deferred = yield* Deferred.make<{ readonly digest: string }, SkillManagerError>();
        const jobId = yield* random.uuidV4().pipe(Effect.orDie);
        yield* jobLock.withPermits(1)(
          Effect.gen(function* () {
            const job: SkillJob = {
              id: jobId,
              input,
              origin: "user",
              status: "queued",
              createdAt: yield* now,
              finishedAt: null,
              reason: null,
            };
            yield* Ref.update(editWaiters, (waiters) => {
              const next = new Map(waiters);
              next.set(jobId, deferred);
              return next;
            });
            yield* saveJobs((jobs) => [...jobs, job]);
            yield* worker.enqueue(jobId);
          }),
        );
        return yield* Deferred.await(deferred).pipe(
          Effect.ensuring(
            Ref.update(editWaiters, (waiters) => {
              const next = new Map(waiters);
              next.delete(jobId);
              return next;
            }),
          ),
        );
      },
      Effect.mapError((cause) =>
        isSkillManagerError(cause)
          ? cause
          : new SkillManagerError({ operation: "edit", reason: "io", cause }),
      ),
    ),
    inspect,
    tick,
    snapshot,
    meituanSource: SubscriptionRef.changes(revision).pipe(
      Stream.mapEffect(() => Ref.get(state)),
      Stream.map((catalog) =>
        catalog.sources.find((source) => source.enabled && source.kind === "mtskills"),
      ),
      Stream.changesWith(Object.is),
    ),
    changes: SubscriptionRef.changes(revision).pipe(Stream.mapEffect(() => snapshot)),
    drain: worker.drain,
  });
});
export const layer = Layer.effect(SkillManager, make);
