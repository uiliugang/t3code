import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as YAML from "yaml";
import {
  SkillManagerError,
  type IsoDateTime,
  type SkillId,
  type SkillNativeFeature,
  type SkillRelease,
  type SkillSource,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { routineSpan } from "@t3tools/shared/observability";
import { officialNpmRegistryArgs } from "@t3tools/shared/npmRegistry";
import { resolveCommandPath, resolveSpawnCommand } from "@t3tools/shared/shell";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { spawnAndCollect } from "@t3tools/provider-core/server/snapshotProbe";
import { sanitizeFailureText } from "@t3tools/provider-core/server/failure";
import * as NodeUtil from "node:util";
import * as ServerConfig from "../config.ts";
import { makeSkillInstallerNode } from "./skillInstallerNode.ts";
import * as SkillMarketplaceArchive from "./SkillMarketplaceArchive.ts";

const metadataSchema = Schema.Struct({
  name: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/)),
  description: Schema.String.check(Schema.isMinLength(1)),
  version: Schema.optionalKey(Schema.String),
});
const decodeMetadata = Schema.decodeUnknownEffect(metadataSchema);
const decodeUnknownJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const isSkillManagerError = Schema.is(SkillManagerError);
const DEFAULT_SKILLHUB_BASE_URL = "https://api.skillhub.cn";
const DEFAULT_CLAWHUB_BASE_URL = "https://clawhub.ai";
const SAFE_SKILL_SEGMENT_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const SAFE_SKILL_VERSION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,63}$/;
const MAX_MARKETPLACE_MANIFEST_ENTRIES_FETCH_ALL = 20;

function isJsonManifestUrl(raw: string): boolean {
  if (raw.length === 0 || raw.startsWith("-")) return false;
  const lower = raw.toLowerCase();
  if (!lower.startsWith("https://") && !lower.startsWith("http://")) return false;
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === "https:" || parsed.protocol === "http:") &&
      parsed.pathname.toLowerCase().endsWith(".json")
    );
  } catch {
    return false;
  }
}

function splitAtLastVersion(raw: string): {
  readonly base: string;
  readonly version: string | undefined;
} {
  const atIndex = raw.lastIndexOf("@");
  if (atIndex === -1) return { base: raw, version: undefined };
  return { base: raw.slice(0, atIndex), version: raw.slice(atIndex + 1) };
}

function splitGitLocatorRef(locator: string): {
  readonly url: string;
  readonly ref: string | undefined;
} | null {
  const hashIndex = locator.indexOf("#");
  if (hashIndex === -1) return { url: locator, ref: undefined };
  const url = locator.slice(0, hashIndex);
  const ref = locator.slice(hashIndex + 1);
  if (url.length === 0 || ref.trim().length === 0) return null;
  return { url, ref };
}
interface PackageInput {
  readonly source: SkillSource;
  readonly locator: string;
  readonly skill: string;
  readonly staging: string;
}
interface FetchAllInput {
  readonly source: SkillSource;
  readonly locator: string;
  readonly skill?: string;
  readonly staging: string;
}
interface PackageFile {
  readonly path: string;
  readonly hash: string;
  readonly text: string;
  readonly truncated: boolean;
}
export const SKILL_RELEASE_CACHE_FILE = ".t3-release.json";
export const MAX_SKILL_TEXT_FILE_BYTES = 256 * 1024;
// Reading a slice of a long document may inspect a bigger file, but never unbounded.
const MAX_PAGED_SKILL_TEXT_FILE_BYTES = 4 * 1024 * 1024;
const RESERVED_SKILL_SEGMENTS = new Set([".git", "node_modules", ".cache"]);
/** A portable, package-relative path, or English diagnostics the caller can surface. */
export function validateRelativeSkillPath(
  relativePath: string,
  options?: { readonly forbidReserved?: boolean },
): string | null {
  if (relativePath.length === 0) return "A skill file path is required.";
  if (/^[/\\]|[/\\]$/.test(relativePath))
    return "Skill file paths must be relative and cannot start or end with a separator.";
  if (/[\\:\0]/.test(relativePath))
    return "Skill file paths cannot contain a backslash, `:` or NUL bytes.";
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === ".."))
    return "Skill file paths cannot contain empty, `.` or `..` segments.";
  if (options?.forbidReserved) {
    const lowerSegments = segments.map((segment) => segment.toLowerCase());
    const lowerName = lowerSegments.at(-1) ?? "";
    if (
      relativePath.toLowerCase() === SKILL_RELEASE_CACHE_FILE.toLowerCase() ||
      lowerSegments.some((segment) => RESERVED_SKILL_SEGMENTS.has(segment)) ||
      lowerName === ".ds_store" ||
      (lowerSegments.at(-2) === "__pycache__" && lowerName.endsWith(".pyc"))
    )
      return "This skill file path is reserved for skill tooling.";
  }
  return null;
}
export interface PackageContents {
  readonly name: string;
  readonly description: string;
  readonly digest: string;
  readonly directory: string;
  readonly version?: string;
  readonly files: ReadonlyArray<PackageFile>;
  readonly totalBytes: number;
  readonly truncated: boolean;
}
export class SkillPackages extends Context.Service<
  SkillPackages,
  {
    readonly prepare: (source: SkillSource) => Effect.Effect<string, SkillManagerError>;
    readonly metadata: (
      directory: string,
    ) => Effect.Effect<{ readonly name: string; readonly description: string }, SkillManagerError>;
    readonly inspect: (
      directory: string,
      destination?: string,
      includeRuntimeCache?: boolean,
    ) => Effect.Effect<PackageContents, SkillManagerError>;
    readonly extractRelease: (input: {
      readonly directory: string;
      readonly skillId: SkillId;
      readonly createdAt: IsoDateTime;
      readonly label?: string | undefined;
      readonly inspected?: PackageContents | undefined;
    }) => Effect.Effect<SkillRelease, SkillManagerError>;
    readonly readFileText: (
      directory: string,
      relativePath: string,
      options?: { readonly startLine?: number; readonly maxLines?: number },
    ) => Effect.Effect<{ readonly text: string; readonly truncated: boolean }, SkillManagerError>;
    readonly matchesDigest: (
      pkg: PackageContents,
      digest: string,
    ) => Effect.Effect<boolean, SkillManagerError>;
    readonly diagnose: (source: SkillSource) => Effect.Effect<void, SkillManagerError>;
    readonly fetch: (input: PackageInput) => Effect.Effect<PackageContents, SkillManagerError>;
    readonly fetchAll: (input: FetchAllInput) => Effect.Effect<
      {
        readonly root: string;
        readonly candidates: ReadonlyArray<{
          readonly name: string;
          readonly description: string;
          readonly directory: string;
        }>;
      },
      SkillManagerError
    >;
  }
