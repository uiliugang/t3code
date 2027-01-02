import {
  COORDINATION_BOARD_DEFAULT_GUARDRAILS,
  type CoordinationBoardCircuitState,
  type CoordinationBoardGuardrails,
  type CoordinationBoardWakeStatus,
  isBoardBroadcastHandle,
  isRuntimeModeAbove,
  type ProviderInteractionMode,
  type RuntimeMode,
} from "@t3tools/contracts";

export interface BoardModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

export type BoardWakeStoredStatus = "pending" | CoordinationBoardWakeStatus;

export interface WakeHistoryEntry {
  readonly fromHandle: string;
  readonly toHandle: string;
  readonly sourceEventSeq: number;
  readonly sequence: number;
  readonly atMs: number;
  readonly status: BoardWakeStoredStatus;
  readonly actorType: "agent" | "user" | "system";
}

export interface StoredCircuitState {
  readonly status: "closed" | "open";
  readonly trippedAt: string | null;
  readonly trippedReason: string | null;
  readonly trippedPair: readonly [string, string] | null;
}

export const CLOSED_CIRCUIT: StoredCircuitState = {
  status: "closed",
  trippedAt: null,
  trippedReason: null,
  trippedPair: null,
};

const GUARDRAIL_MINIMUMS: Record<keyof CoordinationBoardGuardrails, number> = {
  maxPairConsecutiveWakes: 1,
  pairWindowMinutes: 1,
  maxBoardAutoWakes: 1,
  boardWindowMinutes: 1,
  maxMessages: 10,
  targetCooldownSeconds: 0,
  maxMentionsPerPost: 1,
  maxAutoWakesPerPost: 1,
};

/** Callers may narrow guardrails below the server's safe defaults, never widen them. */
export const normalizeGuardrails = (
  input?: Partial<CoordinationBoardGuardrails>,
): CoordinationBoardGuardrails => {
  const pick = (key: keyof CoordinationBoardGuardrails): number => {
    const fallback = COORDINATION_BOARD_DEFAULT_GUARDRAILS[key];
    const raw = input?.[key];
    if (typeof raw !== "number" || !Number.isFinite(raw)) return fallback;
    return Math.min(fallback, Math.max(GUARDRAIL_MINIMUMS[key], Math.trunc(raw)));
  };
  return {
    maxPairConsecutiveWakes: pick("maxPairConsecutiveWakes"),
    pairWindowMinutes: pick("pairWindowMinutes"),
    maxBoardAutoWakes: pick("maxBoardAutoWakes"),
    boardWindowMinutes: pick("boardWindowMinutes"),
    maxMessages: pick("maxMessages"),
    targetCooldownSeconds: pick("targetCooldownSeconds"),
    maxMentionsPerPost: pick("maxMentionsPerPost"),
    maxAutoWakesPerPost: pick("maxAutoWakesPerPost"),
  };
};

export const pairKey = (a: string, b: string): string =>
  [a, b].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)).join("::");

const runtimeRank: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

const interactionRank: Record<ProviderInteractionMode, number> = { plan: 0, default: 1 };

export const minModeCeiling = (sender: BoardModes, board: BoardModes): BoardModes => ({
  runtimeMode:
    runtimeRank[sender.runtimeMode] <= runtimeRank[board.runtimeMode]
      ? sender.runtimeMode
      : board.runtimeMode,
  interactionMode:
    interactionRank[sender.interactionMode] <= interactionRank[board.interactionMode]
      ? sender.interactionMode
      : board.interactionMode,
});

export const modeLimitRefusal = (
  limit: BoardModes,
  target: BoardModes,
): "runtime" | "interaction" | undefined =>
  isRuntimeModeAbove(target.runtimeMode, limit.runtimeMode)
    ? "runtime"
    : interactionRank[target.interactionMode] > interactionRank[limit.interactionMode]
      ? "interaction"
      : undefined;

const HANDLE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,23}$/;
const BROADCAST_BODY_PATTERN = /(?:^|[^a-z0-9_@])@(?:all|everyone|here)\b/i;
const BROADCAST_STAR_PATTERN = /@\*/;

export const mentionsBroadcast = (body: string): boolean =>
  BROADCAST_BODY_PATTERN.test(body) || BROADCAST_STAR_PATTERN.test(body);

export type MentionValidationResult =
  | { readonly ok: true; readonly handles: ReadonlyArray<string> }
  | {
      readonly ok: false;
      readonly code: "broadcast_not_allowed" | "invalid_request";
      readonly message: string;
    };

