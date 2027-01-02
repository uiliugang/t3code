import * as NodeURL from "node:url";

import {
  type BotMemoryEmbeddingMode,
  type BotMemoryEmbeddingSettings,
  type BotMemoryEmbeddingState,
  type BotMemoryError,
  DEFAULT_BOT_MEMORY_API_EMBEDDING_BASE_URL,
  DEFAULT_BOT_MEMORY_API_EMBEDDING_MODEL,
  DEFAULT_BOT_MEMORY_LOCAL_EMBEDDING_MODEL,
  isSecretReference,
  resolveBotMemoryEmbeddingModelId,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import * as ServerSettings from "../serverSettings.ts";
import { quantizeEmbeddingInt8, type QuantizedEmbeddingInt8 } from "./botMemoryVector.ts";

const API_REQUEST_TIMEOUT = "15 seconds";
const NPM_INSTALL_TIMEOUT = "5 minutes";
const RUNTIME_NOT_INSTALLED_MESSAGE =
  "Local embedding runtime not installed yet; trigger reindex to download.";

const OpenAiEmbeddingResponse = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      index: Schema.Number,
      embedding: Schema.Array(Schema.Number),
    }),
  ),
});

interface TransformersOutput {
  readonly data?: Float32Array | ArrayLike<number>;
  readonly dims?: ReadonlyArray<number>;
  readonly tolist?: () => unknown;
}

type FeatureExtractionPipeline = ((
  texts: ReadonlyArray<string>,
  options: { readonly pooling: "mean"; readonly normalize: boolean },
) => Promise<TransformersOutput>) & {
  readonly dispose?: () => Promise<void>;
};

interface TransformersModule {
  readonly env?: { cacheDir?: string };
  readonly pipeline: (
    task: "feature-extraction",
    model: string,
    options: { readonly dtype: "q8" },
  ) => Promise<FeatureExtractionPipeline>;
}

interface CachedPipeline {
  readonly rawModel: string;
  readonly extractor: FeatureExtractionPipeline;
  activeUses: number;
  disposeRequested: boolean;
}

class EmbeddingBackendError extends Schema.TaggedError<
  EmbeddingBackendError,
  { readonly brand: unique symbol }
>()("EmbeddingBackendError", {
  detail: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return this.detail;
  }
}

class EmbeddingRuntimeMissingError extends Schema.TaggedError<
  EmbeddingRuntimeMissingError,
  { readonly brand: unique symbol }
>()("EmbeddingRuntimeMissingError", {}) {
  override get message(): string {
    return RUNTIME_NOT_INSTALLED_MESSAGE;
  }
}

const isEmbeddingBackendError = Schema.is(EmbeddingBackendError);
const isEmbeddingRuntimeMissingError = Schema.is(EmbeddingRuntimeMissingError);

export interface BotMemoryEmbeddingConfig {
  readonly mode: BotMemoryEmbeddingMode;
  readonly modelId: string | null;
  readonly rawModel: string | null;
  readonly apiBaseUrl: string | null;
}

export interface BotMemoryEmbeddingRuntimeSnapshot {
  readonly mode: BotMemoryEmbeddingMode;
  readonly modelId: string | null;
  readonly state: BotMemoryEmbeddingState;
  readonly lastError: string | null;
}

export class LocalOnnxEmbeddingLoader extends Context.Service<
  LocalOnnxEmbeddingLoader,
  {
    readonly embed: (input: {
      readonly modelId: string;
      readonly texts: ReadonlyArray<string>;
      readonly allowInstall: boolean;
    }) => Effect.Effect<ReadonlyArray<Float32Array>, BotMemoryError>;
  }
>()("t3/assistant/BotMemoryEmbeddingService/LocalOnnxEmbeddingLoader") {}

