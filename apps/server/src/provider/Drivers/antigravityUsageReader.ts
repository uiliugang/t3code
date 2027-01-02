// oxlint-disable effecttsgo/node-builtin-import -- Uses node:fs stats (ctime), dirent walks, and direct readonly node:sqlite reads for high-throughput conversation scanning.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeSqlite from "node:sqlite";
import * as NodeUtil from "node:util";
import { pipe } from "effect/Function";

import type { UsageTokenTotals } from "@t3tools/contracts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

type FieldValue = number | bigint | Uint8Array;
type Fields = Map<number, FieldValue[]>;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
const statFile = NodeUtil.promisify(NodeFS.stat);
const lstatFile = NodeUtil.promisify(NodeFS.lstat);
const STAT_CONCURRENCY = 32;

const ROOT_FIELDS: ReadonlySet<number> = new Set([1]);
const GEN_FIELDS: ReadonlySet<number> = new Set([3, 4, 9, 17, 19, 21]);
const STEP_FIELDS: ReadonlySet<number> = new Set([1, 8, 9, 24, 28]);
const STEP_USAGE_FIELDS: ReadonlySet<number> = new Set([9, 28]);
const STEP_MODEL_FIELDS: ReadonlySet<number> = new Set([1, 8, 12]);
const USAGE_FIELDS: ReadonlySet<number> = new Set([1, 2, 3, 4, 5, 7, 9, 10, 11, 12]);
const ANTIGRAVITY_KEY_FIELDS = [11, 12, 7] as const;
const RETRY_FIELDS: ReadonlySet<number> = new Set([2]);
const TIME_WRAPPER_FIELDS: ReadonlySet<number> = new Set([4]);
const TIMESTAMP_FIELDS: ReadonlySet<number> = new Set([1, 2]);
const TRAJECTORY_FIELDS: ReadonlySet<number> = new Set([2]);

function fields(bytes: Uint8Array, wanted?: ReadonlySet<number>): Fields {
  let offset = 0;
  const result: Fields = new Map();
  const varint = () => {
    const first = bytes[offset++];
    if (first === undefined) throw new Error("Invalid Antigravity protobuf varint");
    if (first < 128) return first;
    let value = BigInt(first & 127);
    for (let shift = 7n; shift < 70n; shift += 7n) {
      const byte = bytes[offset++];
      if (byte === undefined || (shift === 63n && byte > 1)) {
        throw new Error("Invalid Antigravity protobuf varint");
      }
      value |= BigInt(byte & 127) << shift;
      if (byte < 128) {
        return value > BigInt(Number.MAX_SAFE_INTEGER) ? value : Number(value);
      }
    }
    throw new Error("Invalid Antigravity protobuf varint");
  };
  while (offset < bytes.length) {
    const tag = varint();
    if (typeof tag !== "number") throw new Error("Invalid protobuf field");
    const number = Math.floor(tag / 8);
    const wire = tag % 8;
    if (number === 0) throw new Error("Invalid protobuf field");
    let value: FieldValue;
    if (wire === 0) {
      value = varint();
    } else if (wire === 1 || wire === 5 || wire === 2) {
      const length = wire === 2 ? varint() : wire === 1 ? 8 : 4;
      if (typeof length !== "number") throw new Error("Invalid protobuf field length");
      if (length > bytes.length - offset) throw new Error("Truncated protobuf field");
      if (wire !== 2 || (wanted !== undefined && !wanted.has(number))) {
        offset += length;
        continue;
      }
      value = bytes.subarray(offset, offset + length);
      offset += length;
    } else {
      throw new Error("Unsupported protobuf wire type");
    }
    if (wanted !== undefined && !wanted.has(number)) continue;
    const entries = result.get(number);
    if (entries === undefined) result.set(number, [value]);
    else entries.push(value);
  }
  return result;
}

const numberAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return typeof entry === "number" ? entry : 0;
};
const bytesAt = (value: Fields, key: number) => {
  const entry = value.get(key)?.[0];
  return entry instanceof Uint8Array ? entry : undefined;
};
const nested = (value: Fields, key: number, wanted?: ReadonlySet<number>) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? new Map<number, FieldValue[]>() : fields(bytes, wanted);
};
const textAt = (value: Fields, key: number) => {
  const bytes = bytesAt(value, key);
  return bytes === undefined ? "" : utf8Decoder.decode(bytes).trim();
};
const timestamp = (value: Fields) => {
  const seconds = numberAt(value, 1);
  return seconds > 0 ? seconds * 1000 + Math.floor(numberAt(value, 2) / 1_000_000) : null;
};

// Offline fallback for records without names. New names are learned from the scanned metadata.
// Cross-checked against ccusage's Antigravity parser and mrexodia/agent-cost-dashboard.
const MODEL_IDS: Record<number, string> = {
  246: "gemini-2.5-pro",
  312: "gemini-2.5-flash",
  313: "gemini-2.5-flash-thinking",
  329: "gemini-2.5-flash-thinking",
  330: "gemini-2.5-flash-lite",
  281: "claude-sonnet-4",
  282: "claude-sonnet-4",
  290: "claude-opus-4",
  291: "claude-opus-4",
  333: "claude-sonnet-4-5",
  334: "claude-sonnet-4-5",
  340: "claude-haiku-4-5",
  341: "claude-haiku-4-5",
  342: "gpt-oss-120b-medium",
  1026: "claude-opus-4-6",
  1035: "claude-sonnet-4-6",
  1016: "gemini-3.1-pro",
  1036: "gemini-3.1-pro",
  1037: "gemini-3.1-pro",
  1018: "gemini-3-flash-preview",
  1084: "gemini-3-flash-preview",
  1047: "gemini-3-flash-preview",
  1020: "gemini-3.5-flash-medium",
  1021: "gemini-3.1-flash-image",
  1050: "gemini-3.1-flash-lite",
  1071: "gemini-3.6-flash-high",
  1072: "gemini-3.6-flash-medium",
  1073: "gemini-3.6-flash-low",
  1132: "gemini-3.5-flash-high",
  1133: "gemini-3.5-flash-high",
  1187: "gemini-3.5-flash-extra-low",
  1196: "gemini-3.6-flash",
  1266: "gemini-3.6-flash",
  1298: "gemini-3.7-flash-high",
  1299: "gemini-3.7-flash-medium",
  1300: "gemini-3.7-flash-low",
  1301: "gemini-3.7-flash-tiered",
  1318: "gemini-3.8-flash-high",
  1319: "gemini-3.8-flash-medium",
  1320: "gemini-3.8-flash-low",
  1322: "gemini-3.8-flash-tiered",
  1402: "claude-opus-5-5",
  1417: "gemini-4-argon",
  1418: "gemini-4-argon",
  1419: "gemini-4-argon",
  1427: "gemini-4-carbon",
  1437: "gemini-4-carbon",
  1525: "gemini-4-hydrogen",
  1526: "gemini-4-hydrogen",
  1527: "gemini-4-hydrogen",
  1532: "gemini-4-neon",
  1533: "gemini-4-neon",
  1535: "gemini-4-neon",
  1537: "gemini-pro-orchestrator-neon",
  1556: "gemini-4-helium",
  1667: "gemini-pro-orchestrator",
  1669: "gemini-4-hydrogen-orchestrator",
  1681: "gemini-pro-orchestrator-argon",
};