export const validateMentions = (
  rawMentions: ReadonlyArray<string>,
  maxMentions: number,
): MentionValidationResult => {
  const handles: Array<string> = [];
  for (const raw of rawMentions) {
    const trimmed = raw.trim();
    if (isBoardBroadcastHandle(trimmed) || trimmed === "*") {
      return {
        ok: false,
        code: "broadcast_not_allowed",
        message:
          "Broadcast mentions (@all, @everyone, @here) are not allowed on coordination boards.",
      };
    }
    if (!HANDLE_PATTERN.test(trimmed)) {
      return {
        ok: false,
        code: "invalid_request",
        message: "A mention must be a lowercase member handle.",
      };
    }
    if (!handles.includes(trimmed)) handles.push(trimmed);
  }
  if (handles.length > maxMentions) {
    return {
      ok: false,
      code: "invalid_request",
      message: `Posts may mention at most ${maxMentions} members.`,
    };
  }
  return { ok: true, handles };
};

const COUNTED_AUTO_WAKE_STATUSES: ReadonlySet<BoardWakeStoredStatus> = new Set([
  "pending",
  "dispatched",
  "skipped_already_working",
]);

const COOLDOWN_WAKE_STATUSES: ReadonlySet<BoardWakeStoredStatus> = new Set([
  "pending",
  "dispatched",
  "skipped_already_working",
  "blocked_waiting_for_human",
  "blocked_offline",
]);

const isCountedAutoWake = (entry: WakeHistoryEntry): boolean =>
  entry.actorType === "agent" &&
  entry.fromHandle !== "system" &&
  entry.fromHandle !== "user" &&
  COUNTED_AUTO_WAKE_STATUSES.has(entry.status);

const orderedAutoWakes = (
  history: ReadonlyArray<WakeHistoryEntry>,
  nowMs: number,
  windowMs: number,
  resetEventSeq: number,
): ReadonlyArray<WakeHistoryEntry> =>
  history
    .filter(
      (entry) =>
        isCountedAutoWake(entry) &&
        entry.sourceEventSeq > resetEventSeq &&
        nowMs - entry.atMs <= windowMs &&
        entry.atMs <= nowMs,
    )
    .toSorted((left, right) =>
      left.sourceEventSeq !== right.sourceEventSeq
        ? left.sourceEventSeq - right.sourceEventSeq
        : left.sequence - right.sequence,
    );

export const autoWakesInWindow = (
  history: ReadonlyArray<WakeHistoryEntry>,
  nowMs: number,
  windowMs: number,
  resetEventSeq: number,
): number => orderedAutoWakes(history, nowMs, windowMs, resetEventSeq).length;

export const pairStreakFor = (
  history: ReadonlyArray<WakeHistoryEntry>,
  pair: string,
  nowMs: number,
  windowMs: number,
  resetEventSeq: number,
): number => {
  const entries = orderedAutoWakes(history, nowMs, windowMs, resetEventSeq);
  let streak = 0;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (pairKey(entry.fromHandle, entry.toHandle) !== pair) break;
    streak += 1;
  }
  return streak;
};

export const maxPairStreak = (
  history: ReadonlyArray<WakeHistoryEntry>,
  nowMs: number,
  windowMs: number,
  resetEventSeq: number,
): number => {
  const entries = orderedAutoWakes(history, nowMs, windowMs, resetEventSeq);
  let max = 0;
  let currentPair: string | null = null;
  let current = 0;
  for (const entry of entries) {
    const pair = pairKey(entry.fromHandle, entry.toHandle);
    current = pair === currentPair ? current + 1 : 1;
    currentPair = pair;
    if (current > max) max = current;
  }
  return max;
};

export const lastWakeAtForTarget = (
  history: ReadonlyArray<WakeHistoryEntry>,
  targetHandle: string,
  resetEventSeq: number,
): number | null => {
  let latest: number | null = null;
  for (const entry of history) {
    if (
      entry.toHandle !== targetHandle ||
      entry.sourceEventSeq <= resetEventSeq ||
      !COOLDOWN_WAKE_STATUSES.has(entry.status)
    ) {
      continue;
    }
    if (latest === null || entry.atMs > latest) latest = entry.atMs;
  }
  return latest;
};

