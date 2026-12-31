import {
  BOT_MEMORY_AUTO_HANDOFF_MIN_COSINE,
  BOT_MEMORY_AUTO_HANDOFF_MIN_ZSCORE,
  BOT_MEMORY_AUTO_HANDOFF_MIN_ZSCORE_SAMPLES,
  type BotMemoryItem,
  type BotMemorySearchGateMode,
} from "@t3tools/contracts";

import { applyMmr, computeScopeWeight, type ScoredMemoryCandidate } from "./botMemoryScoring.ts";

const VECTOR_RRF_K = 12;
const NEAR_TIE_RRF_K = 60;
const VECTOR_FUSION_WEIGHT = 0.78;
const ROUTER_MIN_COSINE = 0.28;
const ROUTER_MIN_ZSCORE = 1.65;
const ROUTER_ISOTROPIC_MIN_LIFT = 0.06;
const ANISOTROPIC_BASELINE_THRESHOLD = 0.55;
const ANISOTROPIC_MIN_EFFECTIVE_STD = 0.018;
const ANISOTROPIC_CORPUS_SCALE_REF = 64;
const ROUTER_ANISOTROPIC_MIN_ZSCORE = 2.1;
const ROUTER_ANISOTROPIC_SIZE_ZSCORE_SLOPE = 0.16;
const ROUTER_ANISOTROPIC_MAX_SIZE_ZSCORE_BONUS = 0.45;
const ROUTER_ANISOTROPIC_MIN_RESIDUAL_GAIN = 0.17;
const ROUTER_ANISOTROPIC_SIZE_GAIN_SLOPE = 0.03;
const ROUTER_ANISOTROPIC_MAX_SIZE_GAIN_BONUS = 0.08;
const AUTO_ANISOTROPIC_MIN_RESIDUAL_GAIN = 0.22;
const ROUTER_SMALL_SAMPLE_MIN_LIFT = 0.06;

export interface QuantizedEmbeddingInt8 {
  readonly bytes: Uint8Array;
  readonly dim: number;
  readonly scale: number;
}

export interface StoredMemoryEmbedding {
  readonly model: string;
  readonly dim: number;
  readonly bytes: Uint8Array;
  readonly scale: number;
}

export interface VectorCorpusDistribution {
  readonly sampleCount: number;
  readonly mean: number;
  readonly median: number;
  readonly std: number;
  readonly topCosine: number;
}

export interface VectorPrescreenEntry<Id extends string = string> {
  readonly id: Id;
  readonly cosine: number;
  readonly rank: number;
}

export interface VectorPrescreenResult<Id extends string = string> {
  readonly distribution: VectorCorpusDistribution;
  readonly topEntries: ReadonlyArray<VectorPrescreenEntry<Id>>;
  readonly cosineById: ReadonlyMap<Id, number>;
}

export interface HybridFusionCandidate {
  readonly item: BotMemoryItem;
  readonly sparseScore: number;
  readonly entityConflict?: boolean | undefined;
  readonly embedding: StoredMemoryEmbedding | null;
  readonly precomputedCosine?: number | null | undefined;
}

export interface HybridFusedResult {
  readonly item: BotMemoryItem;
  readonly score: number;
  readonly sparseScore: number;
  readonly cosineScore: number | null;
  readonly zScore: number | null;
}

function l2Normalize(vector: Float32Array | ReadonlyArray<number>): Float32Array {
  const length = vector.length;
  const out = new Float32Array(length);
  if (length === 0) return out;
  let sumSq = 0;
  for (let i = 0; i < length; i += 1) {
    const value = vector[i] ?? 0;
    if (Number.isFinite(value)) {
      sumSq += value * value;
    }
  }
  const norm = Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm <= 1e-12) return out;
  for (let i = 0; i < length; i += 1) {
    const value = vector[i] ?? 0;
    out[i] = Number.isFinite(value) ? value / norm : 0;
  }
  return out;
}