export class BotMemoryEmbeddingService extends Context.Service<
  BotMemoryEmbeddingService,
  {
    readonly getActiveConfig: () => Effect.Effect<BotMemoryEmbeddingConfig>;
    readonly getRuntimeSnapshot: () => Effect.Effect<BotMemoryEmbeddingRuntimeSnapshot>;
    readonly prepare: (options?: {
      readonly allowInstall?: boolean | undefined;
    }) => Effect.Effect<BotMemoryEmbeddingRuntimeSnapshot>;
    readonly embedQuery: (text: string) => Effect.Effect<{
      readonly modelId: string;
      readonly embedding: QuantizedEmbeddingInt8;
    } | null>;
    readonly embedPassages: (
      texts: ReadonlyArray<string>,
      options?: { readonly allowInstall?: boolean | undefined },
    ) => Effect.Effect<{
      readonly modelId: string;
      readonly embeddings: ReadonlyArray<QuantizedEmbeddingInt8>;
    } | null>;
  }
>()("t3/assistant/BotMemoryEmbeddingService") {}

function resolveEmbeddingConfig(settings: BotMemoryEmbeddingSettings): BotMemoryEmbeddingConfig {
  const modelId = resolveBotMemoryEmbeddingModelId(settings);
  if (settings.mode === "off" || modelId === null) {
    return { mode: "off", modelId: null, rawModel: null, apiBaseUrl: null };
  }
  if (settings.mode === "local_onnx") {
    const rawModel = settings.localModelId.trim() || DEFAULT_BOT_MEMORY_LOCAL_EMBEDDING_MODEL;
    return {
      mode: "local_onnx",
      modelId,
      rawModel,
      apiBaseUrl: null,
    };
  }
  const normalizedBaseUrl = (
    settings.apiBaseUrl.trim() || DEFAULT_BOT_MEMORY_API_EMBEDDING_BASE_URL
  ).replace(/\/+$/, "");
  const rawModel = settings.apiModel.trim() || DEFAULT_BOT_MEMORY_API_EMBEDDING_MODEL;
  return {
    mode: "openai_compatible",
    modelId,
    rawModel,
    apiBaseUrl: normalizedBaseUrl,
  };
}

function applyE5Prefix(
  rawModel: string,
  role: "query" | "passage",
  texts: ReadonlyArray<string>,
): ReadonlyArray<string> {
  if (!rawModel.toLowerCase().includes("e5")) return texts;
  const prefix = role === "query" ? "query: " : "passage: ";
  return texts.map((text) => `${prefix}${text}`);
}

function formatBoundedError(error: unknown): string {
  const raw =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "Embedding operation failed.";
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "Embedding operation failed.";
  return trimmed.length > 240 ? `${trimmed.slice(0, 239)}…` : trimmed;
}

function isTransformersModule(value: unknown): value is TransformersModule {
  return (
    typeof value === "object" &&
    value !== null &&
    "pipeline" in value &&
    typeof value.pipeline === "function"
  );
}

function extractEmbeddingRows(
  output: TransformersOutput,
  expectedCount: number,
): ReadonlyArray<Float32Array> {
  if (output.data !== undefined && output.dims !== undefined) {
    if (output.dims.length === 2) {
      const [rows = 0, dim = 0] = output.dims;
      if (rows === expectedCount && dim > 0 && output.data.length >= rows * dim) {
        const result: Array<Float32Array> = [];
        for (let r = 0; r < rows; r += 1) {
          const start = r * dim;
          const row = new Float32Array(dim);
          for (let c = 0; c < dim; c += 1) {
            row[c] = output.data[start + c] ?? 0;
          }
          result.push(row);
        }
        return result;
      }
    } else if (
      output.dims.length === 1 &&
      expectedCount === 1 &&
      (output.dims[0] ?? 0) > 0 &&
      output.data.length >= (output.dims[0] ?? 0)
    ) {
      const dim = output.dims[0]!;
      const row = new Float32Array(dim);
      for (let c = 0; c < dim; c += 1) {
        row[c] = output.data[c] ?? 0;
      }
      return [row];
    }
  }
  if (typeof output.tolist === "function") {
    const raw = output.tolist();
    if (Array.isArray(raw)) {
      const nested = raw.every((entry) => Array.isArray(entry));
      if (nested && raw.length === expectedCount) {
        return raw.map((entry: ReadonlyArray<unknown>) =>
          Float32Array.from(entry, (value) => (typeof value === "number" ? value : 0)),
        );
      }
      if (!nested && expectedCount === 1) {
        return [Float32Array.from(raw, (value) => (typeof value === "number" ? value : 0))];
      }
    }
  }
  throw new Error("Unexpected local embedding tensor shape.");
}