export interface AgentWakeGuardInput {
  readonly guardrails: CoordinationBoardGuardrails;
  readonly history: ReadonlyArray<WakeHistoryEntry>;
  readonly nowMs: number;
  readonly resetEventSeq: number;
  readonly circuitOpen: boolean;
  readonly trippedReason?: string | null | undefined;
  readonly fromHandle: string;
  readonly toHandle: string;
  readonly effectiveMode: BoardModes;
  readonly targetModes: BoardModes | null;
  readonly targetAvailable: boolean;
}

export interface AgentWakeTrip {
  readonly reason: "pair_ping_pong" | "board_rate_limit";
  readonly pair: readonly [string, string] | null;
  readonly pairStreak: number;
  readonly autoWakesInWindow: number;
}

export type AgentWakeGuardDecision =
  | { readonly status: "queued" }
  | {
      readonly status: Exclude<CoordinationBoardWakeStatus, "queued" | "dispatched">;
      readonly reason: string;
      readonly trip?: AgentWakeTrip;
    };

/** Pure guardrail decision for one agent-authored mention wake. */
export const evaluateAgentWake = (input: AgentWakeGuardInput): AgentWakeGuardDecision => {
  const { guardrails, history, nowMs, resetEventSeq } = input;
  if (input.circuitOpen) {
    return {
      status:
        input.trippedReason === "board_rate_limit" ? "blocked_rate_limit" : "blocked_ping_pong",
      reason: "circuit_open",
    };
  }
  const pairWindowMs = guardrails.pairWindowMinutes * 60_000;
  const boardWindowMs = guardrails.boardWindowMinutes * 60_000;
  const pair = pairKey(input.fromHandle, input.toHandle);
  const streak = pairStreakFor(history, pair, nowMs, pairWindowMs, resetEventSeq);
  const inWindow = autoWakesInWindow(history, nowMs, boardWindowMs, resetEventSeq);
  if (streak >= guardrails.maxPairConsecutiveWakes) {
    return {
      status: "blocked_ping_pong",
      reason: "pair_ping_pong_limit",
      trip: {
        reason: "pair_ping_pong",
        pair: [input.fromHandle, input.toHandle],
        pairStreak: streak,
        autoWakesInWindow: inWindow,
      },
    };
  }
  if (inWindow >= guardrails.maxBoardAutoWakes) {
    return {
      status: "blocked_rate_limit",
      reason: "board_auto_wake_limit",
      trip: {
        reason: "board_rate_limit",
        pair: null,
        pairStreak: streak,
        autoWakesInWindow: inWindow,
      },
    };
  }
  const lastTargetWake = lastWakeAtForTarget(history, input.toHandle, resetEventSeq);
  if (
    guardrails.targetCooldownSeconds > 0 &&
    lastTargetWake !== null &&
    nowMs - lastTargetWake < guardrails.targetCooldownSeconds * 1000
  ) {
    return { status: "blocked_cooldown", reason: "target_cooldown" };
  }
  if (!input.targetAvailable) {
    return { status: "blocked_offline", reason: "target_unavailable" };
  }
  if (input.targetModes !== null) {
    const refusal = modeLimitRefusal(input.effectiveMode, input.targetModes);
    if (refusal !== undefined) {
      return {
        status: "blocked_permission",
        reason: refusal === "runtime" ? "runtime_mode_limit" : "interaction_mode_limit",
      };
    }
  }
  return { status: "queued" };
};

export const computeCircuitState = (input: {
  readonly stored: StoredCircuitState;
  readonly guardrails: CoordinationBoardGuardrails;
  readonly history: ReadonlyArray<WakeHistoryEntry>;
  readonly nowMs: number;
  readonly resetEventSeq: number;
}): CoordinationBoardCircuitState => ({
  status: input.stored.status,
  autoWakesInWindow: autoWakesInWindow(
    input.history,
    input.nowMs,
    input.guardrails.boardWindowMinutes * 60_000,
    input.resetEventSeq,
  ),
  autoWakesLimit: input.guardrails.maxBoardAutoWakes,
  pairStreakMax: maxPairStreak(
    input.history,
    input.nowMs,
    input.guardrails.pairWindowMinutes * 60_000,
    input.resetEventSeq,
  ),
  pairStreakLimit: input.guardrails.maxPairConsecutiveWakes,
  trippedAt: input.stored.trippedAt,
  trippedReason: input.stored.trippedReason,
  trippedPair:
    input.stored.trippedPair === null
      ? null
      : [input.stored.trippedPair[0], input.stored.trippedPair[1]],
});