export function quantizeEmbeddingInt8(
  vector: Float32Array | ReadonlyArray<number>,
): QuantizedEmbeddingInt8 {
  const normalized = l2Normalize(vector);
  let maxAbs = 0;
  for (let i = 0; i < normalized.length; i += 1) {
    const abs = Math.abs(normalized[i] ?? 0);
    if (abs > maxAbs) maxAbs = abs;
  }
  const scale = maxAbs <= 1e-8 ? 1 : maxAbs / 127;
  const q = new Int8Array(normalized.length);
  for (let i = 0; i < normalized.length; i += 1) {
    const rounded = Math.round((normalized[i] ?? 0) / scale);
    q[i] = Math.max(-127, Math.min(127, rounded));
  }
  return {
    bytes: new Uint8Array(q.buffer, q.byteOffset, q.byteLength),
    dim: q.length,
    scale,
  };
}

export function cosineInt8(query: QuantizedEmbeddingInt8, target: QuantizedEmbeddingInt8): number {
  if (
    query.dim !== target.dim ||
    query.dim === 0 ||
    query.bytes.byteLength !== query.dim ||
    target.bytes.byteLength !== target.dim
  ) {
    return 0;
  }
  const qView = new Int8Array(query.bytes.buffer, query.bytes.byteOffset, query.bytes.byteLength);
  const tView = new Int8Array(
    target.bytes.buffer,
    target.bytes.byteOffset,
    target.bytes.byteLength,
  );
  let dot = 0;
  for (let i = 0; i < query.dim; i += 1) {
    dot += qView[i]! * tView[i]!;
  }
  const raw = dot * query.scale * target.scale;
  if (!Number.isFinite(raw)) return 0;
  return Math.max(-1, Math.min(1, raw));
}

function computeCorpusDistribution(cosines: Float64Array, count: number): VectorCorpusDistribution {
  let sum = 0;
  for (let i = 0; i < count; i += 1) {
    sum += cosines[i]!;
  }
  const mean = sum / count;
  let varianceSum = 0;
  for (let i = 0; i < count; i += 1) {
    const diff = cosines[i]! - mean;
    varianceSum += diff * diff;
  }
  const std = Math.sqrt(varianceSum / count);
  const sorted = cosines.subarray(0, count).sort();
  const mid = Math.floor(count / 2);
  const median = count % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
  const topCosine = sorted[count - 1]!;
  return { sampleCount: count, mean, median, std, topCosine };
}

/**
 * Stage-1 Int8 dot-product pre-screen across all active scoped vectors, returning full-corpus
 * cosine distribution stats (for anisotropic gating) and only the Top-K vector candidate IDs.
 */
export function prescreenEmbeddings<Id extends string>(input: {
  readonly entries: ReadonlyArray<{ readonly id: Id; readonly embedding: StoredMemoryEmbedding }>;
  readonly queryEmbedding: QuantizedEmbeddingInt8;
  readonly activeModelId: string;
  readonly topK: number;
  readonly includeCosineIds?: ReadonlySet<Id> | undefined;
}): VectorPrescreenResult<Id> | null {
  const { entries, queryEmbedding, activeModelId, includeCosineIds } = input;
  const topK = Math.max(1, input.topK);
  if (
    entries.length === 0 ||
    queryEmbedding.dim === 0 ||
    queryEmbedding.bytes.byteLength !== queryEmbedding.dim
  ) {
    return null;
  }

  const dim = queryEmbedding.dim;
  const qScale = queryEmbedding.scale;
  const qView = new Int8Array(
    queryEmbedding.bytes.buffer,
    queryEmbedding.bytes.byteOffset,
    queryEmbedding.bytes.byteLength,
  );
  const cosines = new Float64Array(entries.length);
  let count = 0;
  const top: Array<{ readonly id: Id; readonly cosine: number }> = [];
  let minTopCosine = Infinity;
  let minTopIndex = -1;
  const cosineById = new Map<Id, number>();

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const emb = entry.embedding;
    if (emb.model !== activeModelId || emb.dim !== dim || emb.bytes.byteLength !== dim) {
      continue;
    }
    const tView = new Int8Array(emb.bytes.buffer, emb.bytes.byteOffset, emb.bytes.byteLength);
    let dot = 0;
    for (let d = 0; d < dim; d += 1) {
      dot += qView[d]! * tView[d]!;
    }
    const raw = dot * qScale * emb.scale;
    const cosine = Number.isFinite(raw) ? Math.max(-1, Math.min(1, raw)) : 0;
    cosines[count] = cosine;
    count += 1;

    if (includeCosineIds?.has(entry.id)) {
      cosineById.set(entry.id, cosine);
    }

    if (top.length < topK) {
      const idx = top.length;
      top.push({ id: entry.id, cosine });
      if (cosine < minTopCosine) {
        minTopCosine = cosine;
        minTopIndex = idx;
      }
    } else if (cosine > minTopCosine && minTopIndex >= 0) {
      top[minTopIndex] = { id: entry.id, cosine };
      minTopCosine = top[0]!.cosine;
      minTopIndex = 0;
      for (let j = 1; j < top.length; j += 1) {
        if (top[j]!.cosine < minTopCosine) {
          minTopCosine = top[j]!.cosine;
          minTopIndex = j;
        }
      }
    }
  }

  if (count === 0) return null;

  const distribution = computeCorpusDistribution(cosines, count);
  top.sort((a, b) => b.cosine - a.cosine);
  const topEntries: Array<VectorPrescreenEntry<Id>> = [];
  for (let rank = 0; rank < top.length; rank += 1) {
    const entry = top[rank]!;
    cosineById.set(entry.id, entry.cosine);
    topEntries.push({ id: entry.id, cosine: entry.cosine, rank });
  }

  return {
    distribution,
    topEntries,
    cosineById,
  };
}