>()("t3/skills/SkillPackages") {}

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const environment = yield* HostProcess.Environment;
  const digester = yield* Digest.Digest;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const config = yield* ServerConfig.ServerConfig;
  const skillInstallerNode = yield* makeSkillInstallerNode;
  const layerMarketplaceHttpClient = yield* Effect.serviceOption(
    SkillMarketplaceArchive.MarketplaceHttpClient,
  );
  const inside = (root: string, file: string) => file === root || file.startsWith(root + path.sep);

  // Shared helpers run inside download/diagnose spans to avoid per-step span noise.
  const resolveHttpFetch = Effect.fnUntraced(function* () {
    const callClient = yield* Effect.serviceOption(SkillMarketplaceArchive.MarketplaceHttpClient);
    const active = Option.isSome(callClient) ? callClient : layerMarketplaceHttpClient;
    return Option.isSome(active) ? active.value.fetch : undefined;
  });

  const resolveRegistryBaseUrl = Effect.fnUntraced(function* (
    registry: string,
    defaultUrl: string,
  ) {
    const trimmed = registry.trim().replace(/\/+$/, "");
    const candidate = trimmed.length > 0 ? trimmed : defaultUrl;
    const allowHttp =
      trimmed.length > 0 && SkillMarketplaceArchive.isLocalLoopbackHttpUrl(candidate);
    const parsed = yield* SkillMarketplaceArchive.validateMarketplaceHttpUrl(candidate, {
      allowHttp,
    });
    return {
      baseUrl: `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`,
      allowHttp: parsed.protocol === "http:",
    };
  });

  const skillHubHeaders = (): Readonly<Record<string, string>> | undefined => {
    const apiKey = environment.SKILLHUB_API_KEY?.trim();
    return apiKey ? { "X-API-Key": apiKey } : undefined;
  };

  const clawHubHeaders = (): Readonly<Record<string, string>> | undefined => {
    const token = environment.CLAWHUB_TOKEN?.trim();
    return token ? { Authorization: `Bearer ${token}` } : undefined;
  };

  const resolveSubdirectoryInside = Effect.fnUntraced(function* (
    rootReal: string,
    relativePath: string,
  ) {
    const subPath = path.join(rootReal, ...relativePath.split("/"));
    if (!(yield* fs.exists(subPath))) {
      return yield* new SkillManagerError({
        operation: "discover",
        reason: "not-found",
        diagnostics: `Marketplace skill path "${relativePath}" does not exist.`,
      });
    }
    const realSub = yield* fs.realPath(subPath);
    if (!inside(rootReal, realSub)) {
      return yield* new SkillManagerError({
        operation: "discover",
        reason: "invalid-package",
        diagnostics: `Marketplace skill path "${relativePath}" escaped repository root.`,
      });
    }
    const info = yield* fs.stat(realSub);
    if (info.type !== "Directory") {
      return yield* new SkillManagerError({
        operation: "discover",
        reason: "invalid-package",
        diagnostics: `Marketplace skill path "${relativePath}" is not a directory.`,
      });
    }
    return realSub;
  });

  const materializeMarketplaceEntry = Effect.fnUntraced(function* (
    entry: SkillMarketplaceArchive.ParsedMarketplaceEntry,
    stagingDir: string,
    options: { readonly manifestIsHttps: boolean; readonly repoRoot?: string },
  ) {
    const fetchFn = yield* resolveHttpFetch();
    if (entry.source.kind === "relative") {
      if (options.repoRoot === undefined) {
        return yield* new SkillManagerError({
          operation: "fetch",
          reason: "invalid-package",
          diagnostics: "Relative marketplace plugin sources require a Git repository marketplace.",
        });
      }
      return yield* resolveSubdirectoryInside(options.repoRoot, entry.source.path);
    }
    if (entry.source.kind === "git") {
      const repoDir = path.join(stagingDir, "repo");
      yield* SkillMarketplaceArchive.cloneGitRepositorySafe({
        url: entry.source.url,
        destination: repoDir,
        ref: entry.source.ref,
        spawner,
        environment,
      });
      const repoReal = yield* fs.realPath(repoDir);
      return entry.source.path !== undefined
        ? yield* resolveSubdirectoryInside(repoReal, entry.source.path)
        : repoReal;
    }
    const allowHttp =
      !options.manifestIsHttps && SkillMarketplaceArchive.isLocalLoopbackHttpUrl(entry.source.url);
    const archiveResponse = yield* SkillMarketplaceArchive.fetchBoundedBytes(entry.source.url, {
      allowHttp,
      maxBytes: SkillMarketplaceArchive.MARKETPLACE_MAX_ARCHIVE_BYTES,
      fetch: fetchFn,
    });
    const extracted = yield* SkillMarketplaceArchive.extractZipArchiveSafe(
      archiveResponse.bytes,
      path.join(stagingDir, "download"),
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    return entry.source.path !== undefined
      ? yield* resolveSubdirectoryInside(extracted.rootDir, entry.source.path)
      : extracted.rootDir;
  });

  // Shared by metadata and release extraction under the caller's span.
  const readFrontmatter = Effect.fnUntraced(function* (directory: string) {
    if (Number((yield* fs.stat(path.join(directory, "SKILL.md"))).size) > 1024 * 1024)
      return yield* new SkillManagerError({ operation: "metadata", reason: "invalid-package" });
    const contents = yield* fs.readFileString(path.join(directory, "SKILL.md"));
    const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(contents);
    if (!match?.[1])
      return yield* new SkillManagerError({ operation: "metadata", reason: "invalid-package" });
    return yield* Effect.try({
      try: () => YAML.parse(match[1]!) as unknown,
      catch: (cause) =>
        new SkillManagerError({ operation: "metadata", reason: "invalid-package", cause }),
    });
  });

  const readMetadata = Effect.fn("SkillPackages.readMetadata", { attributes: routineSpan })(
    function* (directory: string) {
      const data = yield* readFrontmatter(directory);
      return yield* decodeMetadata(data);
    },
  );

  const run = Effect.fn("SkillPackages.runInstaller")(
    function* (binary: string, args: string[], cwd: string, registry: string) {
      const env = {
        ...environment,
        DISABLE_TELEMETRY: "1",
        DO_NOT_TRACK: "1",
        CI: "1",
        ...(registry ? { npm_config_registry: registry } : {}),
      };
      const executable = yield* resolveCommandPath(binary, { env }).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      const invocation = executable
        ? yield* skillInstallerNode(executable, args, env).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
          )
        : undefined;
      const spawnEnv = invocation?.env ?? env;
      const resolved = yield* resolveSpawnCommand(
        invocation?.command ?? binary,
        invocation?.args ?? args,
        { env: spawnEnv },
      );
      const result = yield* spawnAndCollect(
        binary,
        ChildProcess.make(resolved.command, resolved.args, {
          cwd,
          env: spawnEnv,
          shell: resolved.shell,
        }),
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      if (result.code !== 0) {
        const diagnostic = `${result.stderr} ${result.stdout}`;
        const reason = /unauthori[sz]ed|authentication|login|\b401\b|\b403\b/i.test(diagnostic)
          ? "authentication"
          : /ENOTFOUND|ECONNREFUSED|ETIMEDOUT|network|fetch failed/i.test(diagnostic)
            ? "network"
            : "installer-failed";
        return yield* new SkillManagerError({
          operation: "install",
          reason,
          diagnostics: `Installer exited with exit code ${result.code}.\n${sanitizeFailureText(NodeUtil.stripVTControlCharacters(diagnostic), 4000)}`,
        });
      }
    },
    Effect.timeout("5 minutes"),
    Effect.scoped,
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({
            operation: "install",
            reason: cause._tag === "TimeoutError" ? "installer-failed" : "installer-missing",
            diagnostics: sanitizeFailureText(
              NodeUtil.stripVTControlCharacters(cause.message),
              4000,
            ),
            cause,
          }),
    ),
  );

  const prepare = Effect.fn("SkillPackages.prepare")(
    function* (source: SkillSource) {
      if (source.kind !== "skills" && source.kind !== "mtskills") return "";
      const directory = path.join(config.stateDir, "skills", "tools", source.kind);
      yield* fs.makeDirectory(directory, { recursive: true });
      const spec = source.kind === "skills" ? "skills@1.7.4" : "@mtfe/mtskills@9.6.0";
      yield* run(
        "npm",
        [
          "install",
          "--prefix",
          directory,
          "--no-audit",
          "--no-fund",
          spec,
          ...(source.kind === "skills" ? officialNpmRegistryArgs("skills") : []),
        ],
        directory,
        source.registry,
      );
      return path.join(
        directory,
        "node_modules",
        ".bin",
        source.kind === "skills" ? "skills" : "mtskills",
      );
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "prepare", reason: "io", cause }),
    ),
  );

  const mapError = (cause: unknown) =>
    isSkillManagerError(cause)
      ? cause
      : new SkillManagerError({ operation: "package", reason: "io", cause });
  const metadata = Effect.fn("SkillPackages.metadata", { attributes: routineSpan })(
    readMetadata,
    Effect.mapError(mapError),
  );
  const inspect = Effect.fn("SkillPackages.inspect")(function* (
    directory: string,
    destination?: string,
    includeRuntimeCache = false,
  ) {
    const sourceRoot = yield* fs.realPath(directory);
    const selected = yield* readMetadata(sourceRoot);
    if (destination) yield* fs.makeDirectory(destination, { recursive: true });
    const manifest: PackageFile[] = [];
    let textBytes = 0;
    let truncated = false;
    const hashes: string[] = [];
    let bytes = 0;
    let files = 0;
    // The outer copy holds the SkillPackages.copy span so recursion avoids per-directory spans.
    const copyDirectory = Effect.fnUntraced(function* (
      directory: string,
      relative: string,
      ancestors: ReadonlySet<string>,
    ): Effect.fn.Return<void, SkillManagerError | import("effect/PlatformError").PlatformError> {
      const real = yield* fs.realPath(directory);
      if (!inside(sourceRoot, real) || ancestors.has(real))
        return yield* new SkillManagerError({ operation: "copy", reason: "invalid-package" });
      const next = new Set([...ancestors, real]);
      for (const name of (yield* fs.readDirectory(directory)).toSorted()) {
        if (name === ".git" || name === "node_modules") continue;
        // Cached release metadata lives inside immutable version directories and must not perturb digests.
        if (relative === "" && name === SKILL_RELEASE_CACHE_FILE) continue;
        const file = path.join(directory, name);
        const target = destination ? path.join(destination, relative, name) : undefined;
        if (!inside(sourceRoot, yield* fs.realPath(file)))
          return yield* new SkillManagerError({ operation: "copy", reason: "invalid-package" });
        const info = yield* fs.stat(file);
        if (info.type === "Directory") {
          if (!includeRuntimeCache && name === ".cache") continue;
          if (++files > 1000)
            return yield* new SkillManagerError({ operation: "copy", reason: "invalid-package" });
          if (target) yield* fs.makeDirectory(target, { recursive: true });
          yield* copyDirectory(file, path.join(relative, name), next);
        } else if (info.type === "File") {
          if (!includeRuntimeCache && name === ".DS_Store") continue;
          if (
            !includeRuntimeCache &&
            path.basename(relative) === "__pycache__" &&
            name.endsWith(".pyc")
          )
            continue;
          bytes += Number(info.size);
          if (++files > 1000 || bytes > 25 * 1024 * 1024)
            return yield* new SkillManagerError({ operation: "copy", reason: "invalid-package" });
          const contents = yield* fs.readFile(file);
          const digest = Hex.encode(
            yield* digester.digest(Digest.sha256, contents).pipe(Effect.orDie),
          );
          hashes.push(
            `${path.join(relative, name).split(path.sep).join("/")}\0${info.mode & 0o111}\0${digest}`,
          );
          const includeText =
            contents.length <= 8192 &&
            textBytes + contents.length <= 65536 &&
            !contents.includes(0);
          const text = includeText ? new TextDecoder().decode(contents) : "";
          textBytes += includeText ? contents.length : 0;
          truncated ||= !includeText;
          manifest.push({
            path: path.join(relative, name).split(path.sep).join("/"),
            hash: `${info.mode & 0o111}:${digest}`,
            text,
            truncated: !includeText,
          });
          if (target) {
            yield* fs.writeFile(target, contents);
            yield* fs.chmod(target, info.mode & 0o777);
          }
        } else
          return yield* new SkillManagerError({ operation: "copy", reason: "invalid-package" });
      }
    });
    yield* copyDirectory(sourceRoot, "", new Set()).pipe(Effect.withSpan("SkillPackages.copy"));
    const digest = Hex.encode(
      yield* digester
        .digest(Digest.sha256, new TextEncoder().encode(hashes.join("\0")))
        .pipe(Effect.orDie),
    );
    return {
      name: selected.name,
      description: selected.description,
      digest,
      directory: destination ?? sourceRoot,
      ...(selected.version ? { version: selected.version } : {}),
      files: manifest,
      totalBytes: bytes,
      truncated,
    };
  }, Effect.mapError(mapError));

  const extractRelease = Effect.fn("SkillPackages.extractRelease")(function* (input: {
    readonly directory: string;
    readonly skillId: SkillId;
    readonly createdAt: IsoDateTime;
    readonly label?: string | undefined;
    readonly inspected?: PackageContents | undefined;
  }) {
    const pkg = input.inspected ?? (yield* inspect(input.directory));
    const frontmatter = yield* readFrontmatter(input.directory);
    const record =
      typeof frontmatter === "object" && frontmatter !== null
        ? (frontmatter as Record<string, unknown>)
        : {};
    const rawHooks = record.hooks;
    const hasHooks = Array.isArray(rawHooks)
      ? rawHooks.length > 0
      : typeof rawHooks === "object" && rawHooks !== null
        ? Object.keys(rawHooks).length > 0
        : typeof rawHooks === "string"
          ? rawHooks.trim().length > 0
          : rawHooks === true;
    const rawAllowedTools = record["allowed-tools"] ?? record.allowedTools;
    const allowedTools = Array.isArray(rawAllowedTools)
      ? rawAllowedTools
          .filter((entry): entry is string => typeof entry === "string")
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0)
      : typeof rawAllowedTools === "string"
        ? rawAllowedTools
            .split(",")
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0)
        : [];
    const rawContext = record.context;
    const contextMode = rawContext === "fork" || rawContext === "inline" ? rawContext : undefined;
    const disableModelInvocation = record["disable-model-invocation"] === true;
    const userInvocable = record["user-invocable"] !== false;
    const hasScripts = pkg.files.some((file) => file.path.startsWith("scripts/"));
    const hasReferences = pkg.files.some((file) => file.path.startsWith("references/"));
    const nativeFeaturesRequired: Array<SkillNativeFeature> = [];
    if (hasHooks) nativeFeaturesRequired.push("hooks");
    if (allowedTools.length > 0) nativeFeaturesRequired.push("allowed-tools");
    if (contextMode === "fork") nativeFeaturesRequired.push("context-fork");
    const label = input.label ?? pkg.version;
    return {
      skillId: input.skillId,
      digest: pkg.digest,
      createdAt: input.createdAt,
      ...(label !== undefined ? { label } : {}),
      declaredName: pkg.name,
      description: pkg.description,
      capabilities: {
        hasScripts,
        hasReferences,
        hasHooks,
        ...(allowedTools.length > 0 ? { allowedTools } : {}),
        ...(contextMode !== undefined ? { contextMode } : {}),
        disableModelInvocation,
        userInvocable,
        nativeFeaturesRequired,
      },
      fileCount: pkg.files.length,
      totalBytes: pkg.totalBytes,
    } satisfies SkillRelease;
  }, Effect.mapError(mapError));
  const diagnose = Effect.fn("SkillPackages.diagnose")(function* (source: SkillSource) {
    if (!source.enabled)
      return yield* new SkillManagerError({ operation: "diagnose", reason: "source-disabled" });
    if (source.kind === "local") return;
    if (source.kind === "skillhub") {
      const { baseUrl, allowHttp } = yield* resolveRegistryBaseUrl(
        source.registry,
        DEFAULT_SKILLHUB_BASE_URL,
      );
      const fetchFn = yield* resolveHttpFetch();
      yield* SkillMarketplaceArchive.fetchBoundedJson(`${baseUrl}/api/skills?pageSize=1`, {
        headers: skillHubHeaders(),
        allowHttp,
        operation: "diagnose",
        fetch: fetchFn,
      });
      return;
    }
    if (source.kind === "clawhub") {
      const { baseUrl, allowHttp } = yield* resolveRegistryBaseUrl(
        source.registry,
        DEFAULT_CLAWHUB_BASE_URL,
      );
      const fetchFn = yield* resolveHttpFetch();
      yield* SkillMarketplaceArchive.fetchBoundedJson(`${baseUrl}/api/v1/skills?limit=1`, {
        headers: clawHubHeaders(),
        allowHttp,
        operation: "diagnose",
        fetch: fetchFn,
      });
      return;
    }
    if (source.kind === "git") {
      yield* run("git", ["--version"], config.stateDir, "");
      return;
    }
    if (source.kind === "marketplace") {
      const registry = source.registry.trim();
      if (isJsonManifestUrl(registry)) {
        const fetchFn = yield* resolveHttpFetch();
        const raw = yield* SkillMarketplaceArchive.fetchBoundedJson(registry, {
          allowHttp: SkillMarketplaceArchive.isLocalLoopbackHttpUrl(registry),
          operation: "diagnose",
          fetch: fetchFn,
        });
        yield* SkillMarketplaceArchive.parseClaudeMarketplaceManifest(raw, registry);
        return;
      }
      if (registry.length > 0) {
        const parsedGit = splitGitLocatorRef(registry);
        if (parsedGit === null) {
          return yield* new SkillManagerError({
            operation: "diagnose",
            reason: "invalid-package",
            diagnostics: "Marketplace Git registry must be a valid repository URL or url#ref.",
          });
        }
        yield* SkillMarketplaceArchive.validateGitCloneUrl(parsedGit.url).pipe(
          Effect.mapError(
            (cause) =>
              new SkillManagerError({
                operation: "diagnose",
                reason: "invalid-package",
                ...(cause.diagnostics !== undefined ? { diagnostics: cause.diagnostics } : {}),
                cause,
              }),
          ),
        );
        if (parsedGit.ref !== undefined) {
          const trimmedRef = parsedGit.ref.trim();
          if (trimmedRef.length === 0 || !SkillMarketplaceArchive.isSafeGitRef(trimmedRef)) {
            return yield* new SkillManagerError({
              operation: "diagnose",
              reason: "invalid-package",
              diagnostics: "Marketplace Git registry ref is invalid.",
            });
          }
        }
      }
      yield* run("git", ["--version"], config.stateDir, "");
      return;
    }
    const binary = source.executable || (source.kind === "mtskills" ? "mtskills" : "npx");
    yield* run(
      binary,
      !source.executable && source.kind === "skills"
        ? [...officialNpmRegistryArgs("skills"), "--no-install", "skills", "--version"]
        : ["--version"],
      config.stateDir,
      source.registry,
    );
  });

  const download = Effect.fn("SkillPackages.download")(function* (input: PackageInput) {
    if (!input.source.enabled)
      return yield* new SkillManagerError({ operation: "fetch", reason: "source-disabled" });
    if (input.locator.startsWith("-") || input.skill.startsWith("-"))
      return yield* new SkillManagerError({ operation: "fetch", reason: "invalid-package" });
    yield* fs.makeDirectory(input.staging, { recursive: true });
    let root: string;
    let scanRoots: ReadonlyArray<string> | undefined;
    let allowRootMatch = false;
    let effectiveSkill = input.skill;
    if (input.source.kind === "local") {
      root = yield* fs.realPath(expandHomePath(input.locator, home));
    } else if (input.source.kind === "mtskills") {
      root = path.join(input.staging, "download");
      const args = ["i", input.locator, "--target-dir", root, "-y"];
      if (input.locator === "mt") {
        if (!/^\d+$/.test(input.skill))
          return yield* new SkillManagerError({ operation: "fetch", reason: "invalid-package" });
        args.push("--id", input.skill);
      }
      yield* run(input.source.executable || "mtskills", args, input.staging, input.source.registry);
    } else if (input.source.kind === "skills") {
      root = path.join(input.staging, ".agents", "skills");
      const args = [
        "add",
        input.locator,
        "--agent",
        "universal",
        "--yes",
        "--json",
        ...(input.skill ? ["--skill", input.skill] : ["--skill", "*"]),
      ];
      yield* run(
        input.source.executable || "npx",
        input.source.executable
          ? args
          : [...officialNpmRegistryArgs("skills"), "--yes", "skills@1.7.4", ...args],
        input.staging,
        input.source.registry,
      );
    } else if (input.source.kind === "skillhub") {
      const { base: slug, version } = splitAtLastVersion(input.locator);
      if (
        !SAFE_SKILL_SEGMENT_PATTERN.test(slug) ||
        (version !== undefined && !SAFE_SKILL_VERSION_PATTERN.test(version))
      ) {
        return yield* new SkillManagerError({
          operation: "fetch",
          reason: "invalid-package",
          diagnostics: "SkillHub locator must be a valid slug or slug@version.",
        });
      }
      const { baseUrl, allowHttp } = yield* resolveRegistryBaseUrl(
        input.source.registry,
        DEFAULT_SKILLHUB_BASE_URL,
      );
      const downloadUrl = `${baseUrl}/api/v1/download?slug=${encodeURIComponent(slug)}${version ? `&version=${encodeURIComponent(version)}` : ""}`;
      const fetchFn = yield* resolveHttpFetch();
      const response = yield* SkillMarketplaceArchive.fetchBoundedBytes(downloadUrl, {
        headers: skillHubHeaders(),
        maxBytes: SkillMarketplaceArchive.MARKETPLACE_MAX_ARCHIVE_BYTES,
        allowHttp,
        fetch: fetchFn,
      });
      const extracted = yield* SkillMarketplaceArchive.extractZipArchiveSafe(
        response.bytes,
        path.join(input.staging, "download"),
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      root = extracted.rootDir;
      allowRootMatch = !input.skill || input.skill === slug;
    } else if (input.source.kind === "clawhub") {
      const { base: rawSlugPath, version } = splitAtLastVersion(input.locator);
      const segments = rawSlugPath.split("/");
      if (
        (segments.length !== 1 && segments.length !== 2) ||
        segments.some((segment) => !SAFE_SKILL_SEGMENT_PATTERN.test(segment)) ||
        (version !== undefined && !SAFE_SKILL_VERSION_PATTERN.test(version))
      ) {
        return yield* new SkillManagerError({
          operation: "fetch",
          reason: "invalid-package",
          diagnostics: "ClawHub locator must be a valid slug or owner/slug.",
        });
      }
      const slug = segments.at(-1)!;
      const { baseUrl, allowHttp } = yield* resolveRegistryBaseUrl(
        input.source.registry,
        DEFAULT_CLAWHUB_BASE_URL,
      );
      const downloadUrl = `${baseUrl}/api/v1/download?slug=${encodeURIComponent(slug)}${version ? `&version=${encodeURIComponent(version)}` : ""}`;
      const fetchFn = yield* resolveHttpFetch();
      const response = yield* SkillMarketplaceArchive.fetchBoundedBytes(downloadUrl, {
        headers: clawHubHeaders(),
        maxBytes: SkillMarketplaceArchive.MARKETPLACE_MAX_ARCHIVE_BYTES,
        allowHttp,
        fetch: fetchFn,
      });
      const extracted = yield* SkillMarketplaceArchive.extractZipArchiveSafe(
        response.bytes,
        path.join(input.staging, "download"),
      ).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.provideService(Path.Path, path),
      );
      root = extracted.rootDir;
      allowRootMatch = !input.skill || input.skill === slug || input.skill === rawSlugPath;
    } else if (input.source.kind === "git") {
      const parsed = splitGitLocatorRef(input.locator);
      if (parsed === null) {
        return yield* new SkillManagerError({
          operation: "fetch",
          reason: "invalid-package",
          diagnostics: "Git locator must be a valid repository URL or url#ref.",
        });
      }
      const repoDir = path.join(input.staging, "repo");
      yield* SkillMarketplaceArchive.cloneGitRepositorySafe({
        url: parsed.url,
        destination: repoDir,
        ref: parsed.ref,
        spawner,
        environment,
      });
      root = repoDir;
    } else if (input.source.kind === "marketplace") {
      const registry = input.source.registry.trim();
      const locatorIsJson = isJsonManifestUrl(input.locator);
      const locatorGitParts = splitGitLocatorRef(input.locator);
      if (!locatorIsJson && input.locator.includes("#") && locatorGitParts === null) {
        return yield* new SkillManagerError({
          operation: "fetch",
          reason: "invalid-package",
          diagnostics: "Git locator must be a valid repository URL or url#ref.",
        });
      }
      const locatorIsGit =
        !locatorIsJson &&
        locatorGitParts !== null &&
        (yield* SkillMarketplaceArchive.validateGitCloneUrl(locatorGitParts.url).pipe(
          Effect.isSuccess,
        ));
      const registryIsJson = isJsonManifestUrl(registry);

      if (locatorIsJson || (!locatorIsGit && registryIsJson)) {
        const manifestUrl = locatorIsJson ? input.locator : registry;
        const manifestIsHttps = manifestUrl.trim().toLowerCase().startsWith("https://");
        const fetchFn = yield* resolveHttpFetch();
        const rawJson = yield* SkillMarketplaceArchive.fetchBoundedJson(manifestUrl, {
          allowHttp: SkillMarketplaceArchive.isLocalLoopbackHttpUrl(manifestUrl),
          maxBytes: SkillMarketplaceArchive.MARKETPLACE_MAX_JSON_BYTES,
          fetch: fetchFn,
        });
        const manifest = yield* SkillMarketplaceArchive.parseClaudeMarketplaceManifest(
          rawJson,
          manifestUrl,
        );
        const requestedName =
          input.skill || (!locatorIsJson && input.locator.length > 0 ? input.locator : "");
        if (requestedName.length > 0) {
          const matched = manifest.entries.find((entry) => entry.name === requestedName);
          if (!matched) {
            return yield* new SkillManagerError({
              operation: "discover",
              reason: "not-found",
              diagnostics: `Skill "${requestedName}" was not found in marketplace manifest.`,
            });
          }
          root = yield* materializeMarketplaceEntry(matched, path.join(input.staging, "entry"), {
            manifestIsHttps,
          });
          allowRootMatch = true;
          effectiveSkill = requestedName;
        } else {
          if (manifest.entries.length === 0) {
            return yield* new SkillManagerError({
              operation: "discover",
              reason: "invalid-package",
              diagnostics: "Marketplace manifest contains no valid skills.",
            });
          }
          if (manifest.entries.length === 1) {
            root = yield* materializeMarketplaceEntry(
              manifest.entries[0]!,
              path.join(input.staging, "entry"),
              { manifestIsHttps },
            );
            allowRootMatch = true;
          } else {
            const entriesRoot = path.join(input.staging, "marketplace-entries");
            yield* fs.makeDirectory(entriesRoot, { recursive: true });
            const boundedEntries = manifest.entries.slice(
              0,
              MAX_MARKETPLACE_MANIFEST_ENTRIES_FETCH_ALL,
            );
            const entryRoots: Array<string> = [];
            for (let index = 0; index < boundedEntries.length; index += 1) {
              const entryRoot = yield* materializeMarketplaceEntry(
                boundedEntries[index]!,
                path.join(entriesRoot, String(index)),
                { manifestIsHttps },
              );
              entryRoots.push(entryRoot);
            }
            root = entriesRoot;
            scanRoots = entryRoots;
          }
        }
      } else {
        const gitTarget = locatorIsGit ? input.locator : registry;
        const parsedGit = splitGitLocatorRef(gitTarget);
        if (parsedGit === null) {
          return yield* new SkillManagerError({
            operation: "fetch",
            reason: "invalid-package",
            diagnostics:
              "Marketplace source requires an HTTPS/HTTP .json manifest URL or a Git repository URL.",
          });
        }
        const manifestIsHttps = parsedGit.url.trim().toLowerCase().startsWith("https://");
        const repoDir = path.join(input.staging, "repo");
        yield* SkillMarketplaceArchive.cloneGitRepositorySafe({
          url: parsedGit.url,
          destination: repoDir,
          ref: parsedGit.ref,
          spawner,
          environment,
        });
        const repoReal = yield* fs.realPath(repoDir);
        const requestedName =
          input.skill || (!locatorIsGit && input.locator.length > 0 ? input.locator : "");
        if (requestedName.length > 0) {
          effectiveSkill = requestedName;
        }
        const manifestFile = path.join(repoReal, ".claude-plugin", "marketplace.json");
        let resolvedRoot = repoReal;
        if (yield* fs.exists(manifestFile)) {
          const manifestReal = yield* fs.realPath(manifestFile);
          if (!inside(repoReal, manifestReal)) {
            return yield* new SkillManagerError({
              operation: "fetch",
              reason: "invalid-package",
              diagnostics: "Marketplace manifest path escaped repository root.",
            });
          }
          const stat = yield* fs.stat(manifestReal);
          if (
            stat.type !== "File" ||
            Number(stat.size) > SkillMarketplaceArchive.MARKETPLACE_MAX_JSON_BYTES
          ) {
            return yield* new SkillManagerError({
              operation: "fetch",
              reason: "invalid-package",
              diagnostics: "Marketplace manifest file is invalid or too large.",
            });
          }
          const manifestText = yield* fs.readFileString(manifestReal);
          const rawJson = yield* decodeUnknownJson(manifestText).pipe(
            Effect.mapError(
              (cause) =>
                new SkillManagerError({
                  operation: "parse-manifest",
                  reason: "invalid-package",
                  diagnostics: "Marketplace manifest was not valid JSON.",
                  cause,
                }),
            ),
          );
          const manifest = yield* SkillMarketplaceArchive.parseClaudeMarketplaceManifest(
            rawJson,
            parsedGit.url,
          );
          if (requestedName.length > 0) {
            const matched = manifest.entries.find((entry) => entry.name === requestedName);
            if (matched) {
              resolvedRoot = yield* materializeMarketplaceEntry(
                matched,
                path.join(input.staging, "entry"),
                { manifestIsHttps, repoRoot: repoReal },
              );
              allowRootMatch = true;
            }
          }
        }
        root = resolvedRoot;
      }
    } else {
      return yield* new SkillManagerError({
        operation: "fetch",
        reason: "not-found",
        diagnostics: `Skill source kind "${input.source.kind}" is not yet supported for download.`,
      });
    }
    root = yield* fs.realPath(root);
    const resolvedScanRoots =
      scanRoots !== undefined
        ? yield* Effect.forEach(scanRoots, (entryRoot) => fs.realPath(entryRoot))
        : [root];
    const candidates: Array<{ name: string; description: string; directory: string }> = [];
    const seenCandidateDirs = new Set<string>();
    const seenCandidateNames = new Set<string>();
    const deduplicateByName = scanRoots !== undefined;
    const visited = new Set<string>();
    // The outer scan holds the SkillPackages.discover span so recursion avoids per-directory spans.
    const walk = Effect.fnUntraced(function* (
      scanRoot: string,
      directory: string,
      depth: number,
    ): Effect.fn.Return<
      void,
      | SkillManagerError
      | import("effect/PlatformError").PlatformError
      | import("effect/Schema").SchemaError
    > {
      const real = yield* fs.realPath(directory);
      if (!inside(scanRoot, real))
        return yield* new SkillManagerError({ operation: "discover", reason: "invalid-package" });
      if (visited.has(real) || visited.size >= 2000 || depth > 6) return;
      visited.add(real);
      const entries = yield* fs.readDirectory(directory);
      if (entries.includes("SKILL.md")) {
        const metadata = yield* readMetadata(directory).pipe(Effect.result);
        if (metadata._tag === "Failure") {
          if (directory === scanRoot) return yield* metadata.failure;
          // Nested SKILL.md files can be templates rather than installable skills.
          return;
        }
        const data = metadata.success;
        if (
          !effectiveSkill ||
          input.locator === "mt" ||
          (allowRootMatch && real === scanRoot) ||
          data.name === effectiveSkill ||
          path.basename(directory) === effectiveSkill
        ) {
          if (
            !seenCandidateDirs.has(real) &&
            (!deduplicateByName || !seenCandidateNames.has(data.name))
          ) {
            seenCandidateDirs.add(real);
            seenCandidateNames.add(data.name);
            candidates.push({ ...data, directory });
          }
        }
        if (effectiveSkill && candidates.length) return;
      }
      for (const entry of entries.toSorted()) {
        if (entry === ".git" || entry === "node_modules") continue;
        const child = path.join(directory, entry);
        if ((yield* fs.stat(child)).type === "Directory") yield* walk(scanRoot, child, depth + 1);
      }
    });
    yield* Effect.forEach(resolvedScanRoots, (scanRoot) =>
      Effect.gen(function* () {
        if (!inside(root, scanRoot)) {
          return yield* new SkillManagerError({
            operation: "discover",
            reason: "invalid-package",
          });
        }
        yield* walk(scanRoot, scanRoot, 0);
      }),
    ).pipe(Effect.withSpan("SkillPackages.discover"));
    return { root, candidates };
  });
  const fetch = Effect.fn("SkillPackages.fetch")(
    function* (input: PackageInput) {
      const { candidates } = yield* download(input);
      if (candidates.length !== 1)
        return yield* new SkillManagerError({
          operation: "discover",
          reason: candidates.length ? "select-skill" : "invalid-package",
          choices: candidates.map((candidate) => candidate.name),
        });
      const selected = candidates[0]!;
      return yield* inspect(selected.directory, path.join(input.staging, "package"));
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "fetch", reason: "io", cause }),
    ),
  );
  const fetchAll = Effect.fn("SkillPackages.fetchAll")(
    function* (input: FetchAllInput) {
      return yield* download({ ...input, skill: input.skill ?? "" });
    },
    Effect.mapError((cause) =>
      isSkillManagerError(cause)
        ? cause
        : new SkillManagerError({ operation: "fetch", reason: "io", cause }),
    ),
  );
  const readFileText = Effect.fn("SkillPackages.readFileText")(function* (
    directory: string,
    relativePath: string,
    options?: { readonly startLine?: number; readonly maxLines?: number },
  ) {
    const problem = validateRelativeSkillPath(relativePath);
    if (problem)
      return yield* new SkillManagerError({
        operation: "inspect",
        reason: "invalid-package",
        diagnostics: problem,
      });
    const segments = relativePath.split("/");
    const sourceRoot = yield* fs.realPath(directory);
    const candidate = path.join(sourceRoot, ...segments);
    if (!(yield* fs.exists(candidate)))
      return yield* new SkillManagerError({ operation: "inspect", reason: "not-found" });
    const real = yield* fs.realPath(candidate);
    if (!inside(sourceRoot, real))
      return yield* new SkillManagerError({ operation: "inspect", reason: "invalid-package" });
    const info = yield* fs.stat(real);
    if (info.type !== "File")
      return yield* new SkillManagerError({ operation: "inspect", reason: "invalid-package" });
    // Paging through a long document needs a much higher ceiling than a one-shot read,
    // but still guards against unbounded files.
    const paged = options?.startLine !== undefined || options?.maxLines !== undefined;
    const limit = paged ? MAX_PAGED_SKILL_TEXT_FILE_BYTES : MAX_SKILL_TEXT_FILE_BYTES;
    if (Number(info.size) > limit) return { text: "", truncated: true };
    const contents = yield* fs.readFile(real);
    if (contents.length > limit || contents.includes(0)) return { text: "", truncated: true };
    const fullText = new TextDecoder().decode(contents);
    if (!paged) return { text: fullText, truncated: false };
    const lines =
      fullText === ""
        ? []
        : (fullText.match(/[^\r\n]*(?:\r?\n|$)/g) ?? []).filter(
            (line, index, all) => !(index === all.length - 1 && line === ""),
          );
    const start = Math.max(0, (options.startLine ?? 1) - 1);
    const end =
      options.maxLines === undefined
        ? lines.length
        : Math.min(lines.length, start + options.maxLines);
    const encoder = new TextEncoder();
    let text = "";
    let bytes = 0;
    let truncated = end < lines.length;
    for (let index = start; index < end; index++) {
      const line = lines[index]!;
      const lineBytes = encoder.encode(line).length;
      if (bytes + lineBytes > MAX_SKILL_TEXT_FILE_BYTES) {
        if (bytes === 0) {
          // A single line wider than the chunk limit still returns a valid UTF-8 prefix.
          let endOffset = 0;
          let chunkBytes = 0;
          for (const char of line) {
            const charBytes = encoder.encode(char).length;
            if (chunkBytes + charBytes > MAX_SKILL_TEXT_FILE_BYTES) break;
            chunkBytes += charBytes;
            endOffset += char.length;
          }
          text = line.slice(0, endOffset);
        }
        truncated = true;
        break;
      }
      text += line;
      bytes += lineBytes;
    }
    return { text, truncated };
  }, Effect.mapError(mapError));
  const matchesDigest = Effect.fn("SkillPackages.matchesDigest")(function* (
    pkg: PackageContents,
    digest: string,
  ) {
    return (
      pkg.digest === digest || (yield* inspect(pkg.directory, undefined, true)).digest === digest
    );
  });
  return SkillPackages.of({
    fetch,
    fetchAll,
    prepare,
    inspect,
    extractRelease,
    readFileText,
    matchesDigest,
    metadata,
    diagnose,
  });
});

export const layer = Layer.effect(SkillPackages, make);