const GEMINI_4_CODENAMES = ["argon", "carbon", "helium", "hydrogen", "neon"] as const;
const GEMINI_4_MODEL_TWINS: Readonly<Record<string, string>> = Object.fromEntries(
  GEMINI_4_CODENAMES.flatMap((name) => [
    [`gemini-${name}`, `gemini-4-${name}`],
    [`gemini-4-${name}`, `gemini-${name}`],
  ]),
);

const THINKING_SUFFIXES = "minimal|extra-low|xlow|low|medium|high|xhigh|extra-high|tiered|thinking";
const ROUTING_SUFFIXES = "control|agent|orchestrator|trial|n|r";
const makeSuffixPattern = (tokens: string) => new RegExp(`(?:-(?:${tokens}))+$`);
const THINKING_PATTERN = makeSuffixPattern(THINKING_SUFFIXES);
const THINKING_WITH_MAX_PATTERN = makeSuffixPattern(`${THINKING_SUFFIXES}|max`);
const VARIANT_PATTERN = makeSuffixPattern(`${THINKING_SUFFIXES}|${ROUTING_SUFFIXES}`);
const VARIANT_WITH_MAX_PATTERN = makeSuffixPattern(`${THINKING_SUFFIXES}|max|${ROUTING_SUFFIXES}`);

const stripAntigravitySuffixes = (model: string, includeRouting: boolean) => {
  if (model.startsWith("gemini-") && model.endsWith("-h")) return model.slice(0, -2);
  const allowMax = model.startsWith("gemini-") || model.startsWith("claude-");
  const pattern = includeRouting
    ? allowMax
      ? VARIANT_WITH_MAX_PATTERN
      : VARIANT_PATTERN
    : allowMax
      ? THINKING_WITH_MAX_PATTERN
      : THINKING_PATTERN;
  return model.replace(pattern, "");
};

// Effort and routing variants share the base model's price. `-h` is
// Gemini-only: LiteLLM prices other `-h` ids (e.g. glm-4.7-h) separately.
export const antigravityRateModel = (model: string) => {
  const base = stripAntigravitySuffixes(model, true);
  return /^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
    ? "gemini-3.5-flash"
    : model === "gemini-3.7-flash-safety-le"
      ? "gemini-3.7-flash"
      : model === "gemini-pro-orchestrator-neon"
        ? "gemini-4-neon"
        : model === "gemini-pro-orchestrator-argon" || model === "gemini-pro-orchestrator-g1-pro"
          ? "gemini-4-argon"
          : model === "gemini-pro-orchestrator"
            ? "gemini-4-carbon"
            : base === "gemini-3-flash"
              ? "gemini-3-flash-preview"
              : base === "gemini-4-helium" || base === "gemini-helium"
                ? "gemini-helium"
                : !base.startsWith("gemini-4-")
                  ? (GEMINI_4_MODEL_TWINS[base] ?? base)
                  : base;
};

// Antigravity transcripts can append thinking suffixes (gemini-4-neon-high) or omit the `4-`
// prefix that conversation DBs record (gemini-helium-high vs gemini-4-helium), while keeping
// distinct orchestrator/agent models separate from their pricing base models.
export function matchAntigravityUsageModel(
  model: string,
  knownModels: ReadonlySet<string>,
): string {
  if (model === "" || knownModels.has(model)) return model;
  const stripped = stripAntigravitySuffixes(model, false);
  if (stripped !== model && knownModels.has(stripped)) return stripped;
  const twin = GEMINI_4_MODEL_TWINS[stripped];
  return twin !== undefined && knownModels.has(twin) ? twin : model;
}

function withRateModel(record: UsageRecord): UsageRecord {
  const rateModel = antigravityRateModel(record.model);
  return rateModel === record.model ? record : { ...record, rateModel };
}

function modelName(name: string): string {
  if (name) {
    const normalized = name
      .toLowerCase()
      .replace(/\s*\(([^)]*)\)\s*$/, "-$1")
      .replace(/\s+/g, "-");
    if (normalized.startsWith("claude-")) {
      return normalized
        .replace(/^claude-(\d+(?:\.\d+)?)-(sonnet|opus|haiku)/, "claude-$2-$1")
        .replaceAll(".", "-");
    }
    return normalized;
  }
  return "";
}

function isConcreteModel(model: string): boolean {
  return (
    /^(?:gemini-\d|claude-(?:sonnet|opus|haiku)-\d|gpt-)/.test(model) &&
    !/^gemini-3-flash-(?:agent(?:-[ab])?|[ab])$/.test(model)
  );
}

function rememberModel(models: Map<number, string | null>, id: number, model: string | null) {
  const previous = models.get(id);
  if (previous === undefined) models.set(id, model);
  else if (
    previous !== model &&
    (previous === null ||
      model === null ||
      antigravityRateModel(previous) !== antigravityRateModel(model))
  )
    models.set(id, null);
}

interface Metadata {
  model: string;
  modelId: number;
  timestampMs: number | null;
  usages: Fields[];
}

function extractUsages(data: Fields, step: boolean) {
  const usage = bytesAt(data, step ? 9 : 4);
  // Copy the usage bytes: subarrays kept in usages would hold each row's whole blob alive.
  const primaryUsage = usage === undefined ? undefined : fields(usage.slice(), USAGE_FIELDS);
  const usages = primaryUsage === undefined ? [] : [primaryUsage];
  for (const retry of data.get(step ? 28 : 17) ?? []) {
    if (!(retry instanceof Uint8Array)) throw new Error("Invalid retry metadata");
    const retryUsage = bytesAt(fields(retry, RETRY_FIELDS), 2);
    if (retryUsage !== undefined) usages.push(fields(retryUsage.slice(), USAGE_FIELDS));
  }
  return { primaryUsage, usages };
}

function maxUsageTotals(x: UsageTokenTotals, y: UsageTokenTotals): UsageTokenTotals {
  return {
    uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
    cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
    cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
    outputTokens: Math.max(x.outputTokens, y.outputTokens),
    reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
  };
}

export interface AntigravityStepUsageEntry {
  readonly totals: UsageTokenTotals;
  readonly keys: readonly string[];
}

function parseUsageEntry(usage: Fields): AntigravityStepUsageEntry | undefined {
  const outputTokens = Math.max(numberAt(usage, 3), numberAt(usage, 9) + numberAt(usage, 10));
  const totals: UsageTokenTotals = {
    uncachedInputTokens: numberAt(usage, 2),
    cachedInputTokens: numberAt(usage, 5),
    cacheCreationTokens: numberAt(usage, 4),
    outputTokens,
    reasoningTokens: Math.min(outputTokens, numberAt(usage, 9)),
  };
  if (
    totals.uncachedInputTokens +
      totals.cachedInputTokens +
      totals.cacheCreationTokens +
      outputTokens ===
    0
  ) {
    return undefined;
  }
  const keys = ANTIGRAVITY_KEY_FIELDS.flatMap((key) => {
    const id = textAt(usage, key);
    return id ? [`antigravity:${key}:${id}`] : [];
  });
  return { totals, keys };
}