function pureSparseFallback(
  candidates: ReadonlyArray<HybridFusionCandidate>,
  minSparseScore: number,
  limit: number,
): ReadonlyArray<HybridFusedResult> {
  const byItem = new Map<BotMemoryItem, HybridFusedResult>();
  const kept: Array<ScoredMemoryCandidate> = [];
  for (const candidate of candidates) {
    if (candidate.sparseScore < minSparseScore) continue;
    kept.push({ item: candidate.item, score: candidate.sparseScore });
    byItem.set(candidate.item, {
      item: candidate.item,
      score: candidate.sparseScore,
      sparseScore: candidate.sparseScore,
      cosineScore: null,
      zScore: null,
    });
  }
  return applyMmr(kept, limit).flatMap((selected) => {
    const result = byItem.get(selected.item);
    return result === undefined ? [] : [result];
  });
}

function passesVectorGate(input: {
  readonly gateMode: BotMemorySearchGateMode;
  readonly cosine: number;
  readonly zScore: number;
  readonly rankB: number;
  readonly routerVectorCutoff: number;
  readonly distribution: VectorCorpusDistribution;
}): boolean {
  const { gateMode, cosine, zScore, rankB, routerVectorCutoff, distribution } = input;
  const { sampleCount, mean, median, std, topCosine } = distribution;

  if (sampleCount < BOT_MEMORY_AUTO_HANDOFF_MIN_ZSCORE_SAMPLES) {
    if (gateMode === "auto") return false;
    if (rankB < 0 || rankB >= routerVectorCutoff || cosine < ROUTER_MIN_COSINE) return false;
    if (sampleCount === 1) return cosine >= 0.35;
    return (
      cosine >= topCosine - 0.15 &&
      (cosine - mean >= ROUTER_SMALL_SAMPLE_MIN_LIFT ||
        (mean < ANISOTROPIC_BASELINE_THRESHOLD && cosine >= 0.65))
    );
  }

  if (std <= 1e-4) return false;

  // High-baseline anisotropic models (e.g. e5-small, unrelated cosines ~0.72-0.85 with tiny std)
  // require both an effective-std z-score floor and sufficient relative closure toward 1.0,
  // scaled logarithmically with corpus size to control multiple-testing false positives.
  const isAnisotropic = median >= ANISOTROPIC_BASELINE_THRESHOLD;
  if (isAnisotropic) {
    const headroom = Math.max(0.05, 1 - median);
    const lift = cosine - median;
    const residualGain = lift / headroom;
    const effectiveStd = Math.max(std, ANISOTROPIC_MIN_EFFECTIVE_STD);
    const gateZ = lift / effectiveStd;
    const corpusLogScale =
      sampleCount > ANISOTROPIC_CORPUS_SCALE_REF
        ? Math.log(sampleCount / ANISOTROPIC_CORPUS_SCALE_REF)
        : 0;
    const routerMinGateZ =
      ROUTER_ANISOTROPIC_MIN_ZSCORE +
      Math.min(
        ROUTER_ANISOTROPIC_MAX_SIZE_ZSCORE_BONUS,
        corpusLogScale * ROUTER_ANISOTROPIC_SIZE_ZSCORE_SLOPE,
      );
    const routerMinResidualGain =
      ROUTER_ANISOTROPIC_MIN_RESIDUAL_GAIN +
      Math.min(
        ROUTER_ANISOTROPIC_MAX_SIZE_GAIN_BONUS,
        corpusLogScale * ROUTER_ANISOTROPIC_SIZE_GAIN_SLOPE,
      );
    if (gateMode === "auto") {
      const autoMinGateZ = Math.max(BOT_MEMORY_AUTO_HANDOFF_MIN_ZSCORE, routerMinGateZ);
      const autoMinResidualGain = Math.max(
        AUTO_ANISOTROPIC_MIN_RESIDUAL_GAIN,
        routerMinResidualGain,
      );
      return (
        zScore >= BOT_MEMORY_AUTO_HANDOFF_MIN_ZSCORE &&
        gateZ >= autoMinGateZ &&
        cosine >= BOT_MEMORY_AUTO_HANDOFF_MIN_COSINE &&
        residualGain >= autoMinResidualGain
      );
    }
    return (
      rankB >= 0 &&
      rankB < routerVectorCutoff &&
      gateZ >= routerMinGateZ &&
      residualGain >= routerMinResidualGain
    );
  }

  if (gateMode === "auto") {
    return (
      zScore >= BOT_MEMORY_AUTO_HANDOFF_MIN_ZSCORE && cosine >= BOT_MEMORY_AUTO_HANDOFF_MIN_COSINE
    );
  }
  return (
    rankB >= 0 &&
    rankB < routerVectorCutoff &&
    cosine >= ROUTER_MIN_COSINE &&
    zScore >= ROUTER_MIN_ZSCORE &&
    cosine - median >= ROUTER_ISOTROPIC_MIN_LIFT
  );
}