async function dynamicImportModule(specifier: string): Promise<unknown> {
  return import(specifier);
}

const make = Effect.gen(function* () {
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const httpClientOpt = yield* Effect.serviceOption(HttpClient.HttpClient);
  const secretResolverOpt = yield* Effect.serviceOption(SecretResolver.SecretResolver);
  const localOnnxLoaderOpt = yield* Effect.serviceOption(LocalOnnxEmbeddingLoader);
  const processRunnerOpt = yield* Effect.serviceOption(ProcessRunner.ProcessRunner);
  const childProcessSpawnerOpt = yield* Effect.serviceOption(
    ChildProcessSpawner.ChildProcessSpawner,
  );

  const runtimeDir = path.join(serverConfig.stateDir, "bot", "embedding-runtime");
  const modelsCacheDir = path.join(serverConfig.stateDir, "bot", "embedding-models");
  const runtimeEntryPath = path.join(
    runtimeDir,
    "node_modules",
    "@huggingface",
    "transformers",
    "dist",
    "transformers.node.mjs",
  );
  const installLock = yield* Semaphore.make(1);
  let cachedPipeline: CachedPipeline | null = null;
  let serviceDisposed = false;

  const disposeEntryNow = (entry: CachedPipeline) =>
    Effect.tryPromise({
      try: () => entry.extractor.dispose?.() ?? Promise.resolve(),
      catch: () => undefined,
    }).pipe(Effect.ignore);

  const releasePipeline = (entry: CachedPipeline) =>
    Effect.suspend(() => {
      entry.activeUses = Math.max(0, entry.activeUses - 1);
      if (entry.disposeRequested && entry.activeUses === 0) {
        return disposeEntryNow(entry);
      }
      return Effect.void;
    });

  // Never block behind `installLock` (npm install / model download can take minutes) and defer
  // native ONNX disposal until in-flight inference finishes.
  const disposeCachedPipeline = Effect.suspend(() => {
    if (cachedPipeline === null) return Effect.void;
    const previous = cachedPipeline;
    cachedPipeline = null;
    previous.disposeRequested = true;
    return previous.activeUses === 0 ? disposeEntryNow(previous) : Effect.void;
  });

  yield* Effect.addFinalizer(() =>
    Effect.suspend(() => {
      serviceDisposed = true;
      return disposeCachedPipeline;
    }),
  );

  const snapshotRef = yield* Ref.make<BotMemoryEmbeddingRuntimeSnapshot>({
    mode: "off",
    modelId: null,
    state: "disabled",
    lastError: null,
  });

  const setSnapshot = (
    config: BotMemoryEmbeddingConfig,
    state: BotMemoryEmbeddingState,
    lastError: string | null,
  ) =>
    Ref.set(snapshotRef, {
      mode: config.mode,
      modelId: config.modelId,
      state,
      lastError,
    });

  const readSettingsWithConfig = Effect.fn("BotMemoryEmbeddingService.readSettings")(function* () {
    const settings = yield* serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) => new EmbeddingBackendError({ detail: "Could not load server settings.", cause }),
      ),
    );
    const embeddingSettings = settings.botMemoryEmbedding;
    return {
      settings: embeddingSettings,
      config: resolveEmbeddingConfig(embeddingSettings),
    };
  });

  const getActiveConfig = Effect.fn("BotMemoryEmbeddingService.getActiveConfig")(function* () {
    const loaded = yield* readSettingsWithConfig().pipe(Effect.option);
    if (Option.isNone(loaded)) {
      return { mode: "off", modelId: null, rawModel: null, apiBaseUrl: null } as const;
    }
    return loaded.value.config;
  });

  const getRuntimeSnapshot = Effect.fn("BotMemoryEmbeddingService.getRuntimeSnapshot")(
    function* () {
      const config = yield* getActiveConfig();
      if (config.mode !== "local_onnx") {
        yield* disposeCachedPipeline;
      }
      if (config.mode === "off") {
        return { mode: "off", modelId: null, state: "disabled", lastError: null } as const;
      }
      const current = yield* Ref.get(snapshotRef);
      if (current.mode !== config.mode || current.modelId !== config.modelId) {
        return {
          mode: config.mode,
          modelId: config.modelId,
          state: "idle",
          lastError: null,
        } as const;
      }
      return current;
    },
  );

  const installLocalRuntime = Effect.fn("BotMemoryEmbeddingService.installLocalRuntime")(function* (
    config: BotMemoryEmbeddingConfig,
  ) {
    yield* setSnapshot(config, "downloading", null);
    yield* fileSystem.makeDirectory(runtimeDir, { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new EmbeddingBackendError({
            detail: "Could not create local embedding runtime directory.",
            cause,
          }),
      ),
    );
    const installArgs = [
      "install",
      "--no-audit",
      "--no-fund",
      "--prefix",
      runtimeDir,
      "@huggingface/transformers",
    ];
    if (Option.isSome(processRunnerOpt)) {
      const result = yield* processRunnerOpt.value
        .run({
          command: "npm",
          args: installArgs,
          timeout: NPM_INSTALL_TIMEOUT,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new EmbeddingBackendError({
                detail: "Failed to install @huggingface/transformers runtime.",
                cause,
              }),
          ),
        );
      if (result.code !== 0) {
        return yield* new EmbeddingBackendError({
          detail: `Installing @huggingface/transformers failed (exit code ${String(result.code)}).`,
        });
      }
      return;
    }
    if (Option.isNone(childProcessSpawnerOpt)) {
      return yield* new EmbeddingBackendError({
        detail: "Process spawner is unavailable to install @huggingface/transformers.",
      });
    }
    const exitCode = yield* childProcessSpawnerOpt.value
      .exitCode(
        ChildProcess.make("npm", installArgs, {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        }),
      )
      .pipe(
        Effect.timeoutOrElse({
          duration: NPM_INSTALL_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new EmbeddingBackendError({
                detail: "Installing @huggingface/transformers timed out.",
              }),
            ),
        }),
        Effect.mapError((cause) =>
          isEmbeddingBackendError(cause)
            ? cause
            : new EmbeddingBackendError({
                detail: "Failed to install @huggingface/transformers runtime.",
                cause,
              }),
        ),
      );
    if (Number(exitCode) !== 0) {
      return yield* new EmbeddingBackendError({
        detail: `Installing @huggingface/transformers failed (exit code ${String(exitCode)}).`,
      });
    }
  });

  const loadTransformersModule = Effect.fn("BotMemoryEmbeddingService.loadTransformersModule")(
    function* (config: BotMemoryEmbeddingConfig, allowInstall: boolean) {
      const runtimeExists = yield* fileSystem
        .exists(runtimeEntryPath)
        .pipe(Effect.orElseSucceed(() => false));
      if (runtimeExists) {
        const url = NodeURL.pathToFileURL(runtimeEntryPath).href;
        const loaded = yield* Effect.tryPromise({
          try: () => dynamicImportModule(url),
          catch: (cause) =>
            new EmbeddingBackendError({
              detail: "Could not load local embedding runtime.",
              cause,
            }),
        });
        if (!isTransformersModule(loaded)) {
          return yield* new EmbeddingBackendError({
            detail: "Local embedding runtime does not export pipeline().",
          });
        }
        return loaded;
      }

      const hostLoaded = yield* Effect.tryPromise({
        try: () => dynamicImportModule("@huggingface/transformers"),
        catch: () => undefined,
      }).pipe(Effect.option);
      if (Option.isSome(hostLoaded) && isTransformersModule(hostLoaded.value)) {
        return hostLoaded.value;
      }

      if (!allowInstall) {
        return yield* new EmbeddingRuntimeMissingError({});
      }

      yield* installLocalRuntime(config);
      const installedUrl = NodeURL.pathToFileURL(runtimeEntryPath).href;
      const loaded = yield* Effect.tryPromise({
        try: () => dynamicImportModule(installedUrl),
        catch: (cause) =>
          new EmbeddingBackendError({
            detail: "Could not load installed local embedding runtime.",
            cause,
          }),
      });
      if (!isTransformersModule(loaded)) {
        return yield* new EmbeddingBackendError({
          detail: "Installed embedding runtime does not export pipeline().",
        });
      }
      return loaded;
    },
  );

  const ensureLocalPipeline = Effect.fn("BotMemoryEmbeddingService.ensureLocalPipeline")(function* (
    config: BotMemoryEmbeddingConfig,
    rawModel: string,
    allowInstall: boolean,
    leaseForUse: boolean,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) {
    return yield* Effect.acquireUseRelease(
      restore(installLock.take(1)),
      () =>
        Effect.gen(function* () {
          if (cachedPipeline !== null && cachedPipeline.rawModel === rawModel) {
            if (leaseForUse) cachedPipeline.activeUses += 1;
            return cachedPipeline;
          }
          yield* disposeCachedPipeline;

          const mod = yield* restore(loadTransformersModule(config, allowInstall));
          if (mod.env !== undefined) {
            mod.env.cacheDir = modelsCacheDir;
          }
          yield* setSnapshot(config, "downloading", null);
          const extractor = yield* restore(
            Effect.tryPromise({
              try: () => mod.pipeline("feature-extraction", rawModel, { dtype: "q8" }),
              catch: (cause) =>
                new EmbeddingBackendError({
                  detail: `Failed to initialize local embedding model ${rawModel}.`,
                  cause,
                }),
            }),
          );
          const entry: CachedPipeline = {
            rawModel,
            extractor,
            activeUses: leaseForUse ? 1 : 0,
            disposeRequested: false,
          };
          const latestConfig = yield* restore(getActiveConfig()).pipe(
            Effect.onInterrupt(() => disposeEntryNow(entry)),
          );
          if (
            serviceDisposed ||
            latestConfig.mode !== "local_onnx" ||
            latestConfig.rawModel !== rawModel
          ) {
            entry.disposeRequested = true;
            if (!leaseForUse) {
              yield* disposeEntryNow(entry);
            }
            return entry;
          }
          cachedPipeline = entry;
          return entry;
        }),
      () => installLock.release(1),
    );
  });

  const withLocalPipeline = <A, E>(
    config: BotMemoryEmbeddingConfig,
    rawModel: string,
    allowInstall: boolean,
    use: (extractor: FeatureExtractionPipeline) => Effect.Effect<A, E>,
  ) =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const entry = yield* ensureLocalPipeline(config, rawModel, allowInstall, true, restore);
        return yield* restore(use(entry.extractor)).pipe(Effect.ensuring(releasePipeline(entry)));
      }),
    );

  const embedOpenAiCompatible = Effect.fn("BotMemoryEmbeddingService.embedOpenAiCompatible")(
    function* (
      settings: BotMemoryEmbeddingSettings,
      config: BotMemoryEmbeddingConfig,
      preparedTexts: ReadonlyArray<string>,
    ) {
      if (Option.isNone(httpClientOpt)) {
        return yield* new EmbeddingBackendError({
          detail: "HTTP client is unavailable for embedding API requests.",
        });
      }
      const baseUrl = config.apiBaseUrl;
      const rawModel = config.rawModel;
      if (baseUrl === null || rawModel === null) {
        return yield* new EmbeddingBackendError({
          detail: "Embedding API endpoint or model is not configured.",
        });
      }
      if (!URL.canParse(baseUrl)) {
        return yield* new EmbeddingBackendError({
          detail: "Embedding API base URL is invalid.",
        });
      }
      const parsedUrl = new URL(baseUrl);
      if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
        return yield* new EmbeddingBackendError({
          detail: "Embedding API base URL must use http or https.",
        });
      }

      let resolvedKey: string | null = null;
      if (isSecretReference(settings.apiKey)) {
        if (Option.isNone(secretResolverOpt)) {
          return yield* new EmbeddingBackendError({
            detail: "Secret resolver is unavailable for embedding API key.",
          });
        }
        const secret = yield* requireSettingsSecret(secretResolverOpt.value, settings.apiKey).pipe(
          Effect.mapError(
            (cause) =>
              new EmbeddingBackendError({
                detail: "Could not resolve embedding API key secret.",
                cause,
              }),
          ),
        );
        resolvedKey = secret.trim();
      } else {
        const literal = settings.apiKey.trim();
        resolvedKey = literal.length > 0 ? literal : null;
      }

      let request = HttpClientRequest.post(`${baseUrl}/embeddings`).pipe(
        HttpClientRequest.bodyJsonUnsafe({ model: rawModel, input: preparedTexts }),
      );
      if (resolvedKey !== null && resolvedKey.length > 0) {
        request = request.pipe(HttpClientRequest.bearerToken(Redacted.make(resolvedKey)));
      }

      const execute = httpClientOpt.value.execute(request).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        Effect.mapError(
          (cause) =>
            new EmbeddingBackendError({
              detail: "Embedding API request failed.",
              cause,
            }),
        ),
        Effect.flatMap((response) => {
          if (response.status < 200 || response.status >= 300) {
            return Effect.fail(
              new EmbeddingBackendError({
                detail: `Embedding API returned HTTP ${response.status}.`,
              }),
            );
          }
          return HttpClientResponse.schemaBodyJson(OpenAiEmbeddingResponse)(response).pipe(
            Effect.mapError(
              (cause) =>
                new EmbeddingBackendError({
                  detail: "Embedding API returned an invalid JSON payload.",
                  cause,
                }),
            ),
          );
        }),
        Effect.timeoutOrElse({
          duration: API_REQUEST_TIMEOUT,
          orElse: () =>
            Effect.fail(new EmbeddingBackendError({ detail: "Embedding API request timed out." })),
        }),
      );

      const decoded = yield* execute;
      const sorted = [...decoded.data].toSorted((a, b) => a.index - b.index);
      if (sorted.length !== preparedTexts.length) {
        return yield* new EmbeddingBackendError({
          detail: "Embedding API returned an unexpected number of vectors.",
        });
      }
      const quantized: Array<QuantizedEmbeddingInt8> = [];
      for (const entry of sorted) {
        if (entry.embedding.length === 0) {
          return yield* new EmbeddingBackendError({
            detail: "Embedding API returned an empty vector.",
          });
        }
        quantized.push(quantizeEmbeddingInt8(entry.embedding));
      }
      return quantized;
    },
  );

  const embedTextsInternal = Effect.fn("BotMemoryEmbeddingService.embedTexts")(function* (
    role: "query" | "passage",
    texts: ReadonlyArray<string>,
    allowInstall: boolean,
  ) {
    const { settings, config } = yield* readSettingsWithConfig();
    if (config.mode !== "local_onnx") {
      yield* disposeCachedPipeline;
    }
    if (config.mode === "off" || config.modelId === null || config.rawModel === null) {
      return null;
    }
    if (texts.length === 0) {
      return { modelId: config.modelId, embeddings: [] as ReadonlyArray<QuantizedEmbeddingInt8> };
    }

    const preparedTexts = applyE5Prefix(config.rawModel, role, texts);
    let embeddings: ReadonlyArray<QuantizedEmbeddingInt8>;
    if (config.mode === "openai_compatible") {
      embeddings = yield* embedOpenAiCompatible(settings, config, preparedTexts);
    } else if (Option.isSome(localOnnxLoaderOpt)) {
      const vectors = yield* localOnnxLoaderOpt.value
        .embed({
          modelId: config.rawModel,
          texts: preparedTexts,
          allowInstall,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new EmbeddingBackendError({
                detail: "Local embedding loader failed.",
                cause,
              }),
          ),
        );
      if (vectors.length !== texts.length) {
        return yield* new EmbeddingBackendError({
          detail: "Local embedding loader returned an unexpected number of vectors.",
        });
      }
      embeddings = vectors.map((vector) => quantizeEmbeddingInt8(vector));
    } else {
      const output = yield* withLocalPipeline(config, config.rawModel, allowInstall, (extractor) =>
        Effect.tryPromise({
          try: () => extractor(preparedTexts, { pooling: "mean", normalize: true }),
          catch: (cause) =>
            new EmbeddingBackendError({
              detail: "Local embedding inference failed.",
              cause,
            }),
        }),
      );
      const rows = yield* Effect.try({
        try: () => extractEmbeddingRows(output, texts.length),
        catch: (cause) =>
          new EmbeddingBackendError({
            detail: "Unexpected local embedding tensor shape.",
            cause,
          }),
      });
      embeddings = rows.map((row) => quantizeEmbeddingInt8(row));
    }

    yield* setSnapshot(config, "ready", null);
    return { modelId: config.modelId, embeddings };
  });

  const handleEmbedError = Effect.fnUntraced(function* (error: unknown) {
    const config = yield* getActiveConfig();
    if (config.mode === "off") return null;
    if (isEmbeddingRuntimeMissingError(error)) {
      yield* setSnapshot(config, "idle", RUNTIME_NOT_INSTALLED_MESSAGE);
      return null;
    }
    const message = formatBoundedError(error);
    yield* setSnapshot(config, "error", message);
    yield* Effect.logWarning("Bot memory embedding failed; falling back to sparse search.", {
      mode: config.mode,
      modelId: config.modelId,
      error: message,
    });
    return null;
  });

  const prepare = Effect.fn("BotMemoryEmbeddingService.prepare")(function* (options?: {
    readonly allowInstall?: boolean | undefined;
  }) {
    const loaded = yield* readSettingsWithConfig().pipe(Effect.option);
    if (Option.isNone(loaded)) {
      return { mode: "off", modelId: null, state: "disabled", lastError: null } as const;
    }
    const { config } = loaded.value;
    if (config.mode !== "local_onnx") {
      yield* disposeCachedPipeline;
    }
    if (config.mode === "off" || config.modelId === null || config.rawModel === null) {
      yield* setSnapshot(config, "disabled", null);
      return yield* Ref.get(snapshotRef);
    }
    if (config.mode === "openai_compatible" || Option.isSome(localOnnxLoaderOpt)) {
      yield* setSnapshot(config, "ready", null);
      return yield* Ref.get(snapshotRef);
    }
    const rawModel = config.rawModel;
    const allowInstall = options?.allowInstall ?? false;
    yield* Effect.uninterruptibleMask((restore) =>
      ensureLocalPipeline(config, rawModel, allowInstall, false, restore),
    ).pipe(
      Effect.andThen(setSnapshot(config, "ready", null)),
      Effect.catch((error) => handleEmbedError(error)),
      Effect.catchDefect((defect) => handleEmbedError(defect)),
    );
    return yield* Ref.get(snapshotRef);
  });

  const embedQuery = Effect.fn("BotMemoryEmbeddingService.embedQuery")(function* (text: string) {
    const result = yield* embedTextsInternal("query", [text], false).pipe(
      Effect.catch((error) => handleEmbedError(error)),
      Effect.catchDefect((defect) => handleEmbedError(defect)),
    );
    const first = result?.embeddings[0];
    if (result === null || first === undefined) return null;
    return { modelId: result.modelId, embedding: first };
  });

  const embedPassages = Effect.fn("BotMemoryEmbeddingService.embedPassages")(function* (
    texts: ReadonlyArray<string>,
    options?: { readonly allowInstall?: boolean | undefined },
  ) {
    return yield* embedTextsInternal("passage", texts, options?.allowInstall ?? false).pipe(
      Effect.catch((error) => handleEmbedError(error)),
      Effect.catchDefect((defect) => handleEmbedError(defect)),
    );
  });

  return BotMemoryEmbeddingService.of({
    getActiveConfig,
    getRuntimeSnapshot,
    prepare,
    embedQuery,
    embedPassages,
  });
});

export const layer = Layer.effect(BotMemoryEmbeddingService, make);