/** Decodes non-zero model usage entries (primary field 9 + field 28 retries) from a `steps.metadata` blob. */
export function decodeAntigravityStepMetadataUsage(
  bytes: Uint8Array,
): readonly AntigravityStepUsageEntry[] {
  const { usages } = extractUsages(fields(bytes, STEP_USAGE_FIELDS), true);
  const entries: AntigravityStepUsageEntry[] = [];
  for (const usage of usages) {
    const parsed = parseUsageEntry(usage);
    if (parsed !== undefined) entries.push(parsed);
  }
  return entries;
}

/** Sums usage entries, counting entries that share a request key once with per-counter max. */
export function sumAntigravityUsageEntries(
  entries: readonly AntigravityStepUsageEntry[],
): UsageTokenTotals | undefined {
  const requests = new Set<AntigravityStepUsageEntry>();
  const requestByKey = new Map<string, AntigravityStepUsageEntry>();
  for (const entry of entries) {
    let request = entry;
    for (const key of entry.keys) {
      const known = requestByKey.get(key);
      if (known === undefined || !requests.delete(known)) continue;
      request = {
        totals: maxUsageTotals(known.totals, request.totals),
        keys: [...known.keys, ...request.keys],
      };
    }
    requests.add(request);
    for (const key of request.keys) requestByKey.set(key, request);
  }
  let sum: UsageTokenTotals | undefined;
  for (const { totals } of requests) {
    sum =
      sum === undefined
        ? totals
        : {
            uncachedInputTokens: sum.uncachedInputTokens + totals.uncachedInputTokens,
            cachedInputTokens: sum.cachedInputTokens + totals.cachedInputTokens,
            cacheCreationTokens: sum.cacheCreationTokens + totals.cacheCreationTokens,
            outputTokens: sum.outputTokens + totals.outputTokens,
            reasoningTokens: sum.reasoningTokens + totals.reasoningTokens,
          };
  }
  return sum;
}

function metadata(bytes: Uint8Array, step: boolean): Metadata {
  const root = fields(bytes, step ? STEP_FIELDS : ROOT_FIELDS);
  if (!step && bytesAt(root, 1) === undefined) {
    throw new Error("Missing Antigravity generation metadata");
  }
  const data = step ? root : nested(root, 1, GEN_FIELDS);
  const model = step ? nested(data, 24, STEP_MODEL_FIELDS) : data;
  const { primaryUsage, usages } = extractUsages(data, step);
  const names = [textAt(model, step ? 12 : 19), textAt(model, step ? 8 : 21)].map(modelName);
  return {
    model:
      names.find(isConcreteModel) ?? names.find((name) => name && !/^model[_-]/.test(name)) ?? "",
    modelId:
      numberAt(model, step ? 1 : 3) || (primaryUsage === undefined ? 0 : numberAt(primaryUsage, 1)),
    timestampMs: step
      ? (timestamp(nested(data, 8, TIMESTAMP_FIELDS)) ??
        timestamp(nested(data, 1, TIMESTAMP_FIELDS)))
      : timestamp(nested(nested(data, 9, TIME_WRAPPER_FIELDS), 4, TIMESTAMP_FIELDS)),
    usages,
  };
}

function blob(value: unknown): Uint8Array {
  if (!(value instanceof Uint8Array)) throw new Error("Invalid Antigravity metadata blob");
  return value;
}

export interface UsageCandidate {
  record: UsageRecord;
  modelId: number;
  modelQuality: number;
  keys: readonly string[];
  timestampQuality: number;
}

class AntigravityDatabaseDecodeError extends Schema.TaggedError<
  AntigravityDatabaseDecodeError,
  { readonly brand: unique symbol }