export function fuseHybridMemories(input: {
  readonly candidates: ReadonlyArray<HybridFusionCandidate>;
  readonly queryEmbedding: QuantizedEmbeddingInt8 | null;
  readonly activeModelId: string | null;
  readonly gateMode: BotMemorySearchGateMode;
  readonly minSparseScore: number;
  readonly limit: number;
  readonly corpusDistribution?: VectorCorpusDistribution | null | undefined;
}): ReadonlyArray<HybridFusedResult> {
  if (input.candidates.length === 0 || input.limit <= 0) return [];
  const { queryEmbedding, activeModelId } = input;
  if (queryEmbedding === null || activeModelId === null) {
    return pureSparseFallback(input.candidates, input.minSparseScore, input.limit);
  }

  const cosineByIndex = new Map<number, number>();
  const vectorScored: Array<{ readonly index: number; readonly cosine: number }> = [];
  for (let i = 0; i < input.candidates.length; i += 1) {
    const candidate = input.candidates[i]!;
    let cosine: number | null = null;
    if (candidate.precomputedCosine !== undefined) {
      cosine = candidate.precomputedCosine;
    } else if (
      candidate.embedding !== null &&
      candidate.embedding.model === activeModelId &&
      candidate.embedding.dim === queryEmbedding.dim
    ) {
      cosine = cosineInt8(queryEmbedding, candidate.embedding);
    }
    if (cosine === null) continue;
    cosineByIndex.set(i, cosine);
    vectorScored.push({ index: i, cosine });
  }

  let distribution: VectorCorpusDistribution | null = input.corpusDistribution ?? null;
  if (distribution === null) {
    if (vectorScored.length === 0) {
      return pureSparseFallback(input.candidates, input.minSparseScore, input.limit);
    }
    const cosines = new Float64Array(vectorScored.length);
    for (let i = 0; i < vectorScored.length; i += 1) {
      cosines[i] = vectorScored[i]!.cosine;
    }
    distribution = computeCorpusDistribution(cosines, vectorScored.length);
  } else if (distribution.sampleCount === 0 || vectorScored.length === 0) {
    return pureSparseFallback(input.candidates, input.minSparseScore, input.limit);
  }

  const { sampleCount: vectorSamples, mean, std } = distribution;

  const vectorRanked = [...vectorScored].toSorted((a, b) => {
    const cosDiff = Math.round(b.cosine * 1e6) - Math.round(a.cosine * 1e6);
    if (cosDiff !== 0) return cosDiff;
    const candA = input.candidates[a.index]!;
    const candB = input.candidates[b.index]!;
    if (candB.sparseScore !== candA.sparseScore) return candB.sparseScore - candA.sparseScore;
    const scopeDiff =
      computeScopeWeight(candB.item.scopeKind) - computeScopeWeight(candA.item.scopeKind);
    if (scopeDiff !== 0) return scopeDiff;
    return candA.item.id.localeCompare(candB.item.id);
  });
  const rankBByIndex = new Map<number, number>();
  for (let rank = 0; rank < vectorRanked.length; rank += 1) {
    rankBByIndex.set(vectorRanked[rank]!.index, rank);
  }

  const routerVectorCutoff = Math.max(input.limit * 2, 10);
  const byItem = new Map<BotMemoryItem, HybridFusedResult>();
  const kept: Array<ScoredMemoryCandidate> = [];

  for (let i = 0; i < input.candidates.length; i += 1) {
    const candidate = input.candidates[i]!;
    const cosine = cosineByIndex.get(i) ?? null;
    const zScore = cosine === null ? null : std > 1e-6 ? (cosine - mean) / std : 0;
    const rankB = rankBByIndex.get(i) ?? -1;

    const passesSparse = candidate.sparseScore >= input.minSparseScore;
    // Never let the vector path resurrect candidates explicitly penalized for core entity/numeric conflict.
    const passesVector =
      !candidate.entityConflict &&
      cosine !== null &&
      zScore !== null &&
      passesVectorGate({
        gateMode: input.gateMode,
        cosine,
        zScore,
        rankB,
        routerVectorCutoff,
        distribution,
      });
    if (!passesSparse && !passesVector) continue;

    const scopeWeight = computeScopeWeight(candidate.item.scopeKind);
    let vectorScore = 0;
    if (!candidate.entityConflict && rankB >= 0 && cosine !== null) {
      const isAnisotropic = distribution.median >= ANISOTROPIC_BASELINE_THRESHOLD;
      const effectiveZ =
        vectorSamples >= BOT_MEMORY_AUTO_HANDOFF_MIN_ZSCORE_SAMPLES
          ? (cosine - (isAnisotropic ? distribution.median : mean)) /
            Math.max(std, ANISOTROPIC_MIN_EFFECTIVE_STD)
          : null;
      const hasPositiveSignal =
        effectiveZ !== null ? std > 1e-4 && effectiveZ > 0 : cosine >= ROUTER_MIN_COSINE;
      if (hasPositiveSignal) {
        const nearTie =
          passesSparse &&
          isAnisotropic &&
          distribution.topCosine - cosine < ANISOTROPIC_MIN_EFFECTIVE_STD;
        const rankConstant = nearTie ? NEAR_TIE_RRF_K : VECTOR_RRF_K;
        const rankSignal = (rankConstant + 1) / (rankConstant + rankB + 1);
        const prominence =
          effectiveZ !== null
            ? Math.min(1, Math.max(0, effectiveZ / 3.5))
            : Math.min(1, Math.max(0, cosine));
        if (passesVector) {
          vectorScore = rankSignal * (0.35 + 0.65 * prominence) * scopeWeight;
        } else if (effectiveZ !== null && effectiveZ > 1.0) {
          // Sparse-only hits that did not clear the vector gate receive no base floor,
          // only a gentle prominence boost above 1 effective std so tight noise cannot flip ranking.
          const gatedProminence = Math.min(1, (effectiveZ - 1.0) / 3.0);
          vectorScore = rankSignal * gatedProminence * 0.5 * scopeWeight;
        }
      }
    }

    // Preserve unclamped scope/trust priority while allowing strong semantic outliers to outrank weak lexical hits.
    const hybridScore =
      Math.round((candidate.sparseScore + vectorScore * VECTOR_FUSION_WEIGHT) * 1000) / 1000;

    kept.push({ item: candidate.item, score: hybridScore });
    byItem.set(candidate.item, {
      item: candidate.item,
      score: hybridScore,
      sparseScore: candidate.sparseScore,
      cosineScore: cosine,
      zScore,
    });
  }

  return applyMmr(kept, input.limit).flatMap((selected) => {
    const result = byItem.get(selected.item);
    return result === undefined ? [] : [result];
  });
}
