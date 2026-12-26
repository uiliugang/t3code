// oxlint-disable effecttsgo/node-builtin-import -- fs.watch has no Effect wrapper; this service owns and closes the handles.
// oxlint-disable effecttsgo/global-timers, effecttsgo/global-date -- debounce timers and user-facing timestamps run outside the Effect clock.
import type {
  BrowserImportSourceProfile,
  ZenCookieAutoSyncMapping,
  ZenCookieAutoSyncNowResult,
  ZenCookieAutoSyncSettings,
  ZenCookieAutoSyncStatus,
} from "@t3tools/contracts";
import { DEFAULT_ZEN_COOKIE_AUTO_SYNC } from "@t3tools/contracts";
import type { Cookie, Session } from "electron";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as NodeFS from "node:fs";

import * as DesktopManagedPolicy from "../../app/DesktopManagedPolicy.ts";
import * as BrowserSession from "../BrowserSession.ts";
import { checkBrowserImportPolicy } from "./BrowserImport.ts";
import type { ImportedCookie } from "./CookieDatabase.ts";
import { readFirefoxCookies } from "./FirefoxCookies.ts";
import {
  BROWSER_IMPORT_SOURCES,
  listSourceProfiles,
  resolveCookieDatabase,
  sourcePathContext,
  type BrowserImportSourceDefinition,
} from "./Sources.ts";

/** A running browser flushes its WAL continuously; coalesce into at most one SQLite copy per 30s window. */
const DEBOUNCE_MS = 30_000;
/** Background watcher syncs stop once no preview navigation has touched the mapping for this long. */
const BACKGROUND_SYNC_IDLE_MS = 5 * 60_000;
const SYNC_BUDGET = "2 seconds";
const WATCHED_FILES: ReadonlySet<string> = new Set([
  "cookies.sqlite",
  "cookies.sqlite-wal",
  "cookies.sqlite-shm",
]);

export interface ZenCookieAutoSyncConfigureInput {
  /** The environment whose browser partitions receive the cookies. */
  readonly environmentId: string;
  readonly enabled: boolean;
  readonly mappings: ReadonlyArray<ZenCookieAutoSyncMapping>;
}

export interface ZenCookieAutoSyncOptions {
  /** Tests fold one real edit in milliseconds; production keeps the burst-folding default. */
  readonly debounceMs?: number;
  readonly getSession: BrowserSession.BrowserSession["Service"]["getSession"];
  readonly getPartition?: BrowserSession.BrowserSession["Service"]["getPartition"];
  /** Tests advance activity time without waiting; production uses the wall clock. */
  readonly nowMs?: () => number;
  /** Tests observe background watcher passes; production leaves this unset. */
  readonly onBackgroundSyncComplete?: () => void;
}

interface ManagedMapping {
  readonly mapping: ZenCookieAutoSyncMapping;
  resolvedDatabasePath: string | null;
  session: Session | null;
  watcher: NodeFS.FSWatcher | null;
  /** macOS reports no directory event for an in-place WAL append, so files are watched too. */
  readonly fileWatchers: Map<string, NodeFS.FSWatcher>;
  timer: ReturnType<typeof setTimeout> | null;
  /** `mtime+size` of the database and WAL after the last complete sync; null after a failure. */
  fileFingerprint: string | null;
  /** Tracks a fingerprint that had skipped cookies so permanently rejected cookies retry at most once per file change. */
  skippedFingerprint: string | null;
  /** Cookie identity to full-property fingerprint for cookies already written. */
  cookies: Map<string, string>;
  /** Last configure or navigation time; background watcher syncs go quiet after a long idle. */
  lastActivityAtMs: number;
  readonly semaphore: Semaphore.Semaphore;
  cancelled: boolean;
}

const cookieKey = (cookie: ImportedCookie) =>
  `${cookie.url}\u0000${cookie.domain ?? ""}\u0000${cookie.name}\u0000${cookie.path}`;

const mappingSignature = (mapping: ZenCookieAutoSyncMapping) =>
  `${mapping.sourceId}\u0000${mapping.sourceProfileDirectory}\u0000${mapping.sourceContainerId}\u0000${mapping.targetProfileId}`;