>()("AntigravityDatabaseDecodeError", {
  path: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Antigravity usage could not be decoded from ${this.path}.`;
  }
}

/** Batch rows while capping per-page blob bytes so multi-MB rows cannot stall the event loop. */
const GENERATION_PAGE_ROWS = 1;
const STEP_PAGE_ROWS = 256;

const readDatabase = Effect.fn("readDatabase")(function* (
  path: string,
  sessionId: string,
  fallbackTimestamp: number,
) {
  const decode = <A>(evaluate: () => A) =>
    Effect.try({
      try: evaluate,
      catch: (cause) => new AntigravityDatabaseDecodeError({ path, cause }),
    });
  return yield* Effect.acquireUseRelease(
    decode(() => {
      const db = new NodeSqlite.DatabaseSync(path, { readOnly: true, allowExtension: false });
      try {
        db.exec("PRAGMA busy_timeout = 100");
        db.exec("BEGIN");
        return db;
      } catch (cause) {
        try {
          db.close();
        } catch {}
        throw cause;
      }
    }),
    (db) =>
      Effect.gen(function* () {
        const tables = yield* decode(
          () =>
            new Set(
              db
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                .all()
                .map((row) => row["name"]),
            ),
        );
        // Not a conversation store, e.g. agy's conversation_summaries.db index.
        if (!tables.has("gen_metadata") && !tables.has("steps")) return null;
        // Seek by rowid regardless of indexes; idx normally aliases rowid, but sort for layouts where it does not.
        const readMetadata = Effect.fnUntraced(function* (
          query: string,
          pageRows: number,
          step: boolean,
        ) {
          const statement = yield* decode(() => db.prepare(query));
          const entries: Array<{ idx: number; entry: Metadata }> = [];
          let after = -Infinity;
          while (true) {
            const page = yield* decode(() => {
              const rows = statement.all(after, pageRows);
              let lastRowId = after;
              for (const row of rows) {
                const rowId = row["row_id"];
                if (typeof rowId === "number") lastRowId = rowId;
                // Filter outside SQL to bound scans to one page, including rows without metadata.
                const data = row["data"];
                if (step && data === null) continue;
                const idx = row["idx"];
                if (typeof idx !== "number") {
                  throw new Error("Invalid Antigravity metadata idx");
                }
                entries.push({ idx, entry: metadata(blob(data), step) });
              }
              return { count: rows.length, lastRowId };
            });
            if (page.count < pageRows) break;
            after = page.lastRowId;
            yield* Effect.yieldNow;
          }
          return entries.sort((a, b) => a.idx - b.idx);
        });
        const generations = tables.has("gen_metadata")
          ? yield* readMetadata(
              "SELECT rowid AS row_id, idx, data FROM gen_metadata WHERE rowid > ? ORDER BY rowid LIMIT ?",
              GENERATION_PAGE_ROWS,
              false,
            )
          : [];
        let trajectoryTimestamp: number | null = null;
        if (tables.has("trajectory_metadata_blob")) {
          const rows = yield* decode(() =>
            db.prepare("SELECT data FROM trajectory_metadata_blob").all(),
          );
          for (const row of rows) {
            trajectoryTimestamp ??= yield* decode(() =>
              pipe(
                blob(row["data"]),
                (bytes) => fields(bytes, TRAJECTORY_FIELDS),
                (message) => nested(message, 2, TIMESTAMP_FIELDS),
                timestamp,
              ),
            );
          }
        }
        const steps = tables.has("steps")
          ? yield* readMetadata(
              "SELECT rowid AS row_id, idx, metadata AS data FROM steps WHERE rowid > ? ORDER BY rowid LIMIT ?",
              STEP_PAGE_ROWS,
              true,
            )
          : [];
        return yield* decode(() => {
          const models = new Map<number, string | null>();
          for (const { entry } of [...generations, ...steps]) {
            if (entry.modelId > 0 && isConcreteModel(entry.model))
              rememberModel(models, entry.modelId, entry.model);
          }
          return foldDatabase(
            usageCandidates(sessionId, generations, steps, trajectoryTimestamp, fallbackTimestamp),
            models,
          );
        });
      }),
    (db) =>
      Effect.sync(() => {
        try {
          db.exec("ROLLBACK");
        } catch {}
        try {
          db.close();
        } catch {}
      }),
  );
});

function canCompactTogether(left: UsageCandidate, right: UsageCandidate): boolean {
  return left.modelQuality === 4 || right.modelQuality === 4 || left.modelId === right.modelId;
}

function mergeCompactedCandidate(target: UsageCandidate, source: UsageCandidate): UsageCandidate {
  const bestModel =
    source.modelQuality === target.modelQuality
      ? target
      : source.modelQuality > target.modelQuality
        ? source
        : target;
  const bestTime =
    source.timestampQuality > target.timestampQuality ||
    (source.timestampQuality === target.timestampQuality &&
      source.record.timestampMs < target.record.timestampMs)
      ? source
      : target;
  const x = target.record.totals;
  const y = source.record.totals;
  let keys = target.keys;
  if (source.keys.length > 0) {
    let appended: string[] | undefined;
    for (const key of source.keys) {
      if (!target.keys.includes(key) && (appended === undefined || !appended.includes(key))) {
        appended ??= [...target.keys];
        appended.push(key);
      }
    }
    if (appended !== undefined) keys = appended;
  }
  return {
    record: {
      ...target.record,
      model: bestModel.record.model,
      timestampMs: bestTime.record.timestampMs,
      totals: {
        uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
        cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
        cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
        outputTokens: Math.max(x.outputTokens, y.outputTokens),
        reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
      },
    },
    modelId: bestModel.modelId,
    modelQuality: bestModel.modelQuality,
    keys,
    timestampQuality: bestTime.timestampQuality,
  };
}

// Steps and generations duplicate the same LLM calls within one DB; merge compatible duplicates
// before caching while keeping incompatible non-concrete modelIds separate for global resolution.
function compactDatabaseCandidates(candidates: readonly UsageCandidate[]): UsageCandidate[] {
  if (candidates.length < 2) return [...candidates];
  const entries: Array<UsageCandidate | undefined> = [];
  const keyToIndex = new Map<string, number>();
  const blocked = new Set<number>();

  for (const candidate of candidates) {
    if (candidate.keys.length === 0) {
      entries.push(candidate);
      continue;
    }
    let singleIndex: number | undefined;
    let multiple = false;
    let hitsBlocked = false;
    for (const key of candidate.keys) {
      const existing = keyToIndex.get(key);
      if (existing === undefined) continue;
      if (blocked.has(existing)) hitsBlocked = true;
      if (singleIndex === undefined) singleIndex = existing;
      else if (singleIndex !== existing) multiple = true;
    }

    if (singleIndex === undefined) {
      const index = entries.length;
      entries.push(candidate);
      for (const key of candidate.keys) keyToIndex.set(key, index);
      continue;
    }

    if (!multiple && !hitsBlocked) {
      const target = entries[singleIndex]!;
      if (canCompactTogether(target, candidate)) {
        entries[singleIndex] = mergeCompactedCandidate(target, candidate);
        for (const key of candidate.keys) {
          if (!keyToIndex.has(key)) keyToIndex.set(key, singleIndex);
        }
        continue;
      }
    }

    const matched = new Set<number>();
    for (const key of candidate.keys) {
      const existing = keyToIndex.get(key);
      if (existing !== undefined) matched.add(existing);
    }

    if (multiple && !hitsBlocked) {
      const ordered = [...matched].sort((a, b) => a - b);
      const earliest = ordered[0]!;
      let acc = entries[earliest]!;
      let compatible = true;
      for (let i = 1; i < ordered.length; i += 1) {
        const next = entries[ordered[i]!]!;
        if (!canCompactTogether(acc, next)) {
          compatible = false;
          break;
        }
        acc = mergeCompactedCandidate(acc, next);
      }
      if (compatible && canCompactTogether(acc, candidate)) {
        entries[earliest] = mergeCompactedCandidate(acc, candidate);
        for (let i = 1; i < ordered.length; i += 1) {
          const dead = ordered[i]!;
          const deadEntry = entries[dead]!;
          entries[dead] = undefined;
          for (const key of deadEntry.keys) keyToIndex.set(key, earliest);
        }
        for (const key of candidate.keys) keyToIndex.set(key, earliest);
        continue;
      }
    }

    const index = entries.length;
    entries.push(candidate);
    blocked.add(index);
    for (const existing of matched) blocked.add(existing);
    for (const key of candidate.keys) {
      if (!keyToIndex.has(key)) keyToIndex.set(key, index);
    }
  }

  return entries.filter((entry): entry is UsageCandidate => entry !== undefined);
}

function usageCandidates(
  sessionId: string,
  generations: ReadonlyArray<{ idx: number; entry: Metadata }>,
  steps: ReadonlyArray<{ idx: number; entry: Metadata }>,
  trajectoryTimestamp: number | null,
  fallbackTimestamp: number,
): UsageCandidate[] {
  const records: UsageCandidate[] = [];
  const generationModels = new Map(generations.map(({ idx, entry }) => [idx, entry]));
  for (const [source, entries] of [
    ["step", steps],
    ["generation", generations],
  ] as const) {
    for (const [index, { idx, entry }] of entries.entries()) {
      for (const [usageIndex, usage] of entry.usages.entries()) {
        const modelId = numberAt(usage, 1) || entry.modelId;
        const generation = source === "step" ? generationModels.get(idx) : undefined;
        // A retry can use a different model than its enclosing generation or step.
        const matches = (metadata: Metadata) => modelId === 0 || metadata.modelId === modelId;
        const model =
          matches(entry) && entry.model
            ? entry.model
            : generation && matches(generation)
              ? generation.model
              : "";
        const parsed = parseUsageEntry(usage);
        if (parsed === undefined) continue;
        const { totals, keys } = parsed;
        const record: UsageRecord = {
          provider: "antigravity",
          sessionId,
          timestampMs: entry.timestampMs ?? trajectoryTimestamp ?? fallbackTimestamp,
          model,
          totals,
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey: keys[0] ?? `antigravity:${sessionId}:${source}:${index}:${usageIndex}`,
        };
        records.push({
          record,
          modelId,
          modelQuality: isConcreteModel(model) ? 4 : model ? 1 : 0,
          keys,
          timestampQuality: entry.timestampMs !== null ? 2 : trajectoryTimestamp !== null ? 1 : 0,
        });
      }
    }
  }
  return records;
}

// Folding keeps the earlier time of two rows, but retention goes by the latest one.
// A row folds into an earlier one with the same keys only when it can never supply the model, so
// `resolveCandidates` returns what it would for the raw rows, whatever other databases add.
function foldDatabase(
  candidates: readonly UsageCandidate[],
  models: ReadonlyMap<number, string | null>,
) {
  let latestTimestampMs: number | null = null;
  for (const candidate of candidates) {
    latestTimestampMs = Math.max(latestTimestampMs ?? -Infinity, candidate.record.timestampMs);
  }
  return { candidates: compactDatabaseCandidates(candidates), models, latestTimestampMs };
}

export type AntigravityDatabaseData = Effect.Success<ReturnType<typeof readDatabase>>;

export interface CachedDatabase {
  readonly fingerprint: string;
  readonly data: AntigravityDatabaseData;
}

export interface AntigravityUsageFile {
  readonly root: string;
  readonly path: string;
  readonly records: readonly UsageRecord[];
}

export interface AntigravityResolvedSnapshot {
  readonly rootsKey: string;
  readonly signature: string;
  readonly files: readonly AntigravityUsageFile[];
  readonly errors: readonly string[];
  readonly existingDirs: ReadonlySet<string>;
}

export interface AntigravityProvisionalSnapshot {
  readonly rootsKey: string;
  readonly signature: string;
  readonly files: readonly AntigravityUsageFile[];
  readonly existingDirs: ReadonlySet<string>;
}

export interface AntigravityUsageCache {
  readonly databases: Map<string, CachedDatabase>;
  resolved: AntigravityResolvedSnapshot | undefined;
  provisional: AntigravityProvisionalSnapshot | undefined;
  lastScannedAtMs: number;
  dirty: boolean;
}

/** Fingerprint canonical DB/WAL paths by size, mtime and ctime; WAL holds new rows, and ctime catches restored mtimes. */
export const makeAntigravityUsageCache = (): AntigravityUsageCache => ({
  databases: new Map(),
  resolved: undefined,
  provisional: undefined,
  lastScannedAtMs: 0,
  dirty: false,
});

export const ANTIGRAVITY_CACHE_FILE_NAME = "usage-antigravity-cache-v1.json";
const ANTIGRAVITY_CACHE_VERSION = 4 as const;
// Version 3 holds unfolded rows with plain keys. Dropping it would lose the usage of deleted databases.
const ANTIGRAVITY_UNFOLDED_CACHE_VERSION = 3 as const;
const ANTIGRAVITY_LEGACY_CACHE_VERSION = 2 as const;

type SerializedCandidateKeys = readonly [mask: number, sharedId: string] | readonly string[];

type SerializedCandidate = readonly [
  timestampMs: number,
  modelIndex: number,
  sessionIndex: number,
  uncachedInputTokens: number,
  cachedInputTokens: number,
  cacheCreationTokens: number,
  outputTokens: number,
  reasoningTokens: number,
  dedupeKey: string | null | 0,
  modelId: number,
  modelQuality: number,
  timestampQuality: number,
  keys: SerializedCandidateKeys,
];

const unpackCandidateKeys = (mask: number, sharedId: string) =>
  ANTIGRAVITY_KEY_FIELDS.flatMap((field, bit) =>
    (mask & (1 << bit)) === 0 ? [] : [`antigravity:${field}:${sharedId}`],
  );

function encodeCandidateKeys(keys: readonly string[]): SerializedCandidateKeys {
  const firstKey = keys[0];
  if (firstKey === undefined) return keys;
  const sharedId = firstKey.slice(firstKey.indexOf(":", "antigravity:".length) + 1);
  let mask = 0;
  let matched = 0;
  for (const [bit, field] of ANTIGRAVITY_KEY_FIELDS.entries()) {
    if (keys[matched] !== `antigravity:${field}:${sharedId}`) continue;
    mask |= 1 << bit;
    matched += 1;
  }
  return matched === keys.length ? [mask, sharedId] : keys;
}

function decodeCandidateKeys(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const [mask, sharedId] = raw as readonly unknown[];
  if (raw.length === 2 && typeof mask === "number" && typeof sharedId === "string") {
    return Number.isInteger(mask) && mask >= 1 && mask <= 7
      ? unpackCandidateKeys(mask, sharedId)
      : undefined;
  }
  return raw.every((key): key is string => typeof key === "string") ? raw : undefined;
}

interface SerializedDatabaseEntry {
  readonly f: string;
  readonly n?: true;
  readonly t?: number | null;
  readonly m?: readonly (readonly [number, number | null])[];
  readonly c?: readonly SerializedCandidate[];
}

export function isLegacyAntigravityUsageCache(document: unknown): boolean {
  if (typeof document !== "object" || document === null) return false;
  const version = (document as { readonly version?: unknown }).version;
  return (
    version === ANTIGRAVITY_LEGACY_CACHE_VERSION || version === ANTIGRAVITY_UNFOLDED_CACHE_VERSION
  );
}

export function encodeAntigravityUsageCacheChunks(cache: AntigravityUsageCache): Iterable<string> {
  // Snapshot map entries synchronously so concurrent scans cannot mutate strings/entries mid-write.
  const entries = [...cache.databases.entries()];
  const strings: string[] = [];
  const indexes = new Map<string, number>();
  const intern = (value: string) => {
    let index = indexes.get(value);
    if (index === undefined) {
      index = strings.length;
      strings.push(value);
      indexes.set(value, index);
    }
    return index;
  };
  for (const [, entry] of entries) {
    if (entry.data === null) continue;
    for (const model of entry.data.models.values()) {
      if (model !== null) intern(model);
    }
    for (const candidate of entry.data.candidates) {
      intern(candidate.record.model);
      intern(candidate.record.sessionId);
    }
  }
  return (function* () {
    yield `{"version":${ANTIGRAVITY_CACHE_VERSION},"strings":${JSON.stringify(strings)},"databases":{`;
    let first = true;
    for (const [canonical, entry] of entries) {
      const prefix = first ? "" : ",";
      first = false;
      if (entry.data === null) {
        yield `${prefix}${JSON.stringify(canonical)}:${JSON.stringify({ f: entry.fingerprint, n: true })}`;
        continue;
      }
      const models: Array<readonly [number, number | null]> = [];
      for (const [id, model] of entry.data.models) {
        models.push([id, model === null ? null : intern(model)]);
      }
      const serialized: SerializedDatabaseEntry = {
        f: entry.fingerprint,
        t: entry.data.latestTimestampMs,
        m: models,
        c: entry.data.candidates.map((candidate) => [
          candidate.record.timestampMs,
          intern(candidate.record.model),
          intern(candidate.record.sessionId),
          candidate.record.totals.uncachedInputTokens,
          candidate.record.totals.cachedInputTokens,
          candidate.record.totals.cacheCreationTokens,
          candidate.record.totals.outputTokens,
          candidate.record.totals.reasoningTokens,
          candidate.record.dedupeKey !== null &&
          candidate.keys.length > 0 &&
          candidate.record.dedupeKey === candidate.keys[0]
            ? 0
            : candidate.record.dedupeKey,
          candidate.modelId,
          candidate.modelQuality,
          candidate.timestampQuality,
          encodeCandidateKeys(candidate.keys),
        ]),
      };
      yield `${prefix}${JSON.stringify(canonical)}:${JSON.stringify(serialized)}`;
    }
    yield "}}";
  })();
}

export function encodeAntigravityUsageCache(cache: AntigravityUsageCache): string {
  return Array.from(encodeAntigravityUsageCacheChunks(cache)).join("");
}

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export function decodeAntigravityUsageCache(document: unknown): Map<string, CachedDatabase> {
  const databases = new Map<string, CachedDatabase>();
  if (typeof document !== "object" || document === null) return databases;
  const root = document as {
    readonly version?: unknown;
    readonly strings?: unknown;
    readonly databases?: unknown;
  };
  const strings = root.strings;
  const isLegacy = root.version === ANTIGRAVITY_LEGACY_CACHE_VERSION;
  const unfolded = root.version === ANTIGRAVITY_UNFOLDED_CACHE_VERSION || isLegacy;
  if (
    (root.version !== ANTIGRAVITY_CACHE_VERSION && !unfolded) ||
    !Array.isArray(strings) ||
    !strings.every((value): value is string => typeof value === "string") ||
    typeof root.databases !== "object" ||
    root.databases === null
  ) {
    return databases;
  }
  const stringAt = (index: unknown): string | undefined =>
    typeof index === "number" ? strings[index] : undefined;

  for (const [canonical, raw] of Object.entries(root.databases as Record<string, unknown>)) {
    if (typeof raw !== "object" || raw === null) continue;
    const entry = raw as Partial<SerializedDatabaseEntry>;
    if (typeof entry.f !== "string") continue;
    if (entry.n === true) {
      databases.set(canonical, { fingerprint: entry.f, data: null });
      continue;
    }
    if (!Array.isArray(entry.m) || !Array.isArray(entry.c)) continue;
    const latestTimestampMs = entry.t;
    if (!unfolded && latestTimestampMs !== null && !isFiniteNumber(latestTimestampMs)) continue;
    const models = new Map<number, string | null>();
    let valid = true;
    for (const row of entry.m) {
      if (!Array.isArray(row) || row.length !== 2 || !isFiniteNumber(row[0])) {
        valid = false;
        break;
      }
      const value = row[1] === null ? null : stringAt(row[1]);
      if (row[1] !== null && value === undefined) {
        valid = false;
        break;
      }
      models.set(row[0], value ?? null);
    }
    if (!valid) continue;
    const candidates: UsageCandidate[] = [];
    for (const row of entry.c) {
      if (!Array.isArray(row) || row.length !== 13) {
        valid = false;
        break;
      }
      const [
        timestampMs,
        modelIndex,
        sessionIndex,
        uncachedInputTokens,
        cachedInputTokens,
        cacheCreationTokens,
        outputTokens,
        reasoningTokens,
        rawDedupeKey,
        modelId,
        modelQuality,
        timestampQuality,
        rawKeys,
      ] = row as readonly unknown[];
      const model = stringAt(modelIndex);
      const sessionId = stringAt(sessionIndex);
      const keys = decodeCandidateKeys(rawKeys);
      const isNonNegativeInt = (value: unknown): value is number =>
        typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
      const dedupeKey =
        rawDedupeKey === 0
          ? keys !== undefined && keys.length > 0
            ? keys[0]!
            : undefined
          : rawDedupeKey === null || typeof rawDedupeKey === "string"
            ? rawDedupeKey
            : undefined;
      if (
        !isFiniteNumber(timestampMs) ||
        model === undefined ||
        sessionId === undefined ||
        !isNonNegativeInt(uncachedInputTokens) ||
        !isNonNegativeInt(cachedInputTokens) ||
        !isNonNegativeInt(cacheCreationTokens) ||
        !isNonNegativeInt(outputTokens) ||
        !isNonNegativeInt(reasoningTokens) ||
        dedupeKey === undefined ||
        !isNonNegativeInt(modelId) ||
        !isNonNegativeInt(modelQuality) ||
        !isNonNegativeInt(timestampQuality) ||
        keys === undefined
      ) {
        valid = false;
        break;
      }
      candidates.push({
        record: {
          provider: "antigravity",
          sessionId,
          timestampMs,
          model,
          totals: {
            uncachedInputTokens,
            cachedInputTokens,
            cacheCreationTokens,
            outputTokens,
            reasoningTokens,
          },
          reportedCostUsd: null,
          speed: "standard",
          dedupeKey,
        },
        modelId,
        modelQuality,
        keys,
        timestampQuality,
      });
    }
    if (!valid) continue;
    databases.set(canonical, {
      fingerprint: entry.f,
      data:
        unfolded || latestTimestampMs === undefined
          ? foldDatabase(candidates, models)
          : { candidates, models, latestTimestampMs },
    });
  }
  return databases;
}

interface CandidateGroup {
  record: UsageRecord;
  model: string;
  modelQuality: number;
  timestampMs: number;
  timestampQuality: number;
  totals: UsageRecord["totals"];
  dirty: boolean;
  parent: number;
  size: number;
  owner: number;
  fileIndex: number;
}

const resolveCandidates = Effect.fn("readAntigravityUsage.resolveCandidates")(function* (
  pending: ReadonlyArray<{
    readonly root: string;
    readonly path: string;
    readonly data: NonNullable<AntigravityDatabaseData>;
  }>,
) {
  const models = new Map<number, string | null>();
  for (const { data } of pending) {
    for (const [id, model] of data.models) rememberModel(models, id, model);
  }
  const files: Array<{ root: string; path: string; records: UsageRecord[] }> = pending.map(
    ({ root, path }) => ({ root, path, records: [] }),
  );
  const identities = new Map<string, number>();
  const groups: CandidateGroup[] = [];
  const find = (index: number): number => {
    let root = index;
    while (groups[root]!.parent !== root) root = groups[root]!.parent;
    while (index !== root) {
      const parent = groups[index]!.parent;
      groups[index]!.parent = root;
      index = parent;
    }
    return root;
  };
  const merge = (left: number, right: number): number => {
    let a = find(left);
    let b = find(right);
    if (a === b) return a;
    if (groups[a]!.size < groups[b]!.size) [a, b] = [b, a];
    const target = groups[a]!;
    const source = groups[b]!;
    const first = target.owner < source.owner ? target : source;
    const bestModel =
      source.modelQuality === target.modelQuality
        ? first
        : source.modelQuality > target.modelQuality
          ? source
          : target;
    const bestTime =
      source.timestampQuality > target.timestampQuality ||
      (source.timestampQuality === target.timestampQuality &&
        source.timestampMs < target.timestampMs)
        ? source
        : target;
    const x = target.totals;
    const y = source.totals;
    target.record = first.record;
    target.model = bestModel.model;
    target.modelQuality = bestModel.modelQuality;
    target.timestampMs = bestTime.timestampMs;
    target.timestampQuality = bestTime.timestampQuality;
    target.totals = {
      uncachedInputTokens: Math.max(x.uncachedInputTokens, y.uncachedInputTokens),
      cachedInputTokens: Math.max(x.cachedInputTokens, y.cachedInputTokens),
      cacheCreationTokens: Math.max(x.cacheCreationTokens, y.cacheCreationTokens),
      outputTokens: Math.max(x.outputTokens, y.outputTokens),
      reasoningTokens: Math.max(x.reasoningTokens, y.reasoningTokens),
    };
    target.dirty = true;
    target.owner = first.owner;
    target.fileIndex = first.fileIndex;
    target.size += source.size;
    source.parent = a;
    return a;
  };
  for (const [fileIndex, { data }] of pending.entries()) {
    for (const [index, candidate] of data.candidates.entries()) {
      const learned = models.get(candidate.modelId);
      const fallback = learned === null ? undefined : MODEL_IDS[candidate.modelId];
      const model =
        (candidate.modelQuality === 4 ? candidate.record.model : "") ||
        learned ||
        fallback ||
        candidate.record.model ||
        (candidate.modelId > 0 ? `antigravity-model-${candidate.modelId}` : "antigravity-unknown");
      const modelQuality =
        candidate.modelQuality === 4 ? 4 : learned ? 3 : fallback ? 2 : candidate.modelQuality;
      const groupIndex = groups.length;
      groups.push({
        record: candidate.record,
        model,
        modelQuality,
        timestampMs: candidate.record.timestampMs,
        timestampQuality: candidate.timestampQuality,
        totals: candidate.record.totals,
        dirty: model !== candidate.record.model,
        parent: groupIndex,
        size: 1,
        owner: groupIndex,
        fileIndex,
      });
      for (const key of candidate.keys) {
        const existing = identities.get(key);
        if (existing !== undefined) merge(groupIndex, existing);
        identities.set(key, groupIndex);
      }
      if (index % 256 === 255) yield* Effect.yieldNow;
    }
  }
  for (const [index, group] of groups.entries()) {
    if (group.parent === index) {
      const record = group.dirty
        ? {
            ...group.record,
            model: group.model,
            timestampMs: group.timestampMs,
            totals: group.totals,
          }
        : group.record;
      files[group.fileIndex]!.records.push(withRateModel(record));
    }
  }
  return files as readonly AntigravityUsageFile[];
});

function filterFilesBySinceMs(
  files: readonly AntigravityUsageFile[],
  sinceMs: number,
): readonly AntigravityUsageFile[] {
  if (sinceMs <= 0) return files;
  return files.map((file) => ({
    root: file.root,
    path: file.path,
    records: file.records.filter((record) => record.timestampMs >= sinceMs),
  }));
}

interface DiscoveredDb {
  readonly root: string;
  readonly path: string;
  readonly canonical: string;
}

interface StattedDb extends DiscoveredDb {
  readonly fingerprint: string | null;
  readonly mtimeMs: number;
}

async function statDatabases(discovered: readonly DiscoveredDb[]): Promise<readonly StattedDb[]> {
  const results: Array<StattedDb | undefined> = Array.from({ length: discovered.length });
  const queue = discovered.entries();
  const worker = async (): Promise<void> => {
    for (const [index, item] of queue) {
      try {
        const stat = await statFile(item.path);
        const mainPart = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
        let walPart = "-";
        try {
          const wal = await statFile(`${item.path}-wal`);
          // Our own read-only open creates an empty WAL; it holds no commits, so match a missing one.
          if (wal.size > 0) walPart = `${wal.size}:${wal.mtimeMs}:${wal.ctimeMs}`;
        } catch {}
        results[index] = {
          ...item,
          fingerprint: `${mainPart}/${walPart}`,
          mtimeMs: stat.mtimeMs,
        };
      } catch {
        results[index] = { ...item, fingerprint: null, mtimeMs: 0 };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(STAT_CONCURRENCY, discovered.length) }, worker));
  return results as readonly StattedDb[];
}

function isWithin(pathService: Path.Path, filePath: string, root: string): boolean {
  const relative = pathService.relative(root, filePath);
  return (
    relative !== ".." &&
    !relative.startsWith(`..${pathService.sep}`) &&
    !pathService.isAbsolute(relative)
  );
}

function compareSegments(a: readonly string[], b: readonly string[]): number {
  const min = Math.min(a.length, b.length);
  for (let index = 0; index < min; index += 1) {
    const cmp = a[index]!.localeCompare(b[index]!);
    if (cmp !== 0) return cmp;
  }
  return a.length - b.length;
}

export const readAntigravityUsageFromCache = Effect.fn("readAntigravityUsageFromCache")(function* (
  roots: readonly string[],
  sinceMs: number,
  cache: AntigravityUsageCache,
) {
  const pathService = yield* Path.Path;
  const rootsKey = roots.join("\0");
  if (cache.resolved?.rootsKey === rootsKey) {
    return {
      files: filterFilesBySinceMs(cache.resolved.files, sinceMs),
      errors: cache.resolved.errors,
      existingDirs: cache.resolved.existingDirs,
    };
  }
  // Build a provisional view from disk-loaded databases without touching the filesystem.
  const pending: Array<{
    root: string;
    path: string;
    data: NonNullable<AntigravityDatabaseData>;
  }> = [];
  const existingDirs = new Set<string>();
  const visited = new Set<string>();
  const pendingSignatureParts: string[] = [];
  for (const root of roots) {
    // Match readAntigravityUsage's depth-first entry-name walk order so equal-quality dedupe
    // tie-breaks assign the exact same owner model and session as a fresh disk scan.
    const withinRoot: Array<{ readonly canonical: string; readonly segments: readonly string[] }> =
      [];
    for (const canonical of cache.databases.keys()) {
      if (visited.has(canonical) || !isWithin(pathService, canonical, root)) continue;
      withinRoot.push({
        canonical,
        segments: pathService.relative(root, canonical).split(pathService.sep),
      });
    }
    withinRoot.sort((a, b) => compareSegments(a.segments, b.segments));
    for (const { canonical } of withinRoot) {
      visited.add(canonical);
      existingDirs.add(root);
      const entry = cache.databases.get(canonical);
      if (entry?.data !== null && entry?.data !== undefined) {
        pending.push({ root, path: canonical, data: entry.data });
        pendingSignatureParts.push(`${root}\0${canonical}\0${canonical}\0${entry.fingerprint}`);
      }
    }
  }
  const signature = pendingSignatureParts.join("\u0002");
  if (
    cache.provisional !== undefined &&
    cache.provisional.rootsKey === rootsKey &&
    cache.provisional.signature === signature
  ) {
    return {
      files: filterFilesBySinceMs(cache.provisional.files, sinceMs),
      errors: [] as readonly string[],
      existingDirs: cache.provisional.existingDirs,
    };
  }
  const files = yield* resolveCandidates(pending);
  cache.provisional = { rootsKey, signature, files, existingDirs };
  return {
    files: filterFilesBySinceMs(files, sinceMs),
    errors: [] as readonly string[],
    existingDirs,
  };
});

export const readAntigravityUsage = Effect.fn("readAntigravityUsage")(function* (
  conversationsDirectories: string | readonly string[],
  sinceMs: number,
  cache?: AntigravityUsageCache,
  retentionCutoffMs = 0,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const roots =
    typeof conversationsDirectories === "string"
      ? [conversationsDirectories]
      : conversationsDirectories;
  const rootsKey = roots.join("\0");
  const errors: string[] = [];
  const existingDirs = new Set<string>();
  const visited = new Set<string>();
  const discovered: DiscoveredDb[] = [];

  const walk = Effect.fn("antigravityUsageReader.walk")(function* (
    directory: string,
    root: string,
    canonicalDirectory: string,
  ): Effect.fn.Return<void> {
    interface ListedEntry {
      readonly name: string;
      readonly isSymlink: boolean;
      readonly isDir: boolean;
      readonly isFile: boolean;
      readonly typeKnown: boolean;
    }
    const entries = yield* Effect.promise(async (): Promise<ListedEntry[] | null> => {
      try {
        const dirents = await NodeFSP.readdir(directory, { withFileTypes: true });
        return dirents.map((entry) => {
          const isDir = entry.isDirectory();
          const isFile = entry.isFile();
          const typeKnown =
            isDir ||
            isFile ||
            entry.isFIFO() ||
            entry.isSocket() ||
            entry.isBlockDevice() ||
            entry.isCharacterDevice();
          return {
            name: entry.name,
            isSymlink: entry.isSymbolicLink(),
            isDir,
            isFile,
            typeKnown,
          };
        });
      } catch (cause: unknown) {
        const code =
          typeof cause === "object" && cause !== null && "code" in cause
            ? (cause as { readonly code?: unknown }).code
            : undefined;
        // If readdir({ withFileTypes: true }) raced with a vanishing child, fall back to a
        // names-only listing so per-entry lstat handles the race without dropping siblings.
        if (code === "ENOENT") {
          try {
            const names = await NodeFSP.readdir(directory);
            return names.map((name) => ({
              name,
              isSymlink: false,
              isDir: false,
              isFile: false,
              typeKnown: false,
            }));
          } catch (retryCause: unknown) {
            const retryCode =
              typeof retryCause === "object" && retryCause !== null && "code" in retryCause
                ? (retryCause as { readonly code?: unknown }).code
                : undefined;
            if (retryCode !== "ENOENT") errors.push(directory);
            return null;
          }
        }
        errors.push(directory);
        return null;
      }
    });
    if (entries === null) return;
    if (directory === root) existingDirs.add(root);
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      // Like a directory listing's entry types: symlinks are neither files nor directories.
      if (entry.isSymlink) continue;
      const entryPath = pathService.join(directory, entry.name);
      let { isDir, isFile, typeKnown } = entry;
      if (!typeKnown) {
        const stat = yield* Effect.tryPromise({
          try: () => lstatFile(entryPath),
          catch: () => null,
        }).pipe(Effect.orElseSucceed(() => null));
        if (stat !== null) {
          if (stat.isSymbolicLink()) continue;
          isDir = stat.isDirectory();
          isFile = stat.isFile();
          typeKnown = true;
        }
      }
      if (isDir) {
        const nextCanonical = pathService.join(canonicalDirectory, entry.name);
        yield* walk(entryPath, root, nextCanonical);
      } else if ((isFile || !typeKnown) && entry.name.endsWith(".db")) {
        const canonical = pathService.join(canonicalDirectory, entry.name);
        if (visited.has(canonical)) continue;
        visited.add(canonical);
        discovered.push({ root, path: entryPath, canonical });
      }
    }
  });

  for (const root of roots) {
    const canonicalRoot = yield* fileSystem.realPath(root).pipe(Effect.orElseSucceed(() => root));
    yield* walk(root, root, canonicalRoot);
  }

  const statted = yield* Effect.promise(() => statDatabases(discovered));

  const retained: Array<{
    root: string;
    canonical: string;
    fingerprint: string;
    data: NonNullable<AntigravityDatabaseData>;
  }> = [];
  if (cache !== undefined) {
    for (const [canonical, entry] of cache.databases) {
      if (visited.has(canonical)) continue;
      // Like a deleted Claude or Codex transcript, a deleted database keeps counting
      // until none of its usage is inside the retention window.
      const root = roots.find((candidate) => isWithin(pathService, canonical, candidate));
      if (
        root !== undefined &&
        entry.data &&
        entry.data.latestTimestampMs !== null &&
        entry.data.latestTimestampMs >= retentionCutoffMs
      ) {
        retained.push({ root, canonical, fingerprint: entry.fingerprint, data: entry.data });
        continue;
      }
      cache.databases.delete(canonical);
      cache.dirty = true;
    }
  }

  let signatureParts: string[] | undefined;
  let allCacheHit = cache?.resolved?.rootsKey === rootsKey;
  if (allCacheHit) {
    signatureParts = [];
  }
  const pending: Array<{
    root: string;
    path: string;
    canonical: string;
    fingerprint: string;
    data: NonNullable<AntigravityDatabaseData>;
  }> = [];

  for (const item of statted) {
    if (item.fingerprint === null) {
      errors.push(item.path);
      allCacheHit = false;
      if (cache?.databases.delete(item.canonical)) cache.dirty = true;
      continue;
    }
    const cached = cache?.databases.get(item.canonical);
    let data: AntigravityDatabaseData;
    if (cached?.fingerprint === item.fingerprint) {
      data = cached.data;
    } else {
      allCacheHit = false;
      const read = yield* readDatabase(
        item.path,
        pathService.basename(item.path, ".db"),
        item.mtimeMs,
      ).pipe(
        Effect.map((value) => ({ ok: true as const, value })),
        Effect.catch(() => {
          errors.push(item.path);
          return Effect.succeed({ ok: false as const });
        }),
      );
      if (!read.ok) {
        if (cache?.databases.delete(item.canonical)) cache.dirty = true;
        continue;
      }
      data = read.value;
      if (cache !== undefined) {
        cache.databases.set(item.canonical, { fingerprint: item.fingerprint, data });
        cache.dirty = true;
      }
    }
    if (signatureParts !== undefined) {
      signatureParts.push(`${item.root}\0${item.canonical}\0${item.fingerprint}`);
    }
    if (data !== null) {
      pending.push({
        root: item.root,
        path: item.path,
        canonical: item.canonical,
        fingerprint: item.fingerprint,
        data,
      });
    }
  }
  if (retained.length > 0) {
    for (const { root, canonical, fingerprint, data } of retained) {
      existingDirs.add(root);
      pending.push({ root, path: canonical, canonical, fingerprint, data });
    }
    // Same order as the walk and readAntigravityUsageFromCache, so dedupe tie-breaks agree.
    const segments = (item: (typeof pending)[number]) =>
      pathService.relative(item.root, item.canonical).split(pathService.sep);
    pending.sort(
      (a, b) =>
        roots.indexOf(a.root) - roots.indexOf(b.root) || compareSegments(segments(a), segments(b)),
    );
  }

  const retainedSignature = retained
    .map(({ root, canonical }) => `${root}\0${canonical}`)
    .join("\u0002");
  const signature =
    signatureParts !== undefined
      ? `${errors.join("\0")}\u0001${signatureParts.join("\u0002")}\u0003${retainedSignature}`
      : `${errors.join("\0")}\u0001${statted
          .filter((item) => item.fingerprint !== null)
          .map((item) => `${item.root}\0${item.canonical}\0${item.fingerprint}`)
          .join("\u0002")}\u0003${retainedSignature}`;

  if (allCacheHit && cache?.resolved !== undefined && cache.resolved.signature === signature) {
    cache.resolved = { ...cache.resolved, rootsKey, existingDirs };
    cache.provisional = undefined;
    return {
      files: filterFilesBySinceMs(cache.resolved.files, sinceMs),
      errors: cache.resolved.errors,
      existingDirs,
    };
  }

  const pendingSignature = pending
    .map((item) => `${item.root}\0${item.path}\0${item.canonical}\0${item.fingerprint}`)
    .join("\u0002");
  const allFiles =
    cache?.provisional !== undefined &&
    cache.provisional.rootsKey === rootsKey &&
    cache.provisional.signature === pendingSignature
      ? cache.provisional.files
      : yield* resolveCandidates(pending);
  if (cache !== undefined) {
    cache.resolved = {
      rootsKey,
      signature,
      files: allFiles,
      errors: [...errors],
      existingDirs,
    };
    cache.provisional = undefined;
  }
  return { files: filterFilesBySinceMs(allFiles, sinceMs), errors, existingDirs };
});