const deduplicateMappings = (
  mappings: ReadonlyArray<ZenCookieAutoSyncMapping>,
): ReadonlyArray<ZenCookieAutoSyncMapping> => {
  const seen = new Set<string>();
  const unique: Array<ZenCookieAutoSyncMapping> = [];
  for (const mapping of mappings) {
    const signature = mappingSignature(mapping);
    if (seen.has(signature)) continue;
    seen.add(signature);
    unique.push(mapping);
  }
  return unique;
};

/** A repeat of the active configuration must not tear down and rebuild every watcher. */
const configureSignature = (input: ZenCookieAutoSyncConfigureInput) =>
  `${input.environmentId}\u0000${input.enabled ? "1" : "0"}\u0000${input.mappings
    .map(mappingSignature)
    .join("\u0001")}`;

const cookieFingerprint = (cookie: ImportedCookie) => JSON.stringify(cookie);

const cookieDomainForMatch = (
  cookie: ImportedCookie,
): { readonly domain: string; readonly hostOnly: boolean } => {
  if (cookie.domain !== undefined) {
    return { domain: cookie.domain.toLowerCase(), hostOnly: false };
  }
  try {
    return { domain: new URL(cookie.url).hostname.toLowerCase(), hostOnly: true };
  } catch {
    return { domain: "", hostOnly: true };
  }
};

const liveCookieIdentity = (domain: string, hostOnly: boolean, path: string, name: string) =>
  `${domain}\u0000${hostOnly ? "1" : "0"}\u0000${path}\u0000${name}`;

const matchesLiveCookie = (
  cookie: ImportedCookie,
  liveCookies: ReadonlyMap<string, ReadonlyArray<Cookie>>,
  currentTimeMs: number,
): boolean => {
  // Already-expired rows in Zen's SQLite will not stay in Electron's store; avoid re-writing them on every Sync now.
  if (cookie.expirationDate !== undefined && cookie.expirationDate * 1000 <= currentTimeMs) {
    return true;
  }
  const { domain, hostOnly } = cookieDomainForMatch(cookie);
  const candidates = liveCookies.get(
    liveCookieIdentity(domain, hostOnly, cookie.path || "/", cookie.name),
  );
  if (candidates === undefined) return false;
  return candidates.some(
    (candidate) =>
      candidate.value === cookie.value &&
      Boolean(candidate.secure) === cookie.secure &&
      Boolean(candidate.httpOnly) === cookie.httpOnly &&
      candidate.sameSite === cookie.sameSite &&
      (cookie.expirationDate === undefined || candidate.session !== true),
  );
};

const nowIso = () => new Date().toISOString();

const errorMessage = (cause: unknown) =>
  cause instanceof Error && cause.message.length > 0 ? cause.message : "Cookie sync failed.";

class ZenCookieWriteError extends Schema.TaggedError<
  ZenCookieWriteError,
  { readonly brand: unique symbol }
>()("ZenCookieWriteError", { cause: Schema.Defect() }) {
  override get message(): string {
    return "A synced cookie could not be written.";
  }
}

export interface ZenCookieInvalidationTarget {
  readonly partitions?: ReadonlyArray<string>;
  readonly session?: Session;
}

export class ZenCookieAutoSync extends Context.Service<
  ZenCookieAutoSync,
  {
    readonly configure: (input: ZenCookieAutoSyncConfigureInput) => Effect.Effect<void>;
    readonly syncNow: () => Effect.Effect<ZenCookieAutoSyncNowResult>;
    readonly syncBeforeNavigate: (scopeKey?: string | undefined) => Effect.Effect<void>;
    readonly invalidateCookies: (target?: ZenCookieInvalidationTarget) => Effect.Effect<void>;
    readonly getStatus: Effect.Effect<ZenCookieAutoSyncStatus>;
  }
>()("@t3tools/desktop/preview/BrowserImport/ZenCookieAutoSync") {}

const make = Effect.fn("ZenCookieAutoSync.make")(function* (options: ZenCookieAutoSyncOptions) {
  const debounceMs = options.debounceMs ?? DEBOUNCE_MS;
  const nowMs = options.nowMs ?? Date.now;
  const managedPolicy = yield* DesktopManagedPolicy.DesktopManagedPolicy;
  const getSession = options.getSession;
  // Fail closed on a policy that cannot be read. The policy service caches its own read, so
  // checking before every configure/sync is cheap and still notices a cached denial.
  const policyAllowed = checkBrowserImportPolicy(managedPolicy.read).pipe(
    Effect.as(true),
    Effect.catchTags({
      BrowserImportPolicyError: () => Effect.succeed(false),
    }),
  );
  const pathContext = yield* sourcePathContext;
  const platformContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const configureLock = yield* Semaphore.make(1);
  const statusRef = yield* Ref.make<ZenCookieAutoSyncStatus>({
    enabled: false,
    syncing: false,
    lastSyncedAt: null,
    lastImported: 0,
    totalSynced: 0,
    lastError: null,
  });

  let settings: ZenCookieAutoSyncSettings = DEFAULT_ZEN_COOKIE_AUTO_SYNC;
  let environmentId: string | null = null;
  let mappings: ReadonlyArray<ManagedMapping> = [];
  let activeSignature: string | null = null;
  let activeEnvironmentId: string | null = null;
  let activeSyncs = 0;
  // Reuse the profile listing for the active configuration; configure and a vanished
  // database path invalidate it so profile edits are still noticed.
  let sourceProfilesCache = new Map<string, ReadonlyArray<BrowserImportSourceProfile>>();

  const definitionFor = (
    sourceId: ZenCookieAutoSyncMapping["sourceId"],
  ): BrowserImportSourceDefinition | undefined =>
    BROWSER_IMPORT_SOURCES.find((definition) => definition.id === sourceId);

  const disabledStatus = (): ZenCookieAutoSyncStatus => ({
    enabled: false,
    syncing: false,
    lastSyncedAt: null,
    lastImported: 0,
    totalSynced: 0,
    lastError: null,
  });

  const totalSyncedCookies = () => mappings.reduce((sum, entry) => sum + entry.cookies.size, 0);

  const stopAll = () => {
    for (const entry of mappings) {
      entry.cancelled = true;
      entry.session = null;
      if (entry.watcher !== null) {
        try {
          entry.watcher.close();
        } catch {
          // The directory may already be gone; closing twice is harmless elsewhere.
        }
        entry.watcher = null;
      }
      for (const watcher of entry.fileWatchers.values()) {
        try {
          watcher.close();
        } catch {
          // The rotated file may already be gone.
        }
      }
      entry.fileWatchers.clear();
      if (entry.timer !== null) {
        clearTimeout(entry.timer);
        entry.timer = null;
      }
    }
    mappings = [];
    settings = DEFAULT_ZEN_COOKIE_AUTO_SYNC;
    environmentId = null;
    activeSignature = null;
    activeEnvironmentId = null;
    sourceProfilesCache = new Map();
  };

  const sourceProfilesFor = Effect.fnUntraced(function* (
    definition: BrowserImportSourceDefinition,
  ) {
    const cached = sourceProfilesCache.get(definition.id);
    if (cached !== undefined) return cached;
    const profiles = yield* listSourceProfiles(definition, pathContext, {
      includeCookieCounts: false,
      includeContainers: false,
    }).pipe(Effect.provide(platformContext));
    sourceProfilesCache.set(definition.id, profiles);
    return profiles;
  });

  const databasePath = Effect.fnUntraced(function* (mapping: ZenCookieAutoSyncMapping) {
    const definition = definitionFor(mapping.sourceId);
    if (definition === undefined) return undefined;
    if (!Number.isInteger(mapping.sourceContainerId) || mapping.sourceContainerId < 0)
      return undefined;
    // The mapping arrives over IPC and from saved settings; only a listed profile may be watched,
    // so a relative `../` or absolute path cannot point at an arbitrary database.
    const profiles = yield* sourceProfilesFor(definition);
    const profile = profiles.find(
      (candidate) => candidate.directory === mapping.sourceProfileDirectory,
    );
    if (profile === undefined) {
      // Drop the listing so a later configure or navigation rescans when profiles change.
      sourceProfilesCache.delete(definition.id);
      return undefined;
    }
    const database = yield* resolveCookieDatabase(definition, pathContext, profile.directory).pipe(
      Effect.provide(platformContext),
    );
    if (database === undefined) sourceProfilesCache.delete(definition.id);
    return database;
  });

  const resolveEntryDatabasePath = Effect.fnUntraced(function* (entry: ManagedMapping) {
    if (entry.resolvedDatabasePath !== null) return entry.resolvedDatabasePath;
    const resolved = yield* databasePath(entry.mapping);
    if (resolved !== undefined) entry.resolvedDatabasePath = resolved;
    return resolved;
  });

  const fileFingerprint = Effect.fn("ZenCookieAutoSync.fileFingerprint")(function* (
    database: string,
  ) {
    const fileSystem = yield* FileSystem.FileSystem.pipe(Effect.provide(platformContext));
    const stat = (path: string) =>
      fileSystem.stat(path).pipe(
        Effect.map((info) => {
          const mtime = Option.getOrUndefined(info.mtime)?.getTime() ?? 0;
          return `${mtime}:${info.size}`;
        }),
        Effect.orElseSucceed(() => "missing"),
      );
    const [main, wal] = yield* Effect.all([stat(database), stat(`${database}-wal`)]);
    return `${main}|${wal}`;
  });

  const sessionFor = Effect.fn("ZenCookieAutoSync.sessionFor")(function* (
    mapping: ZenCookieAutoSyncMapping,
  ) {
    if (environmentId === null) return undefined;
    const partition = BrowserSession.resolvePartitionScope(environmentId, mapping.targetProfileId);
    return yield* getSession(partition.scope, partition.persistent, partition.namespace);
  });

  const readLiveCookies = Effect.fnUntraced(function* (session: Session) {
    if (typeof session.cookies.get !== "function") return undefined;
    const cookies = yield* Effect.tryPromise({
      try: () => session.cookies.get({}),
      catch: (cause) => new ZenCookieWriteError({ cause }),
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (cookies === undefined) return undefined;
    const byKey = new Map<string, Array<Cookie>>();
    for (const cookie of cookies) {
      const domain = (cookie.domain ?? "").toLowerCase();
      const hostOnly = cookie.hostOnly ?? !domain.startsWith(".");
      const key = liveCookieIdentity(domain, hostOnly, cookie.path || "/", cookie.name);
      const list = byKey.get(key);
      if (list === undefined) byKey.set(key, [cookie]);
      else list.push(cookie);
    }
    return byKey;
  });

  const writeCookies = Effect.fnUntraced(function* (
    entry: ManagedMapping,
    cookies: ReadonlyArray<ImportedCookie>,
    reconcileLive = false,
  ) {
    let session: Session | undefined;
    let liveCookies: ReadonlyMap<string, ReadonlyArray<Cookie>> | undefined;
    const shouldReconcileLive = reconcileLive && entry.cookies.size > 0 && cookies.length > 0;
    if (shouldReconcileLive) {
      session = yield* sessionFor(entry.mapping);
      if (session === undefined) return { imported: 0, skipped: cookies.length, failed: true };
      entry.session = session;
      liveCookies = yield* readLiveCookies(session);
    }
    const currentTimeMs = shouldReconcileLive ? nowMs() : 0;
    const written = new Map<string, string>();
    const pending: Array<{
      readonly cookie: ImportedCookie;
      readonly key: string;
      readonly fingerprint: string;
    }> = [];
    for (const cookie of cookies) {
      const key = cookieKey(cookie);
      const fingerprint = cookieFingerprint(cookie);
      const unchangedInSource = entry.cookies.get(key) === fingerprint;
      const unchangedInTarget =
        !shouldReconcileLive ||
        (liveCookies !== undefined && matchesLiveCookie(cookie, liveCookies, currentTimeMs));
      if (unchangedInSource && unchangedInTarget) {
        written.set(key, fingerprint);
      } else {
        pending.push({ cookie, key, fingerprint });
      }
    }
    if (pending.length === 0) {
      entry.cookies = written;
      return { imported: 0, skipped: 0, failed: false };
    }
    session ??= yield* sessionFor(entry.mapping);
    if (session === undefined) return { imported: 0, skipped: pending.length, failed: true };
    entry.session = session;
    let imported = 0;
    let skipped = 0;
    for (const item of pending) {
      const ok = yield* Effect.tryPromise({
        try: () =>
          session.cookies.set({
            url: item.cookie.url,
            name: item.cookie.name,
            value: item.cookie.value,
            ...(item.cookie.domain === undefined ? {} : { domain: item.cookie.domain }),
            path: item.cookie.path,
            secure: item.cookie.secure,
            httpOnly: item.cookie.httpOnly,
            sameSite: item.cookie.sameSite,
            ...(item.cookie.expirationDate === undefined
              ? {}
              : { expirationDate: item.cookie.expirationDate }),
          }),
        catch: (cause) => new ZenCookieWriteError({ cause }),
      }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (ok) {
        imported += 1;
        written.set(item.key, item.fingerprint);
      } else {
        skipped += 1;
      }
    }
    entry.cookies = written;
    if (imported > 0) {
      yield* Effect.tryPromise({
        try: () => session.cookies.flushStore(),
        catch: (cause) => new ZenCookieWriteError({ cause }),
      }).pipe(Effect.ignore);
    }
    return { imported, skipped, failed: false };
  });

  const syncEntry = Effect.fnUntraced(function* (
    entry: ManagedMapping,
    force: boolean,
    background = false,
  ) {
    if (entry.cancelled) return { imported: 0, skipped: 0, changed: false };
    return yield* entry.semaphore.withPermits(1)(
      Effect.gen(function* () {
        if (entry.cancelled) return { imported: 0, skipped: 0, changed: false };
        // A watcher-only pass while no preview has navigated recently would keep copying
        // SQLite every time the browser background-writes its WAL. Navigations and explicit
        // syncs still restore the background pass.
        if (background && nowMs() - entry.lastActivityAtMs >= BACKGROUND_SYNC_IDLE_MS) {
          return { imported: 0, skipped: 0, changed: false };
        }
        const hadCachedPath = entry.resolvedDatabasePath !== null;
        let database = yield* resolveEntryDatabasePath(entry);
        if (database === undefined) return { imported: 0, skipped: 0, changed: false };
        let fingerprint = yield* fileFingerprint(database);
        if (fingerprint.startsWith("missing|") && hadCachedPath) {
          entry.resolvedDatabasePath = null;
          sourceProfilesCache.delete(entry.mapping.sourceId);
          database = yield* resolveEntryDatabasePath(entry);
          if (database === undefined) return { imported: 0, skipped: 0, changed: false };
          fingerprint = yield* fileFingerprint(database);
        }
        if (!force && fingerprint === entry.fileFingerprint) {
          return { imported: 0, skipped: 0, changed: false };
        }
        const cookies = yield* readFirefoxCookies(database, {
          userContextId: entry.mapping.sourceContainerId,
        }).pipe(
          Effect.scoped,
          Effect.provide(platformContext),
          Effect.tapError(() =>
            Effect.sync(() => {
              entry.resolvedDatabasePath = null;
              sourceProfilesCache.delete(entry.mapping.sourceId);
            }),
          ),
        );
        const result = yield* writeCookies(entry, cookies, force);
        // Retry a partial write once on the same file fingerprint, then settle until the database changes
        // so permanently rejected cookies do not re-copy SQLite on every navigation or fs event.
        if (result.failed) {
          entry.fileFingerprint = null;
          entry.skippedFingerprint = null;
        } else if (result.skipped > 0) {
          if (entry.skippedFingerprint === fingerprint) {
            entry.fileFingerprint = fingerprint;
          } else {
            entry.fileFingerprint = null;
            entry.skippedFingerprint = fingerprint;
          }
        } else {
          entry.fileFingerprint = fingerprint;
          entry.skippedFingerprint = null;
        }
        return {
          imported: result.imported,
          skipped: result.skipped,
          changed: result.imported > 0,
        };
      }),
    );
  });

  const recordSuccess = (imported: number) =>
    Ref.update(statusRef, (status) => ({
      ...status,
      lastSyncedAt: nowIso(),
      lastImported: imported,
      totalSynced: totalSyncedCookies(),
      lastError: null,
    }));

  const recordFailure = (cause: unknown) =>
    Ref.update(statusRef, (status) => ({ ...status, lastError: errorMessage(cause) }));

  const runEntry = Effect.fnUntraced(function* (
    entry: ManagedMapping,
    force: boolean,
    record = true,
    background = false,
  ) {
    // The managed policy is re-read on every sync, so a watcher that fires after an admin denies
    // cookie import must stop the watchers instead of copying more cookies.
    if (!(yield* policyAllowed)) {
      stopAll();
      yield* Ref.set(statusRef, disabledStatus());
      return { imported: 0, skipped: 0, changed: false, failed: true };
    }
    const outcome = yield* syncEntry(entry, force, background).pipe(
      Effect.map((result) => ({ ok: true as const, result })),
      Effect.catch((cause) => Effect.succeed({ ok: false as const, cause })),
    );
    if (outcome.ok) {
      if (record && (outcome.result.changed || force))
        yield* recordSuccess(outcome.result.imported);
      else if (record) {
        const totalSynced = totalSyncedCookies();
        yield* Ref.update(statusRef, (status) =>
          status.totalSynced === totalSynced ? status : { ...status, totalSynced },
        );
      }
      return { ...outcome.result, failed: false };
    }
    yield* recordFailure(outcome.cause);
    return { imported: 0, skipped: 0, changed: false, failed: true };
  });

  const scheduleSync = (entry: ManagedMapping) => {
    // Coalesce into the armed window instead of resetting: continuous WAL writes would starve a trailing timer.
    if (entry.cancelled || entry.timer !== null) return;
    entry.timer = setTimeout(() => {
      entry.timer = null;
      if (entry.cancelled) return;
      // A watcher callback is a runtime boundary; the captured context carries the platform services.
      Effect.runForkWith(platformContext)(
        runEntry(entry, false, true, true).pipe(
          Effect.tap(() => Effect.sync(() => options.onBackgroundSyncComplete?.())),
        ),
      );
    }, debounceMs);
    entry.timer.unref?.();
  };

  const closeFileWatcher = (entry: ManagedMapping, filePath: string) => {
    const watcher = entry.fileWatchers.get(filePath);
    if (watcher === undefined) return;
    entry.fileWatchers.delete(filePath);
    try {
      watcher.close();
    } catch {
      // The error handler that routed here may already have closed it.
    }
  };

  const watchFile = (entry: ManagedMapping, filePath: string) => {
    if (entry.cancelled || entry.fileWatchers.has(filePath)) return;
    let watcher: NodeFS.FSWatcher;
    try {
      watcher = NodeFS.watch(filePath, { persistent: false }, (eventType) => {
        if (entry.cancelled) return;
        scheduleSync(entry);
        // A rotated WAL is a new inode the old watch cannot follow; reattach now that it exists,
        // or let the directory watcher reattach it when Firefox recreates the file.
        if (eventType !== "rename") return;
        closeFileWatcher(entry, filePath);
        watchFile(entry, filePath);
      });
    } catch {
      return;
    }
    watcher.on("error", () => {
      closeFileWatcher(entry, filePath);
      watchFile(entry, filePath);
    });
    entry.fileWatchers.set(filePath, watcher);
  };

  /** A live WAL is appended in place, which macOS never reports to its directory watcher. */
  const watchDatabaseFiles = (entry: ManagedMapping, database: string) => {
    watchFile(entry, database);
    const wal = `${database}-wal`;
    // SQLite removes the WAL after the last writer closes, so do not hold a watch on a dead path.
    if (NodeFS.existsSync(wal)) watchFile(entry, wal);
    else closeFileWatcher(entry, wal);
  };

  const watchEntry = Effect.fnUntraced(function* (entry: ManagedMapping) {
    const database = yield* resolveEntryDatabasePath(entry);
    if (database === undefined) return;
    const path = yield* Path.Path;
    yield* Effect.sync(() => {
      try {
        const watcher = NodeFS.watch(
          path.dirname(database),
          { persistent: false },
          (_event, file) => {
            if (entry.cancelled) return;
            if (file !== null && !WATCHED_FILES.has(String(file))) return;
            scheduleSync(entry);
            // Creation, rotation and deletion of the sidecars are only visible here.
            watchDatabaseFiles(entry, database);
          },
        );
        watcher.on("error", () => {
          try {
            watcher.close();
          } catch {
            // Ignore: the watcher is unusable either way.
          }
          if (entry.watcher === watcher) entry.watcher = null;
        });
        entry.watcher = watcher;
        watchDatabaseFiles(entry, database);
      } catch {
        // A profile that vanished keeps its mapping; Sync now reports the read failure.
      }
    });
  });

  /** Enabling must copy the cookies already there; a watcher alone would wait for the next edit. */
  const initialSync = Effect.fnUntraced(function* (entries: ReadonlyArray<ManagedMapping>) {
    let imported = 0;
    let failed = false;
    for (const entry of entries) {
      const result = yield* runEntry(entry, true, false);
      imported += result.imported;
      failed ||= result.failed;
    }
    if (!failed) yield* recordSuccess(imported);
    else
      yield* Ref.update(statusRef, (status) => ({
        ...status,
        totalSynced: totalSyncedCookies(),
      }));
  });

  const configure = Effect.fn("ZenCookieAutoSync.configure")(function* (
    input: ZenCookieAutoSyncConfigureInput,
  ) {
    if (!(yield* policyAllowed) || !input.enabled || input.mappings.length === 0) {
      stopAll();
      yield* Ref.set(statusRef, disabledStatus());
      return;
    }
    const uniqueMappings = deduplicateMappings(input.mappings);
    const signature = configureSignature({ ...input, mappings: uniqueMappings });
    // The bridge can repeat the active settings after an unrelated update; keep the watchers and
    // skip a second initial import.
    if (signature === activeSignature) return;
    const previousBySignature = new Map(
      mappings.map(
        (entry) =>
          [
            mappingSignature(entry.mapping),
            {
              session: entry.session,
              fileFingerprint: entry.fileFingerprint,
              skippedFingerprint: entry.skippedFingerprint,
              cookies: new Map(entry.cookies),
            },
          ] as const,
      ),
    );
    const environmentChanged = activeEnvironmentId !== input.environmentId;
    const previousStatus = yield* Ref.get(statusRef);
    stopAll();
    environmentId = input.environmentId;
    settings = { enabled: true, mappings: uniqueMappings };
    mappings = yield* Effect.forEach(uniqueMappings, (mapping) =>
      Semaphore.make(1).pipe(
        Effect.map((semaphore): ManagedMapping => {
          const previous = environmentChanged
            ? undefined
            : previousBySignature.get(mappingSignature(mapping));
          return {
            mapping,
            resolvedDatabasePath: null,
            session: previous?.session ?? null,
            watcher: null,
            fileWatchers: new Map(),
            timer: null,
            fileFingerprint: previous?.fileFingerprint ?? null,
            skippedFingerprint: previous?.skippedFingerprint ?? null,
            cookies: previous === undefined ? new Map() : previous.cookies,
            lastActivityAtMs: nowMs(),
            semaphore,
            cancelled: false,
          };
        }),
      ),
    );
    const hasSurvivingMappings =
      !environmentChanged &&
      mappings.some((entry) => previousBySignature.has(mappingSignature(entry.mapping)));
    yield* Ref.set(statusRef, {
      enabled: true,
      syncing: false,
      lastSyncedAt: hasSurvivingMappings ? previousStatus.lastSyncedAt : null,
      lastImported: hasSurvivingMappings ? previousStatus.lastImported : 0,
      totalSynced: totalSyncedCookies(),
      lastError: null,
    });
    yield* Effect.forEach(mappings, watchEntry, { concurrency: 1 }).pipe(
      Effect.provide(platformContext),
    );
    activeSignature = signature;
    activeEnvironmentId = input.environmentId;
    // A newly enabled or changed mapping has no fingerprint or write history, and a new
    // environment starts with an empty session, so those need one forced pass before the first
    // file event.
    const targets = mappings.filter(
      (entry) => environmentChanged || !previousBySignature.has(mappingSignature(entry.mapping)),
    );
    if (targets.length > 0) yield* initialSync(targets).pipe(Effect.provide(platformContext));
  }, configureLock.withPermits(1));

  const withSyncingStatus = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        activeSyncs += 1;
      }).pipe(
        Effect.andThen(
          Ref.update(statusRef, (status) =>
            status.syncing ? status : { ...status, syncing: true },
          ),
        ),
      ),
      () => effect,
      () =>
        Effect.sync(() => {
          activeSyncs = Math.max(0, activeSyncs - 1);
          return activeSyncs === 0;
        }).pipe(
          Effect.flatMap((idle) =>
            idle
              ? Ref.update(statusRef, (status) =>
                  status.syncing ? { ...status, syncing: false } : status,
                )
              : Effect.void,
          ),
        ),
    );

  const snapshotTargets = (scopeKey?: string) =>
    configureLock.withPermits(1)(
      Effect.sync(() => {
        if (!settings.enabled || mappings.length === 0) return [] as ReadonlyArray<ManagedMapping>;
        return scopeKey === undefined
          ? [...mappings]
          : mappings.filter(
              (entry) =>
                environmentId !== null &&
                BrowserSession.resolvePartitionScope(environmentId, entry.mapping.targetProfileId)
                  .scope === scopeKey,
            );
      }),
    );

  const syncBeforeNavigate = Effect.fn("ZenCookieAutoSync.syncBeforeNavigate")(function* (
    scopeKey?: string,
  ) {
    yield* Effect.gen(function* () {
      const targets = yield* snapshotTargets(scopeKey);
      if (targets.length === 0) return;
      if (!(yield* policyAllowed)) {
        yield* configureLock.withPermits(1)(
          Effect.gen(function* () {
            stopAll();
            yield* Ref.set(statusRef, disabledStatus());
          }),
        );
        return;
      }
      const activityAt = nowMs();
      for (const entry of targets) entry.lastActivityAtMs = activityAt;
      yield* withSyncingStatus(
        Effect.forEach(targets, (entry) => runEntry(entry, false), { concurrency: 1 }),
      );
    }).pipe(Effect.timeoutOption(SYNC_BUDGET), Effect.asVoid);
  });

  const syncNow = Effect.fn("ZenCookieAutoSync.syncNow")(function* () {
    const targets = yield* snapshotTargets();
    if (targets.length === 0)
      return { imported: 0, totalSynced: 0, skipped: 0, syncedAt: nowIso() };
    if (!(yield* policyAllowed)) {
      yield* configureLock.withPermits(1)(
        Effect.gen(function* () {
          stopAll();
          yield* Ref.set(statusRef, disabledStatus());
        }),
      );
      return { imported: 0, totalSynced: 0, skipped: 0, syncedAt: nowIso() };
    }
    const activityAt = nowMs();
    for (const entry of targets) entry.lastActivityAtMs = activityAt;
    return yield* withSyncingStatus(
      Effect.gen(function* () {
        let imported = 0;
        let skipped = 0;
        let failed = false;
        for (const entry of targets) {
          const result = yield* runEntry(entry, true, false);
          imported += result.imported;
          skipped += result.skipped;
          failed ||= result.failed;
        }
        const totalSynced = totalSyncedCookies();
        // One aggregate write: a later mapping that imports nothing must not zero an earlier count,
        // and a failed mapping keeps its recorded error instead of a success clearing it.
        if (!failed) yield* recordSuccess(imported);
        else yield* Ref.update(statusRef, (status) => ({ ...status, totalSynced }));
        return { imported, totalSynced, skipped, syncedAt: nowIso() };
      }),
    );
  });

  const matchesInvalidation = Effect.fnUntraced(function* (
    entry: ManagedMapping,
    target: ZenCookieInvalidationTarget | undefined,
  ) {
    if (target === undefined || (target.partitions === undefined && target.session === undefined)) {
      return true;
    }
    if (target.session !== undefined && entry.session === target.session) return true;
    if (target.partitions === undefined) return false;
    if (environmentId === null || options.getPartition === undefined) return true;
    const scope = BrowserSession.resolvePartitionScope(
      environmentId,
      entry.mapping.targetProfileId,
    );
    const partition = yield* options
      .getPartition(scope.scope, scope.persistent, scope.namespace)
      .pipe(Effect.orElseSucceed(() => undefined));
    return partition === undefined || target.partitions.includes(partition);
  });

  const invalidateCookies = Effect.fn("ZenCookieAutoSync.invalidateCookies")(function* (
    target?: ZenCookieInvalidationTarget,
  ) {
    if (mappings.length === 0) return;
    for (const entry of mappings) {
      yield* entry.semaphore.withPermits(1)(
        Effect.gen(function* () {
          if (!(yield* matchesInvalidation(entry, target))) return;
          entry.fileFingerprint = null;
          entry.skippedFingerprint = null;
          entry.cookies.clear();
        }),
      );
    }
    const totalSynced = totalSyncedCookies();
    yield* Ref.update(statusRef, (status) =>
      status.totalSynced === totalSynced ? status : { ...status, totalSynced },
    );
  }, configureLock.withPermits(1));

  yield* Effect.addFinalizer(() => Effect.sync(stopAll));

  return ZenCookieAutoSync.of({
    configure,
    syncNow,
    syncBeforeNavigate,
    invalidateCookies,
    getStatus: Ref.get(statusRef),
  });
});

export const layerWithOptions = (options: ZenCookieAutoSyncOptions) =>
  Layer.effect(ZenCookieAutoSync, make(options));

export const layer = Layer.effect(
  ZenCookieAutoSync,
  Effect.flatMap(BrowserSession.BrowserSession, (browserSession) =>
    make({
      getSession: browserSession.getSession,
      getPartition: browserSession.getPartition,
    }),
  ),
);
